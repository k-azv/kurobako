package generation_test

import (
	"context"
	"os"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/minimax"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestMain(main *testing.M) {
	platform.SetLoopbackGuard(true)
	os.Exit(main.Run())
}

func noErr(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func appErrorCode(t *testing.T, err error) *platform.AppError {
	t.Helper()
	appErr, ok := platform.AsAppError(err)
	if !ok {
		t.Fatalf("err = %v, want structured AppError", err)
	}
	return appErr
}

func registerTestRegistry(t *testing.T, reg *generation.Registry, dataDir string) {
	t.Helper()
	_, err := llm.Register(reg, llm.Options{DataDir: dataDir})
	noErr(t, err)
	noErr(t, minimax.Register(reg, minimax.Options{DataDir: dataDir}))
	noErr(t, reg.Freeze())
}

func newRegisteredService(t *testing.T, store *platform.Store, changes *platform.Changes, dataDir string) *generation.Service {
	t.Helper()
	service := generation.New(store, changes, dataDir)
	registerTestRegistry(t, service.Registry(), dataDir)
	noErr(t, service.LoadProviders())
	return service
}

func newTestService(t *testing.T, store *platform.Store, dataDir string) *generation.Service {
	t.Helper()
	return newRegisteredService(t, store, testkit.NewChanges(t), dataDir)
}

func newTaskStore(t *testing.T) *platform.Store {
	t.Helper()
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	return testkit.OpenStore(t, migrations...)
}

func mustExec(t *testing.T, store *platform.Store, statements ...sqlite.Statement) {
	t.Helper()
	_, err := store.Transaction(context.Background(), statements)
	noErr(t, err)
}

func mustQuery(t *testing.T, store *platform.Store, sql string, args ...any) sqlite.Rows {
	t.Helper()
	res, err := store.Query(context.Background(), sql, args...)
	noErr(t, err)
	return res
}

func insertTask(t *testing.T, store *platform.Store, taskID, providerID, status string) {
	t.Helper()
	mustExec(t, store, sqlite.Statement{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		Args: []any{taskID, "project", "node", "video", status, providerID, "model", "text-to-video", 1, 1},
	})
}

func mustCreateProvider(t *testing.T, s *generation.Service, in generation.CreateProviderInput) generation.ProviderSummary {
	t.Helper()
	out, err := s.CreateProvider(context.Background(), in)
	noErr(t, err)
	return out
}

func mustUpdateProvider(t *testing.T, s *generation.Service, in generation.UpdateProviderInput) generation.ProviderSummary {
	t.Helper()
	out, err := s.UpdateProvider(context.Background(), in)
	noErr(t, err)
	return out
}

func enabledPresetModels(s *generation.Service, presetID string) []generation.ProviderModelInput {
	catalog := s.RegistryCatalog()
	for _, preset := range catalog.Presets {
		if preset.ID != presetID {
			continue
		}
		models := make([]generation.ProviderModelInput, 0, len(preset.BuiltinModels))
		for _, model := range preset.BuiltinModels {
			models = append(models, generation.ProviderModelInput{
				ModelID:  model.ModelID,
				NodeKind: model.NodeKind,
				Source:   generation.ModelSourceBuiltin,
				Enabled:  true,
			})
		}
		return models
	}
	return nil
}

func mediaProvider(t *testing.T, s *generation.Service) generation.ProviderSummary {
	t.Helper()
	return mustCreateProvider(t, s, generation.CreateProviderInput{
		Name: "MiniMax 主账号", PresetID: "minimax", SiteID: "cn", APIKey: "test-api-key-0123456789",
		Models: enabledPresetModels(s, "minimax"),
	})
}

func textProvider(t *testing.T, s *generation.Service, name, presetID, protocol, baseURL string) generation.ProviderSummary {
	t.Helper()
	in := generation.CreateProviderInput{
		Name: name, PresetID: presetID, BaseURL: baseURL, APIKey: "text-api-key-0123456789",
	}
	if presetID != "" {
		in.Models = enabledPresetModels(s, presetID)
	} else {
		in.Models = []generation.ProviderModelInput{{
			ModelID: "manual-alpha", NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceManual, Enabled: true,
			Binding: "llm/" + protocol,
		}}
	}
	return mustCreateProvider(t, s, in)
}

func mustModel(t *testing.T, s *generation.Service, providerID, modelID, nodeKind string) generation.ModelCapabilities {
	t.Helper()
	model, err := s.ResolveProviderModel(context.Background(), providerID, modelID, nodeKind)
	noErr(t, err)
	return model
}

func assertChangesMatch(t *testing.T, got, want []platform.Change) {
	t.Helper()
	filtered := make([]platform.Change, 0, len(got))
	for _, change := range got {
		if change.Resource == platform.ProviderResource {
			if change.Kind != "tasks_changed" || change.ID == "" {
				t.Fatalf("unexpected provider change = %#v", change)
			}
			continue
		}
		filtered = append(filtered, change)
	}
	if len(filtered) != len(want) {
		t.Fatalf("events = %#v, want %#v", filtered, want)
	}
	var prevRev uint64
	for index := range want {
		if filtered[index].Resource != want[index].Resource || filtered[index].ID != want[index].ID ||
			filtered[index].Kind != want[index].Kind || filtered[index].Revision <= prevRev {
			t.Fatalf("events = %#v, want %#v (monotonic revision)", filtered, want)
		}
		prevRev = filtered[index].Revision
	}
}

func nonProviderChanges(changes []platform.Change) []platform.Change {
	filtered := make([]platform.Change, 0, len(changes))
	for _, change := range changes {
		if change.Resource != platform.ProviderResource {
			filtered = append(filtered, change)
		}
	}
	return filtered
}
