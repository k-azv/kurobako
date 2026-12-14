package generation_test

import (
	"context"
	"os"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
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

func newTestService(t *testing.T, store *platform.Store, dataDir string) *generation.Service {
	t.Helper()
	return generation.New(store, testkit.NewChanges(t), dataDir)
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

func mediaProvider(t *testing.T, s *generation.Service) generation.ProviderSummary {
	t.Helper()
	return mustCreateProvider(t, s, generation.CreateProviderInput{
		Name: "MiniMax 主账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "test-api-key-0123456789",
	})
}

func textProvider(t *testing.T, s *generation.Service, name, presetID, protocol, baseURL string) generation.ProviderSummary {
	t.Helper()
	in := generation.CreateProviderInput{
		Name: name, Track: generation.TrackText, PresetID: presetID, Protocol: protocol, BaseURL: baseURL, APIKey: "text-api-key-0123456789",
	}
	if presetID == "minimax" {
		in.SiteID = "cn"
	}
	return mustCreateProvider(t, s, in)
}
