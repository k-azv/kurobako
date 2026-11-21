package generation_test

import (
	"context"
	"path/filepath"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func TestGenerationTaskLifecycleQueries(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "generation.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('p','P',0,0,1,1,1)"},
		{SQL: "INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('t','p','n','image','uncertain','provider','model','text-to-image',1,1)"},
	}); err != nil {
		test.Fatal(err)
	}
	active, err := generation.HasNonTerminalProjectTasks(ctx, store, "p")
	if err != nil {
		test.Fatal(err)
	}
	if !active {
		test.Fatal("uncertain task was not treated as non-terminal")
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='succeeded' WHERE id='t'",
	}}); err != nil {
		test.Fatal(err)
	}
	active, err = generation.HasNonTerminalProjectTasks(ctx, store, "p")
	if err != nil {
		test.Fatal(err)
	}
	if active {
		test.Fatal("succeeded task was treated as non-terminal")
	}
	if statements := generation.DeleteProjectStatements("p"); len(statements) != 2 {
		test.Fatalf("delete statements = %d, want 2", len(statements))
	}
}

func TestNonTerminalTaskStatuses(test *testing.T) {
	want := []string{"local_queued", "submitting", "queued", "running", "downloading_archiving", "uncertain"}
	if !slices.Equal(generation.NonTerminalTaskStatuses, want) {
		test.Fatalf("non-terminal statuses = %v", generation.NonTerminalTaskStatuses)
	}
}

func TestGenerationMigrationReplacesFrozenJSONWithInputsAndIndexes(test *testing.T) {
	store := newTaskStore(test)
	rows, err := store.Query(context.Background(), "PRAGMA table_info(generation_tasks)")
	if err != nil {
		test.Fatal(err)
	}
	for _, row := range rows.Values {
		if len(row) > 1 && row[1] == "frozen_inputs_json" {
			test.Fatal("legacy frozen_inputs_json column remains")
		}
	}
	rows, err = store.Query(context.Background(), `SELECT name FROM sqlite_master
		WHERE type IN ('table','index') AND (
			name='generation_task_inputs' OR
			name='generation_tasks_node_nonterminal' OR
			name='generation_versions_task'
		) ORDER BY name`)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 3 {
		test.Fatalf("generation task schema objects = %#v", rows.Values)
	}
}

func TestGenerationVersionThreeConstraints(test *testing.T) {
	ctx := context.Background()
	store := newTaskStore(test)
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('p','P',0,0,1,1,1)"},
		{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at)
			VALUES('text-asset','p','text','正文','正文',1)`},
		{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at)
			VALUES('output-asset','p','text','产出','产出',1)`},
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('task-1','p','node-1','text','queued','provider','model','script',1,1)`},
	}); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('task-2','p','node-1','text','running','provider','model','script',1,1)`,
	}}); err == nil {
		test.Fatal("second non-terminal task for one node was accepted")
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "UPDATE generation_tasks SET status='failed',finished_at=2 WHERE id='task-1'"},
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('task-2','p','node-1','text','queued','provider','model','script',2,2)`},
		{SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES('task-2',0,'reference','text','正文','text-asset',NULL)`},
		{SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES('version-1','p','node-1','task-2',1,'output-asset',2)`},
	}); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES('version-2','p','node-1','task-2',2,'output-asset',2)`,
	}}); err == nil {
		test.Fatal("second version for one task was accepted")
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: "DELETE FROM project_assets WHERE id='text-asset'",
	}}); err == nil {
		test.Fatal("frozen input asset was deleted")
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES('task-2',1,'   ','text','正文','text-asset',NULL)`,
	}}); err == nil {
		test.Fatal("blank frozen input role was accepted")
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: "DELETE FROM generation_tasks WHERE id='task-2'",
	}}); err != nil {
		test.Fatal(err)
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='task-2'")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("frozen inputs after task delete = %#v", rows.Values)
	}
}
