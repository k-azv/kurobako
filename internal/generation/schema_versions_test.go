package generation_test

import (
	"context"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestGenerationTaskLifecycleQueries(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := newTaskStore(t)
	mustExec(t, store,
		sqlite.Statement{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('p','P',0,0,1,1,1)"},
		sqlite.Statement{SQL: "INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('t','p','n','image','uncertain','provider','model','text-to-image',1,1)"},
	)
	catalog := generation.New(store, nil, "")
	for _, st := range []struct {
		status      generation.TaskStatus
		holdsLocks  bool
		activeLocal int
	}{
		{generation.TaskStatusPending, true, 1}, {generation.TaskStatusSubmitting, true, 1},
		{generation.TaskStatusQueued, true, 1}, {generation.TaskStatusRunning, true, 1},
		{generation.TaskStatusArchiving, true, 1}, {generation.TaskStatusUncertain, true, 0},
		{generation.TaskStatusSucceeded, false, 0}, {generation.TaskStatusFailed, false, 0},
		{generation.TaskStatusCancelled, false, 0}, {generation.TaskStatusAbandoned, false, 0},
	} {
		t.Run(string(st.status), func(t *testing.T) {
			mustExec(t, store, sqlite.Statement{SQL: "UPDATE generation_tasks SET status=? WHERE id='t'", Args: []any{string(st.status)}})
			pLock, err := generation.HasNonTerminalProjectTasks(ctx, store, "p")
			cnt, cErr := catalog.ActiveLocalTaskCount(ctx)
			if err != nil || cErr != nil || pLock != st.holdsLocks || cnt != st.activeLocal {
				t.Fatalf("locks=%v cnt=%d errs=%v/%v", pLock, cnt, err, cErr)
			}
		})
	}
	if stmts := generation.DeleteProjectStatements("p"); len(stmts) != 2 {
		t.Fatalf("delete statements = %d, want 2", len(stmts))
	}
}

func TestGenerationMigrationSchemaAndConstraints(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := newTaskStore(t)
	columns := map[string]bool{}
	for _, row := range mustQuery(t, store, "PRAGMA table_info(generation_tasks)").Values {
		if len(row) > 1 {
			columns[row[1].(string)] = true
		}
	}
	for _, name := range []string{
		"target_kind", "driver_kind", "operation", "source_node_id",
		"derived_params_json", "output_node_id", "batch_id", "batch_index",
		"execution_snapshot_json", "submit_evidence", "cancel_capability",
		"remote_meta_json", "next_poll_at", "poll_fail_count", "finish_reason", "error_code", "error_params", "hidden_at",
	} {
		if !columns[name] {
			t.Fatalf("generation_tasks missing %s column: %#v", name, columns)
		}
	}
	for _, removed := range []string{
		"requested_count", "execution_mode", "succeeded_count", "failed_count",
		"cancelled_count", "uncertain_count", "adopted_version_id",
	} {
		if columns[removed] {
			t.Fatalf("generation_tasks retained removed column %s: %#v", removed, columns)
		}
	}
	wantObjects := []string{
		"generation_task_inputs", "generation_task_inputs_input_asset",
		"generation_tasks_node_nonterminal", "generation_tasks_control_poll_due",
		"generation_tasks_archiving_remote", "generation_tasks_output_asset",
		"generation_tasks_project_status", "generation_tasks_project_created", "generation_tasks_created",
		"generation_tasks_node_created", "generation_tasks_status_created",
		"generation_tasks_project_finished", "generation_tasks_project_active",
		"generation_tasks_project_node_created", "generation_tasks_project_derived_failed",
		"generation_tasks_node_status", "generation_tasks_batch", "generation_tasks_provider_status",
		"generation_versions_task",
	}
	if objs := mustQuery(t, store, `SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name IN ('generation_task_inputs','generation_task_inputs_input_asset','generation_tasks_node_nonterminal','generation_tasks_control_poll_due','generation_tasks_archiving_remote','generation_tasks_output_asset','generation_tasks_project_status','generation_tasks_project_created','generation_tasks_created','generation_tasks_node_created','generation_tasks_status_created','generation_tasks_project_finished','generation_tasks_project_active','generation_tasks_project_node_created','generation_tasks_project_derived_failed','generation_tasks_node_status','generation_tasks_batch','generation_tasks_provider_status','generation_versions_task')`); len(objs.Values) != len(wantObjects) {
		t.Fatalf("schema objects = %#v, want %d", objs.Values, len(wantObjects))
	}
	if removedObjs := mustQuery(t, store, `SELECT name FROM sqlite_master WHERE name IN ('generation_task_candidates','generation_versions_task_candidate')`); len(removedObjs.Values) != 0 {
		t.Fatalf("removed schema objects still present: %#v", removedObjs.Values)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('invalid-status','p','invalid-node','image','partial_succeeded','provider','model','text-to-image',1,1)`,
	}}); err == nil {
		t.Fatal("removed partial_succeeded status was accepted")
	}
	mustExec(t, store,
		sqlite.Statement{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('p','P',0,0,1,1,1)"},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at) VALUES('text-asset','p','text','正文','正文',1),('output-asset','p','text','产出','产出',1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('task-1','p','node-1','text','queued','provider','model','script',1,1)`},
	)
	row := mustQuery(t, store, `SELECT target_kind,driver_kind,operation,source_node_id,derived_params_json,output_node_id,batch_id,batch_index,hidden_at,error_code,error_params,submit_evidence,cancel_capability,execution_snapshot_json,remote_meta_json,next_poll_at,poll_fail_count,finish_reason FROM generation_tasks WHERE id='task-1'`).Values
	if len(row) != 1 || len(row[0]) != 18 || row[0][0] != "node" || row[0][1] != "cloud" || row[0][2] != "" ||
		row[0][3] != "" || row[0][4] != "{}" || row[0][5] != "" || row[0][6] != "" || row[0][7] != int64(0) ||
		row[0][8] != int64(0) || row[0][9] != "" || row[0][10] != "{}" || row[0][11] != "not_sent" ||
		row[0][12] != "none" || row[0][13] != "{}" || row[0][14] != "{}" ||
		row[0][15] != int64(0) || row[0][16] != int64(0) || row[0][17] != "" {
		t.Fatalf("task default columns = %#v", row)
	}
	// Flat multi-output batch inserts multiple sibling non-terminal rows for one node sharing batch_id
	mustExec(t, store,
		sqlite.Statement{SQL: "UPDATE generation_tasks SET status='failed',finished_at=2 WHERE id='task-1'"},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('task-2','p','node-1','image','batch-a',0,'pending','provider','model','text-to-image',2,2),('task-3','p','node-1','image','batch-a',1,'queued','provider','model','text-to-image',2,2)`},
		sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES('task-2',0,'reference','text','正文','text-asset',NULL)`},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('version-1','p','node-1','task-2',1,'output-asset',2)`},
	)
	for _, tc := range []struct{ name, sql string }{
		{"second version for same flat task", `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('version-2','p','node-1','task-2',2,'output-asset',2)`},
		{"delete frozen input asset", "DELETE FROM project_assets WHERE id='text-asset'"},
		{"blank frozen input role", `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES('task-2',1,'   ','text','正文','text-asset',NULL)`},
	} {
		if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: tc.sql}}); err == nil {
			t.Fatalf("%s unexpectedly succeeded", tc.name)
		}
	}
	mustExec(t, store, sqlite.Statement{SQL: "DELETE FROM generation_tasks WHERE id='task-2'"})
	if count := testkit.RowCount(t, store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='task-2'"); count != 0 {
		t.Fatalf("frozen inputs after task delete = %d, want 0", count)
	}
}

func TestRestoreVersionStatementsKeepsOnlyAvailableTaskIDs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, append(asset.Migrations(), generation.Migrations()...)...)
	mustExec(t, store,
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,created_at) VALUES('asset-1','project','text','one',1),('asset-2','project','text','two',2),('asset-3','project','text','three',3),('asset-4','project','text','four',4),('asset-5','project','text','five',5),('asset-6','project','text','six',6)`},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('task-valid','project','node','image','succeeded','provider','model','mode',1,1),('task-occupied','project','node','image','succeeded','provider','model','mode',1,1),('task-mismatch','project','other-node','image','succeeded','provider','model','mode',1,1)`},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('occupied-version','project','node','task-occupied',99,'asset-5',1)`},
	)
	stmts, err := generation.RestoreVersionStatements(ctx, store, []generation.VersionRow{
		{ID: "version-1", ProjectID: "project", NodeID: "node", TaskID: "task-valid", VersionNumber: 1, OutputAssetID: "asset-1", CreatedAt: 1},
		{ID: "version-2", ProjectID: "project", NodeID: "node", TaskID: "task-valid", VersionNumber: 2, OutputAssetID: "asset-2", CreatedAt: 2},
		{ID: "version-3", ProjectID: "project", NodeID: "node", TaskID: "task-missing", VersionNumber: 3, OutputAssetID: "asset-3", CreatedAt: 3},
		{ID: "version-4", ProjectID: "project", NodeID: "node", TaskID: "task-occupied", VersionNumber: 4, OutputAssetID: "asset-4", CreatedAt: 4},
		{ID: "version-5", ProjectID: "project", NodeID: "node", TaskID: "task-mismatch", VersionNumber: 5, OutputAssetID: "asset-5", CreatedAt: 5},
		{ID: "version-6", ProjectID: "project", NodeID: "node", VersionNumber: 6, OutputAssetID: "asset-6", CreatedAt: 6},
	})
	noErr(t, err)
	mustExec(t, store, stmts...)

	rows := mustQuery(t, store, `SELECT id,COALESCE(task_id,'') FROM generation_versions WHERE id LIKE 'version-%' ORDER BY id`)
	want := map[string]string{"version-1": "task-valid", "version-2": "", "version-3": "", "version-4": "", "version-5": "", "version-6": ""}
	if len(rows.Values) != len(want) {
		t.Fatalf("restored = %#v", rows.Values)
	}
	for _, row := range rows.Values {
		if id, taskID := row[0].(string), row[1].(string); taskID != want[id] {
			t.Fatalf("version %s task_id = %q, want %q", id, taskID, want[id])
		}
	}
}

func TestRecentVersionRowQueries(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, append(asset.Migrations(), generation.Migrations()...)...)
	mustExec(t, store,
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,created_at) VALUES('a1','p1','text','1',1),('a2','p1','text','2',2),('a3','p1','text','3',3),('a4','p1','text','4',4),('a5','p1','text','5',5),('b1','p2','text','b1',1),('b2','p2','text','b2',2)`},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES
			('n1-v1','p1','n1',NULL,1,'a1',10),
			('n2-v1','p1','n2',NULL,1,'a1',10),
			('n2-v2','p1','n2',NULL,2,'a2',20),
			('n5-v1','p1','n5',NULL,1,'a1',10),
			('n5-v2','p1','n5',NULL,2,'a2',20),
			('n5-v3','p1','n5',NULL,3,'a3',30),
			('n5-v4','p1','n5',NULL,4,'a4',40),
			('n5-v5','p1','n5',NULL,5,'a5',50),
			('other-v1','p2','other',NULL,1,'b1',10),
			('other-v2','p2','other',NULL,2,'b2',20)`},
	)

	empty, err := generation.ListProjectRecentVersionRows(ctx, store, "p1", nil, 3)
	noErr(t, err)
	if len(empty) != 0 {
		t.Fatalf("empty candidate query = %#v, want empty", empty)
	}

	byNode, err := generation.ListProjectRecentVersionRows(ctx, store, "p1", []string{"n2", "n5", "n5", "other"}, 3)
	noErr(t, err)
	if len(byNode) != 2 {
		t.Fatalf("project recent nodes = %#v, want only n2 and n5", byNode)
	}
	assertIDs := func(got []generation.VersionRow, want ...string) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("rows = %#v, want IDs %v", got, want)
		}
		for i, id := range want {
			if got[i].ID != id {
				t.Fatalf("rows[%d].ID = %q, want %q (all=%#v)", i, got[i].ID, id, got)
			}
		}
	}
	assertIDs(byNode["n2"], "n2-v1", "n2-v2")
	assertIDs(byNode["n5"], "n5-v3", "n5-v4", "n5-v5")

	singleFive, err := generation.ListNodeRecentVersionRows(ctx, store, "n5", 3)
	noErr(t, err)
	assertIDs(singleFive, "n5-v3", "n5-v4", "n5-v5")

	singleOne, err := generation.ListNodeRecentVersionRows(ctx, store, "n1", 3)
	noErr(t, err)
	assertIDs(singleOne, "n1-v1")

	singleMissing, err := generation.ListNodeRecentVersionRows(ctx, store, "missing", 3)
	noErr(t, err)
	assertIDs(singleMissing)
}
