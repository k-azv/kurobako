package platform_test

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
)

func TestMediaServerServesManagedFilesWithToken(test *testing.T) {
	root := test.TempDir()
	content := []byte("\x89PNG\r\n\x1a\nmanaged image")
	if err := os.WriteFile(filepath.Join(root, "sample.png"), content, 0o600); err != nil {
		test.Fatal(err)
	}
	server, err := platform.NewMediaServer(root)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = server.Close() })

	response, err := http.Get(server.URL("sample.png"))
	if err != nil {
		test.Fatal(err)
	}
	body, err := io.ReadAll(response.Body)
	if err != nil {
		test.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK || !bytes.Equal(body, content) {
		test.Fatalf("GET = %d %q, want 200 with managed content", response.StatusCode, body)
	}
	if contentType := response.Header.Get("Content-Type"); !strings.HasPrefix(contentType, "image/png") {
		test.Fatalf("Content-Type = %q, want image/png", contentType)
	}

	head, err := http.Head(server.URL("sample.png"))
	if err != nil {
		test.Fatal(err)
	}
	head.Body.Close()
	if head.StatusCode != http.StatusOK || head.ContentLength != int64(len(content)) {
		test.Fatalf("HEAD = %d length %d", head.StatusCode, head.ContentLength)
	}

	request, err := http.NewRequest(http.MethodGet, server.URL("sample.png"), nil)
	if err != nil {
		test.Fatal(err)
	}
	request.Header.Set("Range", "bytes=0-3")
	ranged, err := http.DefaultClient.Do(request)
	if err != nil {
		test.Fatal(err)
	}
	rangedBody, err := io.ReadAll(ranged.Body)
	if err != nil {
		test.Fatal(err)
	}
	ranged.Body.Close()
	if ranged.StatusCode != http.StatusPartialContent || !bytes.Equal(rangedBody, content[:4]) {
		test.Fatalf("range GET = %d %q", ranged.StatusCode, rangedBody)
	}
}

func TestMediaServerRejectsMissingTokenAndEscapingPaths(test *testing.T) {
	root := test.TempDir()
	if err := os.WriteFile(filepath.Join(root, "sample.png"), []byte("managed"), 0o600); err != nil {
		test.Fatal(err)
	}
	secret := filepath.Join(filepath.Dir(root), "secret.txt")
	if err := os.WriteFile(secret, []byte("secret"), 0o600); err != nil {
		test.Fatal(err)
	}

	server, err := platform.NewMediaServer(root)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = server.Close() })
	valid, err := url.Parse(server.URL("sample.png"))
	if err != nil {
		test.Fatal(err)
	}
	base := valid.Scheme + "://" + valid.Host

	for _, target := range []string{
		base + "/media/sample.png",
		base + "/media/sample.png?token=wrong",
	} {
		response, err := http.Get(target)
		if err != nil {
			test.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusUnauthorized {
			test.Fatalf("%s = %d, want 401", target, response.StatusCode)
		}
	}

	traversal := *valid
	traversal.Path = "/media/../secret.txt"
	response, err := http.Get(traversal.String())
	if err != nil {
		test.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound && response.StatusCode != http.StatusForbidden {
		test.Fatalf("traversal = %d, want 403 or 404", response.StatusCode)
	}
}

func TestMediaServerCloseReleasesPort(test *testing.T) {
	server, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	mediaURL, err := url.Parse(server.URL("sample.png"))
	if err != nil {
		test.Fatal(err)
	}
	if err := server.Close(); err != nil {
		test.Fatal(err)
	}
	if _, err := http.Get(server.URL("sample.png")); err == nil {
		test.Fatal("request succeeded after close")
	}
	listener, err := net.Listen("tcp", mediaURL.Host)
	if err != nil {
		test.Fatalf("port %s not released: %v", mediaURL.Host, err)
	}
	listener.Close()

	store, err := platform.OpenStore(context.Background(), filepath.Join(test.TempDir(), "app.db"))
	if err != nil {
		test.Fatal(err)
	}
	shutdownServer, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	shutdownURL, err := url.Parse(shutdownServer.URL("sample.png"))
	if err != nil {
		test.Fatal(err)
	}
	coordinator := platform.NewQuitCoordinator(store, platform.NewChanges(), nil, shutdownServer)
	if err := coordinator.Shutdown(context.Background()); err != nil {
		test.Fatal(err)
	}
	listener, err = net.Listen("tcp", shutdownURL.Host)
	if err != nil {
		test.Fatalf("quit coordinator did not release %s: %v", shutdownURL.Host, err)
	}
	listener.Close()
}

func TestMediaServerRangeSeek(test *testing.T) {
	root := test.TempDir()
	content := bytes.Repeat([]byte("0123456789abcdef"), 16)
	if err := os.WriteFile(filepath.Join(root, "stream.wav"), content, 0600); err != nil {
		test.Fatal(err)
	}
	server, err := platform.NewMediaServer(root)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = server.Close() })
	for _, segment := range []struct {
		header     string
		start, end int
	}{{"bytes=0-31", 0, 32}, {"bytes=16-", 16, 256}, {"bytes=-8", 248, 256}} {
		request, _ := http.NewRequest("GET", server.URL("stream.wav"), nil)
		request.Header.Set("Range", segment.header)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			test.Fatal(err)
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		if err != nil || response.StatusCode != 206 || response.Header.Get("Accept-Ranges") != "bytes" || response.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/256", segment.start, segment.end-1) || !bytes.Equal(body, content[segment.start:segment.end]) {
			test.Fatalf("range: %s %d %v", segment.header, response.StatusCode, err)
		}
	}
}

func TestMediaServerAllowsRegisteredMediaOrigin(test *testing.T) {
	root := test.TempDir()
	content := []byte("managed audio")
	if err := os.WriteFile(filepath.Join(root, "stream.wav"), content, 0o600); err != nil {
		test.Fatal(err)
	}
	server, err := platform.NewMediaServer(root)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = server.Close() })
	const origin = "mygo://kurobako"
	if err := server.RegisterOrigin(origin); err != nil {
		test.Fatal(err)
	}

	request, err := http.NewRequest(http.MethodGet, server.URL("stream.wav"), nil)
	if err != nil {
		test.Fatal(err)
	}
	request.Header.Set("Origin", origin)
	request.Header.Set("Range", "bytes=0-6")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		test.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusPartialContent {
		test.Fatalf("GET status = %d, want 206", response.StatusCode)
	}
	if got := response.Header.Get("Access-Control-Allow-Origin"); got != origin {
		test.Fatalf("Access-Control-Allow-Origin = %q, want %q", got, origin)
	}
	if got := response.Header.Get("Access-Control-Expose-Headers"); !strings.Contains(got, "Content-Range") {
		test.Fatalf("Access-Control-Expose-Headers = %q, want Content-Range", got)
	}
	if !strings.Contains(response.Header.Get("Vary"), "Origin") {
		test.Fatalf("Vary = %q, want Origin", response.Header.Get("Vary"))
	}

	preflight, err := http.NewRequest(http.MethodOptions, server.URL("stream.wav"), nil)
	if err != nil {
		test.Fatal(err)
	}
	preflight.Header.Set("Origin", origin)
	preflight.Header.Set("Access-Control-Request-Method", http.MethodGet)
	preflight.Header.Set("Access-Control-Request-Headers", "Range")
	optionsResponse, err := http.DefaultClient.Do(preflight)
	if err != nil {
		test.Fatal(err)
	}
	defer optionsResponse.Body.Close()
	if optionsResponse.StatusCode != http.StatusNoContent {
		test.Fatalf("OPTIONS status = %d, want 204", optionsResponse.StatusCode)
	}
	if got := optionsResponse.Header.Get("Access-Control-Allow-Headers"); !strings.Contains(got, "Range") {
		test.Fatalf("Access-Control-Allow-Headers = %q, want Range", got)
	}

	unregistered, err := http.NewRequest(http.MethodGet, server.URL("stream.wav"), nil)
	if err != nil {
		test.Fatal(err)
	}
	unregistered.Header.Set("Origin", "https://example.invalid")
	unregisteredResponse, err := http.DefaultClient.Do(unregistered)
	if err != nil {
		test.Fatal(err)
	}
	unregisteredResponse.Body.Close()
	if got := unregisteredResponse.Header.Get("Access-Control-Allow-Origin"); got != "" {
		test.Fatalf("unregistered origin header = %q, want empty", got)
	}
}
