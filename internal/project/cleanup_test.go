package project_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

type taskCheckedDeletion struct {
	store *platform.Store
}

func (deletion taskCheckedDeletion) HasNonTerminalTasks(ctx context.Context, id string) (bool, error) {
	return generation.HasNonTerminalProjectTasks(ctx, deletion.store, id)
}

func (taskCheckedDeletion) PrepareCleanup(context.Context, string) (project.CleanupPlan, error) {
	return project.CleanupPlan{}, errors.New("project cleanup ran past a failed precondition")
}

func (taskCheckedDeletion) ReclaimBlobs(context.Context, []string, []string) error {
	return errors.New("blob reclamation ran past a failed precondition")
}

func openProjectCleanupStore(test *testing.T, name string) (*platform.Store, *platform.Changes, *project.Service) {
	test.Helper()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), name))
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	test.Cleanup(changes.Close)
	deps := project.Dependencies{Deletion: taskCheckedDeletion{store: store}}
	return store, changes, project.New(store, changes, deps)
}

func insertCleanupNode(test *testing.T, store *platform.Store, projectID, nodeID string) {
	test.Helper()
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{
		{
			SQL:  "INSERT INTO nodes(id,project_id,type,type_locked,next_version_number) VALUES(?,?,'text',0,1)",
			Args: []any{nodeID, projectID},
		},
		{
			SQL:  "INSERT INTO canvas_nodes(node_id,project_id,x,y,width,height,z_index) VALUES(?,?,0,0,224,126,0)",
			Args: []any{nodeID, projectID},
		},
	}); err != nil {
		test.Fatal(err)
	}
}

func countProjectCleanupRows(test *testing.T, store *platform.Store, query string, args ...any) int64 {
	test.Helper()
	rows, err := store.Query(context.Background(), query, args...)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("count rows = %#v", rows.Values)
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		test.Fatalf("count has type %T", rows.Values[0][0])
	}
	return count
}

func TestFreshSliceTwoSchemaHasSeventeenBusinessTables(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "schema.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		test.Fatal(err)
	}
	rows, err := store.Query(ctx, `SELECT name FROM sqlite_master
		WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations'
		ORDER BY name`)
	if err != nil {
		test.Fatal(err)
	}
	expected := map[string]bool{
		"asset_metadata": true, "asset_metadata_inputs": true,
		"blobs": true, "canvas_nodes": true, "generation_tasks": true,
		"generation_task_inputs": true,
		"generation_versions":    true, "library_asset_items": true,
		"library_folders": true, "node_config": true, "node_drafts": true,
		"node_references": true, "nodes": true, "project_assets": true,
		"projects": true, "saved_prompt_attachments": true, "saved_prompts": true,
	}
	if len(rows.Values) != len(expected) {
		test.Fatalf("business tables = %#v", rows.Values)
	}
	for _, row := range rows.Values {
		name, ok := row[0].(string)
		if !ok || !expected[name] {
			test.Fatalf("unexpected business table %#v", row)
		}
		delete(expected, name)
	}
	if len(expected) != 0 {
		test.Fatalf("missing business tables: %#v", expected)
	}
	foreignKeys, err := store.Query(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		test.Fatal(err)
	}
	if len(foreignKeys.Values) != 0 {
		test.Fatalf("foreign key violations = %#v", foreignKeys.Values)
	}
}

func TestDeleteProjectMissingProjectPrecedesTaskQuery(test *testing.T) {
	store, _, projects := openProjectCleanupStore(test, "missing-project.db")
	disableProjectTaskQuery(test, store)
	err := projects.DeleteProject(context.Background(), "missing")
	if !errors.Is(err, project.ErrProjectNotFound) {
		test.Fatalf("missing project deletion = %v", err)
	}
}

func TestDeleteProjectTaskQueryErrorLeavesProject(test *testing.T) {
	ctx := context.Background()
	store, _, projects := openProjectCleanupStore(test, "checker-error.db")
	created, err := projects.CreateProject(ctx, "任务查询失败")
	if err != nil {
		test.Fatal(err)
	}
	disableProjectTaskQuery(test, store)
	err = projects.DeleteProject(ctx, created.ID)
	if err == nil || !strings.Contains(err.Error(), "no such table: generation_tasks") {
		test.Fatalf("delete project with failed task query = %v", err)
	}
	if _, err := projects.GetProject(ctx, created.ID); err != nil {
		test.Fatalf("task query error removed project: %v", err)
	}
}

func disableProjectTaskQuery(test *testing.T, store *platform.Store) {
	test.Helper()
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{{
		SQL: "ALTER TABLE generation_tasks RENAME TO unavailable_generation_tasks",
	}}); err != nil {
		test.Fatal(err)
	}
}

func TestDeleteProjectActiveTaskPrecedesMissingNodeService(test *testing.T) {
	ctx := context.Background()
	store, changes, projects := openProjectCleanupStore(test, "active-task.db")
	created, err := projects.CreateProject(ctx, "活跃任务")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at)
			VALUES('task',?,'node','image','uncertain','provider','model','text-to-image',1,1)`,
		Args: []any{created.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	var events []platform.Change
	defer changes.Subscribe(func(change platform.Change) { events = append(events, change) })()

	err = projects.DeleteProject(ctx, created.ID)
	if !errors.Is(err, project.ErrProjectHasActiveTasks) {
		test.Fatalf("active task deletion = %v", err)
	}
	if len(events) != 0 {
		test.Fatalf("active task notifications = %#v", events)
	}
	if _, err := projects.GetProject(ctx, created.ID); err != nil {
		test.Fatalf("active task rejection removed project: %v", err)
	}
}

func TestDeleteProjectRequiresNodeServiceBeforeCleanup(test *testing.T) {
	ctx := context.Background()
	store, changes, projects := openProjectCleanupStore(test, "missing-nodes.db")
	created, err := projects.CreateProject(ctx, "未接节点")
	if err != nil {
		test.Fatal(err)
	}
	insertCleanupNode(test, store, created.ID, "node")
	var events []platform.Change
	defer changes.Subscribe(func(change platform.Change) { events = append(events, change) })()

	err = projects.DeleteProject(ctx, created.ID)
	if err == nil || err.Error() != "project: nodes service is not attached" {
		test.Fatalf("missing nodes deletion = %v", err)
	}
	if len(events) != 0 {
		test.Fatalf("missing nodes notifications = %#v", events)
	}
	for _, table := range []string{"projects", "canvas_nodes", "nodes"} {
		if count := countProjectCleanupRows(test, store, "SELECT COUNT(*) FROM "+table); count != 1 {
			test.Fatalf("%s rows after failed cleanup: %d", table, count)
		}
	}
}

func projectPNG(test *testing.T, width, height int) []byte {
	test.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, width, height))); err != nil {
		test.Fatal(err)
	}
	return buffer.Bytes()
}
