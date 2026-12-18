package generation_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestTransitionalPingDiscoveryAndOptions(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetFault("/v1/get_voice", testkit.MiniMaxFault{
		Status: http.StatusOK,
		Body:   `{"base_resp":{"status_code":0,"success":true,"status_msg":""},"system_voice":[{"voice_id":"sys-a","voice_name":"系统 A"}],"voice_cloning":[{"voice_id":"sys-a","voice_name":"重复"},{"voice_id":"clone-b","voice_name":"克隆 B"}]}`,
	})
	service := newTestService(t, nil, t.TempDir())
	provider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "探活账号", PresetID: "minimax", BaseURL: fake.URL(), APIKey: "ping-key-978921",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "speech-2.8-turbo", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	pingInput := generation.PingProviderInput{
		ProviderID: provider.ID, PresetID: "minimax", BaseURL: fake.URL(),
		APIKeyMode: generation.DraftAPIKeyModeStored,
	}
	if result, err := service.PingProvider(ctx, pingInput); err != nil || result.Status != generation.PingStatusPassed ||
		len(result.Items) != 1 || result.Items[0].ProbeKey != "minimax:account" {
		t.Fatalf("ping = %#v, %v", result, err)
	}
	if len(fake.Requests("/v1/get_voice")) != 1 || fake.Requests("/v1/get_voice")[0].Auth != "Bearer ping-key-978921" {
		t.Fatalf("ping requests = %#v", fake.Requests("/v1/get_voice"))
	}
	if _, err := service.PingProvider(ctx, generation.PingProviderInput{
		PresetID: "minimax", SiteID: "cn", APIKeyMode: generation.DraftAPIKeyModeStored,
	}); !errors.Is(err, generation.ErrInvalidProviderConfig) || appErrorCode(t, err).Code != "provider_reuse_key_requires_saved" {
		t.Fatalf("stored without provider err = %v", err)
	}
	if _, err := service.PingProvider(ctx, generation.PingProviderInput{
		PresetID: "minimax", SiteID: "moon", APIKeyMode: generation.DraftAPIKeyModeInline,
	}); !errors.Is(err, generation.ErrInvalidProviderConfig) ||
		appErrorCode(t, err).Code != "provider_invalid_site" {
		t.Fatalf("invalid site err = %v", err)
	}

	offline, err := service.ListOptions(ctx, provider.ID, "speech-2.8-turbo", "voice_id", false)
	noErr(t, err)
	if offline.Source != generation.DynamicOptionsSourceBuiltin || offline.CachedAt != 0 || !offline.AllowCustomValue ||
		!slices.Contains(optionValuesOf(offline), "male-qn-qingse") || offline.Options[0].FallbackLabel != "Youth Male" {
		t.Fatalf("offline options = %#v", offline)
	}
	refreshed, err := service.ListOptions(ctx, provider.ID, "speech-2.8-turbo", "voice_id", true)
	noErr(t, err)
	if refreshed.Source != generation.DynamicOptionsSourceRemote || !slices.Equal(optionValuesOf(refreshed), []string{"sys-a", "clone-b"}) ||
		refreshed.Options[0].Label != "系统 A" || refreshed.Options[1].Label != "克隆 B" || !refreshed.AllowCustomValue {
		t.Fatalf("refreshed options = %#v", refreshed)
	}
	cached, err := service.ListOptions(ctx, provider.ID, "speech-2.8-turbo", "voice_id", false)
	noErr(t, err)
	if cached.Source != generation.DynamicOptionsSourceCache || cached.CachedAt == 0 ||
		!slices.Equal(optionValuesOf(cached), []string{"sys-a", "clone-b"}) {
		t.Fatalf("cached options = %#v", cached)
	}
	if _, err := service.ListOptions(ctx, provider.ID, "speech-2.8-turbo", "emotion", false); !errors.Is(err, generation.ErrUnsupportedOptions) {
		t.Fatalf("unsupported option err = %v", err)
	}
	if _, err := service.ListOptions(ctx, "missing", "speech-2.8-turbo", "voice_id", false); !errors.Is(err, generation.ErrProviderNotFound) {
		t.Fatalf("missing provider options err = %v", err)
	}
	if _, err := service.ListOptions(ctx, provider.ID, "missing-model", "voice_id", false); !errors.Is(err, generation.ErrModelNotFound) {
		t.Fatalf("missing model options err = %v", err)
	}

	discover, err := service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
		PresetID: "minimax", SiteID: "cn", APIKeyMode: generation.DraftAPIKeyModeInline,
	})
	noErr(t, err)
	if discover.Supported || discover.Complete || len(discover.Models) != 0 || discover.CachedAt != 0 {
		t.Fatalf("discover = %#v", discover)
	}

	// 失败与非回环隔离
	failing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"base_resp":{"status_code":1004,"status_msg":"invalid api key"}}`)
	}))
	t.Cleanup(failing.Close)
	failingProvider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "失败账号", PresetID: "minimax", BaseURL: failing.URL, APIKey: "bad-key",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	failingPing, err := service.PingProvider(ctx, generation.PingProviderInput{
		ProviderID: failingProvider.ID, PresetID: "minimax", BaseURL: failing.URL,
		APIKeyMode: generation.DraftAPIKeyModeStored,
	})
	noErr(t, err)
	if failingPing.Status != generation.PingStatusFailed || len(failingPing.Items) != 1 ||
		failingPing.Items[0].Status != generation.PingStatusFailed || failingPing.Items[0].Error == nil ||
		failingPing.Items[0].Error.Code != "auth_failed" {
		t.Fatalf("failing ping = %#v", failingPing)
	}
	external := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "外网账号", PresetID: "minimax", BaseURL: "https://example.com", APIKey: "x",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	externalPing, err := service.PingProvider(ctx, generation.PingProviderInput{
		ProviderID: external.ID, PresetID: "minimax", BaseURL: "https://example.com",
		APIKeyMode: generation.DraftAPIKeyModeStored,
	})
	noErr(t, err)
	if externalPing.Status != generation.PingStatusFailed || len(externalPing.Items) != 1 ||
		externalPing.Items[0].Error == nil || externalPing.Items[0].Error.Code != platform.ErrLoopbackOnly.Code {
		t.Fatalf("loopback ping = %#v", externalPing)
	}
}

func optionValuesOf(result generation.DynamicOptionsResult) []string {
	values := make([]string, 0, len(result.Options))
	for _, option := range result.Options {
		values = append(values, option.Value)
	}
	return values
}

func TestStoredAPIKeyRejectsCrossOriginDraft(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	savedServer := testkit.NewMiniMaxFakeServer(t)
	draftServer := testkit.NewMiniMaxFakeServer(t)
	service := newTestService(t, nil, t.TempDir())
	saved := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "原站点账号", PresetID: "minimax", BaseURL: savedServer.URL(), APIKey: "saved-origin-key",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	_, err := service.PingProvider(ctx, generation.PingProviderInput{
		ProviderID: saved.ID, PresetID: "minimax", BaseURL: draftServer.URL(),
		APIKeyMode: generation.DraftAPIKeyModeStored,
	})
	if !errors.Is(err, generation.ErrInvalidProviderConfig) ||
		appErrorCode(t, err).Code != "provider_reuse_key_origin_mismatch" {
		t.Fatalf("stored cross-origin ping err = %v", err)
	}
	if len(savedServer.Requests("")) != 0 || len(draftServer.Requests("")) != 0 {
		t.Fatalf("cross-origin stored ping sent requests: saved=%#v draft=%#v",
			savedServer.Requests(""), draftServer.Requests(""))
	}
	inline, err := service.PingProvider(ctx, generation.PingProviderInput{
		ProviderID: saved.ID, PresetID: "minimax", BaseURL: draftServer.URL(),
		APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "explicit-inline-key",
	})
	noErr(t, err)
	if inline.Status != generation.PingStatusPassed || len(inline.Items) != 1 {
		t.Fatalf("inline cross-origin ping = %#v", inline)
	}
	requests := draftServer.Requests("/v1/get_voice")
	if len(requests) != 1 || requests[0].Auth != "Bearer explicit-inline-key" {
		t.Fatalf("inline cross-origin ping requests = %#v", requests)
	}
	if len(savedServer.Requests("")) != 0 {
		t.Fatalf("saved origin received unexpected requests: %#v", savedServer.Requests(""))
	}
}
