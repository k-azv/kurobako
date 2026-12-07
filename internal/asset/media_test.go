package asset_test

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/testkit"
)

func pngHeader(width, height int) []byte {
	var out bytes.Buffer
	out.WriteString("\x89PNG\r\n\x1a\n")
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], uint32(width))
	binary.BigEndian.PutUint32(ihdr[4:8], uint32(height))
	ihdr[8], ihdr[9] = 8, 2
	for _, c := range []struct {
		k string
		d []byte
	}{{"IHDR", ihdr}, {"IEND", nil}} {
		_ = binary.Write(&out, binary.BigEndian, uint32(len(c.d)))
		out.WriteString(c.k)
		out.Write(c.d)
		_ = binary.Write(&out, binary.BigEndian, crc32.ChecksumIEEE(append([]byte(c.k), c.d...)))
	}
	return out.Bytes()
}

func TestImportImagesAndReopen(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	pngData := testkit.PNG(7, 3)
	src := filepath.Join(t.TempDir(), "源 图片.png")
	if err := os.WriteFile(src, pngData, 0o600); err != nil {
		t.Fatal(err)
	}
	imported, err := f.service.ImportImageFile(f.ctx, "project", src)
	if err != nil || imported.Kind != "image" || imported.Name != "源 图片.png" ||
		imported.MIMEType != "image/png" || imported.Width != 7 || imported.Height != 3 ||
		imported.SizeBytes != int64(len(pngData)) || !strings.HasSuffix(imported.RelativePath, ".png") {
		t.Fatalf("imported = %#v, err=%v", imported, err)
	}
	if disk, err := os.ReadFile(filepath.Join(f.media.Root(), filepath.FromSlash(imported.RelativePath))); err != nil || !bytes.Equal(disk, pngData) {
		t.Fatalf("managed mismatch: err=%v", err)
	}
	if !bytes.Equal(fetchBody(t, imported.MediaURL), pngData) {
		t.Fatal("preview URL bytes mismatch")
	}

	for _, tc := range []struct {
		name, mime, ext string
		w, h            int
		bytes           []byte
	}{
		{"clipboard", "image/jpeg", ".jpg", 5, 4, encodedImageBytes(t, 5, 4, "jpeg")},
		{"animated.gif", "image/gif", ".gif", 2, 6, encodedImageBytes(t, 2, 6, "gif")},
	} {
		rec, err := uploadImage(f.service, f.ctx, "project", tc.name, tc.mime, tc.bytes)
		if err != nil || rec.MIMEType != tc.mime || rec.Width != tc.w || rec.Height != tc.h || !strings.HasSuffix(rec.RelativePath, tc.ext) {
			t.Fatalf("%s upload = %#v, err=%v", tc.name, rec, err)
		}
		if !bytes.Equal(fetchBody(t, rec.MediaURL), tc.bytes) {
			t.Fatalf("%s preview bytes mismatch", tc.name)
		}
	}

	oldURL := imported.MediaURL
	f.reopen(t)
	reopened, err := f.service.GetAsset(f.ctx, imported.ID)
	if err != nil || reopened.MediaURL == "" || reopened.MediaURL == oldURL || reopened.Width != 7 || reopened.Name != "源 图片.png" {
		t.Fatalf("reopened = %#v, err=%v", reopened, err)
	}
	if !bytes.Equal(fetchBody(t, reopened.MediaURL), pngData) {
		t.Fatal("reopened preview bytes mismatch")
	}
}

func TestImportImageValidationAndRollback(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	pngData := testkit.PNG(4, 6)
	for _, tc := range []struct {
		name, mime string
		data       []byte
	}{
		{"broken.png", "image/png", []byte("not an image")},
		{"wrong.jpg", "image/jpeg", pngData},
		{"truncated.png", "image/png", pngData[:len(pngData)/2]},
		{"oversized-side.png", "image/png", pngHeader(16385, 1)},
		{"oversized-pixels.png", "image/png", pngHeader(12000, 12000)},
	} {
		if _, err := uploadImage(f.service, f.ctx, "project", tc.name, tc.mime, tc.data); err == nil {
			t.Fatalf("%s was unexpectedly accepted", tc.name)
		}
	}

	src := testkit.WritePNG(t, "", "image.png", 4, 6)
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "CREATE TRIGGER reject_image BEFORE INSERT ON project_assets WHEN NEW.kind='image' BEGIN SELECT RAISE(ABORT,'rejected'); END",
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.ImportImageFile(f.ctx, "project", src); err == nil {
		t.Fatal("import succeeded despite DB failure")
	}
	if entries, _ := os.ReadDir(f.media.Root()); len(entries) != 0 {
		t.Fatalf("orphan files left: %d", len(entries))
	}
	if list, err := f.service.ListProjectAssets(f.ctx, "project"); err != nil || len(list) != 0 {
		t.Fatalf("assets left: %#v, %v", list, err)
	}
}

func TestImageFailuresClassifyAsInvalidWithoutProbingTools(t *testing.T) {
	// serial: mutates PATH; keep serial
	f := openMediaFixture(t)
	t.Setenv("PATH", t.TempDir())
	valid := testkit.PNG(12, 12)
	for _, tc := range []struct {
		name string
		data []byte
	}{
		{"header", []byte("\x89PNG\r\n\x1a\nbroken")},
		{"pixels", valid[:len(valid)-12]},
	} {
		path := filepath.Join(t.TempDir(), tc.name+".png")
		if err := os.WriteFile(path, tc.data, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := f.service.ImportImageFile(f.ctx, "project", path); !errors.Is(err, asset.ErrInvalidMedia) {
			t.Fatalf("%s err = %v, want ErrInvalidMedia", tc.name, err)
		}
	}
}

func TestPreviewsCleanupExportDeleteAndCORSUpload(t *testing.T) {
	t.Parallel()
	t.Run("previews_export_and_delete", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		pngData := testkit.PNG(9, 4)
		imported, err := uploadImage(f.service, f.ctx, "project", "preview.png", "image/png", pngData)
		if err != nil {
			t.Fatal(err)
		}
		text, _ := f.service.CreateText(f.ctx, "project", "正文")
		previews, err := f.service.GetMediaPreviews(f.ctx, []string{imported.ID, text.ID, imported.ID, "", "missing"})
		if err != nil || len(previews) != 1 || previews[imported.ID].Width != 9 || previews[imported.ID].MediaURL == "" {
			t.Fatalf("previews = %#v, err=%v", previews, err)
		}

		// Cleanup removes orphan files/temps while keeping registered files.
		nested := filepath.Join(f.media.Root(), "nested")
		_ = os.MkdirAll(nested, 0o700)
		orphans := []string{
			filepath.Join(f.media.Root(), "orphaned.png"), filepath.Join(f.media.Root(), "first.tmp"),
			filepath.Join(nested, "orphaned.jpg"), filepath.Join(nested, "second.tmp"),
		}
		for _, p := range orphans {
			_ = os.WriteFile(p, []byte("partial"), 0o600)
		}
		if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
			t.Fatal(err)
		}
		for _, p := range orphans {
			if _, err := os.Stat(p); !os.IsNotExist(err) {
				t.Fatalf("orphan %s survived cleanup", p)
			}
		}

		target := filepath.Join(t.TempDir(), "导出.png")
		_ = os.WriteFile(target, []byte("old"), 0o600)
		if err := f.service.ExportAssetToFile(f.ctx, imported.ID, target); err != nil {
			t.Fatal(err)
		}
		if exported, err := os.ReadFile(target); err != nil || !bytes.Equal(exported, pngData) {
			t.Fatalf("exported mismatch: err=%v", err)
		}
		managed := filepath.Join(f.media.Root(), filepath.FromSlash(imported.RelativePath))
		if err := f.service.DeleteAsset(f.ctx, imported.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(managed); !os.IsNotExist(err) {
			t.Fatalf("managed file remains: %v", err)
		}
		if _, err := f.service.GetAsset(f.ctx, imported.ID); err == nil {
			t.Fatal("deleted asset still readable")
		}
	})

	t.Run("loopback_upload_auth_and_cors", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		f.media.SetUploadHandler(asset.MediaUploadHandler(f.service))
		target := f.service.ImageUploadURL("http://localhost:5173") + "&project_id=project&name=uploaded.png"
		data := testkit.PNG(7, 3)

		for _, tc := range []struct {
			name, origin, method string
			badToken             bool
			status               int
		}{
			{"upload", "http://localhost:5173", http.MethodPost, false, http.StatusOK},
			{"preflight", "http://localhost:5173", http.MethodOptions, false, http.StatusNoContent},
			{"origin", "https://example.com", http.MethodPost, false, http.StatusForbidden},
			{"token", "http://localhost:5173", http.MethodPost, true, http.StatusUnauthorized},
		} {
			endpoint := target
			if tc.badToken {
				endpoint = strings.Replace(endpoint, "token=", "token=invalid", 1)
			}
			req, _ := http.NewRequest(tc.method, endpoint, bytes.NewReader(data))
			req.Header.Set("Origin", tc.origin)
			req.Header.Set("Content-Type", "image/png")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode != tc.status {
				t.Fatalf("%s status = %d, want %d", tc.name, resp.StatusCode, tc.status)
			}
			if (tc.status == http.StatusOK || tc.status == http.StatusNoContent) && resp.Header.Get("Access-Control-Allow-Origin") != tc.origin {
				t.Fatalf("%s missing CORS origin", tc.name)
			}
			if tc.status == http.StatusOK {
				var rec asset.Asset
				if err := json.Unmarshal(body, &rec); err != nil || rec.Width != 7 || rec.Height != 3 || !bytes.Equal(fetchBody(t, rec.MediaURL), data) {
					t.Fatalf("uploaded = %#v, err=%v", rec, err)
				}
			}
		}
	})
}
