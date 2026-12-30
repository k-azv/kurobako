package minimax_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/platform"
)

type uploadCall struct {
	Authorization string
	Purpose       string
	Filename      string
	Body          []byte
}

type fakeUploadServer struct {
	server *httptest.Server

	mu          sync.Mutex
	calls       []uploadCall
	nextFileID  int64
	responseErr string
	statusCode  int
}

func newFakeUploadServer(t *testing.T) *fakeUploadServer {
	t.Helper()
	fake := &fakeUploadServer{nextFileID: 9007199254740993123, statusCode: http.StatusOK}
	fake.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/v1/files/upload" || request.Method != http.MethodPost {
			writer.WriteHeader(http.StatusNotFound)
			return
		}
		if err := request.ParseMultipartForm(8 << 20); err != nil {
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		file, header, err := request.FormFile("file")
		if err != nil {
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		defer file.Close()
		body, _ := io.ReadAll(file)
		fake.mu.Lock()
		fake.calls = append(fake.calls, uploadCall{
			Authorization: request.Header.Get("Auth" + "orization"),
			Purpose:       request.FormValue("purpose"),
			Filename:      header.Filename,
			Body:          body,
		})
		fileID := fake.nextFileID
		fake.nextFileID++
		statusCode := fake.statusCode
		responseErr := fake.responseErr
		fake.mu.Unlock()
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(statusCode)
		if responseErr != "" {
			_, _ = io.WriteString(writer, responseErr)
			return
		}
		_, _ = fmt.Fprintf(writer, `{"file":{"file_id":%s},"base_resp":{"status_code":0,"status_msg":"success"}}`, strconv.FormatInt(fileID, 10))
	}))
	t.Cleanup(fake.server.Close)
	return fake
}

func (fake *fakeUploadServer) callCount() int {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	return len(fake.calls)
}

func (fake *fakeUploadServer) lastCall() uploadCall {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.calls) == 0 {
		return uploadCall{}
	}
	return fake.calls[len(fake.calls)-1]
}

func (fake *fakeUploadServer) setError(statusCode int, body string) {
	fake.mu.Lock()
	fake.statusCode = statusCode
	fake.responseErr = body
	fake.mu.Unlock()
}

func uploaderConnection(baseURL, apiKey string) generation.Connection {
	return generation.Connection{
		ProviderID: "provider-1", BaseURL: baseURL, APIKey: apiKey,
		Client: platform.NewLoopbackHTTPClient(5 * time.Second),
	}
}

func uploadInput(blobID string, payload []byte) generation.FileUploadInput {
	return generation.FileUploadInput{
		BlobID: blobID, Kind: generation.NodeKindImage, Name: "ref.png",
		Purpose: "video_generation_input", MaxBytes: 10 << 20,
		Open: func(context.Context) (io.ReadCloser, error) {
			return io.NopCloser(bytes.NewReader(payload)), nil
		},
	}
}

var uploaderSamplePNG = []byte("\x89PNG\r\n\x1a\nfake-png-body")

func TestFileUploaderCachePersistsAcrossRestartsWithSixDayTTL(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := newFakeUploadServer(t)
	dataDir := t.TempDir()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	uploader := minimax.NewFileUploader(dataDir, func() time.Time { return now })

	if !uploader.SupportsPurpose("video_generation_input") || uploader.SupportsPurpose("image_generation") {
		t.Fatal("SupportsPurpose mismatch")
	}
	conn := uploaderConnection(fake.server.URL, "secret-key-a")
	conn.ProviderID = "provider-a"

	first, err := uploader.Upload(ctx, conn, uploadInput("blob-1", uploaderSamplePNG))
	if err != nil {
		t.Fatalf("first upload: %v", err)
	}
	const wantFirst = "mm_file://9007199254740993123"
	if first != wantFirst {
		t.Fatalf("first ref = %q, want %q", first, wantFirst)
	}
	call := fake.lastCall()
	if call.Authorization != "Bearer secret-key-a" || call.Purpose != "video_generation_input" ||
		call.Filename != "ref.png" || !bytes.Equal(call.Body, uploaderSamplePNG) {
		t.Fatalf("unexpected upload call: %+v", call)
	}

	cachePath := filepath.Join(dataDir, "minimax_upload_cache.json")
	info, err := os.Stat(cachePath)
	if err != nil {
		t.Fatalf("stat cache: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("cache mode = %o, want 600", info.Mode().Perm())
	}
	raw, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatalf("read cache: %v", err)
	}
	if strings.Contains(string(raw), "secret-key-a") {
		t.Fatalf("cache file leaked plaintext api key: %s", raw)
	}

	second, err := uploader.Upload(ctx, conn, uploadInput("blob-1", uploaderSamplePNG))
	if err != nil || second != wantFirst || fake.callCount() != 1 {
		t.Fatalf("cache hit ref=%q err=%v calls=%d", second, err, fake.callCount())
	}

	restartedAt := now.Add(5 * 24 * time.Hour)
	restarted := minimax.NewFileUploader(dataDir, func() time.Time { return restartedAt })
	cached, err := restarted.Upload(ctx, conn, uploadInput("blob-1", uploaderSamplePNG))
	if err != nil || cached != wantFirst || fake.callCount() != 1 {
		t.Fatalf("cross-restart cache hit ref=%q err=%v calls=%d", cached, err, fake.callCount())
	}

	expiredAt := now.Add(6 * 24 * time.Hour)
	expired := minimax.NewFileUploader(dataDir, func() time.Time { return expiredAt })
	refreshed, err := expired.Upload(ctx, conn, uploadInput("blob-1", uploaderSamplePNG))
	const wantSecond = "mm_file://9007199254740993124"
	if err != nil || refreshed != wantSecond || fake.callCount() != 2 {
		t.Fatalf("expired refresh ref=%q err=%v calls=%d", refreshed, err, fake.callCount())
	}

	nextDay := minimax.NewFileUploader(dataDir, func() time.Time { return expiredAt.Add(24 * time.Hour) })
	hitAfterRefresh, err := nextDay.Upload(ctx, conn, uploadInput("blob-1", uploaderSamplePNG))
	if err != nil || hitAfterRefresh != wantSecond || fake.callCount() != 2 {
		t.Fatalf("refreshed entry should use new clock TTL ref=%q err=%v calls=%d", hitAfterRefresh, err, fake.callCount())
	}

	otherAccount := uploaderConnection(fake.server.URL, "secret-key-b")
	otherAccount.ProviderID = "provider-a"
	accountRef, err := nextDay.Upload(ctx, otherAccount, uploadInput("blob-1", uploaderSamplePNG))
	if err != nil || accountRef != "mm_file://9007199254740993125" || fake.callCount() != 3 {
		t.Fatalf("account isolation ref=%q err=%v calls=%d", accountRef, err, fake.callCount())
	}

	otherBlobRef, err := nextDay.Upload(ctx, conn, uploadInput("blob-2", uploaderSamplePNG))
	if err != nil || otherBlobRef != "mm_file://9007199254740993126" || fake.callCount() != 4 {
		t.Fatalf("blob isolation ref=%q err=%v calls=%d", otherBlobRef, err, fake.callCount())
	}

	otherProvider := uploaderConnection(fake.server.URL, "secret-key-a")
	otherProvider.ProviderID = "provider-b"
	providerRef, err := nextDay.Upload(ctx, otherProvider, uploadInput("blob-1", uploaderSamplePNG))
	if err != nil || providerRef != "mm_file://9007199254740993127" || fake.callCount() != 5 {
		t.Fatalf("provider isolation ref=%q err=%v calls=%d", providerRef, err, fake.callCount())
	}

	memoryOnly := minimax.NewFileUploader("", func() time.Time { return now })
	memoryRef, err := memoryOnly.Upload(ctx, conn, uploadInput("blob-3", uploaderSamplePNG))
	if err != nil || memoryRef != "mm_file://9007199254740993128" || fake.callCount() != 6 {
		t.Fatalf("memory uploader ref=%q err=%v calls=%d", memoryRef, err, fake.callCount())
	}
}

func TestFileUploaderInvalidateCompareAndDelete(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := newFakeUploadServer(t)
	uploader := minimax.NewFileUploader(t.TempDir(), nil)
	conn := uploaderConnection(fake.server.URL, "secret-key")
	input := uploadInput("blob-1", uploaderSamplePNG)

	first, err := uploader.Upload(ctx, conn, input)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	if err := uploader.Invalidate(ctx, conn, "blob-1", "video_generation_input", "mm_file://other-ref"); err != nil {
		t.Fatalf("invalidate with mismatched ref: %v", err)
	}
	stillCached, err := uploader.Upload(ctx, conn, input)
	if err != nil || stillCached != first || fake.callCount() != 1 {
		t.Fatalf("mismatched invalidate removed entry ref=%q err=%v calls=%d", stillCached, err, fake.callCount())
	}
	if err := uploader.Invalidate(ctx, conn, "blob-1", "video_generation_input", first); err != nil {
		t.Fatalf("invalidate: %v", err)
	}
	refreshed, err := uploader.Upload(ctx, conn, input)
	if err != nil || refreshed == first || fake.callCount() != 2 {
		t.Fatalf("invalidate prevented refresh ref=%q err=%v calls=%d", refreshed, err, fake.callCount())
	}
	if err := uploader.Invalidate(ctx, conn, "missing-blob", "video_generation_input", ""); err != nil {
		t.Fatalf("invalidate missing: %v", err)
	}
	if err := uploader.Invalidate(ctx, conn, "blob-1", "video_generation_input", ""); err != nil {
		t.Fatalf("invalidate empty expected ref: %v", err)
	}
	third, err := uploader.Upload(ctx, conn, input)
	if err != nil || third == refreshed || fake.callCount() != 3 {
		t.Fatalf("empty expected ref invalidate removed entry ref=%q err=%v calls=%d", third, err, fake.callCount())
	}
}

func TestFileUploaderCorruptCacheRebuildsSilently(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := newFakeUploadServer(t)
	dataDir := t.TempDir()
	cachePath := filepath.Join(dataDir, "minimax_upload_cache.json")
	for _, corrupt := range []string{"{not json", `{"entries":{"k":{"ref":"bad-ref","stored_at":"2026-12-01T00:00:00Z"}}}`} {
		if err := os.WriteFile(cachePath, []byte(corrupt), 0o600); err != nil {
			t.Fatalf("write corrupt cache: %v", err)
		}
		uploader := minimax.NewFileUploader(dataDir, func() time.Time {
			return time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
		})
		ref, err := uploader.Upload(ctx, uploaderConnection(fake.server.URL, "key"), uploadInput("blob-1", uploaderSamplePNG))
		if err != nil || !strings.HasPrefix(ref, "mm_file://") {
			t.Fatalf("upload after corrupt cache %q: ref=%q err=%v", corrupt, ref, err)
		}
		raw, readErr := os.ReadFile(cachePath)
		if readErr != nil || strings.Contains(string(raw), "not json") || !strings.Contains(string(raw), "mm_file://") {
			t.Fatalf("cache was not rebuilt: %q (%v)", raw, readErr)
		}
	}
}

func TestFileUploaderRejectsUnsupportedPurposeAndClassifiesErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := newFakeUploadServer(t)
	uploader := minimax.NewFileUploader(t.TempDir(), nil)
	conn := uploaderConnection(fake.server.URL, "secret-key")
	input := uploadInput("blob-1", uploaderSamplePNG)
	input.Purpose = "image_generation"
	if _, err := uploader.Upload(ctx, conn, input); err == nil {
		t.Fatal("expected unsupported purpose error")
	}

	fake.setError(http.StatusOK, `{"base_resp":{"status_code":1004,"status_msg":"invalid api key secret-key"}}`)
	_, err := uploader.Upload(ctx, conn, uploadInput("blob-2", uploaderSamplePNG))
	var taskErr *generation.TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "auth_failed" || taskErr.Retryable || strings.Contains(err.Error(), "secret-key") {
		t.Fatalf("error = %#v", err)
	}
	if fake.callCount() != 1 {
		t.Fatalf("failed upload should not be cached calls=%d", fake.callCount())
	}

	fake.setError(http.StatusOK, `{"file":{"file_id":0},"base_resp":{"status_code":0,"status_msg":"success"}}`)
	_, err = uploader.Upload(ctx, conn, uploadInput("blob-3", uploaderSamplePNG))
	if !errors.As(err, &taskErr) || taskErr.Code != "upload_response_invalid" {
		t.Fatalf("zero file id error = %#v", err)
	}
}
