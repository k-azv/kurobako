package project_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

type nonTerminalTaskCheckerFunc func(context.Context, string) (bool, error)

func (fn nonTerminalTaskCheckerFunc) HasNonTerminalProjectTasks(ctx context.Context, projectID string) (bool, error) {
	return fn(ctx, projectID)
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
	return store, changes, project.New(store, changes)
}

func attachCleanupNodes(test *testing.T, store *platform.Store, changes *platform.Changes, projects *project.Service) {
	test.Helper()
	projects.AttachNodes(node.New(store, nil, changes, nil))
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

func TestDeleteProjectMissingProjectPrecedesCleanupChecks(test *testing.T) {
	_, _, projects := openProjectCleanupStore(test, "missing-project.db")
	checkerCalls := 0
	projects.RegisterTaskChecker(nonTerminalTaskCheckerFunc(func(context.Context, string) (bool, error) {
		checkerCalls++
		return false, errors.New("checker must not run")
	}))
	hookCalls := 0
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(context.Context, string) (project.ProjectCleanup, error) {
		hookCalls++
		return project.ProjectCleanup{}, nil
	}))

	err := projects.DeleteProject(context.Background(), "missing")
	if !errors.Is(err, project.ErrProjectNotFound) {
		test.Fatalf("missing project deletion = %v", err)
	}
	if checkerCalls != 0 || hookCalls != 0 {
		test.Fatalf("missing project ran checkers/hooks = %d/%d", checkerCalls, hookCalls)
	}
}

func TestDeleteProjectTaskCheckerErrorStopsBeforeCleanup(test *testing.T) {
	ctx := context.Background()
	_, _, projects := openProjectCleanupStore(test, "checker-error.db")
	created, err := projects.CreateProject(ctx, "检查器错误")
	if err != nil {
		test.Fatal(err)
	}
	checkerErr := errors.New("checker sentinel")
	var calls []string
	projects.RegisterTaskChecker(nonTerminalTaskCheckerFunc(func(context.Context, string) (bool, error) {
		calls = append(calls, "error")
		return false, checkerErr
	}))
	projects.RegisterTaskChecker(nonTerminalTaskCheckerFunc(func(context.Context, string) (bool, error) {
		calls = append(calls, "later")
		return false, nil
	}))
	hookCalls := 0
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(context.Context, string) (project.ProjectCleanup, error) {
		hookCalls++
		return project.ProjectCleanup{}, nil
	}))

	err = projects.DeleteProject(ctx, created.ID)
	if !errors.Is(err, checkerErr) {
		test.Fatalf("checker failure = %v", err)
	}
	if !slices.Equal(calls, []string{"error"}) {
		test.Fatalf("checker calls = %#v", calls)
	}
	if hookCalls != 0 {
		test.Fatalf("cleanup hooks after checker error = %d", hookCalls)
	}
	if _, err := projects.GetProject(ctx, created.ID); err != nil {
		test.Fatalf("checker error removed project: %v", err)
	}
}

func TestDeleteProjectActiveTaskPrecedesMissingNodeService(test *testing.T) {
	ctx := context.Background()
	_, changes, projects := openProjectCleanupStore(test, "active-task.db")
	created, err := projects.CreateProject(ctx, "活跃任务")
	if err != nil {
		test.Fatal(err)
	}
	var calls []string
	projects.RegisterTaskChecker(nonTerminalTaskCheckerFunc(func(context.Context, string) (bool, error) {
		calls = append(calls, "first")
		return false, nil
	}))
	projects.RegisterTaskChecker(nonTerminalTaskCheckerFunc(func(context.Context, string) (bool, error) {
		calls = append(calls, "active")
		return true, nil
	}))
	projects.RegisterTaskChecker(nonTerminalTaskCheckerFunc(func(context.Context, string) (bool, error) {
		calls = append(calls, "later")
		return false, nil
	}))
	hookCalls := 0
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(context.Context, string) (project.ProjectCleanup, error) {
		hookCalls++
		return project.ProjectCleanup{}, nil
	}))
	var events []platform.Change
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		events = append(events, change)
	})
	defer unsubscribe()

	err = projects.DeleteProject(ctx, created.ID)
	if !errors.Is(err, project.ErrProjectHasActiveTasks) {
		test.Fatalf("active task deletion = %v", err)
	}
	if !slices.Equal(calls, []string{"first", "active"}) {
		test.Fatalf("checker calls = %#v", calls)
	}
	if hookCalls != 0 || len(events) != 0 {
		test.Fatalf("active task hooks/notifications = %d/%#v", hookCalls, events)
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
	projects.RegisterTaskChecker(nonTerminalTaskCheckerFunc(func(context.Context, string) (bool, error) {
		return false, nil
	}))
	hookCalls := 0
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(context.Context, string) (project.ProjectCleanup, error) {
		hookCalls++
		return project.ProjectCleanup{}, nil
	}))
	var events []platform.Change
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		events = append(events, change)
	})
	defer unsubscribe()

	err = projects.DeleteProject(ctx, created.ID)
	if err == nil || !strings.Contains(err.Error(), "project: nodes service is not attached") {
		test.Fatalf("missing node service deletion = %v", err)
	}
	if hookCalls != 0 {
		test.Fatalf("missing node service ran cleanup hooks = %d", hookCalls)
	}
	if len(events) != 0 {
		test.Fatalf("missing node service notifications = %#v", events)
	}
	if _, err := projects.GetProject(ctx, created.ID); err != nil {
		test.Fatalf("missing node service removed project: %v", err)
	}
	if count := countProjectCleanupRows(test, store, "SELECT COUNT(*) FROM canvas_nodes WHERE project_id=?", created.ID); count != 1 {
		test.Fatalf("canvas nodes after missing node service = %d", count)
	}
	if count := countProjectCleanupRows(test, store, "SELECT COUNT(*) FROM nodes WHERE project_id=?", created.ID); count != 1 {
		test.Fatalf("nodes after missing node service = %d", count)
	}
}

func installProjectCleanupOrderAudit(test *testing.T, store *platform.Store) {
	test.Helper()
	statements := []sqlite.Statement{
		{SQL: `CREATE TABLE project_cleanup_order(
			sequence INTEGER PRIMARY KEY,
			phase TEXT NOT NULL
		)`},
		{SQL: `CREATE TRIGGER project_cleanup_order_canvas_nodes
			AFTER DELETE ON canvas_nodes
			BEGIN
				INSERT INTO project_cleanup_order(phase) VALUES('canvas_nodes');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_order_nodes
			AFTER DELETE ON nodes
			BEGIN
				INSERT INTO project_cleanup_order(phase) VALUES('nodes');
			END`},
		{SQL: `CREATE TRIGGER project_cleanup_order_projects
			AFTER DELETE ON projects
			BEGIN
				INSERT INTO project_cleanup_order(phase) VALUES('projects');
			END`},
	}
	if _, err := store.Transaction(context.Background(), statements); err != nil {
		test.Fatal(err)
	}
}

func projectCleanupPhases(test *testing.T, store *platform.Store) []string {
	test.Helper()
	rows, err := store.Query(context.Background(),
		"SELECT phase FROM project_cleanup_order ORDER BY sequence")
	if err != nil {
		test.Fatal(err)
	}
	phases := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			test.Fatalf("audit row = %#v", row)
		}
		phase, ok := row[0].(string)
		if !ok {
			test.Fatalf("audit phase has type %T", row[0])
		}
		phases = append(phases, phase)
	}
	return phases
}

func TestDeleteProjectStatementOrderAndRollback(test *testing.T) {
	ctx := context.Background()
	store, changes, projects := openProjectCleanupStore(test, "statement-order.db")
	created, err := projects.CreateProject(ctx, "语句顺序")
	if err != nil {
		test.Fatal(err)
	}
	rollbackProject, err := projects.CreateProject(ctx, "回滚顺序")
	if err != nil {
		test.Fatal(err)
	}
	attachCleanupNodes(test, store, changes, projects)
	insertCleanupNode(test, store, created.ID, "ordered-node")
	insertCleanupNode(test, store, rollbackProject.ID, "rollback-node")
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(context.Context, string) (project.ProjectCleanup, error) {
		return project.ProjectCleanup{Statements: []sqlite.Statement{{
			SQL: "INSERT INTO project_cleanup_order(phase) VALUES(?)", Args: []any{"hook_a"},
		}}}, nil
	}))
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(context.Context, string) (project.ProjectCleanup, error) {
		return project.ProjectCleanup{Statements: []sqlite.Statement{{
			SQL: "INSERT INTO project_cleanup_order(phase) VALUES(?)", Args: []any{"hook_b"},
		}}}, nil
	}))
	installProjectCleanupOrderAudit(test, store)

	if err := projects.DeleteProject(ctx, created.ID); err != nil {
		test.Fatal(err)
	}
	want := []string{"canvas_nodes", "nodes", "hook_a", "hook_b", "projects"}
	if got := projectCleanupPhases(test, store); !slices.Equal(got, want) {
		test.Fatalf("cleanup statement order = %#v, want %#v", got, want)
	}

	postCommitCalls := 0
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(context.Context, string) (project.ProjectCleanup, error) {
		return project.ProjectCleanup{
			Statements: []sqlite.Statement{{
				SQL: "INSERT INTO project_cleanup_order(phase) VALUES(?)", Args: []any{"rollback_hook"},
			}},
			PostCommit: func(context.Context) error {
				postCommitCalls++
				return nil
			},
		}, nil
	}))
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `CREATE TRIGGER project_cleanup_reject_project_delete
			BEFORE DELETE ON projects
			BEGIN
				SELECT RAISE(ABORT,'cleanup rollback sentinel');
			END`,
	}}); err != nil {
		test.Fatal(err)
	}
	var events []platform.Change
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		events = append(events, change)
	})
	defer unsubscribe()

	err = projects.DeleteProject(ctx, rollbackProject.ID)
	if err == nil || !strings.Contains(err.Error(), "cleanup rollback sentinel") {
		test.Fatalf("rolled back project deletion = %v", err)
	}
	if postCommitCalls != 0 {
		test.Fatalf("rolled back post-commit calls = %d", postCommitCalls)
	}
	if len(events) != 0 {
		test.Fatalf("rolled back notifications = %#v", events)
	}
	if count := countProjectCleanupRows(test, store, "SELECT COUNT(*) FROM projects WHERE id=?", rollbackProject.ID); count != 1 {
		test.Fatalf("projects after rollback = %d", count)
	}
	if count := countProjectCleanupRows(test, store, "SELECT COUNT(*) FROM canvas_nodes WHERE project_id=?", rollbackProject.ID); count != 1 {
		test.Fatalf("canvas nodes after rollback = %d", count)
	}
	if count := countProjectCleanupRows(test, store, "SELECT COUNT(*) FROM nodes WHERE project_id=?", rollbackProject.ID); count != 1 {
		test.Fatalf("nodes after rollback = %d", count)
	}
	if count := countProjectCleanupRows(test, store, "SELECT COUNT(*) FROM project_cleanup_order WHERE phase='rollback_hook'"); count != 0 {
		test.Fatalf("hook statements after rollback = %d", count)
	}
}

func TestDeleteProjectRunsAllPostCommitsAndJoinsErrors(test *testing.T) {
	ctx := context.Background()
	store, changes, projects := openProjectCleanupStore(test, "post-commit.db")
	created, err := projects.CreateProject(ctx, "提交后回调")
	if err != nil {
		test.Fatal(err)
	}
	attachCleanupNodes(test, store, changes, projects)
	errPostA := errors.New("post-commit A")
	errPostB := errors.New("post-commit B")
	var calls []string
	var events []platform.Change
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		events = append(events, change)
	})
	defer unsubscribe()
	registerPostCommit := func(name string, err error) {
		projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(context.Context, string) (project.ProjectCleanup, error) {
			return project.ProjectCleanup{PostCommit: func(ctx context.Context) error {
				calls = append(calls, name)
				if len(events) != 0 {
					test.Errorf("%s ran after project deletion notification", name)
				}
				if _, lookupErr := projects.GetProject(ctx, created.ID); !errors.Is(lookupErr, project.ErrProjectNotFound) {
					test.Errorf("%s ran before project deletion committed: %v", name, lookupErr)
				}
				return err
			}}, nil
		}))
	}
	registerPostCommit("first", errPostA)
	registerPostCommit("second", errPostB)
	registerPostCommit("third", nil)

	err = projects.DeleteProject(ctx, created.ID)
	if !errors.Is(err, errPostA) || !errors.Is(err, errPostB) {
		test.Fatalf("joined post-commit error = %v", err)
	}
	if !slices.Equal(calls, []string{"first", "second", "third"}) {
		test.Fatalf("post-commit call order = %#v", calls)
	}
	if _, err := projects.GetProject(ctx, created.ID); !errors.Is(err, project.ErrProjectNotFound) {
		test.Fatalf("committed project lookup = %v", err)
	}
	wantEvents := []platform.Change{{
		Resource: platform.ProjectResource,
		ID:       created.ID,
		Kind:     "deleted",
	}}
	if !slices.Equal(events, wantEvents) {
		test.Fatalf("project deletion notifications = %#v, want %#v", events, wantEvents)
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
