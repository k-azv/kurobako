package generation_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func TestMain(main *testing.M) {
	platform.SetLoopbackGuard(true)
	os.Exit(main.Run())
}

func newTestService(test *testing.T, store *platform.Store, dataDir string) *generation.Service {
	test.Helper()
	return generation.New(store, platform.NewChanges(), dataDir)
}

func newTaskStore(test *testing.T) *platform.Store {
	test.Helper()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "tasks.db"))
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	return store
}

func insertTask(test *testing.T, store *platform.Store, taskID, providerID, status string) {
	test.Helper()
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		Args: []any{taskID, "project", "node", "video", status, providerID, "model", "text-to-video", 1, 1},
	}}); err != nil {
		test.Fatal(err)
	}
}

func mediaProvider(test *testing.T, service *generation.Service) generation.ProviderSummary {
	test.Helper()
	summary, err := service.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name:     "MiniMax 主账号",
		Track:    generation.TrackMedia,
		PresetID: "minimax",
		SiteID:   "cn",
		APIKey:   "test-api-key-0123456789",
	})
	if err != nil {
		test.Fatal(err)
	}
	return summary
}

func textProvider(test *testing.T, service *generation.Service, name, presetID, protocol, baseURL string) generation.ProviderSummary {
	test.Helper()
	input := generation.CreateProviderInput{
		Name:     name,
		Track:    generation.TrackText,
		PresetID: presetID,
		Protocol: protocol,
		BaseURL:  baseURL,
		APIKey:   "text-api-key-0123456789",
	}
	if presetID == "minimax" {
		input.SiteID = "cn"
	}
	summary, err := service.CreateProvider(context.Background(), input)
	if err != nil {
		test.Fatal(err)
	}
	return summary
}
