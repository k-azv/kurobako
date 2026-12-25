package asset_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

type mediaFixture struct {
	ctx     context.Context
	store   *platform.Store
	changes *platform.Changes
	media   *platform.MediaServer
	service *asset.Service
	dbPath  string
}

func openMediaFixture(t *testing.T) *mediaFixture {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "assets.db")
	store := testkit.OpenStoreAt(t, dbPath, append(project.Migrations(), asset.Migrations()...)...)
	media := testkit.NewMediaServer(t)
	changes := testkit.NewChanges(t)
	return &mediaFixture{
		ctx: context.Background(), store: store, changes: changes,
		media: media, service: asset.New(store, changes, media), dbPath: dbPath,
	}
}

func (f *mediaFixture) reopen(t *testing.T) {
	t.Helper()
	if err := f.store.Close(); err != nil {
		t.Fatal(err)
	}
	root := f.media.Root()
	if err := f.media.Close(); err != nil {
		t.Fatal(err)
	}
	f.store = testkit.OpenStoreAt(t, f.dbPath)
	media, err := platform.NewMediaServer(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = media.Close() })
	f.media = media
	f.changes = testkit.NewChanges(t)
	f.service = asset.New(f.store, f.changes, media)
}

func encodedImageBytes(t *testing.T, width, height int, format string) []byte {
	t.Helper()
	if format == "png" {
		return testkit.PNG(width, height)
	}
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			img.Set(x, y, color.RGBA{R: uint8(x * 17), G: uint8(y * 29), B: 120, A: 255})
		}
	}
	var buf bytes.Buffer
	var err error
	switch format {
	case "jpeg":
		err = jpeg.Encode(&buf, img, &jpeg.Options{Quality: 90})
	case "gif":
		err = gif.Encode(&buf, img, nil)
	default:
		t.Fatalf("unsupported format %s", format)
	}
	if err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func fetchBody(t *testing.T, target string) []byte {
	t.Helper()
	resp, err := http.Get(target)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s = %d %q err=%v", target, resp.StatusCode, body, err)
	}
	return body
}

func uploadImage(svc *asset.Service, ctx context.Context, projectID, fileName, mimeType string, data []byte) (asset.Asset, error) {
	target := "/upload?" + url.Values{"project_id": {projectID}, "name": {fileName}}.Encode()
	req := httptest.NewRequest(http.MethodPost, target, bytes.NewReader(data)).WithContext(ctx)
	req.Header.Set("Content-Type", mimeType)
	rec := httptest.NewRecorder()
	asset.MediaUploadHandler(svc).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		return asset.Asset{}, fmt.Errorf("upload: %s", rec.Body.String())
	}
	var record asset.Asset
	err := json.NewDecoder(rec.Body).Decode(&record)
	return record, err
}

func TestTextAssetsAndBatchedSummaries(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	val, err := f.service.CreateText(f.ctx, "p", "正文")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := f.service.GetAsset(f.ctx, val.ID); err != nil || got.TextBody != "正文" {
		t.Fatalf("GetAsset = %#v, err=%v", got, err)
	}
	if list, err := f.service.ListProjectAssets(f.ctx, "p"); err != nil || len(list) != 0 {
		t.Fatalf("ListProjectAssets = %#v, err=%v", list, err)
	}
	if err := f.service.DeleteAsset(f.ctx, val.ID); err != nil {
		t.Fatal(err)
	}

	count := platform.IDBatchSize + 1
	stmts := make([]sqlite.Statement, 0, count)
	ids := make([]string, 0, count)
	for i := range count {
		id := fmt.Sprintf("asset-%03d", i)
		ids = append(ids, id)
		stmts = append(stmts, sqlite.Statement{
			SQL:  "INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at) VALUES(?,?,'text','',?,1)",
			Args: []any{id, "project", id},
		})
	}
	if _, err := f.store.Transaction(f.ctx, stmts); err != nil {
		t.Fatal(err)
	}
	summaries, err := asset.New(f.store, nil, nil).GetAssetSummaries(f.ctx, ids)
	if err != nil || len(summaries) != count {
		t.Fatalf("GetAssetSummaries = %d, err=%v", len(summaries), err)
	}
	for _, id := range ids {
		if s := summaries[id]; s.ProjectID != "project" || s.Kind != "text" {
			t.Fatalf("summary[%s] = %#v", id, s)
		}
	}
}

func TestGetAssetRecordsWithoutMediaServer(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	textAsset, err := f.service.CreateText(f.ctx, "project-a", "文本正文")
	if err != nil {
		t.Fatal(err)
	}
	mediaAsset, err := uploadImage(f.service, f.ctx, "project-a", "sample.png", "image/png", testkit.PNG(4, 3))
	if err != nil {
		t.Fatal(err)
	}
	pendingAsset, err := f.service.BeginPendingUpload(f.ctx, "project-a", "image", "pending.png")
	if err != nil {
		t.Fatal(err)
	}
	failedAsset, err := f.service.BeginPendingUpload(f.ctx, "project-a", "image", "failed.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.FailPendingUpload(f.ctx, failedAsset.ID); err != nil {
		t.Fatal(err)
	}

	nilMediaService := asset.New(f.store, nil, nil)
	records, err := nilMediaService.GetAssetRecords(f.ctx, []string{
		"", textAsset.ID, mediaAsset.ID, textAsset.ID, pendingAsset.ID, failedAsset.ID, "missing-id",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 4 {
		t.Fatalf("len(records) = %d, want 4 (%#v)", len(records), records)
	}
	if got := records[textAsset.ID]; got.ProjectID != "project-a" || got.Kind != "text" ||
		got.Status != asset.StatusReady || got.BlobID != "" || got.TextBody != "文本正文" {
		t.Fatalf("text record = %#v", got)
	}
	if got := records[mediaAsset.ID]; got.ProjectID != "project-a" || got.Kind != "image" ||
		got.Status != asset.StatusReady || got.BlobID != mediaAsset.BlobID || got.TextBody != "" {
		t.Fatalf("media record = %#v", got)
	}
	if got := records[pendingAsset.ID]; got.Status != asset.StatusPending || got.BlobID != "" {
		t.Fatalf("pending record = %#v", got)
	}
	if got := records[failedAsset.ID]; got.Status != asset.StatusFailed || got.BlobID != "" {
		t.Fatalf("failed record = %#v", got)
	}

	count := platform.IDBatchSize + 1
	stmts := make([]sqlite.Statement, 0, count)
	ids := make([]string, 0, count)
	for i := range count {
		id := fmt.Sprintf("record-batch-%03d", i)
		ids = append(ids, id)
		stmts = append(stmts, sqlite.Statement{
			SQL:  "INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at) VALUES(?,?,'text',?,?,1)",
			Args: []any{id, "project-batch", "body-" + id, id},
		})
	}
	if _, err := f.store.Transaction(f.ctx, stmts); err != nil {
		t.Fatal(err)
	}
	batched, err := nilMediaService.GetAssetRecords(f.ctx, ids)
	if err != nil || len(batched) != count {
		t.Fatalf("batched GetAssetRecords = %d, err=%v", len(batched), err)
	}
	if got := batched[ids[count-1]]; got.ProjectID != "project-batch" || got.TextBody != "body-"+ids[count-1] {
		t.Fatalf("batched last record = %#v", got)
	}
}

func TestResolveBlobPath(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	pngData := testkit.PNG(4, 3)
	mediaAsset, err := uploadImage(f.service, f.ctx, "project-a", "sample.png", "image/png", pngData)
	if err != nil {
		t.Fatal(err)
	}

	resolved, err := f.service.ResolveBlobPath(f.ctx, mediaAsset.BlobID)
	if err != nil {
		t.Fatalf("ResolveBlobPath: %v", err)
	}
	if !filepath.IsAbs(resolved) {
		t.Fatalf("resolved path %q is not absolute", resolved)
	}
	got, err := os.ReadFile(resolved)
	if err != nil || !bytes.Equal(got, pngData) {
		t.Fatalf("read resolved blob: len=%d err=%v", len(got), err)
	}

	if _, err := f.service.ResolveBlobPath(f.ctx, "missing-blob"); !errors.Is(err, asset.ErrBlobNotFound) {
		t.Fatalf("missing blob err = %v, want ErrBlobNotFound", err)
	}

	dirPath := filepath.Join(f.media.Root(), "not-a-file")
	if err := os.MkdirAll(dirPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{
			SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at) VALUES('escape','image','image/png','../escape.png',1,1,1,0,0,1)",
		},
		{
			SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at) VALUES('dir-blob','image','image/png','not-a-file',1,1,1,0,0,1)",
		},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.ResolveBlobPath(f.ctx, "escape"); err == nil {
		t.Fatal("expected traversal blob path to be rejected")
	}
	if _, err := f.service.ResolveBlobPath(f.ctx, "dir-blob"); err == nil {
		t.Fatal("expected directory blob path to be rejected")
	}
}
