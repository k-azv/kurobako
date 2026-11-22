package node_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/project"
)

func TestDeleteRestoreClearsMissingSelectedVersion(test *testing.T) {
	fixture := newTaskEngineFixtureBase(test, nil)
	created, err := fixture.projects.CreateProject(fixture.ctx, "恢复项目")
	if err != nil {
		test.Fatal(err)
	}
	value, err := fixture.projects.CreateCanvasNode(fixture.ctx, created.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	imagePath := filepath.Join(test.TempDir(), "version.png")
	if err := os.WriteFile(imagePath, testPNG(test, 5, 5), 0o600); err != nil {
		test.Fatal(err)
	}
	output, err := fixture.assets.ImportImageFile(fixture.ctx, created.ID, imagePath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, value.Node.ID, output.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			remote_task_id,created_at,updated_at,finished_at
		) VALUES('terminal',?,?,'image','succeeded','provider','image-01','text-to-image','remote',1,1,1)`,
			Args: []any{created.ID, value.Node.ID}},
		{SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES('version-1',?,?,'terminal',1,?,1)`, Args: []any{created.ID, value.Node.ID, output.ID}},
		{SQL: "UPDATE nodes SET selected_version_id='version-1',next_version_number=5 WHERE id=?", Args: []any{value.Node.ID}},
	}); err != nil {
		test.Fatal(err)
	}
	canvas, err := fixture.projects.GetCanvas(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(canvas.Nodes) != 1 {
		test.Fatalf("canvas before delete = %#v", canvas)
	}
	if err := fixture.projects.DeleteCanvasNodes(fixture.ctx, created.ID, []string{value.Node.ID}); err != nil {
		test.Fatal(err)
	}
	if countRows(test, fixture, "generation_versions") != 0 {
		test.Fatal("node deletion retained version rows")
	}
	if _, err := fixture.assets.GetAsset(fixture.ctx, output.ID); err != nil {
		test.Fatalf("node deletion removed the output asset: %v", err)
	}
	snapshot := project.RestoreCanvasSnapshot{Nodes: make([]project.RestoreCanvasNode, 0, len(canvas.Nodes))}
	for _, layout := range canvas.Nodes {
		snapshot.Nodes = append(snapshot.Nodes, project.RestoreCanvasNode{CanvasNode: layout})
	}
	if _, err := fixture.projects.RestoreCanvasNodes(fixture.ctx, created.ID, snapshot); err != nil {
		test.Fatal(err)
	}
	restored, err := fixture.nodes.GetNode(fixture.ctx, value.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if restored.SelectedVersionID != "" || restored.CurrentAssetID != output.ID ||
		restored.NextVersionNumber != 5 {
		test.Fatalf("restored node = %#v", restored)
	}
}

func TestFrozenInputsAndVersionOutputsBlockAssetDeletion(test *testing.T) {
	fixture := newTaskEngineFixtureBase(test, nil)
	created, err := fixture.projects.CreateProject(fixture.ctx, "占用项目")
	if err != nil {
		test.Fatal(err)
	}
	value, err := fixture.projects.CreateCanvasNode(fixture.ctx, created.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	imagePath := filepath.Join(test.TempDir(), "usage.png")
	if err := os.WriteFile(imagePath, testPNG(test, 4, 4), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, created.ID, imagePath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('usage-task',?,?,'image','queued','provider','image-01','reference',1,1)`,
			Args: []any{created.ID, value.Node.ID}},
		{SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES('usage-task',0,'reference','image','usage.png',?,?)`,
			Args: []any{input.ID, input.BlobID}},
	}); err != nil {
		test.Fatal(err)
	}
	result, err := fixture.assets.DeleteProjectAsset(fixture.ctx, input.ID, nil, false)
	if err != nil {
		test.Fatal(err)
	}
	if result.Deleted || result.BlockedTier != asset.UsageTierBlocking ||
		len(result.Usages) != 1 || result.Usages[0].Kind != "generation_task_input" {
		test.Fatalf("frozen input usage = %#v", result)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{
		{SQL: "UPDATE generation_tasks SET status='failed',finished_at=2 WHERE id='usage-task'"},
		{SQL: "DELETE FROM generation_task_inputs WHERE task_id='usage-task'"},
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at,finished_at
		) VALUES('version-task',?,?,'image','succeeded','provider','image-01','reference',1,1,1)`,
			Args: []any{created.ID, value.Node.ID}},
		{SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES('usage-version',?,?,'version-task',1,?,1)`, Args: []any{created.ID, value.Node.ID, input.ID}},
	}); err != nil {
		test.Fatal(err)
	}
	result, err = fixture.assets.DeleteProjectAsset(fixture.ctx, input.ID, nil, false)
	if err != nil {
		test.Fatal(err)
	}
	if result.Deleted || result.BlockedTier != asset.UsageTierBlocking ||
		len(result.Usages) == 0 || result.Usages[0].Kind != "generation_version_output" {
		test.Fatalf("version output usage = %#v", result)
	}
}
