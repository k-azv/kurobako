package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestAssembleAppServicesSyncsLinkedBaselineOnStartup(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	visionOverride := false
	config := generation.ProviderConfigFile{
		SchemaVersion: generation.ProviderConfigSchemaVersion,
		Providers: []generation.Provider{{
			ID: "prov-startup", Name: "启动同步", BaseURL: "https://startup.sync.example/v1", APIKey: "startup-key",
			UpdatedAt: 777,
			Models: []generation.ModelEntry{{
				ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
				Enabled: true, Binding: generation.BindingLLMOpenAIChat,
				Text: &generation.TextModelConfig{
					SameAs: "deepseek-x",
					Baseline: &generation.TextCapabilities{
						Vision: false, Reasoning: true,
						SupportedEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh},
						DefaultEffort:    generation.ReasoningEffortHigh, MaxOutputTokens: 8192,
					},
					Overrides: &generation.TextOverrides{Vision: &visionOverride},
				},
			}},
		}},
	}
	encodedProviders, err := json.MarshalIndent(config, "", "  ")
	mustOK(t, err)
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), append(encodedProviders, '\n'), 0o600))
	encodedCache, err := json.Marshal(map[string]any{
		"schema_version": 1,
		"fetched_at":     "2026-12-17T12:00:00Z",
		"models": map[string]any{
			"deepseek-x": map[string]any{
				"id": "deepseek-x", "name": "DeepSeek X", "vision": false, "reasoning": true,
				"supported_efforts": []string{"low", "high", "xhigh"}, "default_effort": "high",
				"max_output_tokens": 16384, "default_protocol": generation.BindingLLMOpenAIChat,
			},
		},
	})
	mustOK(t, err)
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "models_dev_cache.json"), encodedCache, 0o600))

	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"))
	state := must(services.catalog.GetProvidersState(context.Background()))(t)
	if len(state.Providers) != 1 || len(state.Providers[0].Models) != 1 {
		t.Fatalf("providers state = %#v", state)
	}
	model := state.Providers[0].Models[0]
	if model.Text == nil || model.Text.Baseline == nil || model.Text.Baseline.MaxOutputTokens != 16384 ||
		!slices.Contains(model.Text.Baseline.SupportedEfforts, generation.ReasoningEffortXHigh) ||
		!slices.Equal(model.Text.Effective.AvailableEfforts, []generation.ReasoningEffort{"low", "high", "xhigh"}) ||
		model.Text.Overrides == nil || model.Text.Overrides.Vision == nil || *model.Text.Overrides.Vision {
		t.Fatalf("startup synced model view = %#v", model)
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	mustOK(t, err)
	var persisted generation.ProviderConfigFile
	mustOK(t, json.Unmarshal(raw, &persisted))
	if len(persisted.Providers) != 1 || persisted.Providers[0].UpdatedAt != 777 {
		t.Fatalf("startup sync changed provider metadata: %#v", persisted.Providers)
	}
	persistedText := persisted.Providers[0].Models[0].Text
	if persistedText == nil || persistedText.Baseline == nil || persistedText.Baseline.MaxOutputTokens != 16384 ||
		persistedText.Overrides == nil || persistedText.Overrides.Vision == nil || *persistedText.Overrides.Vision {
		t.Fatalf("startup sync persisted text = %#v", persistedText)
	}
	backupInfo, err := os.Stat(filepath.Join(dataDir, "providers.json.bak"))
	mustOK(t, err)
	if backupInfo.Mode().Perm() != 0o600 {
		t.Fatalf("startup sync backup mode = %o", backupInfo.Mode().Perm())
	}
	backupRaw, err := os.ReadFile(filepath.Join(dataDir, "providers.json.bak"))
	mustOK(t, err)
	var backup generation.ProviderConfigFile
	mustOK(t, json.Unmarshal(backupRaw, &backup))
	if backup.Providers[0].Models[0].Text.Baseline.MaxOutputTokens != 8192 {
		t.Fatalf("startup sync backup baseline = %#v", backup.Providers[0].Models[0].Text.Baseline)
	}
}
