package asset_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type mediaFixture struct {
	ctx     context.Context
	store   *platform.Store
	changes *platform.Changes
	media   *platform.MediaServer
	service *asset.Service
	dbPath  string
}

func openMediaFixture(test *testing.T) *mediaFixture {
	test.Helper()
	ctx := context.Background()
	dbPath := filepath.Join(test.TempDir(), "assets.db")
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		test.Fatal(err)
	}
	if err := store.Migrate(ctx, asset.Migrations()...); err != nil {
		store.Close()
		test.Fatal(err)
	}
	media, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		store.Close()
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	fixture := &mediaFixture{
		ctx:     ctx,
		store:   store,
		changes: changes,
		media:   media,
		service: asset.New(store, changes, media),
		dbPath:  dbPath,
	}
	test.Cleanup(func() {
		_ = fixture.store.Close()
		_ = fixture.media.Close()
	})
	return fixture
}

func (fixture *mediaFixture) reopen(test *testing.T) {
	test.Helper()
	if err := fixture.store.Close(); err != nil {
		test.Fatal(err)
	}
	if err := fixture.media.Close(); err != nil {
		test.Fatal(err)
	}
	store, err := platform.OpenStore(fixture.ctx, fixture.dbPath)
	if err != nil {
		test.Fatal(err)
	}
	media, err := platform.NewMediaServer(fixture.media.Root())
	if err != nil {
		store.Close()
		test.Fatal(err)
	}
	fixture.store = store
	fixture.changes = platform.NewChanges()
	fixture.media = media
	fixture.service = asset.New(store, fixture.changes, media)
}

func imageBytes(test *testing.T, width, height int, format string) []byte {
	test.Helper()
	value := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			value.Set(x, y, color.RGBA{R: uint8(x * 17), G: uint8(y * 29), B: 120, A: 255})
		}
	}
	var buffer bytes.Buffer
	var err error
	switch format {
	case "png":
		err = png.Encode(&buffer, value)
	case "jpeg":
		err = jpeg.Encode(&buffer, value, &jpeg.Options{Quality: 90})
	case "gif":
		err = gif.Encode(&buffer, value, nil)
	default:
		test.Fatalf("unsupported test format %s", format)
	}
	if err != nil {
		test.Fatal(err)
	}
	return buffer.Bytes()
}

func fetchBody(test *testing.T, target string) []byte {
	test.Helper()
	response, err := http.Get(target)
	if err != nil {
		test.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		test.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		test.Fatalf("GET %s = %d %q", target, response.StatusCode, body)
	}
	return body
}

func TestImportImagesArchiveExactBytesAndMetadata(test *testing.T) {
	fixture := openMediaFixture(test)
	pngData := imageBytes(test, 7, 3, "png")
	source := filepath.Join(test.TempDir(), "源 图片.png")
	if err := os.WriteFile(source, pngData, 0o600); err != nil {
		test.Fatal(err)
	}
	imported, err := fixture.service.ImportImageFile(fixture.ctx, "project", source)
	if err != nil {
		test.Fatal(err)
	}
	if imported.Kind != "image" ||
		imported.Name != filepath.Base(source) ||
		imported.MIMEType != "image/png" ||
		imported.Width != 7 ||
		imported.Height != 3 ||
		imported.SizeBytes != int64(len(pngData)) ||
		!strings.HasSuffix(imported.RelativePath, ".png") {
		test.Fatalf("imported = %#v", imported)
	}
	managed := filepath.Join(fixture.media.Root(), filepath.FromSlash(imported.RelativePath))
	managedBytes, err := os.ReadFile(managed)
	if err != nil {
		test.Fatal(err)
	}
	if !bytes.Equal(managedBytes, pngData) {
		test.Fatal("managed file differs from the imported bytes")
	}
	if body := fetchBody(test, imported.MediaURL); !bytes.Equal(body, pngData) {
		test.Fatal("preview URL did not stream the managed bytes")
	}

	jpegData := imageBytes(test, 5, 4, "jpeg")
	clipboard, err := uploadImage(fixture.service, fixture.ctx, "project", "clipboard", "image/jpeg", jpegData)
	if err != nil {
		test.Fatal(err)
	}
	if clipboard.MIMEType != "image/jpeg" || clipboard.Width != 5 || clipboard.Height != 4 || !strings.HasSuffix(clipboard.RelativePath, ".jpg") {
		test.Fatalf("clipboard image = %#v", clipboard)
	}
	if body := fetchBody(test, clipboard.MediaURL); !bytes.Equal(body, jpegData) {
		test.Fatal("JPEG preview URL did not stream the managed bytes")
	}

	gifData := imageBytes(test, 2, 6, "gif")
	animated, err := uploadImage(fixture.service, fixture.ctx, "project", "animated.gif", "image/gif", gifData)
	if err != nil {
		test.Fatal(err)
	}
	if animated.MIMEType != "image/gif" || animated.Width != 2 || animated.Height != 6 || !strings.HasSuffix(animated.RelativePath, ".gif") {
		test.Fatalf("GIF image = %#v", animated)
	}
	if body := fetchBody(test, animated.MediaURL); !bytes.Equal(body, gifData) {
		test.Fatal("GIF preview URL did not stream the managed bytes")
	}

	oldURL := imported.MediaURL
	fixture.reopen(test)
	reopened, err := fixture.service.GetAsset(fixture.ctx, imported.ID)
	if err != nil {
		test.Fatal(err)
	}
	if reopened.MediaURL == "" || reopened.MediaURL == oldURL {
		test.Fatalf("reopened media URL = %q, old = %q", reopened.MediaURL, oldURL)
	}
	if reopened.Width != 7 || reopened.Height != 3 || reopened.Name != filepath.Base(source) || reopened.MIMEType != "image/png" {
		test.Fatalf("reopened asset = %#v", reopened)
	}
	if body := fetchBody(test, reopened.MediaURL); !bytes.Equal(body, pngData) {
		test.Fatal("reopened preview URL did not stream the managed bytes")
	}
}

func TestImportImageFailureLeavesNoRecordOrFile(test *testing.T) {
	fixture := openMediaFixture(test)
	pngData := imageBytes(test, 4, 6, "png")
	source := filepath.Join(test.TempDir(), "image.png")
	if err := os.WriteFile(source, pngData, 0o600); err != nil {
		test.Fatal(err)
	}

	if _, err := uploadImage(fixture.service, fixture.ctx, "project", "broken.png", "image/png", []byte("not an image")); err == nil {
		test.Fatal("invalid image bytes were accepted")
	}
	if _, err := uploadImage(fixture.service, fixture.ctx, "project", "wrong.jpg", "image/jpeg", pngData); err == nil {
		test.Fatal("mismatched declared MIME type was accepted")
	}
	truncated := pngData[:len(pngData)/2]
	if _, err := uploadImage(fixture.service, fixture.ctx, "project", "truncated.png", "image/png", truncated); err == nil {
		test.Fatal("truncated image was accepted")
	}

	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: "CREATE TRIGGER reject_image BEFORE INSERT ON assets WHEN NEW.kind='image' BEGIN SELECT RAISE(ABORT,'rejected'); END",
	}}); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.ImportImageFile(fixture.ctx, "project", source); err == nil {
		test.Fatal("import succeeded despite the database failure")
	}
	entries, err := os.ReadDir(fixture.media.Root())
	if err != nil {
		test.Fatal(err)
	}
	if len(entries) != 0 {
		test.Fatalf("managed root has %d entries after failed imports", len(entries))
	}
	list, err := fixture.service.ListProjectAssets(fixture.ctx, "project")
	if err != nil {
		test.Fatal(err)
	}
	if len(list) != 0 {
		test.Fatalf("assets after failed imports = %#v", list)
	}
}

func TestImportImageRejectsOversizedDimensions(test *testing.T) {
	fixture := openMediaFixture(test)
	for _, scenario := range []struct {
		name          string
		width, height int
	}{
		{"side", 16385, 1},
		{"pixels", 12000, 12000},
	} {
		test.Run(scenario.name, func(test *testing.T) {
			_, err := uploadImage(
				fixture.service,
				fixture.ctx,
				"project",
				"oversized.png",
				"image/png",
				pngHeader(scenario.width, scenario.height),
			)
			if err == nil || !strings.Contains(err.Error(), "dimensions") {
				test.Fatalf("oversized image error = %v", err)
			}
		})
	}
	list, err := fixture.service.ListProjectAssets(fixture.ctx, "project")
	if err != nil {
		test.Fatal(err)
	}
	if len(list) != 0 {
		test.Fatalf("assets after oversized imports = %#v", list)
	}
}

func pngHeader(width, height int) []byte {
	var value bytes.Buffer
	value.WriteString("\x89PNG\r\n\x1a\n")
	header := make([]byte, 13)
	binary.BigEndian.PutUint32(header[0:4], uint32(width))
	binary.BigEndian.PutUint32(header[4:8], uint32(height))
	header[8] = 8
	header[9] = 2
	value.Write(pngChunk("IHDR", header))
	value.Write(pngChunk("IEND", nil))
	return value.Bytes()
}

func pngChunk(kind string, data []byte) []byte {
	var value bytes.Buffer
	_ = binary.Write(&value, binary.BigEndian, uint32(len(data)))
	value.WriteString(kind)
	value.Write(data)
	checksum := append([]byte(kind), data...)
	_ = binary.Write(&value, binary.BigEndian, crc32.ChecksumIEEE(checksum))
	return value.Bytes()
}

func TestGetMediaPreviewsFiltersAndBatchesAssets(test *testing.T) {
	fixture := openMediaFixture(test)
	imported, err := uploadImage(fixture.service,
		fixture.ctx,
		"project",
		"preview.png",
		"image/png",
		imageBytes(test, 9, 4, "png"),
	)
	if err != nil {
		test.Fatal(err)
	}
	text, err := fixture.service.CreateText(fixture.ctx, "project", "正文")
	if err != nil {
		test.Fatal(err)
	}
	previews, err := fixture.service.GetMediaPreviews(
		fixture.ctx,
		[]string{imported.ID, text.ID, imported.ID, "", "missing"},
	)
	if err != nil {
		test.Fatal(err)
	}
	if len(previews) != 1 {
		test.Fatalf("previews = %#v", previews)
	}
	preview, ok := previews[imported.ID]
	if !ok || preview.Name != "preview.png" || preview.Width != 9 || preview.Height != 4 || preview.MediaURL == "" {
		test.Fatalf("preview = %#v", preview)
	}
}

func TestFPSMigrationPreservesLegacyMedia(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "legacy.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	legacy := []platform.Migration{}
	for _, migration := range asset.Migrations() {
		if migration.Version < 10 {
			legacy = append(legacy, migration)
		}
	}
	if err := store.Migrate(ctx, legacy...); err != nil {
		test.Fatal(err)
	}
	_, err = store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO assets(
			id,project_id,kind,text_body,name,mime_type,relative_path,size_bytes,width,height,duration_ms
		) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		Args: []any{"legacy", "project", "video", "", "legacy.mp4", "video/mp4", "legacy.mp4", 10, 160, 90, 1000},
	}})
	if err != nil {
		test.Fatal(err)
	}
	if err := store.Migrate(ctx, asset.Migrations()...); err != nil {
		test.Fatal(err)
	}
	media, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	defer media.Close()
	service := asset.New(store, platform.NewChanges(), media)
	record, err := service.GetAsset(ctx, "legacy")
	if err != nil {
		test.Fatal(err)
	}
	if record.FPS != 0 {
		test.Fatalf("legacy fps = %v, want unknown", record.FPS)
	}
	preview := service.Preview(record)
	if preview == nil || preview.FPS != 0 {
		test.Fatalf("legacy preview = %#v", preview)
	}
}

func TestCleanupIncompleteArchivesRemovesOrphanedFiles(test *testing.T) {
	fixture := openMediaFixture(test)
	kept, err := uploadImage(fixture.service,
		fixture.ctx,
		"project",
		"kept.png",
		"image/png",
		imageBytes(test, 3, 2, "png"),
	)
	if err != nil {
		test.Fatal(err)
	}
	keptPath := filepath.Join(fixture.media.Root(), filepath.FromSlash(kept.RelativePath))
	nested := filepath.Join(fixture.media.Root(), "nested")
	if err := os.MkdirAll(nested, 0o700); err != nil {
		test.Fatal(err)
	}
	orphans := []string{
		filepath.Join(fixture.media.Root(), "orphaned.png"),
		filepath.Join(fixture.media.Root(), "first.tmp"),
		filepath.Join(nested, "orphaned.jpg"),
		filepath.Join(nested, "second.tmp"),
	}
	for _, path := range orphans {
		if err := os.WriteFile(path, []byte("partial"), 0o600); err != nil {
			test.Fatal(err)
		}
	}
	if err := fixture.service.CleanupIncompleteArchives(fixture.ctx); err != nil {
		test.Fatal(err)
	}
	for _, path := range orphans {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			test.Fatalf("orphaned file still exists: %s", path)
		}
	}
	if _, err := os.Stat(keptPath); err != nil {
		test.Fatalf("cleanup removed a registered file: %v", err)
	}
}

func TestDeleteAndExportImageAsset(test *testing.T) {
	fixture := openMediaFixture(test)
	pngData := imageBytes(test, 8, 2, "png")
	imported, err := uploadImage(fixture.service, fixture.ctx, "project", "export.png", "image/png", pngData)
	if err != nil {
		test.Fatal(err)
	}
	target := filepath.Join(test.TempDir(), "导出.png")
	if err := os.WriteFile(target, []byte("旧目标内容"), 0o600); err != nil {
		test.Fatal(err)
	}
	if err := fixture.service.ExportAssetToFile(fixture.ctx, imported.ID, target); err != nil {
		test.Fatal(err)
	}
	exported, err := os.ReadFile(target)
	if err != nil {
		test.Fatal(err)
	}
	if !bytes.Equal(exported, pngData) {
		test.Fatal("exported bytes differ from the managed image")
	}

	managed := filepath.Join(fixture.media.Root(), filepath.FromSlash(imported.RelativePath))
	if err := fixture.service.DeleteAsset(fixture.ctx, imported.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := os.Stat(managed); !os.IsNotExist(err) {
		test.Fatalf("managed file remains after deletion: %v", err)
	}
	if _, err := fixture.service.GetAsset(fixture.ctx, imported.ID); err == nil {
		test.Fatal("deleted asset can still be read")
	}
}

func uploadImage(service *asset.Service, ctx context.Context, projectID, fileName, mimeType string, data []byte) (asset.Asset, error) {
	target := "/upload?" + url.Values{"project_id": {projectID}, "name": {fileName}}.Encode()
	request := httptest.NewRequest(http.MethodPost, target, bytes.NewReader(data)).WithContext(ctx)
	request.Header.Set("Content-Type", mimeType)
	response := httptest.NewRecorder()
	asset.MediaUploadHandler(service).ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		return asset.Asset{}, fmt.Errorf("upload: %s", response.Body.String())
	}
	var record asset.Asset
	err := json.NewDecoder(response.Body).Decode(&record)
	return record, err
}

func TestLoopbackImageUploadAuthorizationAndCORS(test *testing.T) {
	fixture := openMediaFixture(test)
	fixture.media.SetUploadHandler(asset.MediaUploadHandler(fixture.service))
	target := fixture.service.ImageUploadURL("http://localhost:5173") + "&project_id=project&name=uploaded.png"
	data := imageBytes(test, 7, 3, "png")
	for _, scenario := range []struct {
		name, origin, method string
		invalidToken         bool
		status               int
	}{
		{"upload", "http://localhost:5173", http.MethodPost, false, http.StatusOK},
		{"preflight", "http://localhost:5173", http.MethodOptions, false, http.StatusNoContent},
		{"origin", "https://example.com", http.MethodPost, false, http.StatusForbidden},
		{"token", "http://localhost:5173", http.MethodPost, true, http.StatusUnauthorized},
	} {
		test.Run(scenario.name, func(test *testing.T) {
			endpoint := target
			if scenario.invalidToken {
				endpoint = strings.Replace(endpoint, "token=", "token=invalid", 1)
			}
			request, err := http.NewRequest(scenario.method, endpoint, bytes.NewReader(data))
			if err != nil {
				test.Fatal(err)
			}
			request.Header.Set("Origin", scenario.origin)
			request.Header.Set("Content-Type", "image/png")
			response, err := http.DefaultClient.Do(request)
			if err != nil {
				test.Fatal(err)
			}
			defer response.Body.Close()
			if response.StatusCode != scenario.status {
				test.Fatalf("status %d, want %d", response.StatusCode, scenario.status)
			}
			if scenario.status == http.StatusOK || scenario.status == http.StatusNoContent {
				if response.Header.Get("Access-Control-Allow-Origin") != scenario.origin {
					test.Fatal("missing frontend CORS origin")
				}
			}
			if scenario.status == http.StatusOK {
				var record asset.Asset
				if err := json.NewDecoder(response.Body).Decode(&record); err != nil {
					test.Fatal(err)
				}
				if record.Width != 7 || record.Height != 3 {
					test.Fatalf("unexpected dimensions: %+v", record)
				}
				if !bytes.Equal(fetchBody(test, record.MediaURL), data) {
					test.Fatal("uploaded bytes differ")
				}
			}
		})
	}
}
