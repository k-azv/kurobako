package undo_test

import (
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestRedoDeleteSelectionRoundTripWithExistingVersions(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "删除重做-既有版本")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	content := f.importPNG(t, proj.ID, "content.png", 6)
	if _, err := f.nodes.SetNodeContent(f.ctx, created.Node.ID, content.ID); err != nil {
		t.Fatal(err)
	}
	provider := createTimelineProvider(t, f, "删除重做账号")
	output := f.importPNG(t, proj.ID, "version-output.png", 12)
	f.seedVersion(t, proj.ID, created.Node.ID, "ver-1", "task-1", 1, output, provider.ID, "image-01", "text", "p")

	snapshot, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{created.Node.ID}, nil)
	if err != nil || len(snapshot.Nodes) != 1 || len(snapshot.Nodes[0].Versions) != 1 {
		t.Fatalf("delete selection snapshot = %#v, err=%v", snapshot, err)
	}
	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindDeleteSelection ||
		undone.TargetNodeID != created.Node.ID || undone.OpensConfig || undone.NoticeCode != "" {
		t.Fatalf("undo delete selection = %#v, err=%v", undone, err)
	}
	restored, err := f.nodes.GetNode(f.ctx, created.Node.ID)
	if err != nil || restored.CurrentAssetID != output.ID || restored.SelectedVersionID != "ver-1" ||
		restored.VersionCount != 1 {
		t.Fatalf("restored node = %#v, err=%v", restored, err)
	}

	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindDeleteSelection ||
		redone.TargetNodeID != "" || redone.OpensConfig || redone.NoticeCode != "" {
		t.Fatalf("redo delete selection = %#v, err=%v", redone, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err == nil {
		t.Fatal("node survived redo delete selection")
	}

	undoneAgain, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undoneAgain.Applied || undoneAgain.Kind != undo.KindDeleteSelection ||
		undoneAgain.TargetNodeID != created.Node.ID || undoneAgain.NoticeCode != "" {
		t.Fatalf("second undo delete selection = %#v, err=%v", undoneAgain, err)
	}
	restoredAgain, err := f.nodes.GetNode(f.ctx, created.Node.ID)
	if err != nil || restoredAgain.SelectedVersionID != "ver-1" || restoredAgain.VersionCount != 1 {
		t.Fatalf("second restored node = %#v, err=%v", restoredAgain, err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindDeleteSelection {
		t.Fatalf("second redo delete selection = %#v, err=%v", res, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, created.Node.ID); err == nil {
		t.Fatal("node survived second redo delete selection")
	}
}

func TestRedoDeleteSelectionRebindsTextBaselineAfterCoW(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "删除重做-写时复制基线重绑定")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	textID := created.Node.ID
	if _, err := f.undo.UpdateTextNodeBody(f.ctx, textID, "初稿"); err != nil {
		t.Fatal(err)
	}
	secondDraft, err := f.undo.UpdateTextNodeBody(f.ctx, textID, "二稿")
	if err != nil {
		t.Fatal(err)
	}
	sharedAssetID := secondDraft.CurrentAssetID
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{textID}, nil); err != nil {
		t.Fatal(err)
	}
	undoneDelete, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undoneDelete.Applied || undoneDelete.Kind != undo.KindDeleteSelection ||
		undoneDelete.TargetNodeID != textID || undoneDelete.OpensConfig || undoneDelete.NoticeCode != "" {
		t.Fatalf("undo delete text = %#v, err=%v", undoneDelete, err)
	}
	restored, err := f.nodes.GetNode(f.ctx, textID)
	if err != nil || restored.CurrentAssetID != sharedAssetID || restored.TextBody != "二稿" {
		t.Fatalf("restored text node = %#v, err=%v", restored, err)
	}

	other, err := f.nodes.CreateNode(f.ctx, proj.ID, "text")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SetNodeContent(f.ctx, other.ID, sharedAssetID); err != nil {
		t.Fatal(err)
	}
	undoneDraft, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undoneDraft.Applied || undoneDraft.Kind != undo.KindTextBody || undoneDraft.TargetNodeID != textID {
		t.Fatalf("undo second draft = %#v, err=%v", undoneDraft, err)
	}
	forked, err := f.nodes.GetNode(f.ctx, textID)
	if err != nil || forked.CurrentAssetID == sharedAssetID || forked.TextBody != "初稿" {
		t.Fatalf("forked text node after copy-on-write undo = %#v, err=%v", forked, err)
	}

	redoneDraft, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redoneDraft.Applied || redoneDraft.Kind != undo.KindTextBody || redoneDraft.TargetNodeID != textID {
		t.Fatalf("redo second draft = %#v, err=%v", redoneDraft, err)
	}
	redoneDraftNode, err := f.nodes.GetNode(f.ctx, textID)
	if err != nil || redoneDraftNode.CurrentAssetID != forked.CurrentAssetID || redoneDraftNode.TextBody != "二稿" {
		t.Fatalf("text node after redo second draft = %#v, err=%v", redoneDraftNode, err)
	}
	redoneDelete, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redoneDelete.Applied || redoneDelete.Kind != undo.KindDeleteSelection ||
		redoneDelete.NoticeCode != "" || redoneDelete.OpensConfig {
		t.Fatalf("redo delete selection after copy-on-write = %#v, err=%v", redoneDelete, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, textID); err == nil {
		t.Fatal("text node survived redo delete selection after copy-on-write")
	}
	shared, err := f.nodes.GetNode(f.ctx, other.ID)
	if err != nil || shared.CurrentAssetID != sharedAssetID || shared.TextBody != "二稿" {
		t.Fatalf("shared original asset node = %#v, err=%v", shared, err)
	}
}

func TestRedoDeleteSelectionSkipsBatchOnNewOutputs(t *testing.T) {
	t.Parallel()

	t.Run("new_version_after_restore", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "删除重做-新增版本")
		nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		nodeB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID, nodeB.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.NoticeCode != "" {
			t.Fatalf("undo delete selection = %#v, err=%v", res, err)
		}
		provider := createTimelineProvider(t, f, "新增版本账号")
		output := f.importPNG(t, proj.ID, "new-output.png", 13)
		f.seedVersion(t, proj.ID, nodeA.Node.ID, "new-ver", "new-task", 1, output, provider.ID, "image-01", "text", "p")

		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindDeleteSelection ||
			skipped.NoticeCode != undo.NoticeDeleteSkippedNewOutputs ||
			skipped.State.CanRedo || skipped.State.RedoDepth != 0 {
			t.Fatalf("redo delete with new version = %#v, err=%v", skipped, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID); err != nil {
			t.Fatalf("node A lost after skipped redo: %v", err)
		}
		if _, err := f.nodes.GetNode(f.ctx, nodeB.Node.ID); err != nil {
			t.Fatalf("node B lost after skipped redo: %v", err)
		}
		gotA, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID)
		if err != nil || gotA.VersionCount != 1 || gotA.SelectedVersionID != "new-ver" {
			t.Fatalf("node A after skipped redo = %#v, err=%v", gotA, err)
		}
	})

	t.Run("new_succeeded_task_without_version", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "删除重做-新增成功任务")
		nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		nodeB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID, nodeB.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo delete selection = %#v, err=%v", res, err)
		}
		insertSucceededTaskForTest(t, f, proj.ID, nodeA.Node.ID, "image", "new-succeeded-task")

		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindDeleteSelection ||
			skipped.NoticeCode != undo.NoticeDeleteSkippedNewOutputs {
			t.Fatalf("redo delete with succeeded task = %#v, err=%v", skipped, err)
		}
		for _, id := range []string{nodeA.Node.ID, nodeB.Node.ID} {
			if _, err := f.nodes.GetNode(f.ctx, id); err != nil {
				t.Fatalf("node %s lost after skipped redo: %v", id, err)
			}
		}
	})

	t.Run("content_drift_after_restore", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "删除重做-内容漂移")
		nodeA, err := f.projects.CreateCanvasNodeWithText(f.ctx, proj.ID, "原始正文", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		nodeB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID, nodeB.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo delete selection = %#v, err=%v", res, err)
		}
		if _, err := f.nodes.UpdateTextNodeBody(f.ctx, nodeA.Node.ID, "恢复后漂移正文"); err != nil {
			t.Fatal(err)
		}

		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindDeleteSelection ||
			skipped.NoticeCode != undo.NoticeDeleteSkippedNewOutputs {
			t.Fatalf("redo delete with drifted text = %#v, err=%v", skipped, err)
		}
		gotA, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID)
		if err != nil || gotA.TextBody != "恢复后漂移正文" {
			t.Fatalf("drifted text node = %#v, err=%v", gotA, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, nodeB.Node.ID); err != nil {
			t.Fatalf("node B lost after drifted text skip: %v", err)
		}
	})
}

func TestRedoDeleteSelectionPartiallyRestoredRoundTrip(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "删除重做-部分恢复")
	nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	assetA := f.importPNG(t, proj.ID, "partial-a.png", 6)
	if _, err := f.nodes.SetNodeContent(f.ctx, nodeA.Node.ID, assetA.ID); err != nil {
		t.Fatal(err)
	}
	nodeB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	assetB := f.importPNG(t, proj.ID, "partial-b.png", 8)
	if _, err := f.nodes.SetNodeContent(f.ctx, nodeB.Node.ID, assetB.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID, nodeB.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	deleteUnusedAssetForTest(t, f, assetB.ID)

	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindDeleteSelection ||
		undone.TargetNodeID != nodeA.Node.ID || undone.OpensConfig ||
		undone.NoticeCode != undo.NoticeRestoredWithSkipped || undone.NoticeParams == nil ||
		*undone.NoticeParams != (undo.UndoNoticeParams{SkippedNodes: 1, SkippedAssets: 1}) {
		t.Fatalf("partial undo delete = %#v, err=%v", undone, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID); err != nil {
		t.Fatalf("restored node A missing: %v", err)
	}
	if _, err := f.nodes.GetNode(f.ctx, nodeB.Node.ID); err == nil {
		t.Fatal("skipped node B was restored")
	}

	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindDeleteSelection ||
		redone.TargetNodeID != "" || redone.OpensConfig || redone.NoticeCode != "" {
		t.Fatalf("redo partial delete = %#v, err=%v", redone, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID); err == nil {
		t.Fatal("node A survived partial redo delete")
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || state.CanRedo || state.RedoDepth != 0 || state.Depth != 1 || state.NextKind != undo.KindDeleteSelection {
		t.Fatalf("state after partial redo = %#v, err=%v", state, err)
	}

	undoneAgain, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undoneAgain.Applied || undoneAgain.Kind != undo.KindDeleteSelection ||
		undoneAgain.TargetNodeID != nodeA.Node.ID || undoneAgain.NoticeCode != "" {
		t.Fatalf("undo after partial redo = %#v, err=%v", undoneAgain, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID); err != nil {
		t.Fatalf("node A missing after second undo: %v", err)
	}
	if _, err := f.nodes.GetNode(f.ctx, nodeB.Node.ID); err == nil {
		t.Fatal("node B unexpectedly restored on second undo")
	}
}

func TestRedoDeleteSelectionEdgeGuardsAndPureEdges(t *testing.T) {
	t.Parallel()

	t.Run("external_edge_blocks_cascade", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "删除重做-外部新增连线")
		nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		nodeX, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo delete = %#v, err=%v", res, err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, nodeX.Node.ID, nodeA.Node.ID); err != nil {
			t.Fatal(err)
		}

		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindDeleteSelection ||
			skipped.NoticeCode != undo.NoticeReferenceChangedSkipped ||
			skipped.State.CanRedo || skipped.State.RedoDepth != 0 {
			t.Fatalf("redo delete with external edge = %#v, err=%v", skipped, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID); err != nil {
			t.Fatalf("node A lost despite external edge guard: %v", err)
		}
		detail, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID)
		if err != nil || len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != nodeX.Node.ID {
			t.Fatalf("external edge lost = %#v, err=%v", detail, err)
		}
	})

	t.Run("recreated_edge_slot_blocks_cascade", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "删除重做-同端点新槽位")
		nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		nodeX, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, nodeA.Node.ID, nodeX.Node.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo delete with edge = %#v, err=%v", res, err)
		}
		if err := f.nodes.RemoveNodeReference(f.ctx, nodeA.Node.ID, nodeX.Node.ID); err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, nodeA.Node.ID, nodeX.Node.ID); err != nil {
			t.Fatal(err)
		}

		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindDeleteSelection ||
			skipped.NoticeCode != undo.NoticeReferenceChangedSkipped {
			t.Fatalf("redo delete with rebuilt slot = %#v, err=%v", skipped, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID); err != nil {
			t.Fatalf("node A lost despite rebuilt edge slot guard: %v", err)
		}
		target, err := f.nodes.GetNode(f.ctx, nodeX.Node.ID)
		if err != nil || len(target.NodeReferences) != 1 || target.NodeReferences[0].SourceNodeID != nodeA.Node.ID {
			t.Fatalf("rebuilt edge lost = %#v, err=%v", target, err)
		}
	})

	t.Run("pure_edge_round_trip", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "删除重做-纯连线")
		src, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		dst, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
			t.Fatal(err)
		}
		snapshot, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, nil, []node.DeletedReferenceSnapshot{{
			SourceNodeID: src.Node.ID, TargetNodeID: dst.Node.ID,
		}})
		if err != nil || len(snapshot.References) != 1 || snapshot.References[0].SlotID == "" {
			t.Fatalf("edge snapshot = %#v, err=%v", snapshot, err)
		}
		undone, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindDeleteSelection ||
			undone.TargetNodeID != dst.Node.ID || undone.OpensConfig || undone.NoticeCode != "" {
			t.Fatalf("undo pure edge delete = %#v, err=%v", undone, err)
		}
		detail, err := f.nodes.GetNode(f.ctx, dst.Node.ID)
		if err != nil || len(detail.NodeReferences) != 1 {
			t.Fatalf("edge after undo = %#v, err=%v", detail.NodeReferences, err)
		}
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindDeleteSelection ||
			redone.TargetNodeID != dst.Node.ID || redone.OpensConfig || redone.NoticeCode != "" {
			t.Fatalf("redo pure edge delete = %#v, err=%v", redone, err)
		}
		detail, err = f.nodes.GetNode(f.ctx, dst.Node.ID)
		if err != nil || len(detail.NodeReferences) != 0 {
			t.Fatalf("edge after redo = %#v, err=%v", detail.NodeReferences, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, src.Node.ID); err != nil {
			t.Fatalf("source node lost on pure edge delete: %v", err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied ||
			res.Kind != undo.KindDeleteSelection || res.TargetNodeID != dst.Node.ID {
			t.Fatalf("undo pure edge delete again = %#v, err=%v", res, err)
		}
		detail, err = f.nodes.GetNode(f.ctx, dst.Node.ID)
		if err != nil || len(detail.NodeReferences) != 1 {
			t.Fatalf("edge after second undo = %#v, err=%v", detail.NodeReferences, err)
		}
	})

	t.Run("net_empty_undo_skips_existing_edge", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "删除重做-连线已存在")
		src, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		dst, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, nil, []node.DeletedReferenceSnapshot{{
			SourceNodeID: src.Node.ID, TargetNodeID: dst.Node.ID,
		}}); err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
			t.Fatal(err)
		}

		skipped, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindDeleteSelection ||
			skipped.NoticeCode != undo.NoticeReferenceChangedSkipped ||
			skipped.State.CanUndo || skipped.State.Depth != 0 || skipped.State.CanRedo {
			t.Fatalf("net-empty undo = %#v, err=%v", skipped, err)
		}
		detail, err := f.nodes.GetNode(f.ctx, dst.Node.ID)
		if err != nil || len(detail.NodeReferences) != 1 {
			t.Fatalf("existing edge after skipped undo = %#v, err=%v", detail.NodeReferences, err)
		}
	})

	t.Run("net_empty_redo_targets_unavailable", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "删除重做-连线已移除")
		src, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		dst, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, nil, []node.DeletedReferenceSnapshot{{
			SourceNodeID: src.Node.ID, TargetNodeID: dst.Node.ID,
		}}); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo edge delete = %#v, err=%v", res, err)
		}
		if err := f.nodes.RemoveNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
			t.Fatal(err)
		}

		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindDeleteSelection ||
			skipped.NoticeCode != undo.NoticeTargetsUnavailableSkipped ||
			skipped.State.CanRedo || skipped.State.RedoDepth != 0 {
			t.Fatalf("net-empty redo = %#v, err=%v", skipped, err)
		}
		detail, err := f.nodes.GetNode(f.ctx, dst.Node.ID)
		if err != nil || len(detail.NodeReferences) != 0 {
			t.Fatalf("edge after net-empty redo = %#v, err=%v", detail.NodeReferences, err)
		}
	})

	t.Run("externally_removed_edge_allows_node_deletion", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "删除重做-外部移除连线")
		nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		nodeX, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 240, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, nodeA.Node.ID, nodeX.Node.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo delete node with edge = %#v, err=%v", res, err)
		}
		if err := f.nodes.RemoveNodeReference(f.ctx, nodeA.Node.ID, nodeX.Node.ID); err != nil {
			t.Fatal(err)
		}

		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindDeleteSelection ||
			redone.TargetNodeID != "" || redone.NoticeCode != "" {
			t.Fatalf("redo delete with externally removed edge = %#v, err=%v", redone, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID); err == nil {
			t.Fatal("node A survived redo delete")
		}
		if _, err := f.nodes.GetNode(f.ctx, nodeX.Node.ID); err != nil {
			t.Fatalf("node X lost: %v", err)
		}
	})
}

func TestRedoDeleteSelectionLockedRetainsAndRetries(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "删除重做-任务锁定")
	nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
		t.Fatalf("undo delete = %#v, err=%v", res, err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('redo-delete-lock',?,?,'image','provider','model','mode','','{}','running',1,1)`,
		Args: []any{proj.ID, nodeA.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	locked, err := f.undo.Redo(f.ctx, proj.ID)
	if !errors.Is(err, generation.ErrNodeLocked) || locked.Applied {
		t.Fatalf("locked redo delete = %#v, err=%v, want ErrNodeLocked", locked, err)
	}
	if !locked.State.CanRedo || locked.State.RedoDepth != 1 || locked.State.NextRedoKind != undo.KindDeleteSelection {
		t.Fatalf("locked redo state = %#v", locked.State)
	}
	if _, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID); err != nil {
		t.Fatalf("locked node lost: %v", err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='failed',finished_at=2 WHERE id='redo-delete-lock'",
	}}); err != nil {
		t.Fatal(err)
	}
	retried, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !retried.Applied || retried.Kind != undo.KindDeleteSelection {
		t.Fatalf("retried redo delete = %#v, err=%v", retried, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, nodeA.Node.ID); err == nil {
		t.Fatal("node A survived retried redo delete")
	}
}
