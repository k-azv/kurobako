package minimax

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
)

const (
	uploadPurposeVideoInput = "video_generation_input"
	uploadCacheFileName     = "minimax_upload_cache.json"
	uploadCacheTTL          = 6 * 24 * time.Hour
	maxUploadInputBytes     = 64 << 20
)

type uploadCacheEntry struct {
	Ref      string    `json:"ref"`
	StoredAt time.Time `json:"stored_at"`
}

type uploadCacheFile struct {
	Entries map[string]uploadCacheEntry `json:"entries"`
}

// FileUploader 实现 generation.FileUploader，以连接指纹隔离账号与地址并在磁盘缓存 6 天预上传引用
type FileUploader struct {
	mu      sync.Mutex
	dir     string
	path    string
	entries map[string]uploadCacheEntry
	now     func() time.Time
}

func NewFileUploader(dataDir string, now func() time.Time) *FileUploader {
	if now == nil {
		now = time.Now
	}
	uploader := &FileUploader{entries: map[string]uploadCacheEntry{}, now: now}
	if dir := strings.TrimSpace(dataDir); dir != "" {
		uploader.dir = dir
		uploader.path = filepath.Join(dir, uploadCacheFileName)
		uploader.entries = loadUploadCache(uploader.path)
	}
	return uploader
}

func (uploader *FileUploader) SupportsPurpose(purpose string) bool {
	return purpose == uploadPurposeVideoInput
}

func (uploader *FileUploader) Upload(ctx context.Context, conn generation.Connection, input generation.FileUploadInput) (string, error) {
	if !uploader.SupportsPurpose(input.Purpose) {
		return "", localTaskError("upload_purpose_unsupported", map[string]string{"purpose": input.Purpose})
	}
	key := uploadCacheKey(conn.ProviderID, conn.Fingerprint(), input.BlobID, input.Purpose)
	uploader.mu.Lock()
	if entry, ok := uploader.entries[key]; ok {
		if uploader.isFreshLocked(entry) {
			ref := entry.Ref
			uploader.mu.Unlock()
			return ref, nil
		}
		delete(uploader.entries, key)
		_ = uploader.saveLocked()
	}
	uploader.mu.Unlock()

	ref, err := uploader.uploadRemote(ctx, conn, input)
	if err != nil {
		return "", err
	}

	uploader.mu.Lock()
	uploader.entries[key] = uploadCacheEntry{Ref: ref, StoredAt: uploader.now().UTC()}
	_ = uploader.saveLocked()
	uploader.mu.Unlock()
	return ref, nil
}

func (uploader *FileUploader) Invalidate(_ context.Context, conn generation.Connection, blobID, purpose, expectedRef string) error {
	key := uploadCacheKey(conn.ProviderID, conn.Fingerprint(), blobID, purpose)
	uploader.mu.Lock()
	defer uploader.mu.Unlock()
	entry, ok := uploader.entries[key]
	if !ok || (expectedRef != "" && entry.Ref != expectedRef) {
		return nil
	}
	delete(uploader.entries, key)
	_ = uploader.saveLocked()
	return nil
}

func (uploader *FileUploader) isFreshLocked(entry uploadCacheEntry) bool {
	if entry.Ref == "" || entry.StoredAt.IsZero() {
		return false
	}
	return uploader.now().Sub(entry.StoredAt) < uploadCacheTTL
}

func (uploader *FileUploader) uploadRemote(ctx context.Context, conn generation.Connection, input generation.FileUploadInput) (string, error) {
	v1 := v1Base(conn.BaseURL)
	if v1 == "" {
		return "", localTaskError("minimax_base_url_missing", nil)
	}
	data, mimeType, err := readUploadInputBytes(ctx, input)
	if err != nil {
		return "", err
	}
	var bodyBuffer bytes.Buffer
	writer := multipart.NewWriter(&bodyBuffer)
	if err := writer.WriteField("purpose", input.Purpose); err != nil {
		return "", localTaskError("upload_prepare_failed", nil)
	}
	part, err := writer.CreateFormFile("file", sanitizeUploadFilename(input.Name, mimeType))
	if err != nil {
		return "", localTaskError("upload_prepare_failed", nil)
	}
	if _, err := part.Write(data); err != nil {
		return "", localTaskError("upload_prepare_failed", nil)
	}
	if err := writer.Close(); err != nil {
		return "", localTaskError("upload_prepare_failed", nil)
	}

	statusCode, header, body, err := doRequest(ctx, conn, stageUpload, http.MethodPost, v1+"/files/upload", &bodyBuffer, writer.FormDataContentType(), true, maxResponseBytes)
	if err != nil {
		return "", err
	}
	if err := checkErrorPayload(stageUpload, statusCode, header, body, conn.APIKey, requestOptions{}); err != nil {
		return "", err
	}
	var parsed struct {
		File *struct {
			FileID json.RawMessage `json:"file_id"`
		} `json:"file"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", &generation.TaskError{Code: "upload_response_invalid", Retryable: false}
	}
	if parsed.File == nil {
		return "", &generation.TaskError{Code: "upload_response_invalid", Retryable: false}
	}
	fileID := decodeJSONIdentifier(parsed.File.FileID)
	if fileID == "" {
		return "", &generation.TaskError{Code: "upload_response_invalid", Retryable: false}
	}
	return "mm_file://" + fileID, nil
}

func readUploadInputBytes(ctx context.Context, input generation.FileUploadInput) ([]byte, string, error) {
	if input.Open == nil {
		return nil, "", localTaskError("input_unreadable", nil)
	}
	reader, err := input.Open(ctx)
	if err != nil {
		return nil, "", localTaskError("input_unreadable", nil)
	}
	defer reader.Close()
	maxBytes := input.MaxBytes
	if maxBytes <= 0 {
		maxBytes = maxUploadInputBytes
	}
	data, err := io.ReadAll(io.LimitReader(reader, maxBytes+1))
	if err != nil {
		return nil, "", localTaskError("input_unreadable", nil)
	}
	if len(data) == 0 {
		return nil, "", localTaskError("input_empty", nil)
	}
	if int64(len(data)) > maxBytes {
		return nil, "", localTaskError("input_too_large", map[string]string{
			"maxMiB": strconv.FormatInt(maxBytes/(1<<20), 10),
		})
	}
	mimeType := generation.SniffMediaMIME(data, input.Name)
	if mimeType == "" || (input.Kind != "" && !strings.HasPrefix(mimeType, input.Kind+"/")) {
		return nil, "", localTaskError("input_format_unsupported", nil)
	}
	return data, mimeType, nil
}

func uploadCacheKey(providerID, fingerprint, blobID, purpose string) string {
	parts := [...]string{providerID, fingerprint, blobID, purpose}
	var builder strings.Builder
	for _, part := range parts {
		builder.WriteString(strconv.Itoa(len(part)))
		builder.WriteByte(':')
		builder.WriteString(part)
	}
	return builder.String()
}

func loadUploadCache(path string) map[string]uploadCacheEntry {
	entries := map[string]uploadCacheEntry{}
	data, err := os.ReadFile(path)
	if err != nil {
		return entries
	}
	var file uploadCacheFile
	if err := json.Unmarshal(data, &file); err != nil || file.Entries == nil {
		return entries
	}
	for key, entry := range file.Entries {
		if !strings.HasPrefix(entry.Ref, "mm_file://") || entry.StoredAt.IsZero() {
			return map[string]uploadCacheEntry{}
		}
		entries[key] = entry
	}
	return entries
}

func (uploader *FileUploader) saveLocked() error {
	if uploader.path == "" {
		return nil
	}
	if err := os.MkdirAll(uploader.dir, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(uploader.dir, 0o700)
	encoded, err := json.MarshalIndent(uploadCacheFile{Entries: uploader.entries}, "", "  ")
	if err != nil {
		return err
	}
	temp, err := os.CreateTemp(uploader.dir, ".minimax_upload_cache-*.tmp")
	if err != nil {
		return err
	}
	tempName := temp.Name()
	removeTemp := func() {
		_ = temp.Close()
		_ = os.Remove(tempName)
	}
	if _, err := temp.Write(encoded); err != nil {
		removeTemp()
		return err
	}
	if err := temp.Sync(); err != nil {
		removeTemp()
		return err
	}
	if err := temp.Close(); err != nil {
		_ = os.Remove(tempName)
		return err
	}
	if err := os.Chmod(tempName, 0o600); err != nil {
		_ = os.Remove(tempName)
		return err
	}
	if err := os.Rename(tempName, uploader.path); err != nil {
		_ = os.Remove(tempName)
		return err
	}
	return nil
}
