package asset_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func uploadRecorder(t *testing.T, service *asset.Service, query url.Values, contentType string, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, "/upload?"+query.Encode(), bytes.NewReader(body))
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	record := httptest.NewRecorder()
	asset.MediaUploadHandler(service).ServeHTTP(record, request)
	return record
}

func decodeUploadError(t *testing.T, body []byte) (*platform.AppError, string) {
	t.Helper()
	text := strings.TrimSpace(string(body))
	if !strings.HasPrefix(text, platform.AppErrorPrefix) {
		t.Fatalf("upload error response is not encoded: %q", text)
	}
	var payload struct {
		Code   string            `json:"code"`
		Params map[string]string `json:"params"`
	}
	if err := json.Unmarshal([]byte(strings.TrimPrefix(text, platform.AppErrorPrefix)), &payload); err != nil {
		t.Fatalf("decode upload error payload: %v", err)
	}
	return &platform.AppError{Code: payload.Code, Params: payload.Params}, text
}

func TestMediaUploadHandlerErrorProtocol(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	empty := uploadRecorder(t, f.service, url.Values{"project_id": {"project"}, "name": {"empty.png"}}, "image/png", nil)
	if empty.Code != http.StatusBadRequest {
		t.Fatalf("empty upload status = %d, body = %s", empty.Code, empty.Body.String())
	}
	appErr, text := decodeUploadError(t, empty.Body.Bytes())
	if appErr.Code != "media_empty" {
		t.Fatalf("empty upload code = %q", appErr.Code)
	}
	if strings.Contains(text, "asset:") || strings.Contains(text, "media is empty") {
		t.Fatalf("empty upload leaked legacy text: %q", text)
	}

	pngData := testkit.PNG(3, 2)
	mismatch := uploadRecorder(t, f.service, url.Values{"project_id": {"project"}, "name": {"mismatch.png"}}, "image/jpeg", pngData)
	if mismatch.Code != http.StatusBadRequest {
		t.Fatalf("mismatch upload status = %d", mismatch.Code)
	}
	appErr, _ = decodeUploadError(t, mismatch.Body.Bytes())
	if appErr.Code != "media_type_mismatch" {
		t.Fatalf("mismatch upload code = %q", appErr.Code)
	}

	pending, err := f.service.BeginPendingUpload(f.ctx, "project", "image", "pending.png")
	if err != nil {
		t.Fatal(err)
	}
	first := uploadRecorder(t, f.service, url.Values{"asset_id": {pending.ID}, "name": {"pending.png"}}, "image/png", pngData)
	if first.Code != http.StatusOK {
		t.Fatalf("pending complete status = %d, body = %s", first.Code, first.Body.String())
	}
	second := uploadRecorder(t, f.service, url.Values{"asset_id": {pending.ID}, "name": {"pending.png"}}, "image/png", pngData)
	if second.Code != http.StatusBadRequest {
		t.Fatalf("second pending complete status = %d", second.Code)
	}
	appErr, _ = decodeUploadError(t, second.Body.Bytes())
	if appErr.Code != "upload_not_pending" {
		t.Fatalf("second pending complete code = %q", appErr.Code)
	}

	missingAsset := uploadRecorder(t, f.service, url.Values{}, "image/png", pngData)
	appErr, _ = decodeUploadError(t, missingAsset.Body.Bytes())
	if missingAsset.Code != http.StatusBadRequest || appErr.Code != "project_id_required" {
		t.Fatalf("missing project upload = status %d code %q", missingAsset.Code, appErr.Code)
	}
}

type failingProjectChecker struct{ err error }

func (checker failingProjectChecker) ProjectExists(_ context.Context, _ string) (bool, error) {
	return false, checker.err
}

func TestMediaUploadHandlerInternalErrorDoesNotLeak(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	secret := errors.New("sqlite: disk I/O secret-stack")
	f.service.RegisterProjectChecker(failingProjectChecker{err: secret})
	record := uploadRecorder(t, f.service, url.Values{"project_id": {"project"}, "name": {"ok.png"}}, "image/png", testkit.PNG(2, 2))
	if record.Code != http.StatusBadRequest {
		t.Fatalf("internal failure status = %d", record.Code)
	}
	appErr, text := decodeUploadError(t, record.Body.Bytes())
	if appErr.Code != "internal_error" {
		t.Fatalf("internal failure code = %q", appErr.Code)
	}
	if strings.Contains(text, "secret-stack") || strings.Contains(text, "sqlite") {
		t.Fatalf("internal failure leaked technical text: %q", text)
	}
}

func TestAssetExportAndPendingErrorCodes(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	assetRecord, err := f.service.ImportImageFile(f.ctx, "project", testkit.WritePNG(t, "", "export.png", 2, 2))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.service.ExportAssetToFile(f.ctx, assetRecord.ID, ""); err == nil {
		t.Fatal("export without path succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "export_path_required" {
		t.Fatalf("export path err = %v", err)
	}
	if err := f.service.ExportAssetToFile(f.ctx, assetRecord.ID, filepath.Join(t.TempDir(), "missing-dir", "out.png")); err == nil {
		t.Fatal("export to missing directory succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "export_failed" {
		t.Fatalf("export failure err = %v", err)
	}
	if err := f.service.ExportAssetToFile(f.ctx, assetRecord.ID, filepath.Join(f.media.Root(), assetRecord.RelativePath)); err == nil {
		t.Fatal("export onto managed file succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "export_target_invalid" {
		t.Fatalf("export target err = %v", err)
	}

	pending, err := f.service.BeginPendingUpload(f.ctx, "project", "image", "pending.png")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.service.ExportAssetToFile(f.ctx, pending.ID, filepath.Join(t.TempDir(), "x.png")); err == nil {
		t.Fatal("pending export succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "export_source_missing" {
		t.Fatalf("pending export err = %v", err)
	}

	if _, err := f.service.BeginPendingUpload(f.ctx, "project", "text", "bad"); err == nil {
		t.Fatal("invalid pending kind succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_media_kind" {
		t.Fatalf("invalid pending kind err = %v", err)
	}
	if _, err := f.service.CompletePendingUpload(f.ctx, "", "x.png", "image/png", bytes.NewReader(testkit.PNG(2, 2))); err == nil {
		t.Fatal("complete without asset id succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "asset_id_required" {
		t.Fatalf("missing asset id err = %v", err)
	}

	// 损坏媒体保持 ErrInvalidMedia 哨兵兼容，同时携带可分类的结构化错误码
	corruptPath := filepath.Join(t.TempDir(), "word.txt")
	if err := os.WriteFile(corruptPath, []byte("not media"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.ImportMediaFile(f.ctx, "project", corruptPath); err == nil || !errors.Is(err, asset.ErrInvalidMedia) {
		t.Fatalf("corrupt media err = %v, want ErrInvalidMedia", err)
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code == "" || appErr.Code == "internal_error" {
		t.Fatalf("corrupt media structured err = %v", err)
	}
}
