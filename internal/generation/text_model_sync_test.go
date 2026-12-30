package generation_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type modelsDevRefreshServer struct {
	mu     sync.Mutex
	body   string
	server *httptest.Server
}

func newModelsDevRefreshServer(t *testing.T, body string) *modelsDevRefreshServer {
	t.Helper()
	fixture := &modelsDevRefreshServer{body: body}
	fixture.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet {
			writer.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		fixture.mu.Lock()
		current := fixture.body
		fixture.mu.Unlock()
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, current)
	}))
	t.Cleanup(fixture.server.Close)
	return fixture
}

func (fixture *modelsDevRefreshServer) set(body string) {
	fixture.mu.Lock()
	fixture.body = body
	fixture.mu.Unlock()
}

func modelsDevRawPayload(t *testing.T, providerID, npm, modelID, name string, vision, reasoning bool, efforts []string, defaultEffort string, maxOutput int) string {
	t.Helper()
	model := map[string]any{
		"id":   modelID,
		"name": name,
		"modalities": map[string]any{
			"input":  []string{"text", "image"},
			"output": []string{"text"},
		},
		"limit": map[string]any{"output": maxOutput},
	}
	if !vision {
		model["modalities"] = map[string]any{"input": []string{"text"}, "output": []string{"text"}}
	}
	if reasoning {
		model["reasoning"] = true
		model["reasoning_options"] = []map[string]any{{
			"type": "effort", "values": efforts, "default": defaultEffort,
		}}
	}
	raw, err := json.Marshal(map[string]any{
		providerID: map[string]any{
			"npm":    npm,
			"models": map[string]any{modelID: model},
		},
	})
	noErr(t, err)
	return string(raw)
}

func newRefreshCatalogService(t *testing.T, dataDir string, server *modelsDevRefreshServer, now func() time.Time) (*generation.Service, *llm.ModelsDevCatalog) {
	t.Helper()
	service := generation.New(nil, testkit.NewChanges(t), dataDir)
	catalog, err := llm.Register(service.Registry(), llm.Options{
		DataDir:      dataDir,
		HTTPClient:   server.server.Client(),
		ModelsDevURL: server.server.URL,
		Now:          now,
	})
	noErr(t, err)
	noErr(t, minimax.Register(service.Registry(), minimax.Options{DataDir: dataDir}))
	noErr(t, service.Registry().Freeze())
	noErr(t, service.LoadProviders())
	return service, catalog
}

func decodePersistedProviderConfig(t *testing.T, dataDir string) generation.ProviderConfigFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	var decoded generation.ProviderConfigFile
	noErr(t, json.Unmarshal(raw, &decoded))
	return decoded
}

func TestSyncTextModelBaselinesPersistsOnlineChangesOnly(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"deepseek-x": modelsDevTestModel("deepseek-x", "DeepSeek X v2", true, true, []string{"low", "high", "xhigh", "max"}, "high", 16384, generation.BindingLLMOpenAIChat),
	})
	writeProvidersFixture(t, dataDir, []generation.Provider{
		{
			ID: "prov-b", Name: "供应商 B", BaseURL: "https://b.sync.example/v1", APIKey: "key-b",
			UpdatedAt: 222,
			Models: []generation.ModelEntry{
				{
					ModelID: "writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
					Enabled: true, Binding: generation.BindingLLMOpenAIChat,
					Text: &generation.TextModelConfig{
						SameAs: "deepseek-x",
						Baseline: &generation.TextCapabilities{
							Vision: false, Reasoning: true,
							SupportedEfforts: []generation.ReasoningEffort{"low", "high", "max"},
							DefaultEffort:    "high", MaxOutputTokens: 8192,
						},
						Overrides: &generation.TextOverrides{
							Vision:          boolPtr(false),
							DisabledEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow},
						},
					},
				},
				{
					ModelID: "missing-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
					Enabled: true, Binding: generation.BindingLLMOpenAIChat,
					Text: &generation.TextModelConfig{
						SameAs: "ghost-ref",
						Baseline: &generation.TextCapabilities{
							Vision: true, Reasoning: true,
							SupportedEfforts: []generation.ReasoningEffort{"high"},
							DefaultEffort:    "high", MaxOutputTokens: 4096,
						},
						Overrides: &generation.TextOverrides{Reasoning: boolPtr(false)},
					},
				},
				{
					ModelID: "manual-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
					Enabled: true, Binding: generation.BindingLLMOpenAIChat,
					Text: &generation.TextModelConfig{Overrides: &generation.TextOverrides{Reasoning: boolPtr(true)}},
				},
				{
					ModelID: "video-one", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual,
					Enabled: true, Binding: "protocol/minimax/video-v2",
				},
			},
		},
		{
			ID: "prov-a", Name: "供应商 A", BaseURL: "https://a.sync.example/v1", APIKey: "key-a",
			UpdatedAt: 111,
		},
	})
	initialPrimary, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	changes := testkit.NewChanges(t)
	recorder := testkit.NewChangeRecorder(t, changes)
	service := newRegisteredService(t, nil, changes, dataDir)

	noErr(t, service.SyncTextModelBaselines())

	events := recorder.Snapshot()
	if len(events) != 1 || events[0].Resource != platform.ProviderResource ||
		events[0].ID != "" || events[0].Kind != "models_dev_refreshed" {
		t.Fatalf("events after first sync = %#v", events)
	}
	decoded := decodePersistedProviderConfig(t, dataDir)
	if len(decoded.Providers) != 2 || decoded.Providers[0].ID != "prov-b" || decoded.Providers[1].ID != "prov-a" ||
		decoded.Providers[0].UpdatedAt != 222 || decoded.Providers[1].UpdatedAt != 111 {
		t.Fatalf("provider order or UpdatedAt changed: %#v", decoded.Providers)
	}
	modelsRaw := persistedModelsRaw(t, dataDir, "prov-b")
	writerRaw, ok := rawModelByID(modelsRaw, "writer")
	if !ok {
		t.Fatalf("persisted writer missing: %#v", modelsRaw)
	}
	writerText, ok := writerRaw["text"].(map[string]any)
	if !ok {
		t.Fatalf("persisted writer text missing: %#v", writerRaw)
	}
	baselineRaw, ok := writerText["baseline"].(map[string]any)
	if !ok || baselineRaw["max_output_tokens"] != float64(16384) || baselineRaw["vision"] != true {
		t.Fatalf("persisted writer baseline = %#v", writerText["baseline"])
	}
	supportedRaw, ok := baselineRaw["supported_efforts"].([]any)
	if !ok || len(supportedRaw) != 4 || supportedRaw[2] != "xhigh" {
		t.Fatalf("persisted writer supported_efforts = %#v", baselineRaw["supported_efforts"])
	}
	overridesRaw, ok := writerText["overrides"].(map[string]any)
	if !ok || overridesRaw["vision"] != false { // 用户覆写必须保留
		t.Fatalf("persisted writer overrides = %#v", writerText["overrides"])
	}
	disabledRaw, ok := overridesRaw["disabled_efforts"].([]any)
	if !ok || len(disabledRaw) != 1 || disabledRaw[0] != "low" {
		t.Fatalf("persisted writer disabled_efforts = %#v", overridesRaw["disabled_efforts"])
	}
	missingRaw, _ := rawModelByID(modelsRaw, "missing-writer")
	missingText := missingRaw["text"].(map[string]any)
	missingBaseline := missingText["baseline"].(map[string]any)
	if missingBaseline["max_output_tokens"] != float64(4096) || missingText["same_as"] != "ghost-ref" {
		t.Fatalf("missing reference config changed: %#v", missingText)
	}
	manualRaw, _ := rawModelByID(modelsRaw, "manual-writer")
	manualText := manualRaw["text"].(map[string]any)
	if manualText["same_as"] != nil || manualText["baseline"] != nil {
		t.Fatalf("manual model gained reference: %#v", manualText)
	}
	videoRaw, _ := rawModelByID(modelsRaw, "video-one")
	if videoRaw["text"] != nil {
		t.Fatalf("media model gained text config: %#v", videoRaw)
	}

	primaryInfo, err := os.Stat(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	backupInfo, err := os.Stat(filepath.Join(dataDir, "providers.json.bak"))
	noErr(t, err)
	if runtime.GOOS != "windows" && (primaryInfo.Mode().Perm() != 0o600 || backupInfo.Mode().Perm() != 0o600) {
		t.Fatalf("provider file modes primary=%o backup=%o", primaryInfo.Mode().Perm(), backupInfo.Mode().Perm())
	}
	backup, err := os.ReadFile(filepath.Join(dataDir, "providers.json.bak"))
	noErr(t, err)
	if string(backup) != string(initialPrimary) {
		t.Fatalf("backup did not rotate previous primary verbatim")
	}
	firstPrimary, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)

	summary := mustProviderSummary(t, service, "prov-b")
	writerView := textViewOf(t, summary, "writer")
	if writerView.SameAs != "deepseek-x" || writerView.SameAsStatus != generation.SameAsStatusResolved ||
		writerView.Baseline == nil || writerView.Baseline.MaxOutputTokens != 16384 || !writerView.Baseline.Vision ||
		!slices.Equal(effortValues(writerView.Effective.AvailableEfforts), []string{"low", "high", "xhigh", "max"}) ||
		!slices.Equal(effortValues(writerView.Effective.EnabledEfforts), []string{"high", "xhigh", "max"}) ||
		writerView.Effective.Vision || writerView.Overrides == nil ||
		!slices.Equal(writerView.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow}) {
		t.Fatalf("writer synced view = %#v", writerView)
	}
	missingView := textViewOf(t, summary, "missing-writer")
	if missingView.SameAsStatus != generation.SameAsStatusMissing || missingView.Baseline == nil ||
		missingView.Baseline.MaxOutputTokens != 4096 || missingView.Overrides == nil ||
		missingView.Overrides.Reasoning == nil || *missingView.Overrides.Reasoning {
		t.Fatalf("missing reference view = %#v", missingView)
	}
	manualView := textViewOf(t, summary, "manual-writer")
	if manualView.SameAs != "" || manualView.Baseline != nil ||
		!slices.Equal(effortValues(manualView.Effective.EnabledEfforts), []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}) {
		t.Fatalf("manual view = %#v", manualView)
	}

	// 底板未变化时不重复落盘，但仍发布刷新通知
	noErr(t, service.SyncTextModelBaselines())
	secondPrimary, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	secondBackup, err := os.ReadFile(filepath.Join(dataDir, "providers.json.bak"))
	noErr(t, err)
	if string(secondPrimary) != string(firstPrimary) || string(secondBackup) != string(initialPrimary) {
		t.Fatal("unchanged sync rewrote providers files")
	}
	events = recorder.Snapshot()
	if len(events) != 2 || events[1].Resource != platform.ProviderResource || events[1].Kind != "models_dev_refreshed" {
		t.Fatalf("events after unchanged sync = %#v", events)
	}
}

func TestSyncTextModelBaselinesSkipsEmbeddedCatalogUntilOnlineRefresh(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	writeProvidersFixture(t, dataDir, []generation.Provider{{
		ID: "prov-offline", Name: "离线供应商", BaseURL: "https://offline.sync.example/v1", APIKey: "offline-key",
		UpdatedAt: 555,
		Models: []generation.ModelEntry{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelConfig{
				SameAs: "gpt-4o",
				Baseline: &generation.TextCapabilities{
					Vision: true, Reasoning: true,
					SupportedEfforts: []generation.ReasoningEffort{"low", "high"},
					DefaultEffort:    "high", MaxOutputTokens: 999999,
				},
				Overrides: &generation.TextOverrides{Vision: boolPtr(false)},
			},
		}},
	}})
	initialPrimary, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	server := newModelsDevRefreshServer(t, modelsDevRawPayload(t, "openai", "@ai-sdk/openai", "gpt-4o", "GPT-4o Online", true, true, []string{"low", "high", "xhigh"}, "high", 12345))
	now := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	service, catalog := newRefreshCatalogService(t, dataDir, server, func() time.Time { return now })

	noErr(t, service.SyncTextModelBaselines())
	if currentPrimary, err := os.ReadFile(filepath.Join(dataDir, "providers.json")); err != nil || string(currentPrimary) != string(initialPrimary) {
		t.Fatalf("embedded sync rewrote providers.json: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "providers.json.bak")); !os.IsNotExist(err) {
		t.Fatalf("embedded sync created backup: %v", err)
	}
	beforeView := textViewOf(t, mustProviderSummary(t, service, "prov-offline"), "vip-writer")
	if beforeView.Baseline == nil || beforeView.Baseline.MaxOutputTokens != 999999 ||
		beforeView.SameAsStatus != generation.SameAsStatusResolved {
		t.Fatalf("embedded sync regressed baseline = %#v", beforeView)
	}

	var callbackErr error
	callbackCalls := 0
	catalog.SetOnRefreshed(func() {
		callbackCalls++
		callbackErr = service.SyncTextModelBaselines()
	})
	now = now.Add(25 * time.Hour)
	noErr(t, catalog.Refresh(context.Background()))
	if callbackCalls != 1 || callbackErr != nil {
		t.Fatalf("refresh callback calls=%d err=%v", callbackCalls, callbackErr)
	}
	afterView := textViewOf(t, mustProviderSummary(t, service, "prov-offline"), "vip-writer")
	if afterView.Baseline == nil || afterView.Baseline.MaxOutputTokens != 12345 ||
		!slices.Equal(effortValues(afterView.Baseline.SupportedEfforts), []string{"low", "high", "xhigh"}) ||
		!slices.Equal(effortValues(afterView.Effective.AvailableEfforts), []string{"low", "high", "xhigh"}) ||
		afterView.Effective.Vision || afterView.Overrides == nil || afterView.Overrides.Vision == nil || *afterView.Overrides.Vision {
		t.Fatalf("online refresh sync view = %#v", afterView)
	}
	if _, source, found := service.Registry().LookupExactTextModel("gpt-4o"); !found || source != generation.TextCatalogSourceOnline {
		t.Fatalf("catalog source after online refresh = found=%v source=%q", found, source)
	}
	backup, err := os.ReadFile(filepath.Join(dataDir, "providers.json.bak"))
	noErr(t, err)
	if string(backup) != string(initialPrimary) {
		t.Fatalf("online refresh backup mismatch")
	}
	decoded := decodePersistedProviderConfig(t, dataDir)
	if len(decoded.Providers) != 1 || decoded.Providers[0].UpdatedAt != 555 {
		t.Fatalf("UpdatedAt changed after online sync: %#v", decoded.Providers)
	}
}

func TestSyncTextModelBaselinesMissingReferenceAndBlacklistLifecycle(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"deepseek-x": modelsDevTestModel("deepseek-x", "DeepSeek X", false, true, []string{"low", "high", "max"}, "high", 8192, generation.BindingLLMOpenAIChat),
	})
	server := newModelsDevRefreshServer(t, modelsDevRawPayload(t, "deepseek", "@ai-sdk/openai-compatible", "deepseek-x", "DeepSeek X", false, true, []string{"low", "high", "xhigh", "max"}, "high", 8192))
	now := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	service, catalog := newRefreshCatalogService(t, dataDir, server, func() time.Time { return now })
	provider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "档位链路", BaseURL: "https://lifecycle.sync.example/v1", APIKey: "lifecycle-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{
				SameAs: "deepseek-x",
				Overrides: &generation.TextOverrides{
					DisabledEfforts: []generation.ReasoningEffort{generation.ReasoningEffortHigh, generation.ReasoningEffortLow},
				},
			},
		}},
	})
	initial := textViewOf(t, provider, "vip-writer")
	if !slices.Equal(effortValues(initial.Effective.AvailableEfforts), []string{"low", "high", "max"}) ||
		!slices.Equal(effortValues(initial.Effective.EnabledEfforts), []string{"max"}) {
		t.Fatalf("initial efforts = %#v", initial.Effective)
	}
	initialConfig := decodePersistedProviderConfig(t, dataDir)
	if len(initialConfig.Providers) != 1 {
		t.Fatalf("provider config = %#v", initialConfig.Providers)
	}
	initialUpdatedAt := initialConfig.Providers[0].UpdatedAt
	var callbackErr error
	callbackCalls := 0
	catalog.SetOnRefreshed(func() {
		callbackCalls++
		callbackErr = service.SyncTextModelBaselines()
	})
	refresh := func(payload string, times int) generation.TextModelView {
		t.Helper()
		server.set(payload)
		now = now.Add(time.Duration(times) * 25 * time.Hour)
		noErr(t, catalog.Refresh(context.Background()))
		if callbackErr != nil {
			t.Fatalf("sync callback error: %v", callbackErr)
		}
		if callbackCalls != times {
			t.Fatalf("callback calls = %d, want %d", callbackCalls, times)
		}
		return textViewOf(t, mustProviderSummary(t, service, provider.ID), "vip-writer")
	}

	// 上游新增 xhigh：新档位自动启用，原隐藏集合保留
	withXHigh := refresh(modelsDevRawPayload(t, "deepseek", "@ai-sdk/openai-compatible", "deepseek-x", "DeepSeek X", false, true, []string{"low", "high", "xhigh", "max"}, "high", 9000), 1)
	if !slices.Equal(effortValues(withXHigh.Effective.AvailableEfforts), []string{"low", "high", "xhigh", "max"}) ||
		!slices.Equal(effortValues(withXHigh.Effective.EnabledEfforts), []string{"xhigh", "max"}) ||
		!slices.Equal(withXHigh.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) ||
		withXHigh.Baseline.MaxOutputTokens != 9000 {
		t.Fatalf("xhigh added view = %#v", withXHigh)
	}

	// 上游删减至与隐藏集合重合：差集为空安全回退全部当前可用档位并保留原禁用集合
	shrunk := refresh(modelsDevRawPayload(t, "deepseek", "@ai-sdk/openai-compatible", "deepseek-x", "DeepSeek X", false, true, []string{"low", "high"}, "high", 7000), 2)
	if !slices.Equal(effortValues(shrunk.Effective.AvailableEfforts), []string{"low", "high"}) ||
		!slices.Equal(effortValues(shrunk.Effective.EnabledEfforts), []string{"low", "high"}) ||
		shrunk.Effective.DefaultEffort != generation.ReasoningEffortHigh ||
		!slices.Equal(shrunk.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) ||
		shrunk.Baseline.MaxOutputTokens != 7000 {
		t.Fatalf("shrunk view = %#v", shrunk)
	}

	// 上游恢复档位后还原用户隐藏选择
	restored := refresh(modelsDevRawPayload(t, "deepseek", "@ai-sdk/openai-compatible", "deepseek-x", "DeepSeek X", false, true, []string{"low", "high", "max"}, "high", 8192), 3)
	if !slices.Equal(effortValues(restored.Effective.AvailableEfforts), []string{"low", "high", "max"}) ||
		!slices.Equal(effortValues(restored.Effective.EnabledEfforts), []string{"max"}) ||
		restored.Effective.DefaultEffort != generation.ReasoningEffortMax ||
		!slices.Equal(restored.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) {
		t.Fatalf("restored view = %#v", restored)
	}

	// 上游临时移除目标：状态切 missing 且保留原 baseline 与 overrides
	missing := refresh(modelsDevRawPayload(t, "other", "@ai-sdk/openai-compatible", "unrelated-model", "Unrelated", false, false, nil, "", 100), 4)
	if missing.SameAs != "deepseek-x" || missing.SameAsStatus != generation.SameAsStatusMissing ||
		missing.Baseline == nil || missing.Baseline.MaxOutputTokens != 8192 ||
		!slices.Equal(effortValues(missing.Baseline.SupportedEfforts), []string{"low", "high", "max"}) ||
		!slices.Equal(effortValues(missing.Effective.EnabledEfforts), []string{"max"}) ||
		!slices.Equal(missing.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) {
		t.Fatalf("missing view = %#v", missing)
	}
	missingConfig := decodePersistedProviderConfig(t, dataDir)
	missingBaseline := missingConfig.Providers[0].Models[0].Text.Baseline
	if missingBaseline == nil || missingBaseline.MaxOutputTokens != 8192 {
		t.Fatalf("missing persisted baseline = %#v", missingBaseline)
	}

	// 上游重新收录后自动恢复 resolved 并继续同步新 baseline
	recovered := refresh(modelsDevRawPayload(t, "deepseek", "@ai-sdk/openai-compatible", "deepseek-x", "DeepSeek X", false, true, []string{"low", "high", "max"}, "high", 4096), 5)
	if recovered.SameAsStatus != generation.SameAsStatusResolved || recovered.Baseline == nil ||
		recovered.Baseline.MaxOutputTokens != 4096 ||
		!slices.Equal(effortValues(recovered.Effective.EnabledEfforts), []string{"max"}) {
		t.Fatalf("recovered view = %#v", recovered)
	}
	finalConfig := decodePersistedProviderConfig(t, dataDir)
	if finalConfig.Providers[0].UpdatedAt != initialUpdatedAt {
		t.Fatalf("UpdatedAt changed across background sync: got %d want %d", finalConfig.Providers[0].UpdatedAt, initialUpdatedAt)
	}
	if finalConfig.Providers[0].Models[0].Text.Baseline.MaxOutputTokens != 4096 {
		t.Fatalf("recovered persisted baseline = %#v", finalConfig.Providers[0].Models[0].Text.Baseline)
	}
}

func TestSyncTextModelBaselinesSkipsReadOnlyProtectedAndStillPublishes(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	primaryPath := filepath.Join(dataDir, "providers.json")
	backupPath := filepath.Join(dataDir, "providers.json.bak")
	primaryRaw := []byte(`{"schema_version": 1, "providers": [`)
	backupRaw := []byte(`{"schema_version": 0, "providers": []}`)
	noErr(t, os.WriteFile(primaryPath, primaryRaw, 0o600))
	noErr(t, os.WriteFile(backupPath, backupRaw, 0o600))
	changes := testkit.NewChanges(t)
	recorder := testkit.NewChangeRecorder(t, changes)
	service := newRegisteredService(t, nil, changes, dataDir)
	state, err := service.GetProvidersState(context.Background())
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReadOnlyProtected || state.Protection == nil {
		t.Fatalf("expected protected state, got %#v", state)
	}

	noErr(t, service.SyncTextModelBaselines())

	afterState, err := service.GetProvidersState(context.Background())
	noErr(t, err)
	if afterState.Status != generation.ProviderStoreStatusReadOnlyProtected || afterState.Protection == nil ||
		len(afterState.Providers) != 0 {
		t.Fatalf("protected state changed: %#v", afterState)
	}
	currentPrimary, err := os.ReadFile(primaryPath)
	noErr(t, err)
	currentBackup, err := os.ReadFile(backupPath)
	noErr(t, err)
	if string(currentPrimary) != string(primaryRaw) || string(currentBackup) != string(backupRaw) {
		t.Fatal("protected sync modified provider config files")
	}
	entries, err := os.ReadDir(dataDir)
	noErr(t, err)
	if len(entries) != 2 {
		t.Fatalf("protected sync created extra files: %#v", entries)
	}
	events := recorder.Snapshot()
	if len(events) != 1 || events[0].Resource != platform.ProviderResource ||
		events[0].ID != "" || events[0].Kind != "models_dev_refreshed" {
		t.Fatalf("protected sync events = %#v", events)
	}
}

func TestSyncTextModelBaselinesPersistFailureKeepsOldBaseline(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	noErr(t, os.MkdirAll(dataDir, 0o700))
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"deepseek-x": modelsDevTestModel("deepseek-x", "DeepSeek X v2", false, true, []string{"low", "high", "xhigh"}, "high", 16384, generation.BindingLLMOpenAIChat),
	})
	writeProvidersFixture(t, dataDir, []generation.Provider{{
		ID: "prov-fail", Name: "落盘失败", BaseURL: "https://fail.sync.example/v1", APIKey: "fail-key",
		Models: []generation.ModelEntry{{
			ModelID: "writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelConfig{
				SameAs: "deepseek-x",
				Baseline: &generation.TextCapabilities{
					Vision: false, Reasoning: true,
					SupportedEfforts: []generation.ReasoningEffort{"low", "high"},
					DefaultEffort:    "high", MaxOutputTokens: 8192,
				},
				Overrides: &generation.TextOverrides{Vision: boolPtr(false)},
			},
		}},
	}})
	initialPrimary, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	service := newRegisteredService(t, nil, testkit.NewChanges(t), dataDir)
	blockedDir := filepath.Join(root, "data-blocked")
	noErr(t, os.Rename(dataDir, blockedDir))
	noErr(t, os.WriteFile(dataDir, []byte("blocked"), 0o600))
	restored := false
	defer func() {
		if restored {
			return
		}
		_ = os.Remove(dataDir)
		_ = os.Rename(blockedDir, dataDir)
	}()

	if err := service.SyncTextModelBaselines(); err == nil {
		t.Fatal("sync should return persist error")
	}
	summary := mustProviderSummary(t, service, "prov-fail")
	view := textViewOf(t, summary, "writer")
	if view.Baseline == nil || view.Baseline.MaxOutputTokens != 8192 ||
		!slices.Equal(effortValues(view.Effective.AvailableEfforts), []string{"low", "high"}) ||
		view.Overrides == nil || view.Overrides.Vision == nil || *view.Overrides.Vision {
		t.Fatalf("failed persist mutated in-memory baseline: %#v", view)
	}
	noErr(t, os.Remove(dataDir))
	noErr(t, os.Rename(blockedDir, dataDir))
	restored = true
	restoredPrimary, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	if string(restoredPrimary) != string(initialPrimary) {
		t.Fatal("failed persist modified providers.json")
	}
}

func TestSyncTextModelBaselinesDoesNotAcquireSQLiteWriteScope(t *testing.T) {
	t.Parallel()
	store := newTaskStore(t)
	service := newRegisteredService(t, store, testkit.NewChanges(t), t.TempDir())
	ctx := context.Background()
	locked := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseWrite := func() {
		releaseOnce.Do(func() { close(release) })
	}
	writerResult := make(chan error, 1)
	go func() {
		writerResult <- store.WithWrite(ctx, func(context.Context) error {
			close(locked)
			<-release
			return nil
		})
	}()
	<-locked
	defer releaseWrite()
	syncDone := make(chan error, 1)
	go func() { syncDone <- service.SyncTextModelBaselines() }()
	select {
	case err := <-syncDone:
		noErr(t, err)
	case <-time.After(2 * time.Second):
		t.Fatal("SyncTextModelBaselines blocked on SQLite write lock")
	}
	releaseWrite()
	select {
	case err := <-writerResult:
		noErr(t, err)
	case <-time.After(2 * time.Second):
		t.Fatal("write scope holder did not finish")
	}
}

func TestModelsDevNetworkFetchDoesNotHoldProviderLock(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"deepseek-x": modelsDevTestModel("deepseek-x", "DeepSeek X", false, true, []string{"low", "high"}, "high", 8192, generation.BindingLLMOpenAIChat),
	})
	writeProvidersFixture(t, dataDir, []generation.Provider{{
		ID: "prov-net", Name: "网络锁", BaseURL: "https://net.sync.example/v1", APIKey: "net-key",
		UpdatedAt: 100,
		Models: []generation.ModelEntry{{
			ModelID: "writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelConfig{
				SameAs: "deepseek-x",
				Baseline: &generation.TextCapabilities{
					Vision: false, Reasoning: true,
					SupportedEfforts: []generation.ReasoningEffort{"low", "high"},
					DefaultEffort:    "high", MaxOutputTokens: 8192,
				},
			},
		}},
	}})
	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	payload := modelsDevRawPayload(t, "deepseek", "@ai-sdk/openai-compatible", "deepseek-x", "DeepSeek X", false, true, []string{"low", "high", "xhigh"}, "high", 12000)
	server := &modelsDevRefreshServer{}
	server.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		once.Do(func() { close(started) })
		<-release
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, payload)
	}))
	t.Cleanup(server.server.Close)
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	store := newTaskStore(t)
	service := generation.New(store, testkit.NewChanges(t), dataDir)
	catalog, err := llm.Register(service.Registry(), llm.Options{
		DataDir:      dataDir,
		HTTPClient:   server.server.Client(),
		ModelsDevURL: server.server.URL,
		Now:          func() time.Time { return now },
	})
	noErr(t, err)
	noErr(t, service.Registry().Freeze())
	noErr(t, service.LoadProviders())
	refreshDone := make(chan error, 1)
	go func() { refreshDone <- catalog.Refresh(context.Background()) }()
	<-started
	updateDone := make(chan error, 1)
	go func() {
		_, updateErr := service.UpdateProvider(context.Background(), generation.UpdateProviderInput{
			ID: "prov-net", Name: "网络锁改名", BaseURL: "https://net.sync.example/v1",
			APIKeyMode: generation.UpdateAPIKeyModeKeep,
			Models: []generation.ProviderModelInput{{
				ModelID: "writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{SameAs: "deepseek-x"},
			}},
		})
		updateDone <- updateErr
	}()
	select {
	case err := <-updateDone:
		noErr(t, err)
	case <-time.After(2 * time.Second):
		close(release)
		t.Fatal("UpdateProvider blocked while models.dev network fetch in flight")
	}
	close(release)
	select {
	case err := <-refreshDone:
		noErr(t, err)
	case <-time.After(3 * time.Second):
		t.Fatal("models.dev refresh did not finish after release")
	}
}
