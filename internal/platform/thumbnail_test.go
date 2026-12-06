package platform_test

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
)

func writeTestImage(test *testing.T, path string, width, height int, transparent bool) {
	test.Helper()
	canvas := image.NewNRGBA(image.Rect(0, 0, width, height))
	alpha := uint8(255)
	if transparent {
		alpha = 128
	}
	for y := range height {
		for x := range width {
			canvas.Set(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: 90, A: alpha})
		}
	}
	var encoded bytes.Buffer
	var err error
	if filepath.Ext(path) == ".png" {
		err = png.Encode(&encoded, canvas)
	} else {
		err = jpeg.Encode(&encoded, canvas, nil)
	}
	if err != nil {
		test.Fatal(err)
	}
	if err := os.WriteFile(path, encoded.Bytes(), 0o600); err != nil {
		test.Fatal(err)
	}
}

func fetch(test *testing.T, target string) (*http.Response, []byte) {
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
	return response, body
}

func TestMediaServerServesImmutableCacheableFiles(test *testing.T) {
	root := test.TempDir()
	if err := os.WriteFile(filepath.Join(root, "sample.png"), []byte("managed"), 0o600); err != nil {
		test.Fatal(err)
	}
	server, err := platform.NewMediaServer(root)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = server.Close() })

	response, _ := fetch(test, server.URL("sample.png"))
	if cache := response.Header.Get("Cache-Control"); cache != "private, max-age=31536000, immutable" {
		test.Fatalf("Cache-Control = %q", cache)
	}
	etag := response.Header.Get("ETag")
	if etag == "" {
		test.Fatal("response has no ETag")
	}
	request, err := http.NewRequest(http.MethodGet, server.URL("sample.png"), nil)
	if err != nil {
		test.Fatal(err)
	}
	request.Header.Set("If-None-Match", etag)
	conditional, err := http.DefaultClient.Do(request)
	if err != nil {
		test.Fatal(err)
	}
	conditional.Body.Close()
	if conditional.StatusCode != http.StatusNotModified {
		test.Fatalf("conditional GET = %d, want 304", conditional.StatusCode)
	}
}

func TestMediaServerThumbnailDownscalesAndCaches(test *testing.T) {
	root := test.TempDir()
	writeTestImage(test, filepath.Join(root, "large.jpg"), 1600, 800, false)
	writeTestImage(test, filepath.Join(root, "alpha.png"), 1024, 1024, true)
	server, err := platform.NewMediaServer(root)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = server.Close() })

	thumbnailURL := server.ThumbnailURL("large.jpg", "image/jpeg", 1600, 800)
	if thumbnailURL == "" {
		test.Fatal("large JPEG has no thumbnail URL")
	}
	var group sync.WaitGroup
	for range 8 {
		group.Add(1)
		go func() {
			defer group.Done()
			response, body := fetch(test, thumbnailURL)
			decoded, _, err := image.Decode(bytes.NewReader(body))
			if err != nil || response.StatusCode != http.StatusOK {
				test.Errorf("thumbnail GET = %d, decode error %v", response.StatusCode, err)
				return
			}
			if bounds := decoded.Bounds(); bounds.Dx() != 512 || bounds.Dy() != 256 {
				test.Errorf("thumbnail size = %dx%d, want 512x256", bounds.Dx(), bounds.Dy())
			}
			if cache := response.Header.Get("Cache-Control"); cache != "private, max-age=31536000, immutable" {
				test.Errorf("thumbnail Cache-Control = %q", cache)
			}
		}()
	}
	group.Wait()
	if _, err := os.Stat(filepath.Join(root, "large.jpg.thumb.jpg")); err != nil {
		test.Fatalf("thumbnail cache file: %v", err)
	}

	_, body := fetch(test, server.ThumbnailURL("alpha.png", "image/png", 1024, 1024))
	decoded, format, err := image.Decode(bytes.NewReader(body))
	if err != nil || format != "png" {
		test.Fatalf("transparent thumbnail format = %q, error %v", format, err)
	}
	if bounds := decoded.Bounds(); bounds.Dx() != 512 || bounds.Dy() != 512 {
		test.Fatalf("transparent thumbnail size = %dx%d", bounds.Dx(), bounds.Dy())
	}
	if _, err := os.Stat(filepath.Join(root, "alpha.png.thumb.png")); err != nil {
		test.Fatalf("transparent thumbnail cache file: %v", err)
	}
}

func TestMediaServerThumbnailURLSkipsSmallAndUnsupportedImages(test *testing.T) {
	server, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = server.Close() })
	for _, candidate := range []struct {
		name, mime    string
		width, height int
	}{
		{"small.png", "image/png", 512, 300},
		{"animated.gif", "image/gif", 2000, 2000},
		{"clip.mp4", "video/mp4", 1920, 1080},
	} {
		if url := server.ThumbnailURL(candidate.name, candidate.mime, candidate.width, candidate.height); url != "" {
			test.Errorf("ThumbnailURL(%s) = %q, want empty", candidate.name, url)
		}
	}
}

func TestMediaServerThumbnailFallsBackToOriginal(test *testing.T) {
	root := test.TempDir()
	if err := os.WriteFile(filepath.Join(root, "broken.png"), []byte("not an image"), 0o600); err != nil {
		test.Fatal(err)
	}
	server, err := platform.NewMediaServer(root)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = server.Close() })
	response, body := fetch(test, server.ThumbnailURL("broken.png", "image/png", 2000, 2000))
	if response.StatusCode != http.StatusOK || string(body) != "not an image" {
		test.Fatalf("fallback GET = %d %q", response.StatusCode, body)
	}
}

func TestThumbnailSourceMapsCacheNamesBackToManagedFiles(test *testing.T) {
	for _, path := range platform.ThumbnailPaths("blob.png") {
		if source, ok := platform.ThumbnailSource(path); !ok || source != "blob.png" {
			test.Errorf("ThumbnailSource(%q) = %q, %v", path, source, ok)
		}
	}
	if _, ok := platform.ThumbnailSource("blob.png"); ok {
		test.Error("ThumbnailSource accepted a managed file")
	}
}
