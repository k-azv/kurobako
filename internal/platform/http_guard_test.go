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

func TestIsLoopbackURL(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		target string
		want   bool
	}{
		{"http://localhost", true}, {"http://LOCALHOST:8080/path", true},
		{"https://127.0.0.1:4317", true}, {"http://127.10.20.30", true}, {"http://[::1]/media", true},
		{"", false}, {"localhost:8080", false}, {"ftp://localhost", false}, {"http://example.com", false},
		{"https://1.1.1.1", false}, {"http://10.0.0.1", false}, {"http://localhost.evil.test", false}, {"http://[::2]", false},
	} {
		if got := platform.IsLoopbackURL(tc.target); got != tc.want {
			t.Errorf("IsLoopbackURL(%q) = %v, want %v", tc.target, got, tc.want)
		}
	}
}

func TestLoopbackClientAllowsAndBlocksTargets(t *testing.T) {
	t.Parallel()
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") }))
	t.Cleanup(okSrv.Close)
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://example.com/", http.StatusFound)
	}))
	t.Cleanup(redirSrv.Close)

	client := platform.NewLoopbackHTTPClient(2 * time.Second)
	resp, err := client.Get(okSrv.URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || string(body) != "ok" {
		t.Fatalf("loopback GET = %d %q", resp.StatusCode, body)
	}
	for _, target := range []string{"https://example.com", "http://1.1.1.1", redirSrv.URL} {
		if r, err := client.Get(target); !errors.Is(err, platform.ErrLoopbackOnly) {
			if r != nil {
				r.Body.Close()
			}
			t.Errorf("Get(%s) err = %v, want ErrLoopbackOnly", target, err)
		}
	}
}

func TestHTTPClientsStripSensitiveHeadersOnRedirects(t *testing.T) {
	// serial: mutates global loopback guard and env; keep serial
	t.Setenv("KUROBAKO_LOOPBACK_ONLY", "")
	platform.SetLoopbackGuard(false)
	t.Cleanup(func() { platform.SetLoopbackGuard(false) })

	for _, c := range []struct {
		name   string
		client func() *http.Client
	}{
		{"unguarded", func() *http.Client { return platform.NewHTTPClient(2 * time.Second) }},
		{"loopback", func() *http.Client { return platform.NewLoopbackHTTPClient(2 * time.Second) }},
	} {
		t.Run(c.name+"/cross_host", func(t *testing.T) { assertRedirectStripsHeaders(t, c.client(), false) })
		t.Run(c.name+"/return_to_origin", func(t *testing.T) { assertRedirectStripsHeaders(t, c.client(), true) })
	}
}

func assertRedirectStripsHeaders(t *testing.T, client *http.Client, returnToOrigin bool) {
	t.Helper()
	var mu sync.Mutex
	reached := false
	received := http.Header{}

	var origin *httptest.Server
	dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if returnToOrigin {
			http.Redirect(w, r, origin.URL+"/final", http.StatusFound)
			return
		}
		mu.Lock()
		reached, received = true, r.Header.Clone()
		mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(dest.Close)

	origin = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/final" {
			mu.Lock()
			reached, received = true, r.Header.Clone()
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		http.Redirect(w, r, dest.URL+r.URL.RequestURI(), http.StatusFound)
	}))
	t.Cleanup(origin.Close)

	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, origin.URL+"/start", nil)
	for k, v := range map[string]string{"Authorization": "Bearer s", "X-Api-Key": "k1", "X-Goog-Api-Key": "k2", "Cookie": "c=1"} {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()

	mu.Lock()
	wasReached, headers := reached, received.Clone()
	mu.Unlock()
	if !wasReached {
		t.Fatal("redirect destination not reached")
	}
	for _, name := range []string{"Authorization", "X-Api-Key", "X-Goog-Api-Key", "Cookie"} {
		if v := headers.Get(name); v != "" {
			t.Errorf("redirect forwarded %s = %q", name, v)
		}
	}
}

type recordingTransport struct{ calls int }

func (rt *recordingTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	rt.calls++
	return &http.Response{StatusCode: http.StatusNoContent, Body: http.NoBody, Request: r}, nil
}

func TestWrappedLoopbackTransport(t *testing.T) {
	t.Parallel()
	base := &recordingTransport{}
	tr := platform.WrapLoopbackTransport(base)
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://localhost:8080/", nil)
	if resp, err := tr.RoundTrip(req); err != nil || resp.StatusCode != 204 || base.calls != 1 {
		t.Fatalf("loopback = %#v, err=%v, calls=%d", resp, err, base.calls)
	}
	req, _ = http.NewRequestWithContext(context.Background(), http.MethodGet, "https://example.com/", nil)
	if resp, err := tr.RoundTrip(req); resp != nil || !errors.Is(err, platform.ErrLoopbackOnly) || base.calls != 1 {
		t.Fatalf("blocked = %#v, err=%v, calls=%d", resp, err, base.calls)
	}

	var proxyHits, dialCalls atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(proxy.Close)
	proxyURL, _ := url.Parse(proxy.URL)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "direct") }))
	t.Cleanup(srv.Close)

	for _, b := range []*http.Transport{
		{Proxy: func(*http.Request) (*url.URL, error) { return proxyURL, nil }},
		{DialContext: func(context.Context, string, string) (net.Conn, error) {
			dialCalls.Add(1)
			return nil, errors.New("custom dialer used")
		}},
	} {
		resp, err := (&http.Client{Transport: platform.WrapLoopbackTransport(b), Timeout: 2 * time.Second}).Get(srv.URL)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if string(body) != "direct" {
			t.Fatalf("resp = %q", body)
		}
	}
	if proxyHits.Load() != 0 || dialCalls.Load() != 0 {
		t.Fatalf("proxyHits=%d dialCalls=%d", proxyHits.Load(), dialCalls.Load())
	}
}

func TestLoopbackGuardEnvAndInstall(t *testing.T) {
	// serial: mutates global env, loopback guard, and http.DefaultTransport/Client; keep serial
	origT, origR := http.DefaultTransport, http.DefaultClient.CheckRedirect
	t.Cleanup(func() {
		http.DefaultTransport, http.DefaultClient.CheckRedirect = origT, origR
		platform.SetLoopbackGuard(false)
	})

	t.Setenv("KUROBAKO_LOOPBACK_ONLY", "")
	platform.SetLoopbackGuard(false)
	if platform.LoopbackGuardEnabled() {
		t.Fatal("guard enabled without switch or env")
	}
	t.Setenv("KUROBAKO_LOOPBACK_ONLY", "1")
	if !platform.LoopbackGuardEnabled() {
		t.Fatal("guard ignored KUROBAKO_LOOPBACK_ONLY")
	}
	t.Setenv("KUROBAKO_LOOPBACK_ONLY", "")
	platform.SetLoopbackGuard(true)
	if !platform.LoopbackGuardEnabled() {
		t.Fatal("guard ignored SetLoopbackGuard")
	}
	if r, err := platform.NewHTTPClient(2 * time.Second).Get("https://example.com"); !errors.Is(err, platform.ErrLoopbackOnly) {
		if r != nil {
			r.Body.Close()
		}
		t.Fatalf("guarded client err = %v", err)
	}
	platform.SetLoopbackGuard(false)

	var proxyHits atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(proxy.Close)
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"} {
		t.Setenv(k, proxy.URL)
	}
	t.Setenv("NO_PROXY", "")
	platform.InstallLoopbackGuard()
	if !platform.LoopbackGuardEnabled() || http.DefaultClient.CheckRedirect == nil {
		t.Fatal("InstallLoopbackGuard incomplete")
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "loopback") }))
	t.Cleanup(srv.Close)
	resp, err := http.DefaultClient.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || string(body) != "loopback" || proxyHits.Load() != 0 {
		t.Fatalf("default loopback = %d %q proxy=%d", resp.StatusCode, body, proxyHits.Load())
	}

	redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://example.com/", http.StatusFound)
	}))
	t.Cleanup(redir.Close)
	for _, target := range []string{"https://example.com", redir.URL} {
		if r, err := http.DefaultClient.Get(target); !errors.Is(err, platform.ErrLoopbackOnly) {
			if r != nil {
				r.Body.Close()
			}
			t.Fatalf("default client %s err = %v", target, err)
		}
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("external reached proxy %d times", proxyHits.Load())
	}
	assertRedirectStripsHeaders(t, http.DefaultClient, false)
}
