package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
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
	freshState, err := fresh.catalog.GetProvidersState(ctx)
	if err != nil || freshState.Status != generation.ProviderStoreStatusReady || len(freshState.Providers) != 0 {
		t.Fatalf("fresh state = %#v, %v", freshState, err)
	}

	dataDir := t.TempDir()
	raw := []byte("{\n  \"schema_version\": 1,\n  \"providers\": [\n    {\n      \"id\": \"seed-provider\",\n      \"name\": \"启动账号\",\n      \"preset_id\": \"minimax\",\n      \"site_id\": \"cn\",\n      \"api_key\": \"seed-key-value\",\n      \"models\": [\n        {\n          \"model_id\": \"MiniMax-H3\",\n          \"node_kind\": \"video\",\n          \"source\": \"builtin\",\n          \"enabled\": true\n        }\n      ],\n      \"created_at\": 1,\n      \"updated_at\": 1\n    }\n  ]\n}\n")
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), raw, 0o600))
	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "seed.db"))
	state, err := services.catalog.GetProvidersState(ctx)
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

func TestGenerationAPIOpenProviderConfigFileUsesWhitelistAndInjectedOpener(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	valid := []byte("{\n  \"schema_version\": 1,\n  \"providers\": []\n}\n")
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), valid, 0o600))
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), valid, 0o600))
	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "config-open.db"))
	opened := []string{}
	api := generationAPI{service: services.catalog, openConfigPath: func(path string) error {
		opened = append(opened, path)
		return nil
	}}
	mustOK(t, api.OpenProviderConfigFile(ctx, generation.ProviderConfigFileTarget{Kind: "primary"}))
	mustOK(t, api.OpenProviderConfigFile(ctx, generation.ProviderConfigFileTarget{Kind: "backup"}))
	if len(opened) != 2 || opened[0] != filepath.Join(dataDir, "providers.json") ||
		opened[1] != filepath.Join(dataDir, "providers.json.bak") {
		t.Fatalf("opened paths = %v", opened)
	}
	for _, target := range []generation.ProviderConfigFileTarget{
		{Kind: "corrupt", FileID: "not-registered"},
		{Kind: "custom", FileID: opened[0]},
	} {
		err := api.OpenProviderConfigFile(ctx, target)
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != "provider_config_file_forbidden" {
			t.Fatalf("forbidden %#v err = %v", target, err)
		}
	}
	if len(opened) != 2 {
		t.Fatalf("forbidden target reached opener: %v", opened)
	}
	apiWithoutOpener := generationAPI{service: services.catalog}
	if err := apiWithoutOpener.OpenProviderConfigFile(ctx, generation.ProviderConfigFileTarget{Kind: "primary"}); err == nil {
		t.Fatal("missing opener should fail")
	}
}

func TestAssemblyPublishesProviderTasksChangedOnCreateAndTerminal(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	driver := &asmDriver{getFn: func(_ context.Context, id string) (generation.RemoteTask, error) {
		return generation.RemoteTask{RemoteTaskID: id, Status: generation.RemoteStatusFailed}, nil
	}}
	s := openAppServices(t, withFastEngine, withMediaDriver("image-01", driver))
	proj := must(s.projects.CreateProject(ctx, "事件项目"))(t)
	prov := createMediaProvider(t, s, "事件账号")
	cn := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	saveConfig(t, s, cn.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "text-to-image", "事件提示", nil)

	var mu sync.Mutex
	events := []platform.Change{}
	unsubscribe := s.changes.Subscribe(func(change platform.Change) {
		mu.Lock()
		events = append(events, change)
		mu.Unlock()
	})
	t.Cleanup(unsubscribe)

	task := must(s.nodes.SubmitNodeTask(ctx, cn.Node.ID))(t)
	waitTask(t, s.catalog, task.ID, func(status generation.TaskSummary) bool {
		return status.Status == generation.TaskStatusFailed
	})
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

func findProviderModel(models []generation.ProviderModelView, modelID string) (generation.ProviderModelView, bool) {
	for _, model := range models {
		if model.ModelID == modelID {
			return model, true
		}
	}
	return generation.ProviderModelView{}, false
}
