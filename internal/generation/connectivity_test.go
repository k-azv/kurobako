package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestPingProviderMediaPreset(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/v1/get_voice" {
			http.NotFound(writer, request)
			return
		}
		if request.Header.Get("Authorization") != "Bearer voice-ping-key" {
			writer.WriteHeader(http.StatusUnauthorized)
			return
		}
		body := map[string]string{}
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil || body["voice_type"] != "system" {
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(writer, `{"system_voice":[]}`)
	}))
	defer server.Close()

	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "连通性账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "voice-ping-key",
	})
	if err != nil {
		test.Fatal(err)
	}
	result, err := service.PingProvider(ctx, provider.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !result.OK || result.DiscoverySupported || result.Message != "连通性测试成功" {
		test.Fatalf("media ping result = %#v", result)
	}
	result, err = service.PingProviderInput(ctx, generation.PingProviderInput{
		ProviderID: provider.ID, ReuseStoredAPIKey: true,
		Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: server.URL,
	})
	if err != nil {
		test.Fatalf("ping with stored credential: %v", err)
	}
	if !result.OK || result.DiscoverySupported {
		test.Fatalf("stored credential ping result = %#v", result)
	}
}

func TestPingProviderInputTextProtocols(test *testing.T) {
	ctx := context.Background()
	key := "text-ping-key"
	tests := []struct {
		name       string
		protocol   string
		presetID   string
		siteID     string
		wantPath   string
		wantHeader string
		wantValue  string
	}{
		{"openai chat", generation.ProtocolOpenAIChat, "", "", "/models", "Authorization", "Bearer " + key},
		{"openai responses", generation.ProtocolOpenAIResponses, "", "", "/models", "Authorization", "Bearer " + key},
		{"anthropic", generation.ProtocolAnthropicMessages, "", "", "/v1/models", "x-api-key", key},
		{"gemini", generation.ProtocolGoogleGemini, "", "", "/v1beta/models", "x-goog-api-key", key},
		{"minimax text", generation.ProtocolOpenAIChat, "minimax", "cn", "/v1/models", "Authorization", "Bearer " + key},
	}
	for _, current := range tests {
		test.Run(current.name, func(subtest *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				if request.Method != http.MethodGet || request.URL.Path != current.wantPath {
					http.NotFound(writer, request)
					return
				}
				if request.Header.Get(current.wantHeader) != current.wantValue {
					writer.WriteHeader(http.StatusUnauthorized)
					return
				}
				_, _ = io.WriteString(writer, `{"data":[]}`)
			}))
			defer server.Close()
			service := newTestService(subtest, nil, subtest.TempDir())
			result, err := service.PingProviderInput(ctx, generation.PingProviderInput{
				Track: generation.TrackText, PresetID: current.presetID, SiteID: current.siteID,
				Protocol: current.protocol, BaseURL: server.URL, APIKey: key,
			})
			if err != nil {
				subtest.Fatal(err)
			}
			if !result.OK || !result.DiscoverySupported || result.Message != "连通性测试成功" {
				subtest.Fatalf("ping result = %#v", result)
			}
		})
	}
}

func TestTextProviderRedirectsStripCredentials(test *testing.T) {
	ctx := context.Background()
	for _, protocol := range []string{
		generation.ProtocolOpenAIChat,
		generation.ProtocolAnthropicMessages,
		generation.ProtocolGoogleGemini,
	} {
		test.Run(protocol, func(subtest *testing.T) {
			var destinationHits atomic.Int32
			var leakedHeaders atomic.Int32
			destination := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				destinationHits.Add(1)
				for _, name := range []string{"Authorization", "X-Api-Key", "X-Goog-Api-Key"} {
					if request.Header.Get(name) != "" {
						leakedHeaders.Add(1)
					}
				}
				if protocol == generation.ProtocolGoogleGemini {
					_, _ = io.WriteString(writer, `{"models":[{"name":"models/gemini-alpha"}]}`)
					return
				}
				_, _ = io.WriteString(writer, `{"data":[{"id":"redirected-model"}]}`)
			}))
			defer destination.Close()
			redirect := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				http.Redirect(writer, request, destination.URL+request.URL.RequestURI(), http.StatusFound)
			}))
			defer redirect.Close()

			service := newTestService(subtest, nil, subtest.TempDir())
			provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
				Name: "重定向凭据测试", Track: generation.TrackText, Protocol: protocol,
				BaseURL: redirect.URL, APIKey: "redirect-secret-key",
			})
			if err != nil {
				subtest.Fatal(err)
			}
			ping, err := service.PingProvider(ctx, provider.ID)
			if err != nil || !ping.OK {
				subtest.Fatalf("ping result = %#v, err = %v", ping, err)
			}
			discovered, err := service.DiscoverProviderModels(ctx, provider.ID)
			if err != nil || !discovered.Supported {
				subtest.Fatalf("discovery result = %#v, err = %v", discovered, err)
			}
			if destinationHits.Load() != 2 {
				subtest.Fatalf("redirect destination hits = %d", destinationHits.Load())
			}
			if leakedHeaders.Load() != 0 {
				subtest.Fatalf("redirect destination received %d sensitive headers", leakedHeaders.Load())
			}
		})
	}
}

func TestPingReportsHTTPFailure(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		http.Error(writer, "quota exhausted", http.StatusPaymentRequired)
	}))
	defer server.Close()
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "失败账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: server.URL,
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := service.PingProvider(ctx, provider.ID); err == nil || !strings.Contains(err.Error(), "402") || !strings.Contains(err.Error(), "quota exhausted") {
		test.Fatalf("ping failure = %v", err)
	}
}

func TestPingBlocksNonLoopbackTargets(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	media, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "外网媒体", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: "https://example.com",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := service.PingProvider(ctx, media.ID); !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("media ping error = %v", err)
	}
	text, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "外网文本", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat,
		BaseURL: "http://1.1.1.1",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := service.PingProvider(ctx, text.ID); !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("text ping error = %v", err)
	}
}

func TestPingTextDiscoveryFallback(test *testing.T) {
	ctx := context.Background()
	for _, status := range []int{http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented} {
		test.Run(http.StatusText(status), func(subtest *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(status)
			}))
			defer server.Close()
			service := newTestService(subtest, nil, subtest.TempDir())
			result, err := service.PingProviderInput(ctx, generation.PingProviderInput{
				Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat,
				BaseURL: server.URL, APIKey: "fallback-key",
			})
			if err != nil {
				subtest.Fatal(err)
			}
			if !result.OK || result.DiscoverySupported ||
				result.Message != "服务可达，但该协议端点不支持模型列表发现，请手动填写模型标识" {
				subtest.Fatalf("fallback result = %#v", result)
			}
		})
	}
}

func TestPingTextRejectsAuthenticationAndServerFailures(test *testing.T) {
	ctx := context.Background()
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusInternalServerError} {
		test.Run(http.StatusText(status), func(subtest *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(status)
			}))
			defer server.Close()
			service := newTestService(subtest, nil, subtest.TempDir())
			result, err := service.PingProviderInput(ctx, generation.PingProviderInput{
				Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat,
				BaseURL: server.URL, APIKey: "failed-key",
			})
			if err == nil || result.OK || !strings.Contains(err.Error(), strconv.Itoa(status)) {
				subtest.Fatalf("result = %#v, err = %v", result, err)
			}
		})
	}
}

func TestPingMiniMaxBusinessError(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(writer, `{"base_resp":{"status_code":1004,"status_msg":"invalid api key"}}`)
	}))
	defer server.Close()
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "业务错误账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "invalid",
	})
	if err != nil {
		test.Fatal(err)
	}
	result, err := service.PingProvider(ctx, provider.ID)
	if err == nil || result.OK || !strings.Contains(err.Error(), "1004") || !strings.Contains(err.Error(), "invalid api key") {
		test.Fatalf("result = %#v, err = %v", result, err)
	}
}

func TestPingProviderInputReusesOnlyStoredAPIKey(test *testing.T) {
	ctx := context.Background()
	var mediaCalls int
	mediaServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		mediaCalls++
		if request.URL.Path != "/v1/get_voice" || request.Header.Get("Authorization") != "Bearer stored-key" {
			writer.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(writer, `{"base_resp":{"status_code":0,"status_msg":"success"}}`)
	}))
	defer mediaServer.Close()
	service := newTestService(test, nil, test.TempDir())
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "复用密钥账号", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat,
		BaseURL: "http://127.0.0.1:9", APIKey: "stored-key",
	})
	if err != nil {
		test.Fatal(err)
	}

	result, err := service.PingProviderInput(ctx, generation.PingProviderInput{
		ProviderID: provider.ID, ReuseStoredAPIKey: true,
		Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: "",
	})
	if !errors.Is(err, generation.ErrInvalidProviderConfig) || result.OK {
		test.Fatalf("cleared base URL result = %#v, err = %v", result, err)
	}

	result, err = service.PingProviderInput(ctx, generation.PingProviderInput{
		ProviderID: provider.ID, ReuseStoredAPIKey: true,
		Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: mediaServer.URL,
	})
	if err != nil {
		test.Fatal(err)
	}
	if !result.OK || mediaCalls != 1 {
		test.Fatalf("track switch result = %#v, calls = %d", result, mediaCalls)
	}

	result, err = service.PingProviderInput(ctx, generation.PingProviderInput{
		ReuseStoredAPIKey: true, Track: generation.TrackText,
		Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:9",
	})
	if err == nil || result.OK {
		test.Fatalf("missing provider id result = %#v, err = %v", result, err)
	}
}

func TestPingProviderInputWithoutReuseIgnoresStoredProvider(test *testing.T) {
	ctx := context.Background()
	const inputAPIKey = "draft-key"
	var storedHits atomic.Int32
	storedServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		storedHits.Add(1)
		_, _ = io.WriteString(writer, `{"data":[]}`)
	}))
	defer storedServer.Close()

	var authorization atomic.Value
	authorization.Store("")
	draftServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		authorization.Store(request.Header.Get("Authorization"))
		_, _ = io.WriteString(writer, `{"data":[]}`)
	}))
	defer draftServer.Close()

	service := newTestService(test, nil, test.TempDir())
	stored, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "已保存账号", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat,
		BaseURL: storedServer.URL, APIKey: "stored-key",
	})
	if err != nil {
		test.Fatal(err)
	}
	input := generation.PingProviderInput{
		ProviderID: stored.ID, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat,
		BaseURL: draftServer.URL, APIKey: inputAPIKey,
	}
	result, err := service.PingProviderInput(ctx, input)
	if err != nil || !result.OK {
		test.Fatalf("draft ping result = %#v, err = %v", result, err)
	}
	if got, _ := authorization.Load().(string); got != "Bearer "+inputAPIKey {
		test.Fatalf("draft credential = %q, want Bearer %s", got, inputAPIKey)
	}

	input.APIKey = ""
	result, err = service.PingProviderInput(ctx, input)
	if err != nil || !result.OK {
		test.Fatalf("credential-less ping result = %#v, err = %v", result, err)
	}
	if got, _ := authorization.Load().(string); got != "" {
		test.Fatalf("credential-less ping sent %q", got)
	}

	result, err = service.PingProviderInput(ctx, generation.PingProviderInput{ProviderID: stored.ID})
	if !errors.Is(err, generation.ErrInvalidProviderConfig) || result.OK {
		test.Fatalf("stored-only input result = %#v, err = %v", result, err)
	}
	if storedHits.Load() != 0 {
		test.Fatalf("stored provider was pinged %d times", storedHits.Load())
	}
}
