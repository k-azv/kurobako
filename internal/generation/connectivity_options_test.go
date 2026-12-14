package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestPingProviderMediaAndTextProtocols(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("media preset and stored key", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		service := newTestService(t, nil, t.TempDir())
		p := mustCreateProvider(t, service, generation.CreateProviderInput{
			Name: "连通性账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: fake.URL(), APIKey: "voice-ping-key",
		})
		if res, err := service.PingProvider(ctx, p.ID); err != nil || !res.OK || res.DiscoverySupported || res.Message != "连通性测试成功" {
			t.Fatalf("media ping = %#v, %v", res, err)
		}
		if res, err := service.PingProviderInput(ctx, generation.PingProviderInput{
			ProviderID: p.ID, ReuseStoredAPIKey: true, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: fake.URL(),
		}); err != nil || !res.OK || res.DiscoverySupported {
			t.Fatalf("stored ping = %#v, %v", res, err)
		}
		reqs := fake.Requests("/v1/get_voice")
		if len(reqs) != 2 || reqs[0].Auth != "Bearer voice-ping-key" || reqs[0].JSON["voice_type"] != "system" || reqs[1].Auth != "Bearer voice-ping-key" {
			t.Fatalf("get_voice requests = %#v", reqs)
		}
	})

	const key = "text-ping-key"
	for _, tc := range []struct {
		name, protocol, presetID, siteID, wantPath, wantHeader, wantValue string
	}{
		{"openai chat", generation.ProtocolOpenAIChat, "", "", "/models", "Authorization", "Bearer " + key},
		{"openai responses", generation.ProtocolOpenAIResponses, "", "", "/models", "Authorization", "Bearer " + key},
		{"anthropic", generation.ProtocolAnthropicMessages, "", "", "/v1/models", "x-api-key", key},
		{"gemini", generation.ProtocolGoogleGemini, "", "", "/v1beta/models", "x-goog-api-key", key},
		{"minimax text", generation.ProtocolOpenAIChat, "minimax", "cn", "/v1/models", "Authorization", "Bearer " + key},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.URL.Path != tc.wantPath {
					http.NotFound(w, r)
					return
				}
				if r.Header.Get(tc.wantHeader) != tc.wantValue {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				_, _ = io.WriteString(w, `{"data":[]}`)
			}))
			t.Cleanup(srv.Close)
			res, err := newTestService(t, nil, t.TempDir()).PingProviderInput(ctx, generation.PingProviderInput{
				Track: generation.TrackText, PresetID: tc.presetID, SiteID: tc.siteID, Protocol: tc.protocol, BaseURL: srv.URL, APIKey: key,
			})
			if err != nil || !res.OK || !res.DiscoverySupported || res.Message != "连通性测试成功" {
				t.Fatalf("ping = %#v, %v", res, err)
			}
		})
	}
}

func TestTextProviderRedirectsStripCredentials(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, protocol := range []string{generation.ProtocolOpenAIChat, generation.ProtocolAnthropicMessages, generation.ProtocolGoogleGemini} {
		t.Run(protocol, func(t *testing.T) {
			t.Parallel()
			var hits, leaked atomic.Int32
			dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				for _, name := range []string{"Authorization", "X-Api-Key", "X-Goog-Api-Key"} {
					if r.Header.Get(name) != "" {
						leaked.Add(1)
					}
				}
				if protocol == generation.ProtocolGoogleGemini {
					_, _ = io.WriteString(w, `{"models":[{"name":"models/gemini-alpha"}]}`)
					return
				}
				_, _ = io.WriteString(w, `{"data":[{"id":"redirected-model"}]}`)
			}))
			redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.Redirect(w, r, dest.URL+r.URL.RequestURI(), http.StatusFound)
			}))
			t.Cleanup(dest.Close)
			t.Cleanup(redir.Close)

			service := newTestService(t, nil, t.TempDir())
			p := textProvider(t, service, "重定向凭据测试", "", protocol, redir.URL)
			ping, err := service.PingProvider(ctx, p.ID)
			disc, dErr := service.DiscoverProviderModels(ctx, p.ID)
			if err != nil || dErr != nil || !ping.OK || !disc.Supported || hits.Load() != 2 || leaked.Load() != 0 {
				t.Fatalf("ping=%#v/%v disc=%#v/%v hits=%d leaked=%d", ping, err, disc, dErr, hits.Load(), leaked.Load())
			}
		})
	}
}

func TestPingErrorsAndDiscoveryFallback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("non-loopback and minimax faults", func(t *testing.T) {
		t.Parallel()
		service := newTestService(t, nil, t.TempDir())
		media := mustCreateProvider(t, service, generation.CreateProviderInput{
			Name: "外网媒体", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: "https://example.com",
		})
		text := textProvider(t, service, "外网文本", "", generation.ProtocolOpenAIChat, "http://1.1.1.1")
		if _, err := service.PingProvider(ctx, media.ID); !errors.Is(err, platform.ErrLoopbackOnly) {
			t.Fatalf("media err = %v", err)
		}
		if _, err := service.PingProvider(ctx, text.ID); !errors.Is(err, platform.ErrLoopbackOnly) {
			t.Fatalf("text err = %v", err)
		}

		fake := testkit.NewMiniMaxFakeServer(t)
		p := mustCreateProvider(t, service, generation.CreateProviderInput{
			Name: "失败账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: fake.URL(), APIKey: "invalid",
		})
		fake.SetFault("/v1/get_voice", testkit.MiniMaxFault{Status: http.StatusPaymentRequired, ContentType: "text/plain", Body: "quota exhausted"})
		if _, err := service.PingProvider(ctx, p.ID); err == nil {
			t.Fatal("http failure unexpectedly succeeded")
		} else if appErr := appErrorCode(t, err); appErr.Code != "remote_insufficient_balance" {
			t.Fatalf("http failure code = %q", appErr.Code)
		}
		fake.SetFault("/v1/get_voice", testkit.MiniMaxFault{Status: http.StatusOK, Body: `{"base_resp":{"status_code":1004,"status_msg":"invalid api key"}}`})
		if res, err := service.PingProvider(ctx, p.ID); err == nil || res.OK {
			t.Fatalf("biz failure = %#v, err=%v", res, err)
		} else if appErr := appErrorCode(t, err); appErr.Code != "remote_auth_failed" {
			t.Fatalf("biz failure code = %q", appErr.Code)
		}
		fake.SetFault("/v1/get_voice", testkit.MiniMaxFault{Status: http.StatusOK, Body: `{"base_resp":{"status_code":9999,"status_msg":"mystery"}}`})
		if res, err := service.PingProvider(ctx, p.ID); err == nil || res.OK {
			t.Fatalf("unknown biz failure = %#v, err=%v", res, err)
		} else if appErr := appErrorCode(t, err); appErr.Code != "remote_business_error" {
			t.Fatalf("unknown biz failure code = %q", appErr.Code)
		}
	})

	for _, tc := range []struct {
		status   int
		wantCode string
	}{
		{http.StatusNotFound, ""},
		{http.StatusMethodNotAllowed, ""},
		{http.StatusNotImplemented, ""},
		{http.StatusBadRequest, "remote_request_failed"},
		{http.StatusUnauthorized, "remote_auth_failed"},
		{http.StatusPaymentRequired, "remote_insufficient_balance"},
		{http.StatusForbidden, "remote_permission_denied"},
		{http.StatusTooManyRequests, "remote_rate_limited"},
		{http.StatusInternalServerError, "remote_service_unavailable"},
	} {
		status := tc.status
		wantCode := tc.wantCode
		t.Run("text "+http.StatusText(status), func(t *testing.T) {
			t.Parallel()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
			t.Cleanup(srv.Close)
			res, err := newTestService(t, nil, t.TempDir()).PingProviderInput(ctx, generation.PingProviderInput{
				Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: srv.URL, APIKey: "key",
			})
			if wantCode == "" {
				if err != nil || !res.OK || res.DiscoverySupported || res.Message != "服务可达，但该协议端点不支持模型列表发现，请手动填写模型标识" {
					t.Fatalf("fallback = %#v, err=%v", res, err)
				}
				return
			}
			if err == nil || res.OK {
				t.Fatalf("failure = %#v, err=%v", res, err)
			}
			appErr := appErrorCode(t, err)
			if appErr.Code != wantCode {
				t.Fatalf("failure code = %q, want %q", appErr.Code, wantCode)
			}
			if wantCode == "remote_request_failed" && appErr.Params["action"] != "ping" {
				t.Fatalf("remote request action = %#v", appErr.Params)
			}
		})
	}

	t.Run("text malformed model list", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, `<html>not json</html>`)
		}))
		t.Cleanup(srv.Close)
		service := newTestService(t, nil, t.TempDir())
		p := mustCreateProvider(t, service, generation.CreateProviderInput{
			Name: "格式错误文本", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: srv.URL, APIKey: "key",
		})
		_, err := service.DiscoverProviderModels(ctx, p.ID)
		if err == nil || appErrorCode(t, err).Code != "remote_invalid_response" ||
			strings.Contains(err.Error(), "not json") {
			t.Fatalf("malformed model list err = %v", err)
		}
	})
}

func TestPingProviderInputCredentialIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	var storedHits atomic.Int32
	var draftAuth atomic.Value
	storedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		storedHits.Add(1)
		_, _ = io.WriteString(w, `{"data":[]}`)
	}))
	draftSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		draftAuth.Store(r.Header.Get("Authorization"))
		_, _ = io.WriteString(w, `{"data":[]}`)
	}))
	t.Cleanup(storedSrv.Close)
	t.Cleanup(draftSrv.Close)

	service := newTestService(t, nil, t.TempDir())
	stored := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "已保存账号", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: storedSrv.URL, APIKey: "stored-key",
	})
	if res, err := service.PingProviderInput(ctx, generation.PingProviderInput{ProviderID: stored.ID, ReuseStoredAPIKey: true, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat}); !errors.Is(err, generation.ErrInvalidProviderConfig) || res.OK {
		t.Fatalf("cleared baseURL = %#v, err=%v", res, err)
	}
	if res, err := service.PingProviderInput(ctx, generation.PingProviderInput{
		ProviderID: stored.ID, ReuseStoredAPIKey: true, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: fake.URL(),
	}); err != nil || !res.OK || fake.Count("/v1/get_voice") != 1 || fake.Requests("/v1/get_voice")[0].Auth != "Bearer stored-key" {
		t.Fatalf("reuse stored key = %#v, %v", res, err)
	}
	if res, err := service.PingProviderInput(ctx, generation.PingProviderInput{ReuseStoredAPIKey: true, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:9"}); err == nil || res.OK ||
		appErrorCode(t, err).Code != "provider_reuse_key_requires_saved" {
		t.Fatalf("missing provider id = %#v, err=%v", res, err)
	}
	in := generation.PingProviderInput{ProviderID: stored.ID, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: draftSrv.URL, APIKey: "draft-key"}
	if res, err := service.PingProviderInput(ctx, in); err != nil || !res.OK || draftAuth.Load() != "Bearer draft-key" {
		t.Fatalf("draft ping = %#v, auth=%v, %v", res, draftAuth.Load(), err)
	}
	in.APIKey = ""
	if res, err := service.PingProviderInput(ctx, in); err != nil || !res.OK || draftAuth.Load() != "" {
		t.Fatalf("credential-less ping = %#v, auth=%v, %v", res, draftAuth.Load(), err)
	}
	if res, err := service.PingProviderInput(ctx, generation.PingProviderInput{ProviderID: stored.ID}); !errors.Is(err, generation.ErrInvalidProviderConfig) || res.OK || storedHits.Load() != 0 {
		t.Fatalf("stored-only ping = %#v, hits=%d, err=%v", res, storedHits.Load(), err)
	}
}

func TestListOptionsCacheFallbackAndErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var failing atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p map[string]string
		if r.Method != http.MethodPost || r.URL.Path != "/v1/get_voice" || json.NewDecoder(r.Body).Decode(&p) != nil || p["voice_type"] != "all" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if failing.Load() {
			http.Error(w, "offline", http.StatusInternalServerError)
			return
		}
		_, _ = io.WriteString(w, `{"system_voice":[{"voice_id":"system-a","voice_name":"系统音色 A"},{"voice_id":"system-b","voice_name":"系统音色 B"}],"voice_cloning":[{"voice_id":"system-b","voice_name":"重复"},{"voice_id":"clone-c","voice_name":"克隆音色 C"}],"voice_generation":[{"voice_id":"design-d","voice_name":"设计音色 D"}]}`)
	}))
	t.Cleanup(srv.Close)

	dir := t.TempDir()
	service := newTestService(t, nil, dir)
	p := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "音色账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: srv.URL, APIKey: "voice-key-secret",
	})
	builtin, err := service.ListOptions(ctx, p.ID, "voice_id", false)
	noErr(t, err)
	refreshed, err := service.ListOptions(ctx, p.ID, "voice_id", true)
	noErr(t, err)
	if builtin.FromCache || builtin.CachedAt != 0 || !slices.Contains(optionValuesOf(builtin), "male-qn-qingse") ||
		refreshed.FromCache || refreshed.CachedAt == 0 || !slices.Equal(optionValuesOf(refreshed), []string{"system-a", "system-b", "clone-c", "design-d"}) ||
		refreshed.Options[0].Label != "系统音色 A" {
		t.Fatalf("builtin=%#v refreshed=%#v", builtin, refreshed)
	}
	cachePath := filepath.Join(dir, "provider_options.json")
	info, err := os.Stat(cachePath)
	raw, rErr := os.ReadFile(cachePath)
	if err != nil || rErr != nil || info.Mode().Perm() != 0o600 || strings.Contains(string(raw), "voice-key-secret") || !strings.Contains(string(raw), "config_fingerprint") {
		t.Fatalf("cache stat=%v/%v raw=%s", err, rErr, raw)
	}
	cached, err := service.ListOptions(ctx, p.ID, "voice_id", false)
	noErr(t, err)
	failing.Store(true)
	fallback, err := service.ListOptions(ctx, p.ID, "voice_id", true)
	noErr(t, err)
	reloaded, err := newTestService(t, nil, dir).ListOptions(ctx, p.ID, "voice_id", false)
	noErr(t, err)
	if !cached.FromCache || cached.CachedAt != refreshed.CachedAt || !fallback.FromCache || fallback.RefreshError == "" ||
		!strings.HasPrefix(fallback.RefreshError, platform.AppErrorPrefix) ||
		!strings.Contains(fallback.RefreshError, `"remote_service_unavailable"`) ||
		!slices.Equal(optionValuesOf(fallback), optionValuesOf(refreshed)) || !reloaded.FromCache || reloaded.CachedAt != refreshed.CachedAt {
		t.Fatalf("cached/fallback/reloaded mismatch: %q", fallback.RefreshError)
	}

	mustUpdateProvider(t, service, generation.UpdateProviderInput{ID: p.ID, Name: "重命名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: srv.URL, KeepAPIKey: true})
	if c, err := service.ListOptions(ctx, p.ID, "voice_id", false); err != nil || !c.FromCache {
		t.Fatalf("rename cleared cache: %#v, %v", c, err)
	}
	mustUpdateProvider(t, service, generation.UpdateProviderInput{ID: p.ID, Name: "音色账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: srv.URL + "/moved", KeepAPIKey: true})
	if moved, err := service.ListOptions(ctx, p.ID, "voice_id", false); err != nil || moved.FromCache || !slices.Contains(optionValuesOf(moved), "male-qn-qingse") {
		t.Fatalf("move did not clear cache: %#v, %v", moved, err)
	}

	if _, err := service.ListOptions(ctx, "missing", "voice_id", false); !errors.Is(err, generation.ErrProviderNotFound) {
		t.Fatalf("missing err = %v", err)
	}
	media := mediaProvider(t, service)
	if _, err := service.ListOptions(ctx, media.ID, "emotion", false); !errors.Is(err, generation.ErrUnsupportedOptions) {
		t.Fatalf("unsupported err = %v", err)
	}
	text := textProvider(t, service, "文本", "", generation.ProtocolOpenAIChat, "http://127.0.0.1:9")
	if _, err := service.ListOptions(ctx, text.ID, "voice_id", false); !errors.Is(err, generation.ErrUnsupportedOptions) {
		t.Fatalf("text err = %v", err)
	}
	if defs, err := service.ListOptions(ctx, media.ID, "voice_id", false); err != nil || !slices.Equal(optionValuesOf(defs), []string{"male-qn-qingse", "female-shaonv", "female-yujie", "male-qn-jingying", "presenter_male", "presenter_female", "audiobook_male_1", "audiobook_female_1"}) {
		t.Fatalf("defaults = %#v, %v", defs, err)
	}

	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetFault("/v1/get_voice", testkit.MiniMaxFault{Status: http.StatusOK, Body: `{"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}`})
	bizP := mustCreateProvider(t, service, generation.CreateProviderInput{Name: "音色业务错误", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: fake.URL()})
	if res, err := service.ListOptions(ctx, bizP.ID, "voice_id", true); err == nil || len(res.Options) != 0 || appErrorCode(t, err).Code != "remote_insufficient_balance" {
		t.Fatalf("biz err = %#v, %v", res, err)
	}

	malformed := testkit.NewMiniMaxFakeServer(t)
	malformed.SetFault("/v1/get_voice", testkit.MiniMaxFault{Status: http.StatusOK, ContentType: "text/html", Body: `<html>not json</html>`})
	malformedP := mustCreateProvider(t, service, generation.CreateProviderInput{Name: "音色格式错误", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: malformed.URL()})
	if res, err := service.ListOptions(ctx, malformedP.ID, "voice_id", true); err == nil || len(res.Options) != 0 ||
		appErrorCode(t, err).Code != "remote_invalid_response" || strings.Contains(err.Error(), "not json") {
		t.Fatalf("malformed err = %#v, %v", res, err)
	}

	started, release := make(chan struct{}), make(chan struct{})
	raceSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		_, _ = io.WriteString(w, `{"system_voice":[{"voice_id":"system-a","voice_name":"A"}]}`)
	}))
	t.Cleanup(raceSrv.Close)
	rp := mustCreateProvider(t, service, generation.CreateProviderInput{Name: "音色竞态", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: raceSrv.URL})
	done := make(chan error, 1)
	go func() { _, err := service.ListOptions(context.Background(), rp.ID, "voice_id", true); done <- err }()
	<-started
	mustUpdateProvider(t, service, generation.UpdateProviderInput{ID: rp.ID, Name: rp.Name, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: "http://127.0.0.1:1"})
	close(release)
	if err := <-done; !errors.Is(err, generation.ErrProviderChanged) {
		t.Fatalf("race err = %v", err)
	}
	if c, err := service.ListOptions(ctx, rp.ID, "voice_id", false); err != nil || c.FromCache {
		t.Fatalf("stale options cached: %#v, %v", c, err)
	}
}

func optionValuesOf(result generation.DynamicOptionsResult) []string {
	values := make([]string, len(result.Options))
	for i, option := range result.Options {
		values[i] = option.Value
	}
	return values
}
