package generation_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type optionsProtocol struct {
	mu     sync.Mutex
	listFn func(ctx context.Context, conn generation.Connection, modelID, paramKey string) ([]generation.ParamOption, error)
}

func (*optionsProtocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: "optprovider", NamespaceName: "Opt Provider", ProtocolID: "opt-audio", DisplayName: "Opt Audio",
		NodeKind: generation.NodeKindAudio,
		CommonCapabilities: generation.Capabilities{
			Modes: []generation.ModeSpec{{
				ID: "tts", Roles: map[string][]string{"reference": {"text"}},
				RoleRules: map[string]generation.RoleRule{}, RoleMeta: map[string]generation.RoleMetadata{},
				Limits: map[string]int{}, ParamOverrides: map[string]generation.ParamOverride{},
			}},
			Parameters: []generation.ParamSpec{{
				Key: "voice_id", Kind: generation.ParamKindSearchableSelect, Placement: generation.ParamPlacementPrimary,
				Options: []generation.ParamOption{{Value: "builtin-voice", FallbackLabel: "Builtin Voice"}},
				Default: "builtin-voice", DynamicOptions: true, AllowCustomValue: true,
			}},
			Constraints: []generation.ParamConstraint{},
		},
	}
}

func (*optionsProtocol) Submit(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
	return generation.SubmitOutcome{}, nil
}

func (protocol *optionsProtocol) ListOptions(ctx context.Context, conn generation.Connection, modelID, paramKey string) ([]generation.ParamOption, error) {
	protocol.mu.Lock()
	fn := protocol.listFn
	protocol.mu.Unlock()
	if fn == nil {
		return nil, errors.New("unset listFn")
	}
	return fn(ctx, conn, modelID, paramKey)
}

func (protocol *optionsProtocol) setList(fn func(ctx context.Context, conn generation.Connection, modelID, paramKey string) ([]generation.ParamOption, error)) {
	protocol.mu.Lock()
	protocol.listFn = fn
	protocol.mu.Unlock()
}

func newOptionsService(t *testing.T, protocol *optionsProtocol) *generation.Service {
	t.Helper()
	dataDir := t.TempDir()
	service := generation.New(nil, nil, dataDir)
	reg := service.Registry()
	noErr(t, reg.RegisterMediaProtocol(protocol))
	caps := protocol.Spec().CommonCapabilities
	noErr(t, reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{
		Namespace: "optprovider", NamespaceName: "Opt Provider", ModelID: "opt-model", DisplayName: "Opt Model",
		NodeKind: generation.NodeKindAudio, ProtocolBinding: "protocol/optprovider/opt-audio", Capabilities: caps,
	}))
	noErr(t, reg.RegisterPreset(generation.Preset{
		ID: "opt-preset", Name: "Opt Preset", DefaultBaseURL: "http://127.0.0.1:9/v1",
		SupportedNodeKinds: []string{generation.NodeKindAudio},
		BuiltinModels: []generation.PresetBuiltinModel{{
			ModelID: "opt-model", NodeKind: generation.NodeKindAudio, Binding: "model/optprovider/opt-model",
		}},
	}))
	noErr(t, reg.Freeze())
	noErr(t, service.LoadProviders())
	return service
}

func createOptionsProvider(t *testing.T, service *generation.Service, name string) generation.ProviderSummary {
	t.Helper()
	return mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: name, PresetID: "opt-preset", APIKey: "opt-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "opt-model", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
}

func TestListOptionsFourParamCacheAndFallbackChain(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	protocol := &optionsProtocol{}
	service := newOptionsService(t, protocol)
	provider := createOptionsProvider(t, service, "Opt 1")

	builtin, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", false)
	noErr(t, err)
	if builtin.Source != generation.DynamicOptionsSourceBuiltin || builtin.CachedAt != 0 || !builtin.AllowCustomValue ||
		len(builtin.Options) != 1 || builtin.Options[0].Value != "builtin-voice" || builtin.Options[0].FallbackLabel != "Builtin Voice" {
		t.Fatalf("builtin options = %#v", builtin)
	}

	protocol.setList(func(context.Context, generation.Connection, string, string) ([]generation.ParamOption, error) {
		return []generation.ParamOption{{Value: "remote-1", Label: "Remote 1"}}, nil
	})
	remote, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", true)
	noErr(t, err)
	if remote.Source != generation.DynamicOptionsSourceRemote || remote.CachedAt == 0 || remote.RefreshError != nil ||
		len(remote.Options) != 1 || remote.Options[0].Value != "remote-1" || remote.Options[0].Label != "Remote 1" {
		t.Fatalf("remote options = %#v", remote)
	}
	cached, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", false)
	noErr(t, err)
	if cached.Source != generation.DynamicOptionsSourceCache || cached.CachedAt != remote.CachedAt ||
		len(cached.Options) != 1 || cached.Options[0].Value != "remote-1" || !cached.AllowCustomValue {
		t.Fatalf("cached options = %#v", cached)
	}

	protocol.setList(func(context.Context, generation.Connection, string, string) ([]generation.ParamOption, error) {
		return nil, &generation.TaskError{Code: "rate_limited", Retryable: true}
	})
	fallbackCache, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", true)
	noErr(t, err)
	if fallbackCache.Source != generation.DynamicOptionsSourceCache || fallbackCache.CachedAt != remote.CachedAt ||
		fallbackCache.RefreshError == nil || fallbackCache.RefreshError.Code != "rate_limited" ||
		len(fallbackCache.Options) != 1 || fallbackCache.Options[0].Value != "remote-1" {
		t.Fatalf("cache fallback = %#v", fallbackCache)
	}

	cold := createOptionsProvider(t, service, "Opt Cold")
	protocol.setList(func(context.Context, generation.Connection, string, string) ([]generation.ParamOption, error) {
		return nil, &generation.TaskError{Code: "remote_timeout", Retryable: true}
	})
	fallbackBuiltin, err := service.ListOptions(ctx, cold.ID, "opt-model", "voice_id", true)
	noErr(t, err)
	if fallbackBuiltin.Source != generation.DynamicOptionsSourceBuiltin || fallbackBuiltin.CachedAt != 0 ||
		fallbackBuiltin.RefreshError == nil || fallbackBuiltin.RefreshError.Code != "remote_timeout" ||
		len(fallbackBuiltin.Options) != 1 || fallbackBuiltin.Options[0].Value != "builtin-voice" {
		t.Fatalf("builtin fallback = %#v", fallbackBuiltin)
	}
	protocol.setList(func(context.Context, generation.Connection, string, string) ([]generation.ParamOption, error) {
		return []generation.ParamOption{}, nil
	})
	emptyFallback, err := service.ListOptions(ctx, cold.ID, "opt-model", "voice_id", true)
	noErr(t, err)
	if emptyFallback.Source != generation.DynamicOptionsSourceBuiltin || emptyFallback.RefreshError == nil ||
		emptyFallback.RefreshError.Code != "empty_options" || len(emptyFallback.Options) != 1 {
		t.Fatalf("empty remote fallback = %#v", emptyFallback)
	}

	if _, err := service.ListOptions(ctx, provider.ID, "opt-model", "emotion", false); !errors.Is(err, generation.ErrUnsupportedOptions) {
		t.Fatalf("unsupported param err = %v", err)
	}
	if _, err := service.ListOptions(ctx, "missing-provider", "opt-model", "voice_id", false); !errors.Is(err, generation.ErrProviderNotFound) {
		t.Fatalf("missing provider err = %v", err)
	}
	if _, err := service.ListOptions(ctx, provider.ID, "missing-model", "voice_id", false); !errors.Is(err, generation.ErrModelNotFound) {
		t.Fatalf("missing model err = %v", err)
	}
}

func TestListOptionsBindingFingerprintRebindAndInFlightRejection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	protocol := &optionsProtocol{}
	service := newOptionsService(t, protocol)
	provider := createOptionsProvider(t, service, "Opt Rebind")

	protocol.setList(func(context.Context, generation.Connection, string, string) ([]generation.ParamOption, error) {
		return []generation.ParamOption{{Value: "bound-model-voice"}}, nil
	})
	first, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", true)
	noErr(t, err)
	if first.Source != generation.DynamicOptionsSourceRemote {
		t.Fatalf("initial refresh = %#v", first)
	}
	rebind := func(binding string) {
		t.Helper()
		_, updateErr := service.UpdateProvider(ctx, generation.UpdateProviderInput{
			ID: provider.ID, Name: provider.Name, BaseURL: "http://127.0.0.1:9/v1", APIKeyMode: generation.UpdateAPIKeyModeKeep,
			Models: []generation.ProviderModelInput{{
				ModelID: "opt-model", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceManual,
				Enabled: true, Binding: binding,
			}},
		})
		noErr(t, updateErr)
	}
	rebind("protocol/optprovider/opt-audio")
	afterRebind, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", false)
	noErr(t, err)
	if afterRebind.Source != generation.DynamicOptionsSourceBuiltin {
		t.Fatalf("rebind should miss old binding cache: %#v", afterRebind)
	}

	rebind("model/optprovider/opt-model")
	entered := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	protocol.setList(func(ctx context.Context, _ generation.Connection, _, _ string) ([]generation.ParamOption, error) {
		close(entered)
		select {
		case <-release:
			return []generation.ParamOption{{Value: "stale-voice"}}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	refreshDone := make(chan generation.DynamicOptionsResult, 1)
	refreshErr := make(chan error, 1)
	go func() {
		result, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", true)
		if err != nil {
			refreshErr <- err
			return
		}
		refreshDone <- result
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("remote refresh did not start")
	}
	updateDone := make(chan error, 1)
	go func() {
		_, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
			ID: provider.ID, Name: provider.Name, BaseURL: "http://127.0.0.1:9/v1", APIKeyMode: generation.UpdateAPIKeyModeKeep,
			Models: []generation.ProviderModelInput{{
				ModelID: "opt-model", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceManual,
				Enabled: true, Binding: "protocol/optprovider/opt-audio",
			}},
		})
		updateDone <- err
	}()
	select {
	case err := <-updateDone:
		noErr(t, err)
	case <-time.After(3 * time.Second):
		t.Fatal("provider update blocked while ListOptions remote request was in flight")
	}
	releaseOnce.Do(func() { close(release) })
	select {
	case err := <-refreshErr:
		if !errors.Is(err, generation.ErrProviderChanged) {
			t.Fatalf("stale refresh err = %v, want ErrProviderChanged", err)
		}
	case staleResult := <-refreshDone:
		t.Fatalf("stale refresh unexpectedly succeeded: %#v", staleResult)
	case <-time.After(3 * time.Second):
		t.Fatal("stale refresh did not finish")
	}
	afterRace, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", false)
	noErr(t, err)
	if afterRace.Source != generation.DynamicOptionsSourceBuiltin {
		t.Fatalf("stale in-flight response polluted rebound cache: %#v", afterRace)
	}
}

func TestListOptionsPassesCallerModelIDToProtocol(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	protocol := &optionsProtocol{}
	service := newOptionsService(t, protocol)
	provider := createOptionsProvider(t, service, "Opt Alias")
	_, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, PresetID: "opt-preset", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "caller-alias", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceManual,
			Enabled: true, Binding: "model/optprovider/opt-model",
		}},
	})
	noErr(t, err)
	type call struct {
		conn    generation.Connection
		modelID string
		param   string
	}
	calls := make(chan call, 1)
	protocol.setList(func(_ context.Context, conn generation.Connection, modelID, paramKey string) ([]generation.ParamOption, error) {
		calls <- call{conn: conn, modelID: modelID, param: paramKey}
		return []generation.ParamOption{{Value: "alias-voice"}}, nil
	})
	result, err := service.ListOptions(ctx, provider.ID, "caller-alias", "voice_id", true)
	noErr(t, err)
	if result.Source != generation.DynamicOptionsSourceRemote || len(result.Options) != 1 || result.Options[0].Value != "alias-voice" {
		t.Fatalf("alias options = %#v", result)
	}
	got := <-calls
	if got.modelID != "caller-alias" || got.param != "voice_id" {
		t.Fatalf("protocol call = %#v", got)
	}
}

func TestListOptionsRejectsDriftOnRefreshError(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	protocol := &optionsProtocol{}
	service := newOptionsService(t, protocol)
	provider := createOptionsProvider(t, service, "Opt Error Drift")
	entered := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	protocol.setList(func(ctx context.Context, _ generation.Connection, _, _ string) ([]generation.ParamOption, error) {
		close(entered)
		select {
		case <-release:
			return nil, platform.NewAppError("remote_auth_failed", nil)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	type outcome struct {
		result generation.DynamicOptionsResult
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		result, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", true)
		done <- outcome{result: result, err: err}
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("remote refresh did not start")
	}
	_, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: "改名触发配置变化", PresetID: "opt-preset",
		APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "rotated-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "opt-model", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	noErr(t, err)
	releaseOnce.Do(func() { close(release) })
	select {
	case got := <-done:
		if !errors.Is(got.err, generation.ErrProviderChanged) {
			t.Fatalf("drifted refresh error = %v, want ErrProviderChanged", got.err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("drifted refresh did not finish")
	}
}

func TestListOptionsProtectedModeAndRefreshErrorPayload(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	protocol := &optionsProtocol{}
	service := newOptionsService(t, protocol)
	provider := createOptionsProvider(t, service, "Opt Protected")
	protocol.setList(func(context.Context, generation.Connection, string, string) ([]generation.ParamOption, error) {
		return nil, platform.NewAppError("remote_auth_failed", map[string]string{"status": "401"})
	})
	result, err := service.ListOptions(ctx, provider.ID, "opt-model", "voice_id", true)
	noErr(t, err)
	if result.Source != generation.DynamicOptionsSourceBuiltin || result.RefreshError == nil ||
		result.RefreshError.Code != "remote_auth_failed" || result.RefreshError.Params["status"] != "401" {
		t.Fatalf("refresh error payload = %#v", result)
	}
}
