package project_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

type taskCheckedDeletion struct{ store *platform.Store }

func (d taskCheckedDeletion) HasNonTerminalTasks(ctx context.Context, id string) (bool, error) {
	return generation.HasNonTerminalProjectTasks(ctx, d.store, id)
}

func (taskCheckedDeletion) PrepareCleanup(context.Context, string) (project.CleanupPlan, error) {
	return project.CleanupPlan{}, errors.New("project cleanup ran past a failed precondition")
}

func (taskCheckedDeletion) ReclaimBlobs(context.Context, string, []string, []string) error {
	return errors.New("blob reclamation ran past a failed precondition")
}

func openCleanupFixture(t *testing.T) (*platform.Store, *testkit.ChangeRecorder, *project.Service) {
	t.Helper()
	store := testkit.OpenStore(t, allMigrations()...)
	changes := testkit.NewChanges(t)
	rec := testkit.NewChangeRecorder(t, changes)
	return store, rec, project.New(store, changes, project.Dependencies{Deletion: taskCheckedDeletion{store: store}})
}

func TestFreshSchemaBusinessTables(t *testing.T) {
	t.Parallel()
	store := testkit.OpenStore(t, allMigrations()...)
	rows, err := store.Query(context.Background(), `SELECT name FROM sqlite_master
		WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations' ORDER BY name`)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{
		"asset_derivation_inputs": true, "asset_derivations": true,
		"asset_metadata": true, "asset_metadata_inputs": true, "blobs": true, "canvas_groups": true, "canvas_nodes": true,
		"generation_tasks": true, "generation_task_candidates": true, "generation_task_inputs": true, "generation_versions": true,
		"library_asset_items": true, "library_design_sheet_items": true, "library_design_sheets": true, "library_folders": true, "node_config": true, "node_config_assets": true,
		"node_references": true, "nodes": true, "project_assets": true, "projects": true,
		"saved_prompt_attachments": true, "saved_prompts": true,
	}
	if len(rows.Values) != len(want) {
		t.Fatalf("business tables = %#v", rows.Values)
	}
	for _, row := range rows.Values {
		if name, _ := row[0].(string); !want[name] {
			t.Fatalf("unexpected table %#v", row)
		} else {
			delete(want, name)
		}
	}
	testkit.AssertForeignKeys(t, store)
}

func TestDeleteProjectPreconditionsAndGuards(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("missing_and_task_query_error", func(t *testing.T) {
		t.Parallel()
		store, _, projects := openCleanupFixture(t)
		created, _ := projects.CreateProject(ctx, "任务查询失败")
		if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "ALTER TABLE generation_tasks RENAME TO unavailable_generation_tasks"}}); err != nil {
			t.Fatal(err)
		}
		if err := projects.DeleteProject(ctx, "missing"); !errors.Is(err, project.ErrProjectNotFound) {
			t.Fatalf("missing project = %v, want ErrProjectNotFound", err)
		}
		if err := projects.DeleteProject(ctx, created.ID); err == nil || !strings.Contains(err.Error(), "no such table: generation_tasks") {
			t.Fatalf("task query failure = %v", err)
		}
		if _, err := projects.GetProject(ctx, created.ID); err != nil {
			t.Fatalf("task query error removed project: %v", err)
		}
	})

	t.Run("active_task_blocks_before_missing_nodes", func(t *testing.T) {
		t.Parallel()
		store, rec, projects := openCleanupFixture(t)
		created, _ := projects.CreateProject(ctx, "活跃任务")
		rec.Reset()
		if _, err := store.Transaction(ctx, []sqlite.Statement{{
			SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('task',?,'node','image','uncertain','provider','model','text-to-image',1,1)`,
			Args: []any{created.ID},
		}}); err != nil {
			t.Fatal(err)
		}
		if err := projects.DeleteProject(ctx, created.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
			t.Fatalf("active task deletion = %v", err)
		}
		if len(rec.Snapshot()) != 0 {
			t.Fatalf("unexpected notifications: %#v", rec.Snapshot())
		}
		if _, err := projects.GetProject(ctx, created.ID); err != nil {
			t.Fatalf("project deleted despite active task: %v", err)
		}
	})

	t.Run("missing_nodes_service_rolls_back", func(t *testing.T) {
		t.Parallel()
		store, rec, projects := openCleanupFixture(t)
		created, _ := projects.CreateProject(ctx, "未接节点")
		rec.Reset()
		if _, err := store.Transaction(ctx, []sqlite.Statement{
			{SQL: "INSERT INTO nodes(id,project_id,type,type_locked,next_version_number) VALUES('n1',?,'text',0,1)", Args: []any{created.ID}},
			{SQL: "INSERT INTO canvas_nodes(node_id,project_id,x,y,width,height,z_index) VALUES('n1',?,0,0,224,126,0)", Args: []any{created.ID}},
		}); err != nil {
			t.Fatal(err)
		}
		if err := projects.DeleteProject(ctx, created.ID); err == nil || err.Error() != "project: nodes service is not attached" {
			t.Fatalf("missing nodes deletion = %v", err)
		}
		if len(rec.Snapshot()) != 0 {
			t.Fatalf("unexpected notifications: %#v", rec.Snapshot())
		}
		for _, table := range []string{"projects", "canvas_nodes", "nodes"} {
			if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM "+table); got != 1 {
				t.Fatalf("%s count = %d, want 1", table, got)
			}
		}
	})
}
