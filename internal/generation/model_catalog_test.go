package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func boolPtr(value bool) *bool { return &value }

func intPtr(value int) *int { return &value }

func writeProvidersFixture(t *testing.T, dataDir string, providers []generation.Provider) {
	t.Helper()
	raw, err := json.MarshalIndent(generation.ProviderConfigFile{
		SchemaVersion: generation.ProviderConfigSchemaVersion,
		Providers:     providers,
	}, "", "  ")
	noErr(t, err)
	noErr(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), append(raw, '\n'), 0o600))
}

func cacheFingerprint(baseURL, apiKey string) string {
	return (generation.Connection{BaseURL: baseURL, APIKey: apiKey}).Fingerprint()
}

func writeProviderCacheFixture(t *testing.T, dataDir string, discovery, options map[string]any) {
	t.Helper()
	if discovery == nil {
		discovery = map[string]any{}
	}
	if options == nil {
		options = map[string]any{}
	}
	raw, err := json.MarshalIndent(map[string]any{
		"schema_version": 1,
		"discovery":      discovery,
		"options":        options,
	}, "", "  ")
	noErr(t, err)
	noErr(t, os.WriteFile(filepath.Join(dataDir, "provider_cache.json"), append(raw, '\n'), 0o600))
}

func discoveryEntryFixture(baseURL, apiKey string, complete bool, models []generation.DiscoveredModel) map[string]any {
	if models == nil {
		models = []generation.DiscoveredModel{}
	}
	return map[string]any{
		"conn_fingerprint": cacheFingerprint(baseURL, apiKey),
		"fetched_at":       int64(1700000000000),
		"complete":         complete,
		"models":           models,
	}
}

func optionsEntryFixture(baseURL, apiKey string) map[string]any {
	return map[string]any{
		"conn_fingerprint": cacheFingerprint(baseURL, apiKey),
		"fetched_at":       int64(1700000000000),
		"options":          []generation.ParamOption{{Value: "voice-1"}},
	}
}

func persistedModelsRaw(t *testing.T, dataDir, providerID string) []map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	var doc struct {
		Providers []struct {
			ID     string           `json:"id"`
			Models []map[string]any `json:"models"`
		} `json:"providers"`
	}
	noErr(t, json.Unmarshal(raw, &doc))
	for _, provider := range doc.Providers {
		if provider.ID == providerID {
			return provider.Models
		}
	}
	t.Fatalf("provider %s missing from providers.json", providerID)
	return nil
}

func rawModelByID(models []map[string]any, modelID string) (map[string]any, bool) {
	for _, model := range models {
		if model["model_id"] == modelID {
			return model, true
		}
	}
	return nil, false
}

func rawModelIDs(models []map[string]any) []string {
	ids := make([]string, 0, len(models))
	for _, model := range models {
		if id, ok := model["model_id"].(string); ok {
			ids = append(ids, id)
		}
	}
	return ids
}

func TestModelCatalogPersistenceMergeAndTextOverrides(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	service := newTestService(t, nil, dataDir)
	created := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "MiniMax 主号", PresetID: "minimax", SiteID: "cn", APIKey: "key-main",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: false},
		},
	})
	modelsRaw := persistedModelsRaw(t, dataDir, created.ID)
	if len(modelsRaw) != 1 {
		t.Fatalf("pure builtin persistence = %#v", modelsRaw)
	}
	h3Raw, ok := rawModelByID(modelsRaw, "MiniMax-H3")
	if !ok || len(h3Raw) != 4 || h3Raw["node_kind"] != "video" || h3Raw["source"] != "builtin" ||
		h3Raw["enabled"] != true || h3Raw["model_id"] != "MiniMax-H3" {
		t.Fatalf("minimal builtin entry = %#v", h3Raw)
	}
	h3, ok := findModelView(created, "MiniMax-H3")
	if !ok || !h3.Enabled || h3.Binding != "model/minimax/MiniMax-H3" || h3.BindingStatus != generation.BindingStatusResolved ||
		h3.BindingDisplayName != "MiniMax Video V2" || h3.CanConfigure || h3.CanDelete {
		t.Fatalf("H3 view = %#v", h3)
	}
	imageOff, ok := findModelView(created, "image-01")
	if !ok || imageOff.Enabled || imageOff.Source != generation.ModelSourceBuiltin || imageOff.CanDelete {
		t.Fatalf("image-01 view = %#v", imageOff)
	}

	// UpdateProvider 回填默认 binding 不得被误判为改绑，纯内置条目继续保持最小省略形态
	inputs := modelInputsFromSummary(created)
	created = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: created.ID, Name: created.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: append(inputs, generation.ProviderModelInput{
			ModelID: "deepseek-v4-pro", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Alias: "主力编剧", Binding: generation.BindingLLMOpenAIChat,
			TextOverrides: &generation.TextOverrides{
				Vision: boolPtr(false), Reasoning: boolPtr(true), MaxOutputTokens: intPtr(16384),
			},
		}),
	})
	modelsRaw = persistedModelsRaw(t, dataDir, created.ID)
	h3Raw, _ = rawModelByID(modelsRaw, "MiniMax-H3")
	if _, hasBinding := h3Raw["binding"]; hasBinding || len(h3Raw) != 4 {
		t.Fatalf("minimal builtin changed after round-trip = %#v", h3Raw)
	}
	writer, ok := findModelView(created, "deepseek-v4-pro")
	if !ok || writer.DisplayName != "主力编剧" || writer.Alias != "主力编剧" || writer.NodeKind != generation.NodeKindText ||
		writer.Source != generation.ModelSourceManual || !writer.Enabled || writer.Binding != generation.BindingLLMOpenAIChat ||
		writer.BindingDisplayName != "OpenAI Chat" || writer.BindingStatus != generation.BindingStatusResolved ||
		!writer.CanConfigure || !writer.CanDelete || writer.TextCapabilities == nil {
		t.Fatalf("writer view = %#v", writer)
	}
	caps := writer.TextCapabilities
	if caps.Vision || !caps.Reasoning || caps.MaxOutputTokens != 16384 || caps.Overrides == nil ||
		caps.Overrides.Vision == nil || *caps.Overrides.Vision || caps.Overrides.Reasoning == nil || !*caps.Overrides.Reasoning ||
		caps.Overrides.MaxOutputTokens == nil || *caps.Overrides.MaxOutputTokens != 16384 {
		t.Fatalf("writer text capabilities = %#v", caps)
	}
	modelsRaw = persistedModelsRaw(t, dataDir, created.ID)
	writerRaw, ok := rawModelByID(modelsRaw, "deepseek-v4-pro")
	if !ok || writerRaw["source"] != "manual" || writerRaw["binding"] != "llm/openai_chat" ||
		writerRaw["alias"] != "主力编剧" || writerRaw["enabled"] != true {
		t.Fatalf("writer persisted = %#v", writerRaw)
	}
	overrideMap, ok := writerRaw["text_overrides"].(map[string]any)
	if !ok || overrideMap["vision"] != false || overrideMap["reasoning"] != true || overrideMap["max_output_tokens"] != float64(16384) {
		t.Fatalf("persisted overrides = %#v", writerRaw["text_overrides"])
	}

	restarted := newTestService(t, nil, dataDir)
	reloaded := mustProviderSummary(t, restarted, created.ID)
	reloadedWriter, _ := findModelView(reloaded, "deepseek-v4-pro")
	if reloadedWriter.TextCapabilities == nil || reloadedWriter.TextCapabilities.Overrides == nil ||
		reloadedWriter.TextCapabilities.Overrides.Vision == nil || *reloadedWriter.TextCapabilities.Overrides.Vision ||
		reloadedWriter.TextCapabilities.Overrides.Reasoning == nil || !*reloadedWriter.TextCapabilities.Overrides.Reasoning ||
		reloadedWriter.TextCapabilities.Overrides.MaxOutputTokens == nil || *reloadedWriter.TextCapabilities.Overrides.MaxOutputTokens != 16384 {
		t.Fatalf("reloaded overrides = %#v", reloadedWriter.TextCapabilities)
	}

	inputs = modelInputsFromSummary(reloaded)
	for index := range inputs {
		if inputs[index].ModelID == "deepseek-v4-pro" {
			inputs[index].TextOverrides = &generation.TextOverrides{Reasoning: boolPtr(false)}
		}
	}
	reloaded = mustUpdateProvider(t, restarted, generation.UpdateProviderInput{
		ID: reloaded.ID, Name: reloaded.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: inputs,
	})
	writer, _ = findModelView(reloaded, "deepseek-v4-pro")
	if writer.TextCapabilities == nil || writer.TextCapabilities.Reasoning || writer.TextCapabilities.Overrides == nil ||
		writer.TextCapabilities.Overrides.Vision != nil || writer.TextCapabilities.Overrides.MaxOutputTokens != nil ||
		writer.TextCapabilities.Overrides.Reasoning == nil || *writer.TextCapabilities.Overrides.Reasoning {
		t.Fatalf("partial overrides = %#v", writer.TextCapabilities)
	}
	modelsRaw = persistedModelsRaw(t, dataDir, created.ID)
	writerRaw, _ = rawModelByID(modelsRaw, "deepseek-v4-pro")
	overrideMap, _ = writerRaw["text_overrides"].(map[string]any)
	if len(overrideMap) != 1 || overrideMap["reasoning"] != false {
		t.Fatalf("partial persisted overrides = %#v", writerRaw["text_overrides"])
	}

	inputs = modelInputsFromSummary(reloaded)
	for index := range inputs {
		if inputs[index].ModelID == "deepseek-v4-pro" {
			inputs[index].TextOverrides = nil
		}
	}
	reloaded = mustUpdateProvider(t, restarted, generation.UpdateProviderInput{
		ID: reloaded.ID, Name: reloaded.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: inputs,
	})
	writer, _ = findModelView(reloaded, "deepseek-v4-pro")
	if writer.TextCapabilities == nil || writer.TextCapabilities.Overrides != nil {
		t.Fatalf("cleared overrides = %#v", writer.TextCapabilities)
	}
	modelsRaw = persistedModelsRaw(t, dataDir, created.ID)
	writerRaw, _ = rawModelByID(modelsRaw, "deepseek-v4-pro")
	if _, hasOverrides := writerRaw["text_overrides"]; hasOverrides {
		t.Fatalf("cleared overrides persisted = %#v", writerRaw)
	}

	// 取消勾选纯内置模型直接移出数组
	inputs = modelInputsFromSummary(reloaded)
	for index := range inputs {
		if inputs[index].ModelID == "MiniMax-H3" {
			inputs[index].Enabled = false
		}
	}
	reloaded = mustUpdateProvider(t, restarted, generation.UpdateProviderInput{
		ID: reloaded.ID, Name: reloaded.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: inputs,
	})
	modelsRaw = persistedModelsRaw(t, dataDir, created.ID)
	if _, ok := rawModelByID(modelsRaw, "MiniMax-H3"); ok {
		t.Fatalf("disabled pure builtin still persisted: %#v", modelsRaw)
	}
	h3, _ = findModelView(reloaded, "MiniMax-H3")
	if h3.Enabled || h3.Source != generation.ModelSourceBuiltin || h3.CanDelete {
		t.Fatalf("disabled builtin view = %#v", h3)
	}

	duplicateInputs := append(modelInputsFromSummary(reloaded), generation.ProviderModelInput{
		ModelID: "deepseek-v4-pro", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
		Enabled: true, Binding: generation.BindingLLMOpenAIChat,
	})
	if _, err := restarted.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: reloaded.ID, Name: reloaded.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: duplicateInputs,
	}); !errors.Is(err, generation.ErrProviderModelIDDuplicate) || appErrorCode(t, err).Code != "provider_model_id_duplicate" {
		t.Fatalf("duplicate model err = %v", err)
	}
	invalidOverrides := modelInputsFromSummary(reloaded)
	for index := range invalidOverrides {
		if invalidOverrides[index].ModelID == "deepseek-v4-pro" {
			invalidOverrides[index].TextOverrides = &generation.TextOverrides{MaxOutputTokens: intPtr(0)}
		}
	}
	if _, err := restarted.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: reloaded.ID, Name: reloaded.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: invalidOverrides,
	}); appErrorCode(t, err).Code != "provider_config_invalid" {
		t.Fatalf("invalid max output override err = %v", err)
	}
	mediaOverrides := modelInputsFromSummary(reloaded)
	for index := range mediaOverrides {
		if mediaOverrides[index].ModelID == "MiniMax-H3" {
			mediaOverrides[index].TextOverrides = &generation.TextOverrides{Vision: boolPtr(true)}
		}
	}
	if _, err := restarted.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: reloaded.ID, Name: reloaded.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: mediaOverrides,
	}); appErrorCode(t, err).Code != "provider_config_invalid" {
		t.Fatalf("media overrides err = %v", err)
	}
}

func TestModelCatalogBindingDisplayNameForSelfBuiltinAndSameAsReference(t *testing.T) {
	t.Parallel()
	service := newTestService(t, nil, t.TempDir())
	created := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "展示名验证", PresetID: "minimax", SiteID: "cn", APIKey: "key-display",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "relay-h3-max", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual, Enabled: true,
				Alias: "中转 H3 Max", Binding: generation.ModelBinding("minimax", "MiniMax-H3-Max").String()},
		},
	})
	if self, ok := findModelView(created, "MiniMax-H3"); !ok || self.BindingDisplayName != "MiniMax Video V2" {
		t.Fatalf("self builtin view = %#v", self)
	}
	if ref, ok := findModelView(created, "relay-h3-max"); !ok || ref.BindingDisplayName != "MiniMax-H3-Max" {
		t.Fatalf("same-as reference view = %#v", ref)
	}
}

func TestModelCatalogManualEntrySurvivesBuiltinUpgrade(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	service := newTestService(t, nil, dataDir)
	created := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "升级保留", PresetID: "minimax", SiteID: "cn", APIKey: "key-upgrade",
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual,
			Enabled: true, Alias: "中转 H3", Binding: "model/minimax/MiniMax-H3",
		}},
	})
	view, ok := findModelView(created, "MiniMax-H3")
	if !ok || view.Source != generation.ModelSourceManual || view.DisplayName != "中转 H3" ||
		view.BindingDisplayName != "MiniMax Video V2" ||
		!view.Enabled || !view.CanDelete || view.BindingStatus != generation.BindingStatusResolved {
		t.Fatalf("manual builtin-named view = %#v", view)
	}
	inputs := modelInputsFromSummary(created)
	for index := range inputs {
		if inputs[index].ModelID == "MiniMax-H3" {
			inputs[index].Enabled = false
		}
	}
	created = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: created.ID, Name: created.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: inputs,
	})
	rawModels := persistedModelsRaw(t, dataDir, created.ID)
	raw, ok := rawModelByID(rawModels, "MiniMax-H3")
	if !ok || raw["source"] != "manual" || raw["binding"] != "model/minimax/MiniMax-H3" ||
		raw["alias"] != "中转 H3" || raw["enabled"] != false {
		t.Fatalf("manual entry downgraded = %#v", raw)
	}
	restarted := newTestService(t, nil, dataDir)
	reloaded := mustProviderSummary(t, restarted, created.ID)
	view, ok = findModelView(reloaded, "MiniMax-H3")
	if !ok || view.Source != generation.ModelSourceManual || view.Enabled || view.DisplayName != "中转 H3" || !view.CanDelete {
		t.Fatalf("reloaded manual view = %#v", view)
	}

	inputs = modelInputsFromSummary(reloaded)
	filtered := make([]generation.ProviderModelInput, 0, len(inputs))
	for _, input := range inputs {
		if input.ModelID != "MiniMax-H3" {
			filtered = append(filtered, input)
		}
	}
	deleted := mustUpdateProvider(t, restarted, generation.UpdateProviderInput{
		ID: reloaded.ID, Name: reloaded.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: filtered,
	})
	view, ok = findModelView(deleted, "MiniMax-H3")
	if !ok || view.Source != generation.ModelSourceBuiltin || view.Enabled || view.Alias != "" ||
		view.DisplayName != "MiniMax-H3" || view.CanDelete || view.CanConfigure ||
		view.Binding != "model/minimax/MiniMax-H3" || view.BindingStatus != generation.BindingStatusResolved {
		t.Fatalf("restored builtin view = %#v", view)
	}
	if rawModels := persistedModelsRaw(t, dataDir, created.ID); len(rawModels) != 0 {
		t.Fatalf("explicit models persisted after delete = %#v", rawModels)
	}
}

func TestModelCatalogRemoteSnapshotAndDeleteResolutionBranches(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	writeProvidersFixture(t, dataDir, []generation.Provider{
		{
			ID: "prov-preset", Name: "预设账号", PresetID: "minimax", SiteID: "cn", APIKey: "key-preset",
			Models: []generation.ModelEntry{{
				ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin,
				Enabled: true, Alias: "我的 H3", Binding: "model/minimax/MiniMax-H3",
			}},
		},
		{
			ID: "prov-relay", Name: "中转账号", BaseURL: "https://relay.example.com/v1", APIKey: "key-relay",
			Models: []generation.ModelEntry{
				{ModelID: "relay-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote, Enabled: true, Binding: "protocol/minimax/video-v2"},
				{ModelID: "custom-audio", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/minimax/tts"},
			},
		},
		{
			ID: "prov-stale", Name: "失效账号", BaseURL: "https://stale.example.com/v1", APIKey: "key-stale",
			Models: []generation.ModelEntry{{
				ModelID: "stale-video", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
				Enabled: true, Binding: "protocol/minimax/video-v2",
			}},
		},
		{
			ID: "prov-partial", Name: "部分账号", BaseURL: "https://partial.example.com/v1", APIKey: "key-partial",
			Models: []generation.ModelEntry{{
				ModelID: "partial-video", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
				Enabled: true, Binding: "protocol/minimax/video-v2",
			}},
		},
	})
	writeProviderCacheFixture(t, dataDir,
		map[string]any{
			"prov-relay": discoveryEntryFixture("https://relay.example.com/v1", "key-relay", true, []generation.DiscoveredModel{
				{ModelID: "relay-remote", DisplayName: "Relay Remote", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
				{ModelID: "relay-extra", DisplayName: "Relay Extra", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			}),
			"prov-stale":   discoveryEntryFixture("https://stale.example.com/v1", "key-stale", true, []generation.DiscoveredModel{}),
			"prov-partial": discoveryEntryFixture("https://partial.example.com/v1", "key-partial", false, []generation.DiscoveredModel{}),
		},
		map[string]any{"prov-relay\x00relay-remote\x00voice_id": optionsEntryFixture("https://relay.example.com/v1", "key-relay")},
	)
	service := newTestService(t, nil, dataDir)

	presetSummary := mustProviderSummary(t, service, "prov-preset")
	h3, ok := findModelView(presetSummary, "MiniMax-H3")
	if !ok || !h3.Enabled || h3.DisplayName != "我的 H3" || !h3.CanDelete || !h3.CanConfigure {
		t.Fatalf("explicit builtin view = %#v", h3)
	}
	presetSummary = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-preset", Name: "预设账号", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{},
	})
	h3, _ = findModelView(presetSummary, "MiniMax-H3")
	if h3.Enabled || h3.Source != generation.ModelSourceBuiltin || h3.Alias != "" || h3.CanDelete || h3.CanConfigure ||
		h3.Binding != "model/minimax/MiniMax-H3" {
		t.Fatalf("deleted builtin restore view = %#v", h3)
	}

	relaySummary := mustProviderSummary(t, service, "prov-relay")
	remote, ok := findModelView(relaySummary, "relay-remote")
	if !ok || !remote.Enabled || remote.Source != generation.ModelSourceRemote || remote.DisplayName != "Relay Remote" ||
		remote.BindingDisplayName != "MiniMax Video V2" || remote.Stale || !remote.CanConfigure || !remote.CanDelete {
		t.Fatalf("explicit remote view = %#v", remote)
	}
	extra, ok := findModelView(relaySummary, "relay-extra")
	if !ok || extra.Enabled || extra.Source != generation.ModelSourceRemote || extra.DisplayName != "Relay Extra" ||
		extra.BindingDisplayName != "MiniMax Video V2" || extra.CanDelete || extra.CanConfigure {
		t.Fatalf("snapshot remote option view = %#v", extra)
	}
	audio, ok := findModelView(relaySummary, "custom-audio")
	if !ok || !audio.Enabled || audio.Source != generation.ModelSourceManual || audio.BindingDisplayName != "MiniMax TTS" ||
		!audio.CanDelete || audio.Stale {
		t.Fatalf("manual audio view = %#v", audio)
	}
	relaySummary = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-relay", Name: "中转账号", SiteID: "", BaseURL: "https://relay.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: modelInputsFromSummary(relaySummary),
	})
	if rawModels := persistedModelsRaw(t, dataDir, "prov-relay"); len(rawModels) != 2 {
		t.Fatalf("non-explicit remote option must not persist on round-trip: %#v", rawModels)
	}
	relaySummary = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-relay", Name: "中转账号", SiteID: "", BaseURL: "https://relay.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: []generation.ProviderModelInput{},
	})
	remote, ok = findModelView(relaySummary, "relay-remote")
	if !ok || remote.Enabled || remote.Source != generation.ModelSourceRemote || remote.CanDelete || remote.CanConfigure ||
		remote.BindingDisplayName != "MiniMax Video V2" {
		t.Fatalf("deleted remote restore-to-option view = %#v", remote)
	}
	if _, ok := findModelView(relaySummary, "custom-audio"); ok {
		t.Fatal("deleted manual model without fallback should disappear")
	}

	staleSummary := mustProviderSummary(t, service, "prov-stale")
	staleModel, ok := findModelView(staleSummary, "stale-video")
	if !ok || !staleModel.Enabled || !staleModel.Stale || staleModel.Source != generation.ModelSourceRemote {
		t.Fatalf("stale view = %#v", staleModel)
	}
	partialSummary := mustProviderSummary(t, service, "prov-partial")
	partialModel, ok := findModelView(partialSummary, "partial-video")
	if !ok || !partialModel.Enabled || partialModel.Stale || partialModel.Source != generation.ModelSourceRemote {
		t.Fatalf("partial view = %#v", partialModel)
	}
}

func TestProviderModelBadBindingsSoftRepairAndIncrementalSave(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	writeProvidersFixture(t, dataDir, []generation.Provider{{
		ID: "prov-bad", Name: "坏绑定账号", PresetID: "minimax", SiteID: "cn", APIKey: "key-bad",
		Models: []generation.ModelEntry{
			{ModelID: "bad-video", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual, Enabled: true, Alias: "坏视频", Binding: "model/ghost/missing-video"},
			{ModelID: "bad-image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "model/ghost/missing-image"},
			{ModelID: "bad-disabled", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceManual, Enabled: false, Binding: "model/ghost/missing-audio"},
		},
	}})
	service := newTestService(t, nil, dataDir)
	state, err := service.GetProvidersState(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReady || state.Protection != nil || len(state.Providers) != 1 {
		t.Fatalf("bad binding load state = %#v", state)
	}
	summary := state.Providers[0]
	for _, expectation := range []struct {
		modelID  string
		nodeKind string
		enabled  bool
		binding  string
	}{
		{"bad-video", generation.NodeKindVideo, true, "model/ghost/missing-video"},
		{"bad-image", generation.NodeKindImage, true, "model/ghost/missing-image"},
		{"bad-disabled", generation.NodeKindAudio, false, "model/ghost/missing-audio"},
	} {
		view, ok := findModelView(summary, expectation.modelID)
		if !ok || view.BindingStatus != generation.BindingStatusUnavailable ||
			view.BindingDisplayName != expectation.binding || view.Binding != expectation.binding ||
			view.NodeKind != expectation.nodeKind || view.Enabled != expectation.enabled ||
			!view.CanConfigure || !view.CanDelete || view.Source != generation.ModelSourceManual {
			t.Fatalf("bad model %s view = %#v", expectation.modelID, view)
		}
	}

	// 原样保留多条坏条目（无论 enabled true/false）并修改供应商名称保存不得死锁
	summary = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "坏绑定改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: modelInputsFromSummary(summary),
	})
	if rawModels := persistedModelsRaw(t, dataDir, "prov-bad"); len(rawModels) != 3 {
		t.Fatalf("unchanged bad entries persisted = %#v", rawModels)
	}

	// 修复第一条
	inputs := modelInputsFromSummary(summary)
	for index := range inputs {
		if inputs[index].ModelID == "bad-video" {
			inputs[index].Binding = "protocol/minimax/video-v2"
		}
	}
	summary = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "坏绑定改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: inputs,
	})
	fixed, ok := findModelView(summary, "bad-video")
	if !ok || fixed.BindingStatus != generation.BindingStatusResolved || fixed.BindingDisplayName != "MiniMax Video V2" ||
		fixed.DisplayName != "坏视频" || !fixed.Enabled {
		t.Fatalf("repaired view = %#v", fixed)
	}
	if remaining, _ := findModelView(summary, "bad-image"); remaining.BindingStatus != generation.BindingStatusUnavailable {
		t.Fatalf("untouched second bad entry = %#v", remaining)
	}

	// 新增坏绑定、从 false 重启用坏绑定均被严格拒绝
	newBad := append(modelInputsFromSummary(summary), generation.ProviderModelInput{
		ModelID: "new-bad", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual,
		Enabled: true, Binding: "model/ghost/new-model",
	})
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "坏绑定改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: newBad,
	}); appErrorCode(t, err).Code != "provider_model_binding_invalid" {
		t.Fatalf("new bad binding err = %v", err)
	}
	reEnable := modelInputsFromSummary(summary)
	for index := range reEnable {
		if reEnable[index].ModelID == "bad-disabled" {
			reEnable[index].Enabled = true
		}
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "坏绑定改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: reEnable,
	}); appErrorCode(t, err).Code != "provider_model_binding_invalid" {
		t.Fatalf("re-enable bad binding err = %v", err)
	}

	// 跨节点类型改绑拒绝
	crossKind := modelInputsFromSummary(summary)
	for index := range crossKind {
		if crossKind[index].ModelID == "bad-image" {
			crossKind[index].Binding = "protocol/minimax/video-v2"
		}
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "坏绑定改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: crossKind,
	}); appErrorCode(t, err).Code != "provider_model_rebind_kind_mismatch" {
		t.Fatalf("cross-kind rebind err = %v", err)
	}

	// 删除第二条并保存，重启后第一条修复与第三条保留均持久化
	withoutSecond := make([]generation.ProviderModelInput, 0, len(inputs))
	for _, input := range modelInputsFromSummary(summary) {
		if input.ModelID != "bad-image" {
			withoutSecond = append(withoutSecond, input)
		}
	}
	summary = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "坏绑定改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: withoutSecond,
	})
	restarted := newTestService(t, nil, dataDir)
	reloaded := mustProviderSummary(t, restarted, summary.ID)
	if view, ok := findModelView(reloaded, "bad-video"); !ok || view.BindingStatus != generation.BindingStatusResolved || !view.Enabled || view.DisplayName != "坏视频" {
		t.Fatalf("reloaded repaired view = %#v", view)
	}
	if view, ok := findModelView(reloaded, "bad-disabled"); !ok || view.BindingStatus != generation.BindingStatusUnavailable || view.Enabled {
		t.Fatalf("reloaded retained bad view = %#v", view)
	}
	if _, ok := findModelView(reloaded, "bad-image"); ok {
		t.Fatal("deleted bad entry still present after restart")
	}
	rawModels := persistedModelsRaw(t, dataDir, summary.ID)
	if len(rawModels) != 2 {
		t.Fatalf("persisted after delete = %#v", rawModels)
	}
	if raw, ok := rawModelByID(rawModels, "bad-disabled"); !ok || raw["binding"] != "model/ghost/missing-audio" || raw["enabled"] != false {
		t.Fatalf("retained bad raw = %#v", raw)
	}
}

func TestEnableProviderModelAtomicEnableFlows(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := newTaskStore(t)
	dataDir := t.TempDir()
	service := newTestService(t, store, dataDir)
	presetProvider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "画布启用", PresetID: "minimax", SiteID: "cn", APIKey: "key-enable",
	})
	insertTask(t, store, "task-enable", presetProvider.ID, "queued")
	enabled := mustEnableModel(t, service, presetProvider.ID, "MiniMax-H3")
	if h3, ok := findModelView(enabled, "MiniMax-H3"); !ok || !h3.Enabled || h3.Source != generation.ModelSourceBuiltin ||
		h3.BindingStatus != generation.BindingStatusResolved || enabled.ActiveTaskCount != 1 {
		t.Fatalf("enabled builtin view = %#v active=%d", h3, enabled.ActiveTaskCount)
	}
	rawModels := persistedModelsRaw(t, dataDir, presetProvider.ID)
	raw, ok := rawModelByID(rawModels, "MiniMax-H3")
	if !ok || len(raw) != 4 || raw["source"] != "builtin" || raw["enabled"] != true || raw["node_kind"] != "video" {
		t.Fatalf("enabled builtin raw = %#v", raw)
	}
	beforeIdempotent, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	again := mustEnableModel(t, service, presetProvider.ID, "MiniMax-H3")
	if h3, _ := findModelView(again, "MiniMax-H3"); !h3.Enabled {
		t.Fatalf("idempotent view = %#v", h3)
	}
	afterIdempotent, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	noErr(t, err)
	if string(beforeIdempotent) != string(afterIdempotent) {
		t.Fatal("idempotent EnableProviderModel rewrote providers.json")
	}

	explicitProvider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "显式禁用", BaseURL: "https://explicit.example.com/v1", APIKey: "key-explicit",
		Models: []generation.ProviderModelInput{{
			ModelID: "writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: false, Alias: "编剧", Binding: generation.BindingLLMOpenAIChat,
			TextOverrides: &generation.TextOverrides{Vision: boolPtr(false)},
		}},
	})
	writerView, _ := findModelView(explicitProvider, "writer")
	if writerView.Enabled {
		t.Fatalf("explicit disabled view = %#v", writerView)
	}
	enabledExplicit := mustEnableModel(t, service, explicitProvider.ID, "writer")
	writerView, ok = findModelView(enabledExplicit, "writer")
	if !ok || !writerView.Enabled || writerView.Alias != "编剧" || writerView.Binding != generation.BindingLLMOpenAIChat ||
		writerView.TextCapabilities == nil || writerView.TextCapabilities.Overrides == nil ||
		writerView.TextCapabilities.Overrides.Vision == nil || *writerView.TextCapabilities.Overrides.Vision {
		t.Fatalf("enabled explicit view = %#v", writerView)
	}
	explicitRaw, ok := rawModelByID(persistedModelsRaw(t, dataDir, explicitProvider.ID), "writer")
	if !ok || explicitRaw["alias"] != "编剧" || explicitRaw["binding"] != "llm/openai_chat" || explicitRaw["enabled"] != true {
		t.Fatalf("enabled explicit raw = %#v", explicitRaw)
	}

	relayProvider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "远端快照", BaseURL: "https://relay-enable.example.com/v1", APIKey: "key-relay",
	})
	writeProviderCacheFixture(t, dataDir, map[string]any{
		relayProvider.ID: discoveryEntryFixture("https://relay-enable.example.com/v1", "key-relay", true, []generation.DiscoveredModel{
			{ModelID: "relay-video", DisplayName: "Relay Video", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
		}),
	}, nil)
	reloadedService := newTestService(t, nil, dataDir)
	reloadedRelay := mustProviderSummary(t, reloadedService, relayProvider.ID)
	remoteOption, ok := findModelView(reloadedRelay, "relay-video")
	if !ok || remoteOption.Enabled || remoteOption.Source != generation.ModelSourceRemote || remoteOption.CanDelete {
		t.Fatalf("remote option view = %#v", remoteOption)
	}
	enabledRemote := mustEnableModel(t, reloadedService, relayProvider.ID, "relay-video")
	remoteView, ok := findModelView(enabledRemote, "relay-video")
	if !ok || !remoteView.Enabled || remoteView.Source != generation.ModelSourceRemote ||
		remoteView.Binding != "protocol/minimax/video-v2" || remoteView.BindingStatus != generation.BindingStatusResolved {
		t.Fatalf("enabled remote view = %#v", remoteView)
	}
	remoteRaw, ok := rawModelByID(persistedModelsRaw(t, dataDir, relayProvider.ID), "relay-video")
	if !ok || remoteRaw["source"] != "remote" || remoteRaw["binding"] != "protocol/minimax/video-v2" || remoteRaw["enabled"] != true {
		t.Fatalf("enabled remote raw = %#v", remoteRaw)
	}
	noErr(t, os.Remove(filepath.Join(dataDir, "provider_cache.json")))
	restarted := newTestService(t, nil, dataDir)
	persistedRelay := mustProviderSummary(t, restarted, relayProvider.ID)
	remoteView, ok = findModelView(persistedRelay, "relay-video")
	if !ok || !remoteView.Enabled || remoteView.BindingStatus != generation.BindingStatusResolved ||
		remoteView.BindingDisplayName != "MiniMax Video V2" || remoteView.Stale {
		t.Fatalf("remote persisted after cache removal = %#v", remoteView)
	}

	if _, err := reloadedService.EnableProviderModel(ctx, relayProvider.ID, "missing-model"); !errors.Is(err, generation.ErrModelNotFound) ||
		appErrorCode(t, err).Code != "model_not_found" {
		t.Fatalf("missing model err = %v", err)
	}
	if _, err := reloadedService.EnableProviderModel(ctx, "missing-provider", "x"); !errors.Is(err, generation.ErrProviderNotFound) ||
		appErrorCode(t, err).Code != "provider_not_found" {
		t.Fatalf("missing provider err = %v", err)
	}

	badDir := t.TempDir()
	writeProvidersFixture(t, badDir, []generation.Provider{{
		ID: "prov-bad-enable", Name: "坏启用", BaseURL: "https://bad.example.com/v1", APIKey: "key-bad",
		Models: []generation.ModelEntry{{
			ModelID: "dead-model", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual,
			Enabled: false, Binding: "model/ghost/dead",
		}},
	}})
	badService := newTestService(t, nil, badDir)
	if _, err := badService.EnableProviderModel(ctx, "prov-bad-enable", "dead-model"); appErrorCode(t, err).Code != "provider_model_binding_invalid" {
		t.Fatalf("enable bad binding err = %v", err)
	}

	protectedDir := t.TempDir()
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json"), []byte("{broken"), 0o600))
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json.bak"), []byte("{broken-bak"), 0o600))
	protectedService := newTestService(t, nil, protectedDir)
	if _, err := protectedService.EnableProviderModel(ctx, "prov-any", "model-any"); !errors.Is(err, generation.ErrProviderStoreProtected) ||
		appErrorCode(t, err).Code != "provider_store_protected" {
		t.Fatalf("protected enable err = %v", err)
	}
}

func TestProviderModelKindMismatchBindingsRepairOneByOne(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	writeProvidersFixture(t, dataDir, []generation.Provider{{
		ID: "prov-kind-bad", Name: "类型错配坏绑定", PresetID: "minimax", SiteID: "cn", APIKey: "key-kind-bad",
		Models: []generation.ModelEntry{
			{ModelID: "bad-kind-image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "model/minimax/MiniMax-H3"},
			{ModelID: "bad-kind-video", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/minimax/tts"},
		},
	}})
	service := newTestService(t, nil, dataDir)
	summary := mustProviderSummary(t, service, "prov-kind-bad")
	for _, modelID := range []string{"bad-kind-image", "bad-kind-video"} {
		view, ok := findModelView(summary, modelID)
		if !ok || view.BindingStatus != generation.BindingStatusUnavailable {
			t.Fatalf("%s initial view = %#v", modelID, view)
		}
	}
	summary = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "类型错配坏绑定改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: modelInputsFromSummary(summary),
	})
	if rawModels := persistedModelsRaw(t, dataDir, "prov-kind-bad"); len(rawModels) != 2 {
		t.Fatalf("unchanged kind-mismatch entries persisted = %#v", rawModels)
	}

	inputs := modelInputsFromSummary(summary)
	for index := range inputs {
		if inputs[index].ModelID == "bad-kind-image" {
			inputs[index].Binding = "model/minimax/image-01"
		}
	}
	summary = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "类型错配坏绑定改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: inputs,
	})
	fixed, ok := findModelView(summary, "bad-kind-image")
	if !ok || fixed.BindingStatus != generation.BindingStatusResolved {
		t.Fatalf("first repaired view = %#v", fixed)
	}
	remaining, ok := findModelView(summary, "bad-kind-video")
	if !ok || remaining.BindingStatus != generation.BindingStatusUnavailable {
		t.Fatalf("untouched second bad entry = %#v", remaining)
	}

	inputs = modelInputsFromSummary(summary)
	for index := range inputs {
		if inputs[index].ModelID == "bad-kind-video" {
			inputs[index].Binding = "model/minimax/MiniMax-H3"
		}
	}
	summary = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "类型错配坏绑定改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: inputs,
	})
	for _, modelID := range []string{"bad-kind-image", "bad-kind-video"} {
		view, ok := findModelView(summary, modelID)
		if !ok || view.BindingStatus != generation.BindingStatusResolved {
			t.Fatalf("%s repaired view = %#v", modelID, view)
		}
	}
}

func mustEnableModel(t *testing.T, service *generation.Service, providerID, modelID string) generation.ProviderSummary {
	t.Helper()
	summary, err := service.EnableProviderModel(context.Background(), providerID, modelID)
	noErr(t, err)
	return summary
}

func TestProviderCacheLifecycleIntegration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	writeProvidersFixture(t, dataDir, []generation.Provider{
		{
			ID: "prov-a", Name: "账号 A", BaseURL: "https://a.example.com/v1", APIKey: "key-a",
			Models: []generation.ModelEntry{{
				ModelID: "a-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
				Enabled: true, Binding: "protocol/minimax/video-v2",
			}},
		},
		{
			ID: "prov-b", Name: "账号 B", BaseURL: "https://b.example.com/v1", APIKey: "key-b",
			Models: []generation.ModelEntry{{
				ModelID: "b-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
				Enabled: true, Binding: "protocol/minimax/video-v2",
			}},
		},
	})
	cachePath := filepath.Join(dataDir, "provider_cache.json")
	writeProviderCacheFixture(t, dataDir,
		map[string]any{
			"prov-a": discoveryEntryFixture("https://a.example.com/v1", "key-a", true, []generation.DiscoveredModel{
				{ModelID: "a-remote", DisplayName: "A Remote", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
				{ModelID: "a-extra", DisplayName: "A Extra", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			}),
			"prov-b": discoveryEntryFixture("https://b.example.com/v1", "key-b", true, []generation.DiscoveredModel{
				{ModelID: "b-remote", DisplayName: "B Remote", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			}),
		},
		map[string]any{
			"prov-a\x00a-remote\x00voice_id": optionsEntryFixture("https://a.example.com/v1", "key-a"),
			"prov-b\x00b-remote\x00voice_id": optionsEntryFixture("https://b.example.com/v1", "key-b"),
		},
	)
	service := newTestService(t, nil, dataDir)
	summaryA := mustProviderSummary(t, service, "prov-a")
	if _, ok := findModelView(summaryA, "a-extra"); !ok {
		t.Fatalf("cache discovery not reflected in view = %#v", summaryA.Models)
	}

	// 仅改名不改变连接指纹，不得清理缓存
	summaryA = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-a", Name: "账号 A 改名", SiteID: "", BaseURL: "https://a.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "a-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
			Enabled: true, Binding: "protocol/minimax/video-v2",
		}},
	})
	raw, err := os.ReadFile(cachePath)
	noErr(t, err)
	var doc struct {
		Discovery map[string]any `json:"discovery"`
		Options   map[string]any `json:"options"`
	}
	noErr(t, json.Unmarshal(raw, &doc))
	if _, ok := doc.Discovery["prov-a"]; !ok || len(doc.Discovery) != 2 || len(doc.Options) != 2 {
		t.Fatalf("cache purged on name-only update: %#v", doc)
	}

	// 连接指纹变化仅清理该供应商双分区，其他供应商动态选项保留
	summaryA = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-a", Name: "账号 A 改名", SiteID: "", BaseURL: "https://a.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "key-a-rotated",
		Models: []generation.ProviderModelInput{{
			ModelID: "a-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
			Enabled: true, Binding: "protocol/minimax/video-v2",
		}},
	})
	if _, ok := findModelView(summaryA, "a-extra"); ok {
		t.Fatalf("stale discovery leaked after key rotation = %#v", summaryA.Models)
	}
	raw, err = os.ReadFile(cachePath)
	noErr(t, err)
	doc = struct {
		Discovery map[string]any `json:"discovery"`
		Options   map[string]any `json:"options"`
	}{}
	noErr(t, json.Unmarshal(raw, &doc))
	if _, ok := doc.Discovery["prov-a"]; ok || len(doc.Discovery) != 1 {
		t.Fatalf("rotated provider discovery not purged: %#v", doc.Discovery)
	}
	if _, ok := doc.Discovery["prov-b"]; !ok {
		t.Fatalf("unrelated provider discovery dropped: %#v", doc.Discovery)
	}
	if _, ok := doc.Options["prov-a\x00a-remote\x00voice_id"]; ok {
		t.Fatalf("rotated provider options not purged: %#v", doc.Options)
	}
	if _, ok := doc.Options["prov-b\x00b-remote\x00voice_id"]; !ok {
		t.Fatalf("unrelated provider options dropped: %#v", doc.Options)
	}

	noErr(t, service.DeleteProvider(ctx, "prov-b"))
	raw, err = os.ReadFile(cachePath)
	noErr(t, err)
	doc = struct {
		Discovery map[string]any `json:"discovery"`
		Options   map[string]any `json:"options"`
	}{}
	noErr(t, json.Unmarshal(raw, &doc))
	if len(doc.Discovery) != 0 || len(doc.Options) != 0 {
		t.Fatalf("deleted provider cache not purged: %#v", doc)
	}

	// 缓存文件损坏绝不触发主配置保护态，后续写入静默重建
	noErr(t, os.WriteFile(cachePath, []byte("{corrupt-cache"), 0o600))
	state, err := service.ReloadProviders(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReady || state.Protection != nil || len(state.Providers) != 1 {
		t.Fatalf("corrupt cache affected provider state = %#v", state)
	}
	mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-a", Name: "账号 A 改名", SiteID: "", BaseURL: "https://a.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "key-a-another",
		Models: []generation.ProviderModelInput{{
			ModelID: "a-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
			Enabled: true, Binding: "protocol/minimax/video-v2",
		}},
	})
	raw, err = os.ReadFile(cachePath)
	noErr(t, err)
	var rebuilt struct {
		SchemaVersion int            `json:"schema_version"`
		Discovery     map[string]any `json:"discovery"`
		Options       map[string]any `json:"options"`
	}
	noErr(t, json.Unmarshal(raw, &rebuilt))
	if rebuilt.SchemaVersion != 1 || len(rebuilt.Discovery) != 0 || len(rebuilt.Options) != 0 {
		t.Fatalf("rebuilt cache = %#v raw=%s", rebuilt, raw)
	}

	resetDir := t.TempDir()
	writeProviderCacheFixture(t, resetDir, map[string]any{"prov-x": discoveryEntryFixture("https://x.example.com", "k", true, nil)}, nil)
	noErr(t, os.WriteFile(filepath.Join(resetDir, "providers.json"), []byte("{broken"), 0o600))
	noErr(t, os.WriteFile(filepath.Join(resetDir, "providers.json.bak"), []byte("{broken-bak"), 0o600))
	resetService := newTestService(t, nil, resetDir)
	reset, err := resetService.ResetProvidersConfig(ctx)
	noErr(t, err)
	if reset.State.Status != generation.ProviderStoreStatusReady {
		t.Fatalf("reset state = %#v", reset.State)
	}
	resetRaw, err := os.ReadFile(filepath.Join(resetDir, "provider_cache.json"))
	noErr(t, err)
	var resetCache struct {
		SchemaVersion int            `json:"schema_version"`
		Discovery     map[string]any `json:"discovery"`
		Options       map[string]any `json:"options"`
	}
	noErr(t, json.Unmarshal(resetRaw, &resetCache))
	if resetCache.SchemaVersion != 1 || len(resetCache.Discovery) != 0 || len(resetCache.Options) != 0 {
		t.Fatalf("reset cache = %#v", resetCache)
	}
}

func TestRegistryCatalogMediaProtocolMetadataAndExampleModels(t *testing.T) {
	t.Parallel()
	service := newTestService(t, nil, t.TempDir())
	catalog := service.RegistryCatalog()
	byBinding := make(map[string]generation.MediaProtocolInfo, len(catalog.MediaProtocols))
	for _, info := range catalog.MediaProtocols {
		byBinding[info.Binding] = info
	}
	want := map[string]struct {
		endpoint string
		examples []string
	}{
		"protocol/minimax/video-v2": {
			endpoint: "/v2/video_generation",
			examples: []string{"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed"},
		},
		"protocol/minimax/video-v1": {
			endpoint: "/v1/video_generation",
			examples: []string{"MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast"},
		},
		"protocol/minimax/image": {
			endpoint: "/v1/images/generations",
			examples: []string{"MiniMax-H3-Image"},
		},
		"protocol/minimax/image-v1": {
			endpoint: "/v1/image_generation",
			examples: []string{"image-01", "image-01-live"},
		},
		"protocol/minimax/tts": {
			endpoint: "/v1/t2a_v2",
			examples: []string{"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd"},
		},
		"protocol/minimax/music": {
			endpoint: "/v1/music_generation",
			examples: []string{"music-3.0", "music-2.6", "music-2.5", "music-2.0"},
		},
	}
	for binding, expected := range want {
		info, ok := byBinding[binding]
		if !ok {
			t.Fatalf("missing media protocol %s in catalog", binding)
		}
		if info.Namespace != "minimax" || info.NamespaceName != "MiniMax" ||
			info.EndpointPath != expected.endpoint || !slices.Equal(info.ExampleModels, expected.examples) {
			t.Fatalf("%s = %+v, want endpoint=%q examples=%v", binding, info, expected.endpoint, expected.examples)
		}
	}
}
