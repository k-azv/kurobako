package node_test

import (
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
)

func TestNonTerminalNodeStatesHoldEveryNodeWriteBoundary(t *testing.T) {
	t.Parallel()
	f := newTaskEngineFixture(t)
	input := importTestImage(t, f.assets, "project", "state-input.png", 2, 2)
	other := importTestImage(t, f.assets, "project", "state-other.png", 3, 2)
	for _, status := range []generation.TaskStatus{
		generation.TaskStatusPending, generation.TaskStatusSubmitting, generation.TaskStatusQueued,
		generation.TaskStatusRunning, generation.TaskStatusArchiving, generation.TaskStatusUncertain,
	} {
		status := status
		t.Run(string(status), func(t *testing.T) {
			t.Parallel()
			nodeID := "node-" + string(status)
			peerID := "peer-" + string(status)
			seedNode := func(id string) {
				t.Helper()
				if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
					SQL:  `INSERT INTO nodes(id,project_id,type,name,name_is_auto,type_locked,next_version_number) VALUES(?,?,?,?,1,0,1)`,
					Args: []any{id, "project", "image", id},
				}}); err != nil {
					t.Fatal(err)
				}
			}
			seedNode(nodeID)
			seedNode(peerID)
			if _, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, node.NodeConfig{
				ProviderID: "provider", ModelID: "image-01", InputMode: "reference",
				Prompt: promptTokens("锁定测试"), Params: map[string]string{},
			}); err != nil {
				t.Fatal(err)
			}
			if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
				SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at)
					VALUES(?,?,?,'image',?,'provider','image-01','reference',1,1)`,
				Args: []any{"task-" + string(status), "project", nodeID, string(status)},
			}}); err != nil {
				t.Fatal(err)
			}
			config, _ := f.nodes.GetNodeConfig(f.ctx, nodeID)
			rawBefore := rawNodeSnapshot(t, f, nodeID)
			for op, err := range map[string]error{
				"save":   func() error { _, e := f.nodes.SaveNodeConfig(f.ctx, nodeID, config); return e }(),
				"asset":  f.nodes.SetConfigAsset(f.ctx, nodeID, "reference", other.ID),
				"type":   func() error { _, e := f.nodes.ChangeNodeType(f.ctx, nodeID, "video"); return e }(),
				"body":   func() error { _, e := f.nodes.FillEmptyNodeFromAsset(f.ctx, nodeID, input.ID); return e }(),
				"submit": func() error { _, e := f.nodes.SubmitNodeTask(f.ctx, nodeID); return e }(),
				"del":    f.nodes.DeleteNodeForTest(f.ctx, nodeID),
				"batch": func() error {
					_, e := f.projects.DeleteCanvasSelection(f.ctx, "project", []string{peerID, nodeID}, nil)
					return e
				}(),
			} {
				if !errors.Is(err, generation.ErrNodeLocked) {
					t.Fatalf("%s on %s = %v, want ErrNodeLocked", op, status, err)
				}
			}
			if rawNodeSnapshot(t, f, nodeID) != rawBefore {
				t.Fatalf("locked node snapshot mutated for %s", status)
			}
			if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
				SQL: "UPDATE generation_tasks SET status='succeeded', finished_at=2 WHERE id=?", Args: []any{"task-" + string(status)},
			}}); err != nil {
				t.Fatal(err)
			}
			if _, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, config); err != nil {
				t.Fatalf("node stayed locked after %s terminal: %v", status, err)
			}
		})
	}
}

func TestDeleteRestoreClearsMissingSelectedVersion(t *testing.T) {
	t.Parallel()
	f := newTaskEngineFixtureBase(t, nil)
	proj, _ := f.projects.CreateProject(f.ctx, "恢复项目")
	nv, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	out := importTestImage(t, f.assets, proj.ID, "version.png", 5, 5)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, nv.Node.ID, out.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,remote_task_id,created_at,updated_at,finished_at) VALUES('terminal',?,?,'image','succeeded','provider','image-01','text-to-image','remote',1,1,1)`, Args: []any{proj.ID, nv.Node.ID}},
		{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('version-1',?,?,'terminal',1,?,1)`, Args: []any{proj.ID, nv.Node.ID, out.ID}},
		{SQL: "UPDATE nodes SET selected_version_id='version-1',next_version_number=5 WHERE id=?", Args: []any{nv.Node.ID}},
	}); err != nil {
		t.Fatal(err)
	}
	canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID)
	_, _ = f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{nv.Node.ID}, nil)
	if countRows(t, f, "generation_versions") != 0 {
		t.Fatal("node deletion retained versions")
	}
	if _, err := f.assets.GetAsset(f.ctx, out.ID); err != nil {
		t.Fatalf("node deletion removed asset: %v", err)
	}
	_, _ = f.projects.RestoreCanvasNodesWithOptions(f.ctx, proj.ID, project.RestoreCanvasSnapshot{Nodes: []project.RestoreCanvasNode{{CanvasNode: canvas.Nodes[0]}}}, node.RestoreNodesOptions{})
	if r, err := f.nodes.GetNode(f.ctx, nv.Node.ID); err != nil || r.SelectedVersionID != "" || r.CurrentAssetID != out.ID || r.NextVersionNumber != 5 {
		t.Fatalf("restored = %#v, err=%v", r, err)
	}
}

func TestFrozenInputsAndVersionOutputsBlockAssetDeletion(t *testing.T) {
	t.Parallel()
	f := newTaskEngineFixtureBase(t, nil)
	proj, _ := f.projects.CreateProject(f.ctx, "占用项目")
	nv, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	in := importTestImage(t, f.assets, proj.ID, "usage.png", 4, 4)
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('usage-task',?,?,'image','queued','provider','image-01','reference',1,1)`, Args: []any{proj.ID, nv.Node.ID}},
		{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES('usage-task',0,'reference','image','usage.png',?,?)`, Args: []any{in.ID, in.BlobID}},
	}); err != nil {
		t.Fatal(err)
	}
	if r, _ := f.assets.DeleteProjectAsset(f.ctx, in.ID, nil, false); r.Deleted || r.BlockedTier != asset.UsageTierBlocking || r.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("frozen usage = %#v", r)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: "UPDATE generation_tasks SET status='failed',finished_at=2 WHERE id='usage-task'"},
		{SQL: "DELETE FROM generation_task_inputs WHERE task_id='usage-task'"},
		{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at,finished_at) VALUES('version-task',?,?,'image','succeeded','provider','image-01','reference',1,1,1)`, Args: []any{proj.ID, nv.Node.ID}},
		{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('usage-version',?,?,'version-task',1,?,1)`, Args: []any{proj.ID, nv.Node.ID, in.ID}},
	}); err != nil {
		t.Fatal(err)
	}
	if r, _ := f.assets.DeleteProjectAsset(f.ctx, in.ID, nil, false); r.Deleted || r.BlockedTier != asset.UsageTierBlocking || r.Usages[0].Kind != "generation_version_output" {
		t.Fatalf("version output usage = %#v", r)
	}
}
