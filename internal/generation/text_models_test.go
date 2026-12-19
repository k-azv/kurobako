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

func modelsDevTestModel(id, name string, vision, reasoning bool, efforts []string, defaultEffort string, maxOutput int, protocol string) map[string]any {
	model := map[string]any{
		"id":                id,
		"name":              name,
		"vision":            vision,
		"reasoning":         reasoning,
		"max_output_tokens": maxOutput,
	}
	if len(efforts) > 0 {
		model["supported_efforts"] = efforts
	}
	if defaultEffort != "" {
		model["default_effort"] = defaultEffort
	}
	if protocol != "" {
		model["default_protocol"] = protocol
	}
	return model
}

func writeModelsDevCacheFixture(t *testing.T, dataDir string, models map[string]any) {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"schema_version": 1,
		"fetched_at":     "2026-12-17T12:00:00Z",
		"models":         models,
	})
	noErr(t, err)
	noErr(t, os.WriteFile(filepath.Join(dataDir, "models_dev_cache.json"), raw, 0o600))
}

func textViewOf(t *testing.T, summary generation.ProviderSummary, modelID string) generation.TextModelView {
	t.Helper()
	view, ok := findModelView(summary, modelID)
	if !ok || view.Text == nil {
		t.Fatalf("text view %q missing: %#v", modelID, summary.Models)
	}
	return *view.Text
}

func effortValues(efforts []generation.ReasoningEffort) []string {
	values := make([]string, 0, len(efforts))
	for _, effort := range efforts {
		values = append(values, string(effort))
	}
	return values
}

func persistedTextConfigOf(t *testing.T, dataDir, providerID, modelID string) (map[string]any, map[string]any) {
	t.Helper()
	raw, ok := rawModelByID(persistedModelsRaw(t, dataDir, providerID), modelID)
	if !ok {
		t.Fatalf("persisted model %s missing", modelID)
	}
	text, ok := raw["text"].(map[string]any)
	if !ok {
		t.Fatalf("persisted text missing for %s: %#v", modelID, raw)
	}
	return raw, text
}

func TestTextModelDirectEnableClearDisableReenableAndRestartLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"MiniMax-M3": modelsDevTestModel("MiniMax-M3", "MiniMax M3", true, true, []string{"off", "low", "high", "max"}, "high", 65536, generation.BindingLLMAnthropicMessages),
	})
	service := newTestService(t, nil, dataDir)

	batch := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "批量文本", PresetID: "minimax", SiteID: "cn", APIKey: "batch-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-M3", NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	batchView, ok := findModelView(batch, "MiniMax-M3")
	if !ok || !batchView.Configured || !batchView.Enabled || batchView.Binding != generation.BindingLLMOpenAIChat || batchView.Text == nil {
		t.Fatalf("batch direct enable view = %#v", batchView)
	}
	if batchView.Text.SameAs != "MiniMax-M3" || batchView.Text.SameAsStatus != generation.SameAsStatusResolved ||
		batchView.Text.Baseline == nil || batchView.Text.Baseline.MaxOutputTokens != 65536 ||
		batchView.Text.Baseline.DefaultEffort != generation.ReasoningEffortHigh ||
		!slices.Equal(effortValues(batchView.Text.Effective.AvailableEfforts), []string{"off", "low", "high", "max"}) ||
		!slices.Equal(effortValues(batchView.Text.Effective.EnabledEfforts), []string{"off", "low", "high", "max"}) ||
		batchView.Text.Effective.DefaultEffort != generation.ReasoningEffortHigh {
		t.Fatalf("batch initialized text = %#v", batchView.Text)
	}
	raw, textRaw := persistedTextConfigOf(t, dataDir, batch.ID, "MiniMax-M3")
	if raw["binding"] != generation.BindingLLMOpenAIChat || raw["source"] != "builtin" || raw["enabled"] != true ||
		textRaw["same_as"] != "MiniMax-M3" || textRaw["baseline"] == nil {
		t.Fatalf("persisted direct enable raw = %#v", raw)
	}

	cleared := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: batch.ID, Name: batch.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-M3", NodeKind: generation.NodeKindText, Source: generation.ModelSourceBuiltin,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat, Text: &generation.TextModelInput{},
		}},
	})
	clearedView := textViewOf(t, cleared, "MiniMax-M3")
	if clearedView.SameAs != "" || clearedView.Baseline != nil ||
		clearedView.SameAsStatus != generation.SameAsStatusUnlinked ||
		!slices.Equal(effortValues(clearedView.Effective.AvailableEfforts), []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}) ||
		!slices.Equal(effortValues(clearedView.Effective.EnabledEfforts), []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}) ||
		clearedView.Effective.DefaultEffort != generation.ReasoningEffortHigh {
		t.Fatalf("cleared manual text = %#v", clearedView)
	}
	if clearedModel, ok := findModelView(cleared, "MiniMax-M3"); !ok || !clearedModel.Configured || !clearedModel.Enabled {
		t.Fatalf("cleared configured flag missing: %#v", clearedModel)
	}
	raw, textRaw = persistedTextConfigOf(t, dataDir, batch.ID, "MiniMax-M3")
	if raw["binding"] != generation.BindingLLMOpenAIChat || textRaw["same_as"] != nil || textRaw["baseline"] != nil {
		t.Fatalf("persisted cleared raw = %#v", raw)
	}

	disabled := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: batch.ID, Name: batch.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-M3", NodeKind: generation.NodeKindText, Source: generation.ModelSourceBuiltin,
			Enabled: false, Binding: generation.BindingLLMOpenAIChat,
		}},
	})
	disabledView, ok := findModelView(disabled, "MiniMax-M3")
	if !ok || disabledView.Enabled || !disabledView.Configured || disabledView.Text == nil || disabledView.Text.SameAs != "" {
		t.Fatalf("disabled manual view = %#v", disabledView)
	}
	raw, _ = persistedTextConfigOf(t, dataDir, batch.ID, "MiniMax-M3")
	if raw["enabled"] != false {
		t.Fatalf("disabled manual entry dropped text config: %#v", raw)
	}

	reenabled := mustEnableModel(t, service, batch.ID, "MiniMax-M3")
	reenabledView, ok := findModelView(reenabled, "MiniMax-M3")
	if !ok || !reenabledView.Enabled || !reenabledView.Configured || reenabledView.Text == nil ||
		reenabledView.Text.SameAs != "" || reenabledView.Text.Baseline != nil ||
		reenabledView.Text.SameAsStatus != generation.SameAsStatusUnlinked {
		t.Fatalf("re-enabled manual view = %#v", reenabledView)
	}

	// 重启并更换目录内容后，纯手动配置不得被事后自动匹配覆盖
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"MiniMax-M3": modelsDevTestModel("MiniMax-M3", "MiniMax M3 Updated", false, false, []string{"high"}, "high", 1234, generation.BindingLLMAnthropicMessages),
	})
	restarted := newTestService(t, nil, dataDir)
	restartedSummary := mustProviderSummary(t, restarted, batch.ID)
	restartedView, ok := findModelView(restartedSummary, "MiniMax-M3")
	if !ok || restartedView.Text == nil || restartedView.Text.SameAs != "" || restartedView.Text.Baseline != nil ||
		!restartedView.Configured || !restartedView.Enabled {
		t.Fatalf("restarted manual view = %#v", restartedView)
	}
	afterRestart := mustUpdateProvider(t, restarted, generation.UpdateProviderInput{
		ID: batch.ID, Name: "批量文本改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: modelInputsFromSummary(restartedSummary),
	})
	afterView := textViewOf(t, afterRestart, "MiniMax-M3")
	if afterView.SameAs != "" || afterView.Baseline != nil {
		t.Fatalf("manual config matched after restart update: %#v", afterView)
	}

	// 单模型启用入口：首次启用内置文本模型保留既定协议并初始化引用
	enableDir := t.TempDir()
	writeModelsDevCacheFixture(t, enableDir, map[string]any{
		"MiniMax-M3":   modelsDevTestModel("MiniMax-M3", "MiniMax M3", true, true, []string{"off", "low", "high", "max"}, "high", 65536, generation.BindingLLMAnthropicMessages),
		"relay-remote": modelsDevTestModel("relay-remote", "Relay Remote", false, true, []string{"high", "max"}, "high", 4096, generation.BindingLLMOpenAIResponses),
	})
	enableService := newTestService(t, nil, enableDir)
	presetProvider := mustCreateProvider(t, enableService, generation.CreateProviderInput{
		Name: "单启用预设", PresetID: "minimax", SiteID: "cn", APIKey: "enable-key",
	})
	enabled := mustEnableModel(t, enableService, presetProvider.ID, "MiniMax-M3")
	enabledView, ok := findModelView(enabled, "MiniMax-M3")
	if !ok || !enabledView.Enabled || enabledView.Source != generation.ModelSourceBuiltin ||
		enabledView.Binding != generation.BindingLLMOpenAIChat || !enabledView.Configured ||
		enabledView.Text == nil || enabledView.Text.SameAs != "MiniMax-M3" ||
		enabledView.Text.Baseline == nil || enabledView.Text.Baseline.MaxOutputTokens != 65536 {
		t.Fatalf("single enable preset text view = %#v", enabledView)
	}
	raw, _ = persistedTextConfigOf(t, enableDir, presetProvider.ID, "MiniMax-M3")
	if raw["source"] != "builtin" || raw["binding"] != generation.BindingLLMOpenAIChat {
		t.Fatalf("single enable persisted raw = %#v", raw)
	}
	_ = mustUpdateProvider(t, enableService, generation.UpdateProviderInput{
		ID: enabled.ID, Name: enabled.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-M3", NodeKind: generation.NodeKindText, Source: generation.ModelSourceBuiltin,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat, Text: &generation.TextModelInput{},
		}},
	})
	if _, err := enableService.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: enabled.ID, Name: enabled.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-M3", NodeKind: generation.NodeKindText, Source: generation.ModelSourceBuiltin,
			Enabled: false, Binding: generation.BindingLLMOpenAIChat, Text: &generation.TextModelInput{},
		}},
	}); err != nil {
		t.Fatal(err)
	}
	presetReenabled := mustEnableModel(t, enableService, enabled.ID, "MiniMax-M3")
	presetView := textViewOf(t, presetReenabled, "MiniMax-M3")
	presetModel, presetOK := findModelView(presetReenabled, "MiniMax-M3")
	if !presetOK || !presetModel.Enabled || presetView.SameAs != "" || presetView.Baseline != nil {
		t.Fatalf("single re-enable manual preset = %#v", presetModel)
	}

	// 远端文本模型首次直接启用：保留发现协议并初始化引用
	remoteDir := t.TempDir()
	writeModelsDevCacheFixture(t, remoteDir, map[string]any{
		"relay-remote": modelsDevTestModel("relay-remote", "Relay Remote", false, true, []string{"high", "max"}, "high", 4096, generation.BindingLLMOpenAIResponses),
	})
	remoteService := newTestService(t, nil, remoteDir)
	relay := mustCreateProvider(t, remoteService, generation.CreateProviderInput{
		Name: "远端文本", BaseURL: "https://relay.example.com/v1", APIKey: "relay-key",
	})
	writeProviderCacheFixture(t, remoteDir, map[string]any{
		relay.ID: discoveryEntryFixture("https://relay.example.com/v1", "relay-key", true, []generation.DiscoveredModel{{
			ModelID: "relay-remote", DisplayName: "Relay Remote Display", NodeKind: generation.NodeKindText,
			Binding: generation.BindingLLMOpenAIChat,
		}}),
	}, nil)
	remoteReloaded := newTestService(t, nil, remoteDir)
	remoteEnabled := mustEnableModel(t, remoteReloaded, relay.ID, "relay-remote")
	remoteView, ok := findModelView(remoteEnabled, "relay-remote")
	if !ok || !remoteView.Enabled || remoteView.Source != generation.ModelSourceRemote ||
		remoteView.Binding != generation.BindingLLMOpenAIChat || !remoteView.Configured ||
		remoteView.Text == nil || remoteView.Text.SameAs != "relay-remote" ||
		remoteView.Text.Baseline == nil || remoteView.Text.Baseline.MaxOutputTokens != 4096 ||
		remoteView.DisplayName != "Relay Remote Display" {
		t.Fatalf("remote direct enable view = %#v", remoteView)
	}
	raw, _ = persistedTextConfigOf(t, remoteDir, relay.ID, "relay-remote")
	if raw["source"] != "remote" || raw["binding"] != generation.BindingLLMOpenAIChat {
		t.Fatalf("remote persisted raw = %#v", raw)
	}
}

func TestTextModelEmbeddedFallbackSaveNeverRegressesSavedBaseline(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"gpt-4o": modelsDevTestModel("gpt-4o", "GPT-4o Online", true, true, []string{"low", "high"}, "high", 9999, generation.BindingLLMOpenAIResponses),
	})
	service := newTestService(t, nil, dataDir)
	provider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "离线底板", BaseURL: "https://offline.example.com/v1", APIKey: "offline-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{SameAs: "gpt-4o", Overrides: &generation.TextOverrides{Vision: boolPtr(false)}},
		}},
	})
	first := textViewOf(t, provider, "vip-writer")
	if first.SameAs != "gpt-4o" || first.Baseline == nil || first.Baseline.MaxOutputTokens != 9999 ||
		first.Overrides == nil || first.Overrides.Vision == nil || *first.Overrides.Vision {
		t.Fatalf("initial baseline = %#v", first)
	}

	// 在线刷新保存：精确命中即刷新底板并保留用户覆写
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"gpt-4o": modelsDevTestModel("gpt-4o", "GPT-4o Online Refreshed", true, true, []string{"low", "high", "xhigh"}, "high", 8888, generation.BindingLLMOpenAIResponses),
	})
	refreshedService := newTestService(t, nil, dataDir)
	refreshed := mustUpdateProvider(t, refreshedService, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, BaseURL: "https://offline.example.com/v1", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{SameAs: "gpt-4o", Overrides: &generation.TextOverrides{Vision: boolPtr(false)}},
		}},
	})
	refreshedView := textViewOf(t, refreshed, "vip-writer")
	if refreshedView.Baseline == nil || refreshedView.Baseline.MaxOutputTokens != 8888 ||
		refreshedView.Overrides == nil || refreshedView.Overrides.Vision == nil || *refreshedView.Overrides.Vision ||
		!slices.Equal(effortValues(refreshedView.Effective.AvailableEfforts), []string{"low", "high", "xhigh"}) {
		t.Fatalf("online refreshed baseline = %#v", refreshedView)
	}

	// 删除磁盘缓存退回较旧内嵌快照，保存原引用不得倒退覆盖
	noErr(t, os.Remove(filepath.Join(dataDir, "models_dev_cache.json")))
	embeddedService := newTestService(t, nil, dataDir)
	embedPreview, err := embeddedService.ResolveTextModel(ctx, generation.ResolveTextModelInput{
		ModelID: "vip-writer", ProviderID: provider.ID,
		Text: &generation.TextModelInput{SameAs: "gpt-4o"},
	})
	noErr(t, err)
	if embedPreview.Text.Baseline == nil || embedPreview.Text.Baseline.MaxOutputTokens != 8888 ||
		embedPreview.Text.SameAsStatus != generation.SameAsStatusResolved {
		t.Fatalf("embedded preview regressed baseline = %#v", embedPreview.Text)
	}
	embeddedSummary := mustProviderSummary(t, embeddedService, provider.ID)
	saved := mustUpdateProvider(t, embeddedService, generation.UpdateProviderInput{
		ID: provider.ID, Name: "离线底板改名", BaseURL: "https://offline.example.com/v1", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: modelInputsFromSummary(embeddedSummary),
	})
	savedView := textViewOf(t, saved, "vip-writer")
	if savedView.Baseline == nil || savedView.Baseline.MaxOutputTokens != 8888 ||
		!slices.Equal(effortValues(savedView.Baseline.SupportedEfforts), []string{"low", "high", "xhigh"}) ||
		savedView.Overrides == nil || savedView.Overrides.Vision == nil || *savedView.Overrides.Vision {
		t.Fatalf("embedded save regressed baseline = %#v", savedView)
	}
	// 省略 text 的重新保存同样不得因内嵌快照倒退或重新自动匹配
	omitted := mustUpdateProvider(t, embeddedService, generation.UpdateProviderInput{
		ID: provider.ID, Name: "离线底板再次改名", BaseURL: "https://offline.example.com/v1", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
		}},
	})
	omittedView := textViewOf(t, omitted, "vip-writer")
	if omittedView.SameAs != "gpt-4o" || omittedView.Baseline == nil || omittedView.Baseline.MaxOutputTokens != 8888 ||
		omittedView.Overrides == nil || omittedView.Overrides.Vision == nil || *omittedView.Overrides.Vision {
		t.Fatalf("omitted text save changed baseline or overrides = %#v", omittedView)
	}
}

func TestTextModelBlacklistEffortsFollowsUpstreamChanges(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"deepseek-x": modelsDevTestModel("deepseek-x", "DeepSeek X", false, true, []string{"low", "high", "max"}, "high", 8192, generation.BindingLLMOpenAIChat),
	})
	service := newTestService(t, nil, dataDir)
	provider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "黑名单档位", BaseURL: "https://efforts.example.com/v1", APIKey: "efforts-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{
				SameAs: "deepseek-x",
				Overrides: &generation.TextOverrides{
					DisabledEfforts: []generation.ReasoningEffort{
						generation.ReasoningEffortHigh, generation.ReasoningEffortLow, generation.ReasoningEffortHigh,
					},
				},
			},
		}},
	})
	first := textViewOf(t, provider, "vip-writer")
	if first.Overrides == nil || !slices.Equal(first.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) {
		t.Fatalf("normalized disabled efforts = %#v", first.Overrides)
	}
	if !slices.Equal(effortValues(first.Effective.AvailableEfforts), []string{"low", "high", "max"}) ||
		!slices.Equal(effortValues(first.Effective.EnabledEfforts), []string{"max"}) ||
		first.Effective.DefaultEffort != generation.ReasoningEffortMax {
		t.Fatalf("initial blacklist effective = %#v", first.Effective)
	}
	_, textRaw := persistedTextConfigOf(t, dataDir, provider.ID, "vip-writer")
	persistedOverrides, ok := textRaw["overrides"].(map[string]any)
	if !ok {
		t.Fatalf("persisted overrides missing: %#v", textRaw)
	}
	rawDisabled, ok := persistedOverrides["disabled_efforts"].([]any)
	if !ok || len(rawDisabled) != 2 || rawDisabled[0] != "low" || rawDisabled[1] != "high" {
		t.Fatalf("persisted disabled_efforts = %#v", persistedOverrides["disabled_efforts"])
	}
	_, hasLegacy := persistedOverrides["reasoning_efforts"]
	if hasLegacy {
		t.Fatalf("legacy reasoning_efforts persisted: %#v", persistedOverrides)
	}

	updateWithCache := func(models map[string]any, name string) generation.ProviderSummary {
		t.Helper()
		writeModelsDevCacheFixture(t, dataDir, models)
		reloaded := newTestService(t, nil, dataDir)
		summary := mustProviderSummary(t, reloaded, provider.ID)
		return mustUpdateProvider(t, reloaded, generation.UpdateProviderInput{
			ID: provider.ID, Name: name, BaseURL: "https://efforts.example.com/v1", APIKeyMode: generation.UpdateAPIKeyModeKeep,
			Models: modelInputsFromSummary(summary),
		})
	}

	// 上游新增 xhigh：新档位自动启用，原隐藏档位保留
	withXHigh := updateWithCache(map[string]any{
		"deepseek-x": modelsDevTestModel("deepseek-x", "DeepSeek X", false, true, []string{"low", "high", "xhigh", "max"}, "high", 8192, generation.BindingLLMOpenAIChat),
	}, "黑名单档位-新增")
	xhighView := textViewOf(t, withXHigh, "vip-writer")
	if !slices.Equal(effortValues(xhighView.Effective.AvailableEfforts), []string{"low", "high", "xhigh", "max"}) ||
		!slices.Equal(effortValues(xhighView.Effective.EnabledEfforts), []string{"xhigh", "max"}) ||
		!slices.Equal(xhighView.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) {
		t.Fatalf("xhigh added effective = %#v", xhighView)
	}

	// 上游删减至与隐藏集合重合：差集为空安全回退全部当前可用档位且保留原隐藏集合
	shrunk := updateWithCache(map[string]any{
		"deepseek-x": modelsDevTestModel("deepseek-x", "DeepSeek X", false, true, []string{"low", "high"}, "high", 8192, generation.BindingLLMOpenAIChat),
	}, "黑名单档位-删减")
	shrunkView := textViewOf(t, shrunk, "vip-writer")
	if !slices.Equal(effortValues(shrunkView.Effective.AvailableEfforts), []string{"low", "high"}) ||
		!slices.Equal(effortValues(shrunkView.Effective.EnabledEfforts), []string{"low", "high"}) ||
		shrunkView.Effective.DefaultEffort != generation.ReasoningEffortHigh ||
		!slices.Equal(shrunkView.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) {
		t.Fatalf("disjoint fallback effective = %#v", shrunkView)
	}

	// 上游恢复档位后还原用户隐藏选择
	restored := updateWithCache(map[string]any{
		"deepseek-x": modelsDevTestModel("deepseek-x", "DeepSeek X", false, true, []string{"low", "high", "max"}, "high", 8192, generation.BindingLLMOpenAIChat),
	}, "黑名单档位-恢复")
	restoredView := textViewOf(t, restored, "vip-writer")
	if !slices.Equal(effortValues(restoredView.Effective.EnabledEfforts), []string{"max"}) ||
		!slices.Equal(restoredView.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) {
		t.Fatalf("restored hidden efforts = %#v", restoredView)
	}

	// 预览同样遵循黑名单与空差集回退
	preview, err := newTestService(t, nil, dataDir).ResolveTextModel(ctx, generation.ResolveTextModelInput{
		ModelID: "vip-writer", ProviderID: provider.ID,
		Text: &generation.TextModelInput{SameAs: "deepseek-x", Overrides: &generation.TextOverrides{
			DisabledEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh},
		}},
	})
	noErr(t, err)
	if !slices.Equal(effortValues(preview.Text.Effective.EnabledEfforts), []string{"max"}) {
		t.Fatalf("preview enabled efforts = %#v", preview.Text.Effective)
	}
}

func TestTextModelMissingSameAsAndSavePreservation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"ghost-ref": modelsDevTestModel("ghost-ref", "Ghost Ref", true, true, []string{"low", "high"}, "high", 4096, generation.BindingLLMOpenAIChat),
	})
	service := newTestService(t, nil, dataDir)
	provider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "引用失效", BaseURL: "https://ghost.example.com/v1", APIKey: "ghost-key",
		Models: []generation.ProviderModelInput{
			{
				ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{
					SameAs: "ghost-ref",
					Overrides: &generation.TextOverrides{
						Reasoning: boolPtr(true), DisabledEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow},
					},
				},
			},
			{
				ModelID: "second-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat, Text: &generation.TextModelInput{},
			},
		},
	})

	// 目录中移除目标但保持配置：重启后进入 missing 且保留 baseline/overrides
	noErr(t, os.Remove(filepath.Join(dataDir, "models_dev_cache.json")))
	// 构造仅含无关模型的在线缓存，确保嵌入快照也不含 ghost-ref
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"unrelated": modelsDevTestModel("unrelated", "Unrelated", false, false, nil, "", 100, ""),
	})
	missingService := newTestService(t, nil, dataDir)
	summary := mustProviderSummary(t, missingService, provider.ID)
	missingView, ok := findModelView(summary, "vip-writer")
	if !ok || missingView.Text == nil || missingView.Text.SameAs != "ghost-ref" ||
		missingView.Text.SameAsStatus != generation.SameAsStatusMissing ||
		missingView.Text.Baseline == nil || missingView.Text.Baseline.MaxOutputTokens != 4096 ||
		missingView.Text.Overrides == nil || missingView.Text.Overrides.Reasoning == nil || !*missingView.Text.Overrides.Reasoning ||
		!slices.Equal(missingView.Text.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow}) ||
		!slices.Equal(effortValues(missingView.Text.Effective.EnabledEfforts), []string{"high"}) {
		t.Fatalf("missing same_as view = %#v", missingView)
	}

	// ResolveTextModel 传入 provider_id 时允许读取已保存离线 baseline
	preview, err := missingService.ResolveTextModel(ctx, generation.ResolveTextModelInput{
		ModelID: "vip-writer", ProviderID: provider.ID,
		Text: &generation.TextModelInput{SameAs: "ghost-ref", Overrides: &generation.TextOverrides{Reasoning: boolPtr(true)}},
	})
	noErr(t, err)
	if preview.Text.SameAs != "ghost-ref" || preview.Text.SameAsStatus != generation.SameAsStatusMissing ||
		preview.Text.Baseline == nil || preview.Text.Baseline.MaxOutputTokens != 4096 {
		t.Fatalf("missing preview = %#v", preview)
	}
	if _, err := missingService.ResolveTextModel(ctx, generation.ResolveTextModelInput{
		ModelID: "vip-writer", Text: &generation.TextModelInput{SameAs: "ghost-ref"},
	}); !errors.Is(err, generation.ErrProviderModelSameAsInvalid) || appErrorCode(t, err).Code != "provider_model_same_as_invalid" {
		t.Fatalf("missing preview without provider err = %v", err)
	}

	// 新指定目录中不存在的引用必须拒绝保存
	if _, err := missingService.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, BaseURL: "https://ghost.example.com/v1", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{SameAs: "definitely-missing"},
		}},
	}); !errors.Is(err, generation.ErrProviderModelSameAsInvalid) || appErrorCode(t, err).Code != "provider_model_same_as_invalid" {
		t.Fatalf("new missing same_as err = %v", err)
	}

	// 编辑同供应商其他模型/字段时，原失效引用与 baseline 无损保留
	saved := mustUpdateProvider(t, missingService, generation.UpdateProviderInput{
		ID: provider.ID, Name: "引用失效-改名", BaseURL: "https://ghost.example.com/v1", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{
			{
				ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{
					SameAs: "ghost-ref",
					Overrides: &generation.TextOverrides{
						Reasoning: boolPtr(true), DisabledEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow},
					},
				},
			},
			{
				ModelID: "second-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat, Text: &generation.TextModelInput{},
			},
		},
	})
	savedView := textViewOf(t, saved, "vip-writer")
	if savedView.SameAs != "ghost-ref" || savedView.SameAsStatus != generation.SameAsStatusMissing ||
		savedView.Baseline == nil || savedView.Baseline.MaxOutputTokens != 4096 ||
		!slices.Equal(savedView.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow}) {
		t.Fatalf("saved missing reference = %#v", savedView)
	}
	resolvedNode := missingService.ResolveModelForNode(ctx, provider.ID, "vip-writer", generation.NodeKindText)
	if resolvedNode.Status != generation.ResolvedModelStatusAvailable || len(resolvedNode.Capabilities.Modes) != 1 {
		t.Fatalf("missing reference node resolution = %#v", resolvedNode)
	}
	reasoningParam := false
	for _, parameter := range resolvedNode.Capabilities.Parameters {
		if parameter.Key == generation.ParamKeyReasoningEffort {
			reasoningParam = true
			values := make([]string, 0, len(parameter.Options))
			for _, option := range parameter.Options {
				values = append(values, option.Value)
			}
			if !slices.Equal(values, []string{"high"}) || parameter.Default != "high" {
				t.Fatalf("missing reference reasoning param = %#v", parameter)
			}
		}
	}
	if !reasoningParam {
		t.Fatalf("missing reference reasoning param absent: %#v", resolvedNode.Capabilities.Parameters)
	}
}

func TestTextModelConfigSelfHealPreservesBaselineAndDisabledEfforts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"heal-ref": modelsDevTestModel("heal-ref", "Heal Ref", true, true, []string{"low", "high", "max"}, "high", 7777, generation.BindingLLMAnthropicMessages),
	})
	service := newTestService(t, nil, dataDir)
	provider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "自愈文本", BaseURL: "https://heal.example.com/v1", APIKey: "heal-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			Text: &generation.TextModelInput{
				SameAs:    "heal-ref",
				Overrides: &generation.TextOverrides{DisabledEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow}},
			},
		}},
	})
	primaryPath := filepath.Join(dataDir, "providers.json")
	backupPath := filepath.Join(dataDir, "providers.json.bak")
	valid, err := os.ReadFile(primaryPath)
	noErr(t, err)
	noErr(t, os.WriteFile(backupPath, valid, 0o600))
	noErr(t, os.WriteFile(primaryPath, []byte(`{"schema_version": 1, "providers": [`), 0o600))

	recovered := newTestService(t, nil, dataDir)
	state, err := recovered.GetProvidersState(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusRecoveredFromBackup || state.Recovery == nil {
		t.Fatalf("recovered state = %#v", state)
	}
	summary := mustProviderSummary(t, recovered, provider.ID)
	view := textViewOf(t, summary, "vip-writer")
	if view.SameAs != "heal-ref" || view.SameAsStatus != generation.SameAsStatusResolved ||
		view.Baseline == nil || view.Baseline.MaxOutputTokens != 7777 ||
		!slices.Equal(effortValues(view.Baseline.SupportedEfforts), []string{"low", "high", "max"}) ||
		view.Overrides == nil ||
		!slices.Equal(view.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow}) ||
		!slices.Equal(effortValues(view.Effective.EnabledEfforts), []string{"high", "max"}) {
		t.Fatalf("recovered text config = %#v", view)
	}
}

func TestTextModelRemoteRediscoveryPreservesExplicitConfigAndIndependentFlags(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"relay-remote": modelsDevTestModel("relay-remote", "Relay Remote", true, true, []string{"low", "high"}, "high", 4096, generation.BindingLLMOpenAIChat),
		"target-ghost": modelsDevTestModel("target-ghost", "Target Ghost", false, true, []string{"low", "high", "max"}, "high", 8192, generation.BindingLLMAnthropicMessages),
	})
	service := newTestService(t, nil, dataDir)
	provider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "远端重发现", BaseURL: "https://rediscover.example.com/v1", APIKey: "rediscover-key",
	})
	writeProviderCacheFixture(t, dataDir, map[string]any{
		provider.ID: discoveryEntryFixture("https://rediscover.example.com/v1", "rediscover-key", true, []generation.DiscoveredModel{{
			ModelID: "relay-remote", DisplayName: "Relay Remote Display", NodeKind: generation.NodeKindText,
			Binding: generation.BindingLLMAnthropicMessages,
		}}),
	}, nil)
	first := newTestService(t, nil, dataDir)
	enabled := mustEnableModel(t, first, provider.ID, "relay-remote")
	enabledView, ok := findModelView(enabled, "relay-remote")
	if !ok || enabledView.Source != generation.ModelSourceRemote || !enabledView.Configured ||
		enabledView.Binding != generation.BindingLLMAnthropicMessages || enabledView.Text == nil ||
		enabledView.Text.SameAs != "relay-remote" {
		t.Fatalf("remote initial enable view = %#v", enabledView)
	}
	updated := mustUpdateProvider(t, first, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, BaseURL: "https://rediscover.example.com/v1", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "relay-remote", NodeKind: generation.NodeKindText, Source: generation.ModelSourceRemote,
			Enabled: true, Binding: generation.BindingLLMAnthropicMessages,
			Text: &generation.TextModelInput{
				SameAs:    "target-ghost",
				Overrides: &generation.TextOverrides{DisabledEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow}},
			},
		}},
	})
	updatedView, ok := findModelView(updated, "relay-remote")
	if !ok || updatedView.Text == nil || updatedView.Text.SameAs != "target-ghost" ||
		updatedView.Text.Baseline == nil || updatedView.Text.Baseline.MaxOutputTokens != 8192 {
		t.Fatalf("remote updated view = %#v", updatedView)
	}

	// 完整发现暂时消失：stale=true 与 same_as_status 相互独立
	writeProviderCacheFixture(t, dataDir, map[string]any{
		provider.ID: discoveryEntryFixture("https://rediscover.example.com/v1", "rediscover-key", true, []generation.DiscoveredModel{}),
	}, nil)
	forbiddenService := newTestService(t, nil, dataDir)
	forbiddenSummary := mustProviderSummary(t, forbiddenService, provider.ID)
	forbiddenView, ok := findModelView(forbiddenSummary, "relay-remote")
	if !ok || !forbiddenView.Stale || forbiddenView.Text == nil ||
		forbiddenView.Text.SameAs != "target-ghost" || forbiddenView.Text.SameAsStatus != generation.SameAsStatusResolved ||
		forbiddenView.Binding != generation.BindingLLMAnthropicMessages ||
		!slices.Equal(forbiddenView.Text.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow}) {
		t.Fatalf("stale rediscovery view = %#v", forbiddenView)
	}

	// 目录同时移除引用目标且发现仍缺失：两个状态可同时存在，配置无损保留
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"unrelated": modelsDevTestModel("unrelated", "Unrelated", false, false, nil, "", 100, ""),
	})
	bothService := newTestService(t, nil, dataDir)
	bothSummary := mustProviderSummary(t, bothService, provider.ID)
	bothView, ok := findModelView(bothSummary, "relay-remote")
	if !ok || !bothView.Stale || bothView.Text == nil ||
		bothView.Text.SameAs != "target-ghost" || bothView.Text.SameAsStatus != generation.SameAsStatusMissing ||
		bothView.Text.Baseline == nil || bothView.Text.Baseline.MaxOutputTokens != 8192 ||
		bothView.Binding != generation.BindingLLMAnthropicMessages {
		t.Fatalf("stale+missing view = %#v", bothView)
	}

	// 再次完整发现并恢复目录：显式配置与协议完整保留，stale/missing 同时消除
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"relay-remote": modelsDevTestModel("relay-remote", "Relay Remote", false, false, []string{"high"}, "high", 2048, generation.BindingLLMOpenAIChat),
		"target-ghost": modelsDevTestModel("target-ghost", "Target Ghost", false, true, []string{"low", "high", "max"}, "high", 9999, generation.BindingLLMAnthropicMessages),
	})
	writeProviderCacheFixture(t, dataDir, map[string]any{
		provider.ID: discoveryEntryFixture("https://rediscover.example.com/v1", "rediscover-key", true, []generation.DiscoveredModel{{
			ModelID: "relay-remote", DisplayName: "Relay Remote Display", NodeKind: generation.NodeKindText,
			Binding: generation.BindingLLMOpenAIChat,
		}}),
	}, nil)
	restoredService := newTestService(t, nil, dataDir)
	restoredSummary := mustProviderSummary(t, restoredService, provider.ID)
	restoredView, ok := findModelView(restoredSummary, "relay-remote")
	if !ok || restoredView.Stale || restoredView.Text == nil ||
		restoredView.Text.SameAs != "target-ghost" || restoredView.Text.SameAsStatus != generation.SameAsStatusResolved ||
		restoredView.Text.Baseline == nil || restoredView.Text.Baseline.MaxOutputTokens != 8192 ||
		!slices.Equal(restoredView.Text.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow}) ||
		restoredView.Binding != generation.BindingLLMAnthropicMessages || restoredView.DisplayName != "Relay Remote Display" {
		t.Fatalf("rediscovered restored view = %#v", restoredView)
	}
}

func TestResolveTextModelPreviewAutoMatchExplicitAndDisplayName(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"preview-model": modelsDevTestModel("preview-model", "Preview Display", true, true, []string{"off", "high"}, "high", 2048, generation.BindingLLMAnthropicMessages),
	})
	service := newTestService(t, nil, dataDir)
	auto, err := service.ResolveTextModel(ctx, generation.ResolveTextModelInput{ModelID: "preview-model"})
	noErr(t, err)
	if auto.Text.SameAs != "preview-model" || auto.Text.SameAsStatus != generation.SameAsStatusResolved ||
		auto.Text.Baseline == nil || auto.Text.Baseline.MaxOutputTokens != 2048 ||
		auto.DefaultProtocol != generation.BindingLLMAnthropicMessages || auto.DisplayName != "Preview Display" ||
		!slices.Equal(effortValues(auto.Text.Effective.AvailableEfforts), []string{"off", "high"}) {
		t.Fatalf("auto preview = %#v", auto)
	}
	manual, err := service.ResolveTextModel(ctx, generation.ResolveTextModelInput{
		ModelID: "preview-model", Text: &generation.TextModelInput{},
	})
	noErr(t, err)
	if manual.Text.SameAs != "" || manual.Text.SameAsStatus != generation.SameAsStatusUnlinked ||
		manual.Text.Baseline != nil || manual.DefaultProtocol != "" || manual.DisplayName != "Preview Display" ||
		!slices.Equal(effortValues(manual.Text.Effective.AvailableEfforts), []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}) {
		t.Fatalf("manual preview = %#v", manual)
	}
	if _, err := service.ResolveTextModel(ctx, generation.ResolveTextModelInput{ModelID: " "}); appErrorCode(t, err).Code != "provider_config_invalid" {
		t.Fatalf("empty model_id err = %v", err)
	}
}

func TestTextModelConfigValidationRejectsMalformedEntries(t *testing.T) {
	t.Parallel()
	baseline := &generation.TextCapabilities{
		Vision: true, Reasoning: true,
		SupportedEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh},
		DefaultEffort:    generation.ReasoningEffortHigh, MaxOutputTokens: 1024,
	}
	cases := []struct {
		name  string
		entry generation.ModelEntry
	}{
		{
			name: "media_with_text_config",
			entry: generation.ModelEntry{
				ModelID: "video-model", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual,
				Enabled: true, Binding: "protocol/minimax/video-v1", Text: &generation.TextModelConfig{},
			},
		},
		{
			name: "text_missing_config",
			entry: generation.ModelEntry{
				ModelID: "text-model", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			},
		},
		{
			name: "same_as_without_baseline",
			entry: generation.ModelEntry{
				ModelID: "text-model", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelConfig{SameAs: "gpt-4o"},
			},
		},
		{
			name: "baseline_without_same_as",
			entry: generation.ModelEntry{
				ModelID: "text-model", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelConfig{Baseline: baseline},
			},
		},
		{
			name: "invalid_disabled_effort",
			entry: generation.ModelEntry{
				ModelID: "text-model", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelConfig{Overrides: &generation.TextOverrides{
					DisabledEfforts: []generation.ReasoningEffort{"turbo"},
				}},
			},
		},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dataDir := t.TempDir()
			writeProvidersFixture(t, dataDir, []generation.Provider{{
				ID: "prov-bad", Name: "坏配置", BaseURL: "https://bad.example.com/v1", APIKey: "bad-key",
				Models: []generation.ModelEntry{tc.entry},
			}})
			service := newTestService(t, nil, dataDir)
			state, err := service.GetProvidersState(context.Background())
			noErr(t, err)
			if state.Status != generation.ProviderStoreStatusReadOnlyProtected || state.Protection == nil {
				t.Fatalf("malformed config status = %#v", state)
			}
		})
	}
	t.Run("normalizes_effort_lists_on_load", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		writeProvidersFixture(t, dataDir, []generation.Provider{{
			ID: "prov-normalize", Name: "归一化", BaseURL: "https://norm.example.com/v1", APIKey: "norm-key",
			Models: []generation.ModelEntry{{
				ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelConfig{
					SameAs: "gpt-4o",
					Baseline: &generation.TextCapabilities{
						Vision: true, Reasoning: true,
						SupportedEfforts: []generation.ReasoningEffort{
							generation.ReasoningEffortHigh, generation.ReasoningEffortLow, generation.ReasoningEffortHigh,
						},
						DefaultEffort: generation.ReasoningEffortHigh, MaxOutputTokens: 2048,
					},
					Overrides: &generation.TextOverrides{
						DisabledEfforts: []generation.ReasoningEffort{
							generation.ReasoningEffortHigh, generation.ReasoningEffortLow, generation.ReasoningEffortHigh,
						},
					},
				},
			}},
		}})
		service := newTestService(t, nil, dataDir)
		summary := mustProviderSummary(t, service, "prov-normalize")
		view := textViewOf(t, summary, "vip-writer")
		if !slices.Equal(view.Baseline.SupportedEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) ||
			!slices.Equal(view.Overrides.DisabledEfforts, []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh}) ||
			!slices.Equal(effortValues(view.Effective.EnabledEfforts), []string{"low", "high"}) {
			t.Fatalf("normalized loaded config = %#v", view)
		}
	})
}

func TestTextModelDisplayNameNeverUsesSameAs(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	service := generation.New(nil, nil, dataDir)
	reg := service.Registry()
	noErr(t, reg.RegisterLLMProtocol(&registryFakeLLM{
		spec: generation.LLMProtocolSpec{ProtocolID: generation.ProtocolOpenAIChat, DisplayName: "OpenAI Chat"},
	}))
	noErr(t, reg.RegisterPreset(generation.Preset{
		ID: "names-preset", Name: "Names", DefaultBaseURL: "https://names.example.com",
		SupportedNodeKinds: []string{generation.NodeKindText},
		BuiltinModels: []generation.PresetBuiltinModel{{
			ModelID: "builtin-id", DisplayName: "内置显示名", NodeKind: generation.NodeKindText,
			Binding: generation.BindingLLMOpenAIChat,
		}},
	}))
	noErr(t, reg.RegisterTextMetadataLookup(registryFakeLookup{
		"builtin-id": {
			CanonicalID: "builtin-id", DisplayName: "目录显示名-内置ID", Vision: true, Reasoning: true, MaxOutputTokens: 4096,
		},
		"actual-id": {
			CanonicalID: "actual-id", DisplayName: "目录显示名-实际ID", Vision: false, Reasoning: true, MaxOutputTokens: 8192,
		},
		"same-target": {
			CanonicalID: "same-target", DisplayName: "目录显示名-SameAs", Vision: true, Reasoning: false, MaxOutputTokens: 16384,
			DefaultProtocol: generation.BindingLLMAnthropicMessages,
		},
	}))
	noErr(t, reg.Freeze())
	noErr(t, service.LoadProviders())

	catalog := service.RegistryCatalog()
	if len(catalog.Presets) != 1 || len(catalog.Presets[0].BuiltinModels) != 1 {
		t.Fatalf("catalog = %#v", catalog.Presets)
	}
	builtinInfo := catalog.Presets[0].BuiltinModels[0]
	if builtinInfo.DisplayName != "内置显示名" || builtinInfo.Text == nil ||
		builtinInfo.Text.SameAs != "builtin-id" || builtinInfo.Text.SameAsStatus != generation.SameAsStatusResolved {
		t.Fatalf("builtin catalog info = %#v", builtinInfo)
	}

	provider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "显示名验证", PresetID: "names-preset", APIKey: "names-key",
		Models: []generation.ProviderModelInput{
			{
				ModelID: "builtin-id", NodeKind: generation.NodeKindText, Source: generation.ModelSourceBuiltin,
				Enabled: true, Text: &generation.TextModelInput{SameAs: "same-target"},
			},
			{
				ModelID: "actual-id", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{SameAs: "same-target"},
			},
			{
				ModelID: "plain-id", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{SameAs: "same-target"},
			},
			{
				ModelID: "aliased-id", Alias: "我的别名", NodeKind: generation.NodeKindText,
				Source: generation.ModelSourceManual, Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelInput{SameAs: "same-target"},
			},
		},
	})
	expectDisplayName := func(modelID, want string) {
		t.Helper()
		view, ok := findModelView(provider, modelID)
		if !ok || view.DisplayName != want {
			t.Fatalf("display name for %s = %q, want %q (view %#v)", modelID, view.DisplayName, want, view)
		}
	}
	expectDisplayName("builtin-id", "内置显示名")
	expectDisplayName("actual-id", "目录显示名-实际ID")
	expectDisplayName("plain-id", "plain-id")
	expectDisplayName("aliased-id", "我的别名")
	for _, modelID := range []string{"builtin-id", "actual-id", "plain-id", "aliased-id"} {
		view, _ := findModelView(provider, modelID)
		if view.Text == nil || view.Text.SameAs != "same-target" || view.Text.SameAsStatus != generation.SameAsStatusResolved {
			t.Fatalf("same_as view %s = %#v", modelID, view.Text)
		}
	}
}

func TestServiceListTextModelReferencesReturnsSortedCatalogCopy(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	writeModelsDevCacheFixture(t, dataDir, map[string]any{
		"zeta-model":  modelsDevTestModel("zeta-model", "Zeta Model", false, true, []string{"high"}, "high", 1024, ""),
		"Alpha-Model": modelsDevTestModel("Alpha-Model", "Alpha Model", true, false, nil, "", 2048, ""),
	})
	service := newTestService(t, nil, dataDir)
	want := []generation.TextModelReference{
		{ID: "Alpha-Model", Name: "Alpha Model"},
		{ID: "zeta-model", Name: "Zeta Model"},
	}
	references := service.ListTextModelReferences(context.Background())
	if !slices.Equal(references, want) {
		t.Fatalf("ListTextModelReferences = %#v, want %#v", references, want)
	}
	references[0] = generation.TextModelReference{ID: "mutated", Name: "Mutated"}
	if again := service.ListTextModelReferences(context.Background()); !slices.Equal(again, want) {
		t.Fatalf("ListTextModelReferences defensive copy broken: %#v", again)
	}
	empty := generation.New(nil, nil, t.TempDir())
	if got := empty.ListTextModelReferences(context.Background()); got == nil || len(got) != 0 {
		t.Fatalf("empty service ListTextModelReferences = %#v, want empty non-nil slice", got)
	}
}
