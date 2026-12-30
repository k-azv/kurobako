package app

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestAssemblyRegistersRegistryBeforeLoadingProvidersAndSkipsFreshFiles(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	freshDir := t.TempDir()
	fresh := openAppServicesAt(t, freshDir, filepath.Join(freshDir, "fresh.db"))
	if _, err := os.Stat(filepath.Join(freshDir, "providers.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("fresh startup created providers.json: %v", err)
	}
	if _, err := os.Stat(filepath.Join(freshDir, "provider_cache.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("fresh startup created provider_cache.json: %v", err)
	}
	freshState, err := fresh.Catalog.GetProvidersState(ctx)
	if err != nil || freshState.Status != generation.ProviderStoreStatusReady || len(freshState.Providers) != 0 {
		t.Fatalf("fresh state = %#v, %v", freshState, err)
	}

	dataDir := t.TempDir()
	raw := []byte("{\n  \"schema_version\": 1,\n  \"providers\": [\n    {\n      \"id\": \"seed-provider\",\n      \"name\": \"启动账号\",\n      \"preset_id\": \"minimax\",\n      \"site_id\": \"cn\",\n      \"api_key\": \"seed-key-value\",\n      \"models\": [\n        {\n          \"model_id\": \"MiniMax-H3\",\n          \"node_kind\": \"video\",\n          \"source\": \"builtin\",\n          \"enabled\": true\n        }\n      ],\n      \"created_at\": 1,\n      \"updated_at\": 1\n    }\n  ]\n}\n")
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), raw, 0o600))
	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "seed.db"))
	state, err := services.Catalog.GetProvidersState(ctx)
	mustOK(t, err)
	if state.Status != generation.ProviderStoreStatusReady || len(state.Providers) != 1 || state.Protection != nil {
		t.Fatalf("loaded state = %#v", state)
	}
	provider := state.Providers[0]
	if provider.ID != "seed-provider" || provider.Name != "启动账号" || provider.EffectiveBaseURL != "https://api.minimaxi.com" {
		t.Fatalf("loaded provider = %#v", provider)
	}
	h3, ok := findProviderModel(provider.Models, "MiniMax-H3")
	if !ok || !h3.Enabled || h3.BindingStatus != generation.BindingStatusResolved {
		t.Fatalf("loaded models = %#v", provider.Models)
	}
	after, _ := os.ReadFile(filepath.Join(dataDir, "providers.json"))
	if string(after) != string(raw) {
		t.Fatal("startup rewrote valid providers.json")
	}
}

func TestAssemblyPublishesProviderTasksChangedOnCreateAndTerminal(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "事件项目"))(t)
	prov := createMediaProvider(t, s, "事件账号")
	cn := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	saveConfig(t, s, cn.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "text-to-image", "事件提示", nil)

	var mu sync.Mutex
	events := []platform.Change{}
	unsubscribe := s.Changes.Subscribe(func(change platform.Change) {
		mu.Lock()
		events = append(events, change)
		mu.Unlock()
	})
	t.Cleanup(unsubscribe)

	task := must(s.Nodes.SubmitNodeTask(ctx, cn.Node.ID))(t)
	finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || finished.SubmitEvidence != generation.SubmitEvidenceAccepted {
		t.Fatalf("assembled archive = %#v", finished)
	}
	testkit.Eventually(t, 3*time.Second, "provider tasks_changed batch", func() bool {
		mu.Lock()
		defer mu.Unlock()
		tasksChanged := 0
		sawCreatedTask, sawUpdatedTask := false, false
		for _, change := range events {
			if change.Resource == platform.TaskResource && change.ID == task.ID {
				if change.Kind == "created" {
					sawCreatedTask = true
				}
				if change.Kind == "updated" {
					sawUpdatedTask = true
				}
			}
			if change.Resource == platform.ProviderResource && change.ID == prov.ID && change.Kind == "tasks_changed" {
				tasksChanged++
			}
		}
		return tasksChanged >= 2 && sawCreatedTask && sawUpdatedTask
	})
	mu.Lock()
	providerEvents := 0
	for _, change := range events {
		if change.Resource == platform.ProviderResource {
			if change.Kind != "tasks_changed" {
				t.Fatalf("unexpected provider event = %#v", change)
			}
			providerEvents++
		}
	}
	mu.Unlock()
	if providerEvents < 2 {
		t.Fatalf("provider tasks_changed events = %d", providerEvents)
	}
}

func TestAssembleSyncsLinkedBaselineOnStartup(t *testing.T) {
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
	state := must(services.Catalog.GetProvidersState(context.Background()))(t)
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
	if runtime.GOOS != "windows" && backupInfo.Mode().Perm() != 0o600 {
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

func TestAssembleErrorPathsAndIdempotentClose(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	if _, err := Assemble(ctx, Options{}); err == nil {
		t.Fatal("expected error for empty options")
	}
	dir := t.TempDir()
	wantErr := errors.New("register fail")
	if _, err := Assemble(ctx, Options{
		DataDir: dir, DBPath: filepath.Join(dir, "k.db"),
		RegisterRegistry: func(*generation.Registry) error { return wantErr },
	}); !errors.Is(err, wantErr) {
		t.Fatalf("RegisterRegistry error = %v, want %v", err, wantErr)
	}
	services := openAppServices(t)
	mustOK(t, services.Close())
	mustOK(t, services.Close())
}

func findProviderModel(models []generation.ProviderModelView, modelID string) (generation.ProviderModelView, bool) {
	for _, model := range models {
		if model.ModelID == modelID {
			return model, true
		}
	}
	return generation.ProviderModelView{}, false
}
