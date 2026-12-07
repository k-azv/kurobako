package platform_test

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func fetchMedia(t *testing.T, target string) (*http.Response, []byte) {
	t.Helper()
	resp, err := http.Get(target)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, body
}

func writeNRGBA(t *testing.T, path string, w, h int, transparent bool) {
	t.Helper()
	canvas := image.NewNRGBA(image.Rect(0, 0, w, h))
	alpha := uint8(255)
	if transparent {
		alpha = 128
	}
	for y := range h {
		for x := range w {
			canvas.Set(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: 90, A: alpha})
		}
	}
	var buf bytes.Buffer
	var err error
	if filepath.Ext(path) == ".png" {
		err = png.Encode(&buf, canvas)
	} else {
		err = jpeg.Encode(&buf, canvas, nil)
	}
	if err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(path, buf.Bytes(), 0o600)
}

func TestMediaServerFilesRangesCachingAndCORS(t *testing.T) {
	t.Parallel()
	srv := testkit.NewMediaServer(t)
	pngContent := testkit.PNG(4, 4)
	_ = os.WriteFile(filepath.Join(srv.Root(), "sample.png"), pngContent, 0o600)
	wavContent := bytes.Repeat([]byte("0123456789abcdef"), 16)
	_ = os.WriteFile(filepath.Join(srv.Root(), "stream.wav"), wavContent, 0o600)
	_ = os.WriteFile(filepath.Join(filepath.Dir(srv.Root()), "secret.txt"), []byte("secret"), 0o600)

	resp, body := fetchMedia(t, srv.URL("sample.png"))
	etag := resp.Header.Get("ETag")
	if resp.StatusCode != 200 || !bytes.Equal(body, pngContent) || !strings.HasPrefix(resp.Header.Get("Content-Type"), "image/png") ||
		resp.Header.Get("Cache-Control") != "private, max-age=31536000, immutable" || etag == "" {
		t.Fatalf("GET = %d ct=%q cache=%q etag=%q", resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Cache-Control"), etag)
	}
	if head, err := http.Head(srv.URL("sample.png")); err != nil || head.StatusCode != 200 || head.ContentLength != int64(len(pngContent)) {
		t.Fatalf("HEAD = %#v, err=%v", head, err)
	} else {
		head.Body.Close()
	}
	condReq, _ := http.NewRequest(http.MethodGet, srv.URL("sample.png"), nil)
	condReq.Header.Set("If-None-Match", etag)
	if cr, err := http.DefaultClient.Do(condReq); err != nil || cr.StatusCode != http.StatusNotModified {
		t.Fatalf("conditional GET = %v, err=%v", cr, err)
	} else {
		cr.Body.Close()
	}

	for _, seg := range []struct {
		header     string
		start, end int
	}{{"bytes=0-31", 0, 32}, {"bytes=16-", 16, 256}, {"bytes=-8", 248, 256}} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL("stream.wav"), nil)
		req.Header.Set("Range", seg.header)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		segBody, _ := io.ReadAll(r.Body)
		r.Body.Close()
		if r.StatusCode != 206 || r.Header.Get("Accept-Ranges") != "bytes" ||
			r.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/256", seg.start, seg.end-1) || !bytes.Equal(segBody, wavContent[seg.start:seg.end]) {
			t.Fatalf("range %s = %d %q", seg.header, r.StatusCode, r.Header.Get("Content-Range"))
		}
	}

	// Token & traversal rejection.
	valid, _ := url.Parse(srv.URL("sample.png"))
	base := valid.Scheme + "://" + valid.Host
	for _, target := range []string{base + "/media/sample.png", base + "/media/sample.png?token=wrong"} {
		if r, _ := fetchMedia(t, target); r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s = %d, want 401", target, r.StatusCode)
		}
	}
	trav := *valid
	trav.Path = "/media/../secret.txt"
	if r, _ := fetchMedia(t, trav.String()); r.StatusCode != http.StatusNotFound && r.StatusCode != http.StatusForbidden {
		t.Fatalf("traversal = %d", r.StatusCode)
	}

	// CORS for registered origin & rejection for unregistered origin.
	const origin = "mygo://kurobako"
	if err := srv.RegisterOrigin(origin); err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest(http.MethodGet, srv.URL("stream.wav"), nil)
	req.Header.Set("Origin", origin)
	req.Header.Set("Range", "bytes=0-6")
	if r, err := http.DefaultClient.Do(req); err != nil {
		t.Fatal(err)
	} else {
		r.Body.Close()
		if r.StatusCode != 206 || r.Header.Get("Access-Control-Allow-Origin") != origin ||
			!strings.Contains(r.Header.Get("Access-Control-Expose-Headers"), "Content-Range") || !strings.Contains(r.Header.Get("Vary"), "Origin") {
			t.Fatalf("CORS GET = %d %v", r.StatusCode, r.Header)
		}
	}
	pre, _ := http.NewRequest(http.MethodOptions, srv.URL("stream.wav"), nil)
	pre.Header.Set("Origin", origin)
	pre.Header.Set("Access-Control-Request-Method", http.MethodGet)
	pre.Header.Set("Access-Control-Request-Headers", "Range")
	if pr, err := http.DefaultClient.Do(pre); err != nil {
		t.Fatal(err)
	} else {
		pr.Body.Close()
		if pr.StatusCode != http.StatusNoContent || !strings.Contains(pr.Header.Get("Access-Control-Allow-Headers"), "Range") {
			t.Fatalf("OPTIONS = %d %v", pr.StatusCode, pr.Header)
		}
	}
	unreg, _ := http.NewRequest(http.MethodGet, srv.URL("stream.wav"), nil)
	unreg.Header.Set("Origin", "https://example.invalid")
	if ur, err := http.DefaultClient.Do(unreg); err != nil {
		t.Fatal(err)
	} else {
		ur.Body.Close()
		if ur.Header.Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("unregistered origin allowed: %q", ur.Header.Get("Access-Control-Allow-Origin"))
		}
	}
}

func TestMediaServerCloseAndThumbnails(t *testing.T) {
	t.Parallel()
	t.Run("close_releases_port", func(t *testing.T) {
		t.Parallel()
		srv, _ := platform.NewMediaServer(t.TempDir())
		u, _ := url.Parse(srv.URL("sample.png"))
		if err := srv.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := http.Get(srv.URL("sample.png")); err == nil {
			t.Fatal("request succeeded after close")
		}
		ln, err := net.Listen("tcp", u.Host)
		if err != nil {
			t.Fatalf("port %s not released: %v", u.Host, err)
		}
		ln.Close()

		shutdownSrv, _ := platform.NewMediaServer(t.TempDir())
		su, _ := url.Parse(shutdownSrv.URL("sample.png"))
		if err := platform.NewQuitCoordinator(testkit.OpenStore(t), platform.NewChanges(), nil, shutdownSrv).Shutdown(context.Background()); err != nil {
			t.Fatal(err)
		}
		ln, err = net.Listen("tcp", su.Host)
		if err != nil {
			t.Fatalf("quit coordinator did not release %s: %v", su.Host, err)
		}
		ln.Close()
	})

	t.Run("thumbnails", func(t *testing.T) {
		t.Parallel()
		srv := testkit.NewMediaServer(t)
		writeNRGBA(t, filepath.Join(srv.Root(), "large.jpg"), 1600, 800, false)
		writeNRGBA(t, filepath.Join(srv.Root(), "alpha.png"), 1024, 1024, true)
		_ = os.WriteFile(filepath.Join(srv.Root(), "broken.png"), []byte("not an image"), 0o600)

		jpgURL := srv.ThumbnailURL("large.jpg", "image/jpeg", 1600, 800)
		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				resp, body := fetchMedia(t, jpgURL)
				dec, _, err := image.Decode(bytes.NewReader(body))
				if err != nil || resp.StatusCode != 200 || dec.Bounds().Dx() != 512 || dec.Bounds().Dy() != 256 {
					t.Errorf("jpeg thumb = %d %v", resp.StatusCode, err)
				}
			}()
		}
		wg.Wait()
		if _, err := os.Stat(filepath.Join(srv.Root(), "large.jpg.thumb.jpg")); err != nil {
			t.Fatalf("jpeg cache missing: %v", err)
		}
		_, body := fetchMedia(t, srv.ThumbnailURL("alpha.png", "image/png", 1024, 1024))
		dec, format, err := image.Decode(bytes.NewReader(body))
		if err != nil || format != "png" || dec.Bounds().Dx() != 512 || dec.Bounds().Dy() != 512 {
			t.Fatalf("png thumb = %q %v", format, err)
		}
		for _, skip := range []struct {
			name, mime string
			w, h       int
		}{{"small.png", "image/png", 512, 300}, {"anim.gif", "image/gif", 2000, 2000}, {"clip.mp4", "video/mp4", 1920, 1080}} {
			if got := srv.ThumbnailURL(skip.name, skip.mime, skip.w, skip.h); got != "" {
				t.Errorf("ThumbnailURL(%s) = %q", skip.name, got)
			}
		}
		if resp, fb := fetchMedia(t, srv.ThumbnailURL("broken.png", "image/png", 2000, 2000)); resp.StatusCode != 200 || string(fb) != "not an image" {
			t.Fatalf("fallback = %d %q", resp.StatusCode, fb)
		}
		for _, p := range platform.ThumbnailPaths("blob.png") {
			if src, ok := platform.ThumbnailSource(p); !ok || src != "blob.png" {
				t.Errorf("ThumbnailSource(%q) = %q, %v", p, src, ok)
			}
		}
		if _, ok := platform.ThumbnailSource("blob.png"); ok {
			t.Error("ThumbnailSource accepted managed file")
		}
	})
}
