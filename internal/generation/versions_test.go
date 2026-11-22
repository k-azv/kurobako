package generation_test

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestRestoreVersionStatementsKeepsOnlyAvailableTaskIDs(t *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(t.TempDir(), "versions.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,created_at)
			VALUES('asset-1','project','text','one',1),
				('asset-2','project','text','two',2),
				('asset-3','project','text','three',3),
				('asset-4','project','text','four',4),
				('asset-5','project','text','five',5),
				('asset-6','project','text','six',6)`},
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('task-valid','project','node','image','succeeded','provider','model','mode',1,1),
			('task-occupied','project','node','image','succeeded','provider','model','mode',1,1),
			('task-mismatch','project','other-node','image','succeeded','provider','model','mode',1,1)`},
		{SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES('occupied-version','project','node','task-occupied',99,'asset-5',1)`},
	}); err != nil {
		t.Fatal(err)
	}

	statements, err := generation.RestoreVersionStatements(ctx, store, []generation.VersionRow{
		{ID: "version-1", ProjectID: "project", NodeID: "node", TaskID: "task-valid", VersionNumber: 1, OutputAssetID: "asset-1", CreatedAt: 1},
		{ID: "version-2", ProjectID: "project", NodeID: "node", TaskID: "task-valid", VersionNumber: 2, OutputAssetID: "asset-2", CreatedAt: 2},
		{ID: "version-3", ProjectID: "project", NodeID: "node", TaskID: "task-missing", VersionNumber: 3, OutputAssetID: "asset-3", CreatedAt: 3},
		{ID: "version-4", ProjectID: "project", NodeID: "node", TaskID: "task-occupied", VersionNumber: 4, OutputAssetID: "asset-4", CreatedAt: 4},
		{ID: "version-5", ProjectID: "project", NodeID: "node", TaskID: "task-mismatch", VersionNumber: 5, OutputAssetID: "asset-5", CreatedAt: 5},
		{ID: "version-6", ProjectID: "project", NodeID: "node", VersionNumber: 6, OutputAssetID: "asset-6", CreatedAt: 6},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Transaction(ctx, statements); err != nil {
		t.Fatal(err)
	}

	rows, err := store.Query(ctx, `SELECT id,COALESCE(task_id,'') FROM generation_versions
		WHERE id LIKE 'version-%' ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"version-1": "task-valid",
		"version-2": "",
		"version-3": "",
		"version-4": "",
		"version-5": "",
		"version-6": "",
	}
	if len(rows.Values) != len(want) {
		t.Fatalf("restored versions = %#v", rows.Values)
	}
	for _, row := range rows.Values {
		id, idOK := row[0].(string)
		taskID, taskOK := row[1].(string)
		if !idOK || !taskOK {
			t.Fatalf("restored version columns = %#v", row)
		}
		if taskID != want[id] {
			t.Fatalf("version %s task_id = %q, want %q", id, taskID, want[id])
		}
	}
}
