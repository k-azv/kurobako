package project_test

import (
	"errors"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestDeleteCreatedCanvasNodeReturnsRestoreSnapshot(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)

	created := rf.createNode(t, "image", 10, 20)
	contentID := rf.setImageContent(t, created.Node.ID)
	filledNode, err := rf.nodes.GetNode(rf.ctx, created.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	other := rf.createNode(t, "image", 400, 20)
	if err := rf.nodes.AddNodeReference(rf.ctx, created.Node.ID, other.Node.ID); err != nil {
		t.Fatal(err)
	}
	config, err := rf.nodes.GetNodeConfig(rf.ctx, created.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.Prompt = generation.PromptTokensFromText("创建节点提示词")
	if _, err := rf.nodes.SaveNodeConfig(rf.ctx, created.Node.ID, config); err != nil {
		t.Fatal(err)
	}
	if err := rf.projects.UpdateNodePositions(rf.ctx, rf.projectID, []project.Position{{
		ID: created.Node.ID, X: 77, Y: 88, ZIndex: 5,
	}}); err != nil {
		t.Fatal(err)
	}

	snapshot, deleted, err := rf.projects.DeleteCreatedCanvasNode(rf.ctx, rf.projectID, created.Node.ID)
	if err != nil || !deleted {
		t.Fatalf("DeleteCreatedCanvasNode = deleted=%v err=%v", deleted, err)
	}
	if len(snapshot.Nodes) != 1 || len(snapshot.References) != 1 {
		t.Fatalf("snapshot = %#v", snapshot)
	}
	saved := snapshot.Nodes[0]
	if saved.Node.ID != created.Node.ID || saved.Node.Type != "image" ||
		saved.Node.Name != filledNode.Name || saved.Node.NameIsAuto != filledNode.NameIsAuto ||
		saved.X != 77 || saved.Y != 88 || saved.Width != 224 || saved.Height != 126 || saved.ZIndex != 5 ||
		saved.Node.CurrentAssetID != contentID || saved.Node.NextVersionNumber != 1 ||
		saved.Node.Config == nil || !generation.PromptTokensEqual(saved.Node.Config.Prompt, generation.PromptTokensFromText("创建节点提示词")) {
		t.Fatalf("deleted node snapshot = %#v", saved)
	}
	ref := snapshot.References[0]
	if ref.SourceNodeID != created.Node.ID || ref.TargetNodeID != other.Node.ID ||
		ref.SlotID == "" || ref.Role == "" || ref.SlotIndex < 0 {
		t.Fatalf("deleted reference snapshot = %#v", ref)
	}

	blocked := rf.createNode(t, "image", 900, 0)
	rf.insertTask(t, "created-outcome-task", blocked.Node.ID)
	skipped, deleted, err := rf.projects.DeleteCreatedCanvasNode(rf.ctx, rf.projectID, blocked.Node.ID)
	if err != nil || deleted || len(skipped.Nodes) != 0 || len(skipped.References) != 0 {
		t.Fatalf("guarded DeleteCreatedCanvasNode = snapshot=%#v deleted=%v err=%v", skipped, deleted, err)
	}
	if _, err := rf.nodes.GetNode(rf.ctx, blocked.Node.ID); err != nil {
		t.Fatalf("guarded node missing: %v", err)
	}
}

func TestRestoreCanvasNodesReportsReferencesAndOutcomeBaselines(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)

	ext := rf.createNode(t, "image", 0, 0)
	sel := rf.createNode(t, "image", 240, 0)
	txt := rf.createNode(t, "text", 480, 0)

	rf.setImageContent(t, sel.Node.ID)
	output := rf.importPNG(t, rf.projectID, "v1-out.png", 6, 4)
	rf.insertTask(t, "task-v1", sel.Node.ID)
	rf.insertVersion(t, sel.Node.ID, "ver-1", 1, output.ID, "task-v1")
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id='ver-1',type_locked=1,next_version_number=2 WHERE id=?",
		Args: []any{output.ID, sel.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	textNode, err := rf.nodes.UpdateTextNodeBody(rf.ctx, txt.Node.ID, "恢复基线正文")
	if err != nil {
		t.Fatal(err)
	}
	if err := rf.nodes.AddNodeReference(rf.ctx, ext.Node.ID, sel.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := rf.nodes.AddNodeReference(rf.ctx, sel.Node.ID, txt.Node.ID); err != nil {
		t.Fatal(err)
	}

	snapshot, err := rf.projects.DeleteCanvasSelection(rf.ctx, rf.projectID, []string{sel.Node.ID, txt.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	result, err := rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, snapshot, node.RestoreNodesOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.RestoredNodeIDs) != 2 || len(result.RestoredReferences) != 2 {
		t.Fatalf("restore result = %#v", result)
	}

	selConfig, err := rf.nodes.GetNodeConfig(rf.ctx, sel.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	txtConfig, err := rf.nodes.GetNodeConfig(rf.ctx, txt.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	wantRefs := map[string]struct {
		sourceID string
		targetID string
		slotID   string
	}{
		"ext->sel": {sourceID: ext.Node.ID, targetID: sel.Node.ID, slotID: findNodeRefSlotID(t, selConfig.References, ext.Node.ID)},
		"sel->txt": {sourceID: sel.Node.ID, targetID: txt.Node.ID, slotID: findNodeRefSlotID(t, txtConfig.References, sel.Node.ID)},
	}
	if len(result.RestoredReferences) != len(wantRefs) {
		t.Fatalf("restored references = %#v", result.RestoredReferences)
	}
	for _, ref := range result.RestoredReferences {
		key := "ext->sel"
		if ref.SourceNodeID == sel.Node.ID {
			key = "sel->txt"
		}
		want := wantRefs[key]
		if ref.SourceNodeID != want.sourceID || ref.TargetNodeID != want.targetID ||
			ref.SlotID != want.slotID || ref.Role != "reference" || ref.SlotIndex < 0 {
			t.Fatalf("restored reference = %#v, want %#v", ref, want)
		}
	}

	baselines := map[string]node.RestoredNodeOutcomeBaseline{}
	for _, baseline := range result.RestoredBaselines {
		baselines[baseline.NodeID] = baseline
	}
	selBaseline := baselines[sel.Node.ID]
	if !slices.Equal(selBaseline.VersionIDs, []string{"ver-1"}) ||
		!slices.Equal(selBaseline.SucceededTaskIDs, []string{"task-v1"}) ||
		selBaseline.CurrentAssetID != output.ID || selBaseline.SelectedVersionID != "ver-1" ||
		selBaseline.TextBody != "" {
		t.Fatalf("sel baseline = %#v", selBaseline)
	}
	textBaseline := baselines[txt.Node.ID]
	if len(textBaseline.VersionIDs) != 0 || len(textBaseline.SucceededTaskIDs) != 0 ||
		textBaseline.CurrentAssetID != textNode.CurrentAssetID || textBaseline.SelectedVersionID != "" ||
		textBaseline.TextBody != "恢复基线正文" {
		t.Fatalf("text baseline = %#v", textBaseline)
	}
}

func TestRestoreCanvasNodesSkipsWriteWhenNetRestoreEmpty(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)
	src := rf.createNode(t, "image", 0, 0)
	dst := rf.createNode(t, "image", 240, 0)
	if err := rf.nodes.AddNodeReference(rf.ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	snapshot, err := rf.projects.DeleteCanvasSelection(rf.ctx, rf.projectID, nil, []node.DeletedReferenceSnapshot{{
		SourceNodeID: src.Node.ID, TargetNodeID: dst.Node.ID,
	}})
	if err != nil || len(snapshot.References) != 1 {
		t.Fatalf("edge snapshot = %#v, err=%v", snapshot, err)
	}
	if err := rf.nodes.AddNodeReference(rf.ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL:  "UPDATE projects SET updated_at=? WHERE id=?",
		Args: []any{pastUpdatedAtForTest, rf.projectID},
	}}); err != nil {
		t.Fatal(err)
	}
	revisionBefore, err := rf.nodes.GetNodeConfig(rf.ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	recorder := testkit.NewChangeRecorder(t, rf.changes)

	result, err := rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, snapshot, node.RestoreNodesOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.RestoredNodeIDs) != 0 || len(result.RestoredReferences) != 0 || result.SkippedReferenceCount == 0 {
		t.Fatalf("net-empty restore result = %#v", result)
	}
	if events := recorder.Snapshot(); len(events) != 0 {
		t.Fatalf("net-empty restore events = %#v", events)
	}
	projectRecord, err := rf.projects.GetProject(rf.ctx, rf.projectID)
	if err != nil || projectRecord.UpdatedAt != pastUpdatedAtForTest {
		t.Fatalf("updated_at = %d, want %d, err=%v", projectRecord.UpdatedAt, pastUpdatedAtForTest, err)
	}
	revisionAfter, err := rf.nodes.GetNodeConfig(rf.ctx, dst.Node.ID)
	if err != nil || revisionAfter.Revision != revisionBefore.Revision {
		t.Fatalf("config revision changed from %d to %d, err=%v", revisionBefore.Revision, revisionAfter.Revision, err)
	}
}

const pastUpdatedAtForTest int64 = 1_000_000_000_000

func TestRedoDeleteCanvasSelectionLockAndSnapshot(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)
	src := rf.createNode(t, "image", 0, 0)
	dst := rf.createNode(t, "image", 320, 0)
	rf.setImageContent(t, src.Node.ID)
	dstConfig, err := rf.nodes.GetNodeConfig(rf.ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	dstConfig.InputMode = "reference"
	if _, err := rf.nodes.SaveNodeConfig(rf.ctx, dst.Node.ID, dstConfig); err != nil {
		t.Fatal(err)
	}
	if err := rf.nodes.AddNodeReference(rf.ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	snapshot, err := rf.projects.DeleteCanvasSelection(rf.ctx, rf.projectID, []string{src.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	restored, err := rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, snapshot, node.RestoreNodesOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(restored.RestoredReferences) != 1 || len(restored.RestoredBaselines) != 1 {
		config, configErr := rf.nodes.GetNodeConfig(rf.ctx, dst.Node.ID)
		t.Fatalf("restored = %#v, dst config = %#v err=%v", restored, config, configErr)
	}
	request := project.RedoDeleteCanvasSelectionRequest{
		Baselines:  restored.RestoredBaselines,
		References: restored.RestoredReferences,
	}
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,prompt,params_json,status,created_at,updated_at
		) VALUES('redo-lock',?,?,'image','provider','model','text','','{}','running',1,1)`,
		Args: []any{rf.projectID, src.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	locked, err := rf.projects.RedoDeleteCanvasSelection(rf.ctx, rf.projectID, request)
	if !errors.Is(err, generation.ErrNodeLocked) || locked.Applied {
		t.Fatalf("locked redo delete = %#v, err=%v", locked, err)
	}
	if _, err := rf.nodes.GetNode(rf.ctx, src.Node.ID); err != nil {
		t.Fatalf("locked node missing: %v", err)
	}
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='failed',finished_at=2 WHERE id='redo-lock'",
	}}); err != nil {
		t.Fatal(err)
	}
	applied, err := rf.projects.RedoDeleteCanvasSelection(rf.ctx, rf.projectID, request)
	if err != nil || !applied.Applied || applied.TargetNodeID != dst.Node.ID {
		t.Fatalf("redo delete = %#v, err=%v", applied, err)
	}
	if len(applied.Snapshot.Nodes) != 1 || applied.Snapshot.Nodes[0].Node.ID != src.Node.ID ||
		len(applied.Snapshot.References) != 1 || applied.Snapshot.References[0].TargetNodeID != dst.Node.ID {
		t.Fatalf("redo delete snapshot = %#v", applied.Snapshot)
	}
	if _, err := rf.nodes.GetNode(rf.ctx, src.Node.ID); err == nil {
		t.Fatal("node remained after redo delete")
	}
	if _, err := rf.projects.RestoreCanvasNodesWithOptions(rf.ctx, rf.projectID, applied.Snapshot, node.RestoreNodesOptions{}); err != nil {
		t.Fatalf("restore redo snapshot: %v", err)
	}
}

func findNodeRefSlotID(t *testing.T, references []node.ReferenceSlot, sourceID string) string {
	t.Helper()
	for _, slot := range references {
		if slot.Kind == "node_reference" && slot.SourceNodeID == sourceID {
			if slot.ID == "" {
				t.Fatalf("slot for %s has empty id: %#v", sourceID, references)
			}
			return slot.ID
		}
	}
	t.Fatalf("slot for %s not found in %#v", sourceID, references)
	return ""
}
