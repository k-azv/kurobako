package platform_test

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

var sensitiveCredentialHeaders = []string{
	"Authorization",
	"X-Api-Key",
	"X-Goog-Api-Key",
	"Cookie",
	"Proxy-Authorization",
}

func credentialHeaders() map[string]string {
	return map[string]string{
		"Authorization":       "Bearer test-secret-token",
		"X-Api-Key":           "test-api-key",
		"X-Goog-Api-Key":      "test-google-key",
		"Cookie":              "session=test-cookie",
		"Proxy-Authorization": "Basic test-proxy",
	}
}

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

func TestCredentialScopeAllowsRules(t *testing.T) {
	t.Parallel()
	parse := func(raw string) *url.URL {
		t.Helper()
		parsed, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		return parsed
	}
	cases := []struct {
		name   string
		scope  platform.CredentialScope
		target string
		want   bool
	}{
		{"same_origin", platform.CredentialScope{BaseURL: "https://api.example.com/v1"}, "https://api.example.com/download/a.png", true},
		{"same_origin_case_fold", platform.CredentialScope{BaseURL: "https://api.example.com"}, "https://API.EXAMPLE.COM/x", true},
		{"same_origin_other_scheme", platform.CredentialScope{BaseURL: "https://api.example.com"}, "http://api.example.com/x", false},
		{"same_origin_other_port", platform.CredentialScope{BaseURL: "https://api.example.com"}, "https://api.example.com:8443/x", false},
		{"same_origin_default_https_port", platform.CredentialScope{BaseURL: "https://api.example.com/v1"}, "https://api.example.com:443/x", true},
		{"same_origin_default_http_port", platform.CredentialScope{BaseURL: "http://127.0.0.1"}, "http://127.0.0.1:80/x", true},
		{"same_origin_loopback", platform.CredentialScope{BaseURL: "http://127.0.0.1:8080/v1"}, "http://127.0.0.1:8080/x", true},
		{"same_origin_loopback_other_port", platform.CredentialScope{BaseURL: "http://127.0.0.1:8080/v1"}, "http://127.0.0.1:8081/x", false},
		{"exact_host_https", platform.CredentialScope{AllowedHosts: []string{"cdn.example.com"}}, "https://cdn.example.com/a", true},
		{"exact_host_case_fold", platform.CredentialScope{AllowedHosts: []string{"CDN.Example.COM"}}, "https://cdn.example.com/a", true},
		{"exact_host_rejects_http", platform.CredentialScope{AllowedHosts: []string{"cdn.example.com"}}, "http://cdn.example.com/a", false},
		{"exact_host_rejects_subdomain", platform.CredentialScope{AllowedHosts: []string{"cdn.example.com"}}, "https://a.cdn.example.com/a", false},
		{"exact_host_rejects_prefix_collision", platform.CredentialScope{AllowedHosts: []string{"cdn.example.com"}}, "https://evilcdn.example.com/a", false},
		{"wildcard_https_subdomain", platform.CredentialScope{AllowedHosts: []string{"*.example.com"}}, "https://a.example.com/a", true},
		{"wildcard_https_nested", platform.CredentialScope{AllowedHosts: []string{"*.example.com"}}, "https://a.b.example.com/a", true},
		{"wildcard_rejects_http", platform.CredentialScope{AllowedHosts: []string{"*.example.com"}}, "http://a.example.com/a", false},
		{"wildcard_rejects_apex", platform.CredentialScope{AllowedHosts: []string{"*.example.com"}}, "https://example.com/a", false},
		{"wildcard_rejects_boundary_collision", platform.CredentialScope{AllowedHosts: []string{"*.example.com"}}, "https://evil-example.com/a", false},
		{"wildcard_rejects_suffix_collision", platform.CredentialScope{AllowedHosts: []string{"*.example.com"}}, "https://a.example.com.evil.test/a", false},
		{"reject_star", platform.CredentialScope{AllowedHosts: []string{"*"}}, "https://example.com/a", false},
		{"reject_no_dot_suffix", platform.CredentialScope{AllowedHosts: []string{"com"}}, "https://example.com/a", false},
		{"reject_wildcard_tld", platform.CredentialScope{AllowedHosts: []string{"*.com"}}, "https://example.com/a", false},
		{"reject_leading_dot", platform.CredentialScope{AllowedHosts: []string{".example.com"}}, "https://example.com/a", false},
		{"reject_path_rule", platform.CredentialScope{AllowedHosts: []string{"example.com/path"}}, "https://example.com/a", false},
		{"reject_credentials_rule", platform.CredentialScope{AllowedHosts: []string{"user@example.com"}}, "https://example.com/a", false},
		{"reject_scheme_rule", platform.CredentialScope{AllowedHosts: []string{"https://example.com"}}, "https://example.com/a", false},
		{"reject_double_dot", platform.CredentialScope{AllowedHosts: []string{"example..com"}}, "https://example.com/a", false},
		{"reject_empty_base_and_hosts", platform.CredentialScope{}, "https://example.com/a", false},
		{"reject_invalid_base", platform.CredentialScope{BaseURL: "not a url"}, "https://example.com/a", false},
		{"reject_non_http_target", platform.CredentialScope{AllowedHosts: []string{"example.com"}}, "ftp://example.com/a", false},
		{"reject_target_without_host", platform.CredentialScope{AllowedHosts: []string{"example.com"}}, "https:///a", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := tc.scope.Allows(parse(tc.target))
			if got != tc.want {
				t.Fatalf("Allows(%q) with %+v = %v, want %v", tc.target, tc.scope, got, tc.want)
			}
		})
	}
	if (platform.CredentialScope{BaseURL: "https://api.example.com"}).Allows(nil) {
		t.Fatal("nil URL must not be allowed")
	}
}

func TestWrapCredentialScopedClientStripsThirdPartyCDNFirstHop(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	received := map[string]http.Header{}
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		received["origin"] = r.Header.Clone()
		mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(origin.Close)
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if r.URL.Path == "/direct" {
			received["cdn-direct"] = r.Header.Clone()
		} else {
			received["cdn"] = r.Header.Clone()
		}
		mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(cdn.Close)

	base := platform.NewLoopbackHTTPClient(2 * time.Second)
	baseTransport := base.Transport
	baseRedirect := base.CheckRedirect
	wrapped := platform.WrapCredentialScopedClient(base, platform.CredentialScope{BaseURL: origin.URL})
	if wrapped == base {
		t.Fatal("WrapCredentialScopedClient must return a shallow copy")
	}
	if wrapped.Jar != nil {
		t.Fatal("wrapped client must clear Jar")
	}
	if base.Transport != baseTransport || base.CheckRedirect == nil || baseRedirect == nil {
		t.Fatal("WrapCredentialScopedClient mutated base client")
	}

	send := func(target string) {
		t.Helper()
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, target, nil)
		if err != nil {
			t.Fatal(err)
		}
		for name, value := range credentialHeaders() {
			req.Header.Set(name, value)
		}
		resp, err := wrapped.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", target, err)
		}
		resp.Body.Close()
	}
	send(origin.URL + "/api")
	send(cdn.URL + "/file.png")

	mu.Lock()
	originHeaders, cdnHeaders := received["origin"], received["cdn"]
	mu.Unlock()
	if originHeaders.Get("Authorization") == "" {
		t.Fatal("same-origin request lost credentials")
	}
	for _, name := range sensitiveCredentialHeaders {
		if value := cdnHeaders.Get(name); value != "" {
			t.Fatalf("third-party CDN first hop received %s = %q", name, value)
		}
	}

	// 原 base 客户端不受包裹影响
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, cdn.URL+"/direct", nil)
	req.Header.Set("X-Api-Key", "base-direct")
	resp, err := base.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	mu.Lock()
	direct := received["cdn-direct"].Get("X-Api-Key")
	mu.Unlock()
	if direct != "base-direct" {
		t.Fatalf("base client direct header = %q, want unchanged behavior", direct)
	}
}

func TestCredentialScopedClientRedirectGuard(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name            string
		bounceBack      bool
		sameOrigin      bool
		wantInitialAuth bool
		wantDestAuth    bool
		wantFinalAuth   bool
	}{
		{"cross_origin", false, false, true, false, false},
		{"bounce_back_to_origin", true, false, true, false, false},
		{"same_origin_keeps_credentials", false, true, true, true, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			received := map[string]http.Header{}
			record := func(key string, r *http.Request) {
				mu.Lock()
				received[key] = r.Header.Clone()
				mu.Unlock()
			}
			var origin *httptest.Server
			dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				record("dest", r)
				if tc.bounceBack {
					http.Redirect(w, r, origin.URL+"/final", http.StatusFound)
					return
				}
				w.WriteHeader(http.StatusNoContent)
			}))
			t.Cleanup(dest.Close)
			origin = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/start":
					record("initial", r)
					if tc.sameOrigin {
						http.Redirect(w, r, origin.URL+"/final", http.StatusFound)
					} else {
						http.Redirect(w, r, dest.URL+"/hop", http.StatusFound)
					}
				case "/final":
					record("final", r)
					w.WriteHeader(http.StatusNoContent)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			t.Cleanup(origin.Close)

			scope := platform.CredentialScope{BaseURL: origin.URL}
			client := platform.WrapCredentialScopedClient(platform.NewLoopbackHTTPClient(2*time.Second), scope)
			req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, origin.URL+"/start", nil)
			if err != nil {
				t.Fatal(err)
			}
			for name, value := range credentialHeaders() {
				req.Header.Set(name, value)
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("redirect chain: %v", err)
			}
			resp.Body.Close()

			mu.Lock()
			initial, destHeaders, final := received["initial"], received["dest"], received["final"]
			mu.Unlock()
			if (initial.Get("Authorization") != "") != tc.wantInitialAuth {
				t.Fatalf("initial Authorization presence = %v, want %v", initial.Get("Authorization") != "", tc.wantInitialAuth)
			}
			if !tc.sameOrigin && (destHeaders.Get("Authorization") != "") != tc.wantDestAuth {
				t.Fatalf("dest Authorization presence = %v, want %v", destHeaders.Get("Authorization") != "", tc.wantDestAuth)
			}
			if (final.Get("Authorization") != "") != tc.wantFinalAuth {
				t.Fatalf("final Authorization presence = %v, want %v", final.Get("Authorization") != "", tc.wantFinalAuth)
			}
			if !tc.wantDestAuth {
				for _, name := range sensitiveCredentialHeaders {
					if value := destHeaders.Get(name); value != "" {
						t.Fatalf("redirect destination received %s = %q", name, value)
					}
				}
			}
			if !tc.wantFinalAuth {
				for _, name := range sensitiveCredentialHeaders {
					if value := final.Get(name); value != "" {
						t.Fatalf("final hop received %s = %q", name, value)
					}
				}
			}
		})
	}
}

func TestCredentialScopedClientStripsJarCookieOnBounceBack(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	received := map[string]http.Header{}
	record := func(key string, r *http.Request) {
		mu.Lock()
		received[key] = r.Header.Clone()
		mu.Unlock()
	}
	var origin *httptest.Server
	dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		record("dest", r)
		http.Redirect(w, r, origin.URL+"/final", http.StatusFound)
	}))
	t.Cleanup(dest.Close)
	origin = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/start":
			record("initial", r)
			http.Redirect(w, r, dest.URL+"/hop", http.StatusFound)
		case "/final":
			record("final", r)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	t.Cleanup(origin.Close)

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	cookieURL, _ := url.Parse(origin.URL)
	jar.SetCookies(cookieURL, []*http.Cookie{{Name: "session", Value: "jar-secret", Path: "/"}})
	client := platform.WrapCredentialScopedClient(platform.NewLoopbackHTTPClient(2*time.Second), platform.CredentialScope{BaseURL: origin.URL})
	client.Jar = jar
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, origin.URL+"/start", nil)
	req.Header.Set("Authorization", "Bearer secret")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()

	mu.Lock()
	initial, destHeaders, final := received["initial"], received["dest"], received["final"]
	mu.Unlock()
	if initial.Get("Cookie") == "" {
		t.Fatal("same-origin initial hop should receive jar cookie")
	}
	for _, name := range sensitiveCredentialHeaders {
		if value := destHeaders.Get(name); value != "" {
			t.Fatalf("jar cookie leaked to cross-origin destination %s = %q", name, value)
		}
		if value := final.Get(name); value != "" {
			t.Fatalf("jar cookie leaked when redirecting back to origin %s = %q", name, value)
		}
	}
}

func TestCredentialScopeAllowsConfiguredHTTPSHost(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var gotAuth string
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotAuth = r.Header.Get("Authorization")
		mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(target.Close)
	client := platform.WrapCredentialScopedClient(target.Client(), platform.CredentialScope{
		BaseURL: "https://api.example.com", AllowedHosts: []string{"127.0.0.1"},
	})
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, target.URL+"/asset", nil)
	req.Header.Set("Authorization", "Bearer allowed-host")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	mu.Lock()
	auth := gotAuth
	mu.Unlock()
	if auth != "Bearer allowed-host" {
		t.Fatalf("configured HTTPS host auth = %q, want credential", auth)
	}
}

type captureRoundTripper struct {
	mu      sync.Mutex
	headers http.Header
}

func (rt *captureRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) {
	rt.mu.Lock()
	rt.headers = r.Header.Clone()
	rt.mu.Unlock()
	return &http.Response{StatusCode: http.StatusNoContent, Body: http.NoBody, Header: make(http.Header), Request: r}, nil
}

func TestCredentialScopedClientSupportsMockRoundTripperAndNestedLoopback(t *testing.T) {
	t.Parallel()
	base := &captureRoundTripper{}
	client := platform.WrapCredentialScopedClient(&http.Client{Transport: base}, platform.CredentialScope{BaseURL: "https://api.example.com"})
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "https://cdn.thirdparty.test/a", nil)
	req.Header.Set("X-Api-Key", "mock-secret")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	base.mu.Lock()
	leaked := base.headers.Get("X-Api-Key")
	base.mu.Unlock()
	if leaked != "" {
		t.Fatalf("mock transport observed stripped header %q", leaked)
	}

	loopback := platform.WrapCredentialScopedClient(platform.NewLoopbackHTTPClient(2*time.Second), platform.CredentialScope{BaseURL: "https://api.example.com"})
	req, _ = http.NewRequestWithContext(context.Background(), http.MethodGet, "https://example.com/blocked", nil)
	if resp, err := loopback.Do(req); !errors.Is(err, platform.ErrLoopbackOnly) {
		if resp != nil {
			resp.Body.Close()
		}
		t.Fatalf("nested loopback transport err = %v, want ErrLoopbackOnly", err)
	}
}

func TestCrossOriginRedirectWithRequestBodyRejected(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name   string
		status int
		method string
		body   string
		wantOK bool
	}{
		{name: "307_post_body_rejected", status: http.StatusTemporaryRedirect, method: http.MethodPost, body: "payload", wantOK: false},
		{name: "308_post_body_rejected", status: http.StatusPermanentRedirect, method: http.MethodPost, body: "payload", wantOK: false},
		{name: "307_get_body_rejected", status: http.StatusTemporaryRedirect, method: http.MethodGet, body: "payload", wantOK: false},
		{name: "307_get_without_body_allowed", status: http.StatusTemporaryRedirect, method: http.MethodGet, body: "", wantOK: true},
		{name: "308_get_without_body_allowed", status: http.StatusPermanentRedirect, method: http.MethodGet, body: "", wantOK: true},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var destinationHits atomic.Int32
			var destinationAuth atomic.Value
			destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				destinationHits.Add(1)
				destinationAuth.Store(r.Header.Get("Authorization"))
				w.WriteHeader(http.StatusNoContent)
			}))
			t.Cleanup(destination.Close)
			origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.Redirect(w, r, destination.URL+"/artifact", tc.status)
			}))
			t.Cleanup(origin.Close)

			for _, client := range []*http.Client{
				platform.NewLoopbackHTTPClient(2 * time.Second),
				platform.WrapCredentialScopedClient(
					platform.NewLoopbackHTTPClient(2*time.Second),
					platform.CredentialScope{BaseURL: origin.URL},
				),
			} {
				destinationHits.Store(0)
				destinationAuth.Store("")
				var body io.Reader
				if tc.body != "" {
					body = strings.NewReader(tc.body)
				}
				req, err := http.NewRequestWithContext(context.Background(), tc.method, origin.URL+"/start", body)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Authorization", "Bearer redirect-secret")
				resp, err := client.Do(req)
				if tc.wantOK {
					if err != nil {
						t.Fatalf("bodyless redirect failed: %v", err)
					}
					resp.Body.Close()
					if destinationHits.Load() != 1 || destinationAuth.Load() != "" {
						t.Fatalf("bodyless redirect hits=%d auth=%v", destinationHits.Load(), destinationAuth.Load())
					}
					continue
				}
				if err == nil {
					resp.Body.Close()
					t.Fatal("cross-origin redirect with body was allowed")
				}
				if !strings.Contains(err.Error(), "cross-origin redirect with request body") {
					t.Fatalf("unexpected redirect error: %v", err)
				}
				if destinationHits.Load() != 0 {
					t.Fatalf("destination reached %d times", destinationHits.Load())
				}
			}
		})
	}

	t.Run("same_origin_redirect_with_body_allowed", func(t *testing.T) {
		t.Parallel()
		var gotMethod, gotBody string
		var origin *httptest.Server
		origin = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/start" {
				http.Redirect(w, r, origin.URL+"/final", http.StatusTemporaryRedirect)
				return
			}
			data, _ := io.ReadAll(r.Body)
			gotMethod, gotBody = r.Method, string(data)
			w.WriteHeader(http.StatusNoContent)
		}))
		t.Cleanup(origin.Close)
		client := platform.WrapCredentialScopedClient(
			platform.NewLoopbackHTTPClient(2*time.Second),
			platform.CredentialScope{BaseURL: origin.URL},
		)
		req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, origin.URL+"/start", strings.NewReader("payload"))
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("same-origin body redirect failed: %v", err)
		}
		resp.Body.Close()
		if gotMethod != http.MethodPost || gotBody != "payload" {
			t.Fatalf("same-origin redirect method=%q body=%q", gotMethod, gotBody)
		}
	})
}
