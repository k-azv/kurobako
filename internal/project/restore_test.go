package project_test

import (
	"errors"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

type restoreFixture struct {
	*projectFixture
	projectID string
}

func newRestoreFixture(t *testing.T) *restoreFixture {
	t.Helper()
	f := newProjectFixture(t)
	if _, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "恢复测试账号", PresetID: "minimax", SiteID: "cn",
		Models: []generation.ProviderModelInput{
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "speech-2.8-turbo", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "MiniMax-M3", NodeKind: generation.NodeKindText, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	}); err != nil {
		t.Fatal(err)
	}
	rec, err := f.projects.CreateProject(f.ctx, "恢复测试")
	if err != nil {
		t.Fatal(err)
	}
	return &restoreFixture{projectFixture: f, projectID: rec.ID}
}

func (rf *restoreFixture) createNode(t *testing.T, kind string, x, y float64) project.CanvasNode {
	t.Helper()
	cn, err := rf.projects.CreateCanvasNode(rf.ctx, rf.projectID, kind, x, y)
	if err != nil {
		t.Fatal(err)
	}
	return cn
}

func (rf *restoreFixture) setImageContent(t *testing.T, nodeID string) string {
	t.Helper()
	a := rf.importPNG(t, rf.projectID, "content.png", 6, 4)
	if _, err := rf.nodes.FillEmptyNodeFromAsset(rf.ctx, nodeID, a.ID); err != nil {
		t.Fatal(err)
	}
	return a.ID
}

func (rf *restoreFixture) insertTask(t *testing.T, id, nodeID string) {
	t.Helper()
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES(?,?,?,'image','succeeded','provider','model','mode',1,1)`,
		Args: []any{id, rf.projectID, nodeID},
	}}); err != nil {
		t.Fatal(err)
	}
}

func (rf *restoreFixture) insertVersion(t *testing.T, nodeID, versionID string, number int, assetID, taskID string) {
	t.Helper()
	var task any
	if taskID != "" {
		task = taskID
	}
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES(?,?,?,?,?,?,?)`,
		Args: []any{versionID, rf.projectID, nodeID, task, number, assetID, int64(number)},
	}}); err != nil {
		t.Fatal(err)
	}
}

func (rf *restoreFixture) deleteAsset(t *testing.T, assetID string) {
	t.Helper()
	res, err := rf.assets.DeleteProjectAsset(rf.ctx, assetID, nil, false)
	if err != nil || !res.Deleted {
		t.Fatalf("deleteAsset(%s) = %#v, err=%v", assetID, res, err)
	}
}

func TestDeleteCanvasSelectionCapturesSnapshotAndRestoresEdges(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)
	src := rf.createNode(t, "text", 10, 20)
	dst := rf.createNode(t, "video", 320, 40)
	_, _ = rf.nodes.UpdateTextNodeBody(rf.ctx, src.Node.ID, "剧本")
	_ = rf.nodes.AddNodeReference(rf.ctx, src.Node.ID, dst.Node.ID)
	srcDetail, _ := rf.nodes.GetNode(rf.ctx, src.Node.ID)
	rf.insertVersion(t, src.Node.ID, "version-1", 1, srcDetail.CurrentAssetID, "")

	chg := testkit.NewChangeRecorder(t, rf.changes)
	snap, err := rf.projects.DeleteCanvasSelection(rf.ctx, rf.projectID, []string{src.Node.ID}, nil)
	if err != nil || len(snap.Nodes) != 1 || len(snap.References) != 1 {
		t.Fatalf("DeleteCanvasSelection = %#v, err=%v", snap, err)
	}
	del := snap.Nodes[0]
	if del.Node.CurrentAssetID != srcDetail.CurrentAssetID || del.X != 10 || del.Width != 224 || len(del.Versions) != 1 {
		t.Fatalf("deleted node = %#v", del)
	}
	if ref := snap.References[0]; ref.SourceNodeID != src.Node.ID || ref.TargetNodeID != dst.Node.ID || ref.Role != "reference" {
		t.Fatalf("deleted ref = %#v", ref)
	}
	if _, err := rf.assets.GetAsset(rf.ctx, srcDetail.CurrentAssetID); err != nil {
		t.Fatalf("node deletion removed asset: %v", err)
	}
	events := chg.Snapshot()
	for _, want := range []platform.Change{
		{Resource: platform.ProjectResource, ID: rf.projectID, Kind: "canvas-updated"},
		{Resource: platform.NodeResource, ID: src.Node.ID, Kind: "deleted"},
		{Resource: platform.NodeResource, ID: dst.Node.ID, Kind: "updated"},
	} {
		if !slices.ContainsFunc(events, func(event platform.Change) bool {
			return event.Resource == want.Resource && event.ID == want.ID && event.Kind == want.Kind && event.Revision > 0
		}) {
			t.Fatalf("missing %#v in %#v", want, events)
		}
	}

	// Selected edge delete + restore, then missing-endpoint skip.
	t.Run("selected_edge_and_missing_endpoint", func(t *testing.T) {
		t.Parallel()
		rf := newRestoreFixture(t)
		s := rf.createNode(t, "image", 0, 0)
		d := rf.createNode(t, "video", 240, 0)
		_ = rf.nodes.AddNodeReference(rf.ctx, s.Node.ID, d.Node.ID)
		edgeSnap, err := rf.projects.DeleteCanvasSelection(rf.ctx, rf.projectID, nil,
			[]node.DeletedReferenceSnapshot{{SourceNodeID: s.Node.ID, TargetNodeID: d.Node.ID}})
		if err != nil || len(edgeSnap.Nodes) != 0 || len(edgeSnap.References) != 1 {
			t.Fatalf("edge snap = %#v, err=%v", edgeSnap, err)
		}
		res, err := rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, edgeSnap, node.RestoreNodesOptions{})
		if err != nil || len(res.UpdatedNodeIDs) != 1 || res.UpdatedNodeIDs[0] != d.Node.ID {
			t.Fatalf("edge restore = %#v, err=%v", res, err)
		}
		if detail, _ := rf.nodes.GetNode(rf.ctx, d.Node.ID); len(detail.NodeReferences) != 1 {
			t.Fatalf("node refs = %#v", detail.NodeReferences)
		}
		_, _ = rf.projects.DeleteCanvasSelection(rf.ctx, rf.projectID, []string{s.Node.ID}, nil)
		res, err = rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, edgeSnap, node.RestoreNodesOptions{})
		if err != nil || res.SkippedReferenceCount != 1 || len(res.UpdatedNodeIDs) != 0 {
			t.Fatalf("missing endpoint restore = %#v, err=%v", res, err)
		}
	})
}

func TestRestoreCanvasNodesRejectsMediaDeletedAndRestoresMixedBatch(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)

	defaultN := rf.createNode(t, "image", 0, 0)
	defCur := rf.setImageContent(t, defaultN.Node.ID)
	defInd := rf.importPNG(t, rf.projectID, "ind.png", 6, 4).ID
	_ = rf.nodes.SetConfigAsset(rf.ctx, defaultN.Node.ID, "reference", defInd)
	defVer := rf.importPNG(t, rf.projectID, "dv.png", 6, 4).ID
	rf.insertVersion(t, defaultN.Node.ID, "default-version-1", 1, defVer, "")

	promptN := rf.createNode(t, "image", 240, 0)
	prmCur := rf.setImageContent(t, promptN.Node.ID)
	prmInd := rf.importPNG(t, rf.projectID, "pi.png", 6, 4).ID
	_ = rf.nodes.SetConfigAsset(rf.ctx, promptN.Node.ID, "reference", prmInd)
	prmVer := rf.importPNG(t, rf.projectID, "pv.png", 6, 4).ID
	rf.insertVersion(t, promptN.Node.ID, "prompt-version-1", 1, prmVer, "")
	pConfig, _ := rf.nodes.GetNodeConfig(rf.ctx, promptN.Node.ID)
	pConfig.Prompt = generation.PromptTokensFromText("删除后仍保留的提示词")
	if _, err := rf.nodes.SaveNodeConfig(rf.ctx, promptN.Node.ID, pConfig); err != nil {
		t.Fatal(err)
	}

	paramsN := rf.createNode(t, "image", 480, 0)
	parCur := rf.setImageContent(t, paramsN.Node.ID)
	parConfig, _ := rf.nodes.GetNodeConfig(rf.ctx, paramsN.Node.ID)
	parConfig.Params["restore_custom_param"] = "kept"
	if _, err := rf.nodes.SaveNodeConfig(rf.ctx, paramsN.Node.ID, parConfig); err != nil {
		t.Fatal(err)
	}

	emptyN := rf.createNode(t, "image", 720, 0)

	snap, _ := rf.projects.DeleteCanvasSelection(rf.ctx, rf.projectID, []string{defaultN.Node.ID, promptN.Node.ID, paramsN.Node.ID, emptyN.Node.ID}, nil)
	for _, id := range []string{defCur, defInd, defVer, prmCur, prmInd, prmVer, parCur} {
		rf.deleteAsset(t, id)
	}
	if _, err := rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, project.RestoreCanvasSnapshot{Nodes: snap.Nodes[:1]}, node.RestoreNodesOptions{}); !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("restore deleted media = %v, want ErrRestoreMediaDeleted", err)
	}

	res, err := rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, snap, node.RestoreNodesOptions{})
	if err != nil || len(res.RestoredNodeIDs) != 3 || res.SkippedNodeCount != 1 || res.SkippedAssetCount != 5 || res.SkippedVersionCount != 2 {
		t.Fatalf("mixed restore = %#v, err=%v", res, err)
	}
	if _, err := rf.nodes.GetNode(rf.ctx, defaultN.Node.ID); err == nil {
		t.Fatal("fully deleted media node was restored")
	}
	if got, _ := rf.nodes.GetNode(rf.ctx, promptN.Node.ID); got.CurrentAssetID != "" || !generation.PromptTokensEqual(got.Config.Prompt, generation.PromptTokensFromText("删除后仍保留的提示词")) {
		t.Fatalf("restored prompt = %#v", got)
	}
	if got, _ := rf.nodes.GetNode(rf.ctx, paramsN.Node.ID); got.Config.Params["restore_custom_param"] != "kept" {
		t.Fatalf("restored params = %#v", got)
	}
	if canvas, _ := rf.projects.GetCanvas(rf.ctx, rf.projectID); len(canvas.Nodes) != 3 {
		t.Fatalf("canvas len = %d", len(canvas.Nodes))
	}
	testkit.AssertForeignKeys(t, rf.store)
}

func TestRestoreCanvasNodesDownstreamMergeOrderAndPartialVersions(t *testing.T) {
	t.Parallel()
	t.Run("merges_wire_and_preserves_slot_order", func(t *testing.T) {
		t.Parallel()
		rf := newRestoreFixture(t)
		src := rf.createNode(t, "image", 0, 0)
		dst := rf.createNode(t, "video", 240, 0)
		rf.setImageContent(t, src.Node.ID)
		_ = rf.nodes.AddNodeReference(rf.ctx, src.Node.ID, dst.Node.ID)
		ind := rf.importPNG(t, rf.projectID, "slot-ind.png", 6, 4).ID
		_ = rf.nodes.SetConfigAsset(rf.ctx, dst.Node.ID, "reference", ind)

		snap, _ := rf.projects.DeleteCanvasSelection(rf.ctx, rf.projectID, []string{src.Node.ID}, nil)
		config, _ := rf.nodes.GetNodeConfig(rf.ctx, dst.Node.ID)
		config.Prompt = generation.PromptTokensFromText("删除后新增编辑")
		if _, err := rf.nodes.SaveNodeConfig(rf.ctx, dst.Node.ID, config); err != nil {
			t.Fatal(err)
		}

		res, err := rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, snap, node.RestoreNodesOptions{})
		if err != nil || len(res.RestoredNodeIDs) != 1 || len(res.UpdatedNodeIDs) != 1 {
			t.Fatalf("restore = %#v, err=%v", res, err)
		}
		merged, _ := rf.nodes.GetNodeConfig(rf.ctx, dst.Node.ID)
		if !generation.PromptTokensEqual(merged.Prompt, generation.PromptTokensFromText("删除后新增编辑")) || len(merged.References) != 2 ||
			merged.References[0].Kind != "node_reference" || merged.References[0].SourceNodeID != src.Node.ID ||
			merged.References[1].Kind != "independent_asset" || merged.References[1].AssetID != ind {
			t.Fatalf("merged config = %#v", merged)
		}
	})

	t.Run("partial_versions_and_cleared_current", func(t *testing.T) {
		t.Parallel()
		rf := newRestoreFixture(t)
		n1 := rf.createNode(t, "image", 0, 0)
		n1Cur := rf.setImageContent(t, n1.Node.ID)
		n1V1 := rf.importPNG(t, rf.projectID, "v1.png", 6, 4).ID
		n1V3 := rf.importPNG(t, rf.projectID, "v3.png", 6, 4).ID
		rf.insertTask(t, "first-task", n1.Node.ID)
		rf.insertTask(t, "missing-task", n1.Node.ID)
		rf.insertVersion(t, n1.Node.ID, "first-1", 1, n1V1, "")
		rf.insertVersion(t, n1.Node.ID, "first-2", 2, n1Cur, "first-task")
		rf.insertVersion(t, n1.Node.ID, "first-3", 3, n1V3, "missing-task")
		if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{SQL: "UPDATE nodes SET selected_version_id='first-2',next_version_number=7 WHERE id=?", Args: []any{n1.Node.ID}}}); err != nil {
			t.Fatal(err)
		}

		n2 := rf.createNode(t, "image", 240, 0)
		n2Cur := rf.setImageContent(t, n2.Node.ID)
		n2V1 := rf.importPNG(t, rf.projectID, "n2v1.png", 6, 4).ID
		rf.insertVersion(t, n2.Node.ID, "second-1", 1, n2V1, "")
		rf.insertVersion(t, n2.Node.ID, "second-2", 2, n2Cur, "")
		if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{SQL: "UPDATE nodes SET selected_version_id='second-2',next_version_number=5 WHERE id=?", Args: []any{n2.Node.ID}}}); err != nil {
			t.Fatal(err)
		}

		snap, _ := rf.projects.DeleteCanvasSelection(rf.ctx, rf.projectID, []string{n1.Node.ID, n2.Node.ID}, nil)
		if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{SQL: "DELETE FROM generation_tasks WHERE id='missing-task'"}}); err != nil {
			t.Fatal(err)
		}
		rf.deleteAsset(t, n1V1)
		rf.deleteAsset(t, n2Cur)

		res, err := rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, snap, node.RestoreNodesOptions{})
		if err != nil || res.SkippedVersionCount != 2 || len(res.RestoredNodeIDs) != 2 {
			t.Fatalf("partial restore = %#v, err=%v", res, err)
		}
		got1, _ := rf.nodes.GetNode(rf.ctx, n1.Node.ID)
		v1s, _ := rf.nodes.ListNodeVersions(rf.ctx, n1.Node.ID)
		if got1.CurrentAssetID != n1Cur || got1.SelectedVersionID != "first-2" || got1.NextVersionNumber != 7 ||
			len(v1s) != 2 || !v1s[0].Selected || v1s[0].TaskID != "first-task" || v1s[1].TaskID != "" {
			t.Fatalf("restored n1 = %#v versions=%#v", got1, v1s)
		}
		got2, _ := rf.nodes.GetNode(rf.ctx, n2.Node.ID)
		v2s, _ := rf.nodes.ListNodeVersions(rf.ctx, n2.Node.ID)
		if got2.CurrentAssetID != "" || got2.SelectedVersionID != "" || got2.NextVersionNumber != 5 || len(v2s) != 1 || v2s[0].Selected {
			t.Fatalf("restored n2 = %#v versions=%#v", got2, v2s)
		}
		testkit.AssertForeignKeys(t, rf.store)
	})
}
