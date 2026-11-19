package platform_test

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

func TestIsLoopbackURL(test *testing.T) {
	allowed := []string{
		"http://localhost",
		"http://LOCALHOST:8080/path",
		"https://127.0.0.1:4317",
		"http://127.10.20.30",
		"http://[::1]/media",
	}
	for _, target := range allowed {
		if !platform.IsLoopbackURL(target) {
			test.Errorf("%q should be loopback", target)
		}
	}
	blocked := []string{
		"",
		"localhost:8080",
		"ftp://localhost",
		"http://example.com",
		"https://1.1.1.1",
		"http://10.0.0.1",
		"http://localhost.evil.test",
		"http://[::2]",
	}
	for _, target := range blocked {
		if platform.IsLoopbackURL(target) {
			test.Errorf("%q should not be loopback", target)
		}
	}
}

func TestLoopbackClientAllowsLoopbackServer(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(writer, "ok")
	}))
	defer server.Close()

	client := platform.NewLoopbackHTTPClient(2 * time.Second)
	response, err := client.Get(server.URL)
	if err != nil {
		test.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || response.StatusCode != http.StatusOK || string(body) != "ok" {
		test.Fatalf("response = %d %q, err = %v", response.StatusCode, body, err)
	}
}

func TestLoopbackClientRejectsNonLoopbackTargets(test *testing.T) {
	client := platform.NewLoopbackHTTPClient(2 * time.Second)
	for _, target := range []string{"https://example.com", "http://1.1.1.1"} {
		response, err := client.Get(target)
		if response != nil {
			response.Body.Close()
		}
		if !errors.Is(err, platform.ErrLoopbackOnly) {
			test.Errorf("%s error = %v, want ErrLoopbackOnly", target, err)
		}
	}
}

func TestLoopbackClientRejectsNonLoopbackRedirect(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		http.Redirect(writer, request, "https://example.com/", http.StatusFound)
	}))
	defer server.Close()

	client := platform.NewLoopbackHTTPClient(2 * time.Second)
	response, err := client.Get(server.URL)
	if response != nil {
		response.Body.Close()
	}
	if !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("redirect error = %v, want ErrLoopbackOnly", err)
	}
}

func TestHTTPClientsStripSensitiveHeadersOnCrossHostRedirect(test *testing.T) {
	test.Setenv("KUROBAKO_LOOPBACK_ONLY", "")
	platform.SetLoopbackGuard(false)
	test.Cleanup(func() { platform.SetLoopbackGuard(false) })
	clients := []struct {
		name   string
		client func() *http.Client
	}{
		{"unguarded", func() *http.Client { return platform.NewHTTPClient(2 * time.Second) }},
		{"loopback", func() *http.Client { return platform.NewLoopbackHTTPClient(2 * time.Second) }},
	}
	for _, current := range clients {
		test.Run(current.name, func(subtest *testing.T) {
			assertCrossHostRedirectStripsSensitiveHeaders(subtest, current.client())
		})
	}
}

func assertCrossHostRedirectStripsSensitiveHeaders(test *testing.T, client *http.Client) {
	test.Helper()
	var mu sync.Mutex
	reached := false
	received := http.Header{}
	destination := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		mu.Lock()
		reached = true
		received = request.Header.Clone()
		mu.Unlock()
		writer.WriteHeader(http.StatusNoContent)
	}))
	defer destination.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		http.Redirect(writer, request, destination.URL+request.URL.RequestURI(), http.StatusFound)
	}))
	defer redirect.Close()

	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, redirect.URL, nil)
	if err != nil {
		test.Fatal(err)
	}
	for name, value := range map[string]string{
		"Authorization":  "Bearer redirect-secret",
		"X-Api-Key":      "redirect-api-key",
		"X-Goog-Api-Key": "redirect-google-key",
		"Cookie":         "session=redirect-cookie",
	} {
		request.Header.Set(name, value)
	}
	response, err := client.Do(request)
	if err != nil {
		test.Fatal(err)
	}
	response.Body.Close()

	mu.Lock()
	wasReached := reached
	headers := received.Clone()
	mu.Unlock()
	if !wasReached {
		test.Fatal("redirect destination was not reached")
	}
	for _, name := range []string{"Authorization", "X-Api-Key", "X-Goog-Api-Key", "Cookie"} {
		if value := headers.Get(name); value != "" {
			test.Errorf("cross-host redirect forwarded %s = %q", name, value)
		}
	}
}

func TestHTTPClientsStripSensitiveHeadersWhenRedirectReturnsToOrigin(test *testing.T) {
	test.Setenv("KUROBAKO_LOOPBACK_ONLY", "")
	platform.SetLoopbackGuard(false)
	test.Cleanup(func() { platform.SetLoopbackGuard(false) })
	clients := []struct {
		name   string
		client func() *http.Client
	}{
		{"unguarded", func() *http.Client { return platform.NewHTTPClient(2 * time.Second) }},
		{"loopback", func() *http.Client { return platform.NewLoopbackHTTPClient(2 * time.Second) }},
	}
	for _, current := range clients {
		test.Run(current.name, func(subtest *testing.T) {
			assertReturningRedirectStripsSensitiveHeaders(subtest, current.client())
		})
	}
}

func assertReturningRedirectStripsSensitiveHeaders(test *testing.T, client *http.Client) {
	test.Helper()
	var mu sync.Mutex
	reached := false
	received := http.Header{}
	var origin *httptest.Server
	foreign := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		http.Redirect(writer, request, origin.URL+"/final", http.StatusFound)
	}))
	defer foreign.Close()
	origin = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/start":
			http.Redirect(writer, request, foreign.URL+"/hop", http.StatusFound)
		case "/final":
			mu.Lock()
			reached = true
			received = request.Header.Clone()
			mu.Unlock()
			writer.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer origin.Close()

	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, origin.URL+"/start", nil)
	if err != nil {
		test.Fatal(err)
	}
	for name, value := range map[string]string{
		"Authorization":  "Bearer redirect-secret",
		"X-Api-Key":      "redirect-api-key",
		"X-Goog-Api-Key": "redirect-google-key",
	} {
		request.Header.Set(name, value)
	}
	response, err := client.Do(request)
	if err != nil {
		test.Fatal(err)
	}
	response.Body.Close()

	mu.Lock()
	wasReached := reached
	headers := received.Clone()
	mu.Unlock()
	if !wasReached {
		test.Fatal("redirect origin was not revisited")
	}
	for _, name := range []string{"Authorization", "X-Api-Key", "X-Goog-Api-Key"} {
		if value := headers.Get(name); value != "" {
			test.Errorf("returning redirect forwarded %s = %q", name, value)
		}
	}
}

type recordingTransport struct {
	calls int
}

func (transport *recordingTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	transport.calls++
	return &http.Response{
		StatusCode: http.StatusNoContent,
		Body:       http.NoBody,
		Request:    request,
	}, nil
}

func TestWrappedLoopbackTransportChecksBeforeBase(test *testing.T) {
	base := &recordingTransport{}
	transport := platform.WrapLoopbackTransport(base)
	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://localhost:8080/", nil)
	if err != nil {
		test.Fatal(err)
	}
	response, err := transport.RoundTrip(request)
	if err != nil || response.StatusCode != http.StatusNoContent || base.calls != 1 {
		test.Fatalf("loopback round trip = %#v, err = %v, calls = %d", response, err, base.calls)
	}
	request, err = http.NewRequestWithContext(context.Background(), http.MethodGet, "https://example.com/", nil)
	if err != nil {
		test.Fatal(err)
	}
	response, err = transport.RoundTrip(request)
	if response != nil || !errors.Is(err, platform.ErrLoopbackOnly) || base.calls != 1 {
		test.Fatalf("blocked round trip = %#v, err = %v, calls = %d", response, err, base.calls)
	}
}

func TestWrappedTransportReplacesEnvironmentProxy(test *testing.T) {
	var proxyHits atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		writer.WriteHeader(http.StatusNoContent)
	}))
	defer proxy.Close()
	proxyURL, err := url.Parse(proxy.URL)
	if err != nil {
		test.Fatal(err)
	}
	base := &http.Transport{
		Proxy: func(*http.Request) (*url.URL, error) {
			return proxyURL, nil
		},
	}
	transport := platform.WrapLoopbackTransport(base)
	client := &http.Client{Transport: transport, Timeout: 2 * time.Second}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(writer, "direct")
	}))
	defer server.Close()

	response, err := client.Get(server.URL)
	if err != nil {
		test.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || string(body) != "direct" || proxyHits.Load() != 0 {
		test.Fatalf("response = %q, err = %v, proxy hits = %d", body, err, proxyHits.Load())
	}
}

func TestWrappedTransportReplacesCustomDialer(test *testing.T) {
	var dialCalls atomic.Int32
	base := &http.Transport{
		Proxy: nil,
		DialContext: func(context.Context, string, string) (net.Conn, error) {
			dialCalls.Add(1)
			return nil, errors.New("custom dialer used")
		},
	}
	transport := platform.WrapLoopbackTransport(base)
	client := &http.Client{Transport: transport, Timeout: 2 * time.Second}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()

	response, err := client.Get(server.URL)
	if err != nil {
		test.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNoContent || dialCalls.Load() != 0 {
		test.Fatalf("response = %d, custom dial calls = %d", response.StatusCode, dialCalls.Load())
	}
}

func TestLoopbackGuardSwitchAndEnvironment(test *testing.T) {
	test.Setenv("KUROBAKO_LOOPBACK_ONLY", "")
	platform.SetLoopbackGuard(false)
	test.Cleanup(func() { platform.SetLoopbackGuard(false) })
	if platform.LoopbackGuardEnabled() {
		test.Fatal("guard enabled without switch or environment")
	}
	test.Setenv("KUROBAKO_LOOPBACK_ONLY", "1")
	if !platform.LoopbackGuardEnabled() {
		test.Fatal("guard did not honor KUROBAKO_LOOPBACK_ONLY")
	}
	platform.SetLoopbackGuard(false)
	test.Setenv("KUROBAKO_LOOPBACK_ONLY", "")
	platform.SetLoopbackGuard(true)
	if !platform.LoopbackGuardEnabled() {
		test.Fatal("guard did not honor SetLoopbackGuard")
	}
}

func TestNewHTTPClientHonorsGuard(test *testing.T) {
	platform.SetLoopbackGuard(true)
	test.Cleanup(func() { platform.SetLoopbackGuard(false) })
	client := platform.NewHTTPClient(2 * time.Second)
	response, err := client.Get("https://example.com")
	if response != nil {
		response.Body.Close()
	}
	if !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("guarded client error = %v, want ErrLoopbackOnly", err)
	}
}

func TestInstallLoopbackGuardProtectsDefaultClient(test *testing.T) {
	originalTransport := http.DefaultTransport
	originalRedirect := http.DefaultClient.CheckRedirect
	test.Cleanup(func() {
		http.DefaultTransport = originalTransport
		http.DefaultClient.CheckRedirect = originalRedirect
		platform.SetLoopbackGuard(false)
	})
	var proxyHits atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		writer.WriteHeader(http.StatusNoContent)
	}))
	defer proxy.Close()
	test.Setenv("HTTP_PROXY", proxy.URL)
	test.Setenv("HTTPS_PROXY", proxy.URL)
	test.Setenv("ALL_PROXY", proxy.URL)
	test.Setenv("NO_PROXY", "")
	platform.InstallLoopbackGuard()
	if !platform.LoopbackGuardEnabled() {
		test.Fatal("install did not enable the guard")
	}
	if http.DefaultClient.CheckRedirect == nil {
		test.Fatal("install did not configure the default client redirect guard")
	}

	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(writer, "loopback")
	}))
	defer server.Close()
	response, err := http.DefaultClient.Get(server.URL)
	if err != nil {
		test.Fatal(err)
	}
	body, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil || response.StatusCode != http.StatusOK || string(body) != "loopback" || proxyHits.Load() != 0 {
		test.Fatalf("loopback response = %d %q, err = %v, proxy hits = %d", response.StatusCode, body, err, proxyHits.Load())
	}

	response, err = http.DefaultClient.Get("https://example.com")
	if response != nil {
		response.Body.Close()
	}
	if !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("external default client error = %v, want ErrLoopbackOnly", err)
	}
	if proxyHits.Load() != 0 {
		test.Fatalf("external request reached the environment proxy %d times", proxyHits.Load())
	}

	redirect := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		http.Redirect(writer, request, "https://example.com/", http.StatusFound)
	}))
	defer redirect.Close()
	response, err = http.DefaultClient.Get(redirect.URL)
	if response != nil {
		response.Body.Close()
	}
	if !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("default client redirect error = %v, want ErrLoopbackOnly", err)
	}

	assertCrossHostRedirectStripsSensitiveHeaders(test, http.DefaultClient)
}
