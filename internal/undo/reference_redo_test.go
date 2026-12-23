package undo_test

import (
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/undo"
)

func configRevision(t *testing.T, f *undoFixture, nodeID string) int {
	t.Helper()
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	return config.Revision
}

func wireSlotsOf(t *testing.T, f *undoFixture, nodeID string) []node.ReferenceSlot {
	t.Helper()
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	slots := make([]node.ReferenceSlot, 0, len(config.References))
	for _, slot := range config.References {
		if slot.Kind == "node_reference" {
			slots = append(slots, slot)
		}
	}
	return slots
}

func TestRedoAddReferenceRoundTripKeepsSlotIdentity(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	proj := f.createProject(t, "单边连线重做")
	src, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	original := wireSlotsOf(t, f, dst.Node.ID)
	if len(original) != 1 || original[0].ID == "" {
		t.Fatalf("original wire slots = %#v", original)
	}

	undone, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindAddReference ||
		undone.TargetNodeID != dst.Node.ID || undone.OpensConfig || undone.NoticeCode != "" ||
		!undone.State.CanRedo || undone.State.RedoDepth != 1 ||
		undone.State.NextRedoKind != undo.KindAddReference {
		t.Fatalf("undo add reference = %#v, err=%v", undone, err)
	}
	if got := wireSlotsOf(t, f, dst.Node.ID); len(got) != 0 {
		t.Fatalf("wire slots after undo = %#v", got)
	}
	detail, err := f.nodes.GetNode(ctx, dst.Node.ID)
	if err != nil || len(detail.NodeReferences) != 0 {
		t.Fatalf("node references after undo = %#v, err=%v", detail.NodeReferences, err)
	}

	redone, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindAddReference ||
		redone.TargetNodeID != dst.Node.ID || redone.OpensConfig || redone.NoticeCode != "" ||
		!redone.State.CanUndo || redone.State.Depth != 1 ||
		redone.State.NextKind != undo.KindAddReference || redone.State.CanRedo {
		t.Fatalf("redo add reference = %#v, err=%v", redone, err)
	}
	restored := wireSlotsOf(t, f, dst.Node.ID)
	if len(restored) != 1 || restored[0].ID != original[0].ID || restored[0].Role != original[0].Role {
		t.Fatalf("restored wire slots = %#v, want %#v", restored, original)
	}
	detail, err = f.nodes.GetNode(ctx, dst.Node.ID)
	if err != nil || len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != src.Node.ID {
		t.Fatalf("node references after redo = %#v, err=%v", detail.NodeReferences, err)
	}

	undoneAgain, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undoneAgain.Applied || undoneAgain.Kind != undo.KindAddReference ||
		undoneAgain.TargetNodeID != dst.Node.ID || undoneAgain.OpensConfig ||
		undoneAgain.State.NextRedoKind != undo.KindAddReference {
		t.Fatalf("second undo add reference = %#v, err=%v", undoneAgain, err)
	}
	redoneAgain, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redoneAgain.Applied || redoneAgain.Kind != undo.KindAddReference ||
		redoneAgain.TargetNodeID != dst.Node.ID || redoneAgain.OpensConfig {
		t.Fatalf("second redo add reference = %#v, err=%v", redoneAgain, err)
	}
	restoredAgain := wireSlotsOf(t, f, dst.Node.ID)
	if len(restoredAgain) != 1 || restoredAgain[0].ID != original[0].ID {
		t.Fatalf("second restored wire slots = %#v, want %#v", restoredAgain, original)
	}
}

func TestRedoAddPickerNodeReferenceRoundTripKeepsSlotIdentity(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	if _, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(),
	}); err != nil {
		t.Fatal(err)
	}
	proj := f.createProject(t, "拾取器连线重做")
	src, err := f.projects.CreateCanvasNodeWithText(ctx, proj.ID, "文本参考正文", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddPickerNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatalf("AddPickerNodeReference failed: %v", err)
	}
	original := wireSlotsOf(t, f, dst.Node.ID)
	if len(original) != 1 || original[0].ID == "" {
		t.Fatalf("original picker wire slots = %#v", original)
	}

	undone, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindAddReference ||
		undone.TargetNodeID != dst.Node.ID || undone.OpensConfig ||
		undone.State.NextRedoKind != undo.KindAddReference {
		t.Fatalf("undo picker add = %#v, err=%v", undone, err)
	}
	if got := wireSlotsOf(t, f, dst.Node.ID); len(got) != 0 {
		t.Fatalf("wire slots after picker undo = %#v", got)
	}

	redone, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindAddReference ||
		redone.TargetNodeID != dst.Node.ID || redone.OpensConfig ||
		redone.State.NextKind != undo.KindAddReference {
		t.Fatalf("redo picker add = %#v, err=%v", redone, err)
	}
	restored := wireSlotsOf(t, f, dst.Node.ID)
	if len(restored) != 1 || restored[0].ID != original[0].ID || restored[0].Role != original[0].Role {
		t.Fatalf("restored picker wire slots = %#v, want %#v", restored, original)
	}

	undoneAgain, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undoneAgain.Applied || undoneAgain.Kind != undo.KindAddReference ||
		undoneAgain.TargetNodeID != dst.Node.ID || undoneAgain.OpensConfig ||
		undoneAgain.State.NextRedoKind != undo.KindAddReference {
		t.Fatalf("second undo picker add = %#v, err=%v", undoneAgain, err)
	}
	redoneAgain, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redoneAgain.Applied || redoneAgain.Kind != undo.KindAddReference ||
		redoneAgain.TargetNodeID != dst.Node.ID || redoneAgain.OpensConfig {
		t.Fatalf("second redo picker add = %#v, err=%v", redoneAgain, err)
	}
	restoredAgain := wireSlotsOf(t, f, dst.Node.ID)
	if len(restoredAgain) != 1 || restoredAgain[0].ID != original[0].ID {
		t.Fatalf("second restored picker wire slots = %#v, want %#v", restoredAgain, original)
	}
}

func TestRedoRemoveReferenceRoundTripAndSkipsChangedEdges(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	proj := f.createProject(t, "移除连线重做")
	src, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	original := wireSlotsOf(t, f, dst.Node.ID)
	if len(original) != 1 || original[0].ID == "" {
		t.Fatalf("original wire slots = %#v", original)
	}
	if err := f.undo.RemoveNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}

	undone, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindRemoveReference ||
		undone.TargetNodeID != dst.Node.ID || undone.OpensConfig || undone.NoticeCode != "" ||
		!undone.State.CanRedo || undone.State.NextRedoKind != undo.KindRemoveReference {
		t.Fatalf("undo remove reference = %#v, err=%v", undone, err)
	}
	restored := wireSlotsOf(t, f, dst.Node.ID)
	if len(restored) != 1 || restored[0].ID != original[0].ID || restored[0].Role != original[0].Role {
		t.Fatalf("restored wire slots = %#v, want %#v", restored, original)
	}

	redone, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindRemoveReference ||
		redone.TargetNodeID != dst.Node.ID || redone.OpensConfig || redone.NoticeCode != "" ||
		!redone.State.CanUndo || redone.State.NextKind != undo.KindRemoveReference || redone.State.CanRedo {
		t.Fatalf("redo remove reference = %#v, err=%v", redone, err)
	}
	if got := wireSlotsOf(t, f, dst.Node.ID); len(got) != 0 {
		t.Fatalf("wire slots after redo remove = %#v", got)
	}

	undoneAgain, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undoneAgain.Applied || undoneAgain.Kind != undo.KindRemoveReference ||
		undoneAgain.TargetNodeID != dst.Node.ID || undoneAgain.OpensConfig {
		t.Fatalf("second undo remove = %#v, err=%v", undoneAgain, err)
	}
	restoredAgain := wireSlotsOf(t, f, dst.Node.ID)
	if len(restoredAgain) != 1 || restoredAgain[0].ID != original[0].ID {
		t.Fatalf("second restored wire slots = %#v, want %#v", restoredAgain, original)
	}

	// 重做移除时目标边已被外部删除：返回 reference_changed_skipped 并消耗条目
	if err := f.nodes.RemoveNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	skippedRemove, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || skippedRemove.Applied || skippedRemove.Kind != undo.KindRemoveReference ||
		skippedRemove.NoticeCode != undo.NoticeReferenceChangedSkipped ||
		skippedRemove.TargetNodeID != dst.Node.ID || skippedRemove.OpensConfig ||
		skippedRemove.State.CanRedo || skippedRemove.State.RedoDepth != 0 {
		t.Fatalf("redo remove missing edge = %#v, err=%v", skippedRemove, err)
	}

	// 重做添加时目标边已存在：返回 reference_changed_skipped 且不覆盖外部槽位
	if err := f.undo.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindAddReference {
		t.Fatalf("undo add before skip = %#v, err=%v", res, err)
	}
	if err := f.nodes.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	external := wireSlotsOf(t, f, dst.Node.ID)
	if len(external) != 1 {
		t.Fatalf("external wire slots = %#v", external)
	}
	skippedAdd, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || skippedAdd.Applied || skippedAdd.Kind != undo.KindAddReference ||
		skippedAdd.NoticeCode != undo.NoticeReferenceChangedSkipped ||
		skippedAdd.TargetNodeID != dst.Node.ID || skippedAdd.OpensConfig ||
		skippedAdd.State.CanRedo || skippedAdd.State.RedoDepth != 0 {
		t.Fatalf("redo add existing edge = %#v, err=%v", skippedAdd, err)
	}
	afterSkip := wireSlotsOf(t, f, dst.Node.ID)
	if len(afterSkip) != 1 || afterSkip[0].ID != external[0].ID {
		t.Fatalf("wire slots after skipped add = %#v, want %#v", afterSkip, external)
	}
}

func TestRedoRemoveReferenceSkipsSlotIdentityMismatch(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	proj := f.createProject(t, "移除连线重做槽位身份")
	src, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	original := wireSlotsOf(t, f, dst.Node.ID)
	if len(original) != 1 || original[0].ID == "" {
		t.Fatalf("original wire slots = %#v", original)
	}
	if err := f.undo.RemoveNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	undone, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindRemoveReference ||
		undone.TargetNodeID != dst.Node.ID || undone.NoticeCode != "" ||
		undone.State.NextRedoKind != undo.KindRemoveReference {
		t.Fatalf("undo remove reference = %#v, err=%v", undone, err)
	}
	restored := wireSlotsOf(t, f, dst.Node.ID)
	if len(restored) != 1 || restored[0].ID != original[0].ID {
		t.Fatalf("restored wire slots = %#v, want %#v", restored, original)
	}

	if err := f.nodes.RemoveNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	rebuilt := wireSlotsOf(t, f, dst.Node.ID)
	if len(rebuilt) != 1 || rebuilt[0].ID == "" || rebuilt[0].ID == original[0].ID {
		t.Fatalf("rebuilt wire slots = %#v, want new slot id != %q", rebuilt, original[0].ID)
	}
	revisionBefore := configRevision(t, f, dst.Node.ID)
	skipped, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || skipped.Applied || skipped.Kind != undo.KindRemoveReference ||
		skipped.NoticeCode != undo.NoticeReferenceChangedSkipped ||
		skipped.TargetNodeID != dst.Node.ID || skipped.OpensConfig ||
		skipped.State.CanRedo || skipped.State.RedoDepth != 0 {
		t.Fatalf("redo remove reference with rebuilt slot = %#v, err=%v", skipped, err)
	}
	if revision := configRevision(t, f, dst.Node.ID); revision != revisionBefore {
		t.Fatalf("skipped remove redo bumped revision to %d, want %d", revision, revisionBefore)
	}
	kept := wireSlotsOf(t, f, dst.Node.ID)
	if len(kept) != 1 || kept[0].ID != rebuilt[0].ID {
		t.Fatalf("wire slots after skipped remove redo = %#v, want %#v", kept, rebuilt)
	}
	detail, err := f.nodes.GetNode(ctx, dst.Node.ID)
	if err != nil || len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != src.Node.ID {
		t.Fatalf("node references after skipped remove redo = %#v, err=%v", detail.NodeReferences, err)
	}
}

func TestRedoAddReferencesRoundTripKeepsOrderAndPartialRestore(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	provider := createTimelineProvider(t, f, "批量连线重做账号")
	proj := f.createProject(t, "批量连线重做")
	target, err := f.projects.CreateCanvasNode(ctx, proj.ID, "video", 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateNodeConfig(ctx, target.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-H3"),
		InputMode:  strPtr("first-last-frame"),
		Prompt:     promptTokensPtr("批量连线"),
	}); err != nil {
		t.Fatal(err)
	}
	first, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	third, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 200)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReferences(ctx, []string{first.Node.ID, second.Node.ID, third.Node.ID}, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	original := wireSlotsOf(t, f, target.Node.ID)
	wantSources := []string{first.Node.ID, second.Node.ID, third.Node.ID}
	wantRoles := []string{"first_frame", "last_frame", "reference"}
	if len(original) != 3 {
		t.Fatalf("original wire slots = %#v", original)
	}
	for index, slot := range original {
		if slot.SourceNodeID != wantSources[index] || slot.Role != wantRoles[index] || slot.ID == "" {
			t.Fatalf("original slot[%d] = %#v", index, slot)
		}
	}

	undone, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindAddReferences ||
		undone.TargetNodeID != target.Node.ID || undone.OpensConfig || undone.NoticeCode != "" ||
		!undone.State.CanRedo || undone.State.NextRedoKind != undo.KindAddReferences {
		t.Fatalf("undo add references = %#v, err=%v", undone, err)
	}
	if got := wireSlotsOf(t, f, target.Node.ID); len(got) != 0 {
		t.Fatalf("wire slots after undo = %#v", got)
	}

	redone, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindAddReferences ||
		redone.TargetNodeID != target.Node.ID || redone.OpensConfig || redone.NoticeCode != "" ||
		!redone.State.CanUndo || redone.State.NextKind != undo.KindAddReferences || redone.State.CanRedo {
		t.Fatalf("redo add references = %#v, err=%v", redone, err)
	}
	restored := wireSlotsOf(t, f, target.Node.ID)
	if len(restored) != 3 {
		t.Fatalf("restored wire slots = %#v", restored)
	}
	for index, slot := range restored {
		if slot.SourceNodeID != wantSources[index] || slot.Role != wantRoles[index] || slot.ID != original[index].ID {
			t.Fatalf("restored slot[%d] = %#v, want %#v", index, slot, original[index])
		}
	}

	// 再次撤销后外部补回中间边：重做只恢复缺失子集，再次撤销只移除本次新增
	undoneAgain, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undoneAgain.Applied || undoneAgain.Kind != undo.KindAddReferences {
		t.Fatalf("second undo add references = %#v, err=%v", undoneAgain, err)
	}
	if err := f.nodes.AddNodeReference(ctx, second.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	externalSecond := wireSlotsOf(t, f, target.Node.ID)
	if len(externalSecond) != 1 {
		t.Fatalf("external second wire slots = %#v", externalSecond)
	}
	partialRedo, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !partialRedo.Applied || partialRedo.Kind != undo.KindAddReferences ||
		partialRedo.TargetNodeID != target.Node.ID || partialRedo.OpensConfig || partialRedo.NoticeCode != "" {
		t.Fatalf("partial redo add references = %#v, err=%v", partialRedo, err)
	}
	partial := wireSlotsOf(t, f, target.Node.ID)
	if len(partial) != 3 {
		t.Fatalf("partial restored wire slots = %#v", partial)
	}
	if partial[0].SourceNodeID != first.Node.ID || partial[0].ID != original[0].ID ||
		partial[1].SourceNodeID != second.Node.ID || partial[1].ID != externalSecond[0].ID ||
		partial[2].SourceNodeID != third.Node.ID || partial[2].ID != original[2].ID {
		t.Fatalf("partial restored slots = %#v", partial)
	}
	partialUndo, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !partialUndo.Applied || partialUndo.Kind != undo.KindAddReferences ||
		partialUndo.TargetNodeID != target.Node.ID || partialUndo.OpensConfig {
		t.Fatalf("undo partial add references = %#v, err=%v", partialUndo, err)
	}
	afterPartialUndo := wireSlotsOf(t, f, target.Node.ID)
	if len(afterPartialUndo) != 1 || afterPartialUndo[0].SourceNodeID != second.Node.ID ||
		afterPartialUndo[0].ID != externalSecond[0].ID {
		t.Fatalf("wire slots after partial undo = %#v, want external second", afterPartialUndo)
	}

	// 外部补全其余两条边后，重做批量添加净增为空：返回 reference_changed_skipped
	if err := f.nodes.AddNodeReference(ctx, first.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, third.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	revisionBeforeSkip := configRevision(t, f, target.Node.ID)
	skipped, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || skipped.Applied || skipped.Kind != undo.KindAddReferences ||
		skipped.NoticeCode != undo.NoticeReferenceChangedSkipped ||
		skipped.TargetNodeID != target.Node.ID || skipped.OpensConfig ||
		skipped.State.CanRedo || skipped.State.RedoDepth != 0 {
		t.Fatalf("redo existing batch = %#v, err=%v", skipped, err)
	}
	if revision := configRevision(t, f, target.Node.ID); revision != revisionBeforeSkip {
		t.Fatalf("skipped batch redo bumped revision to %d", revision)
	}
}

func TestRedoAddReferencesDeduplicatesOccupiedSlotID(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	provider := createTimelineProvider(t, f, "槽位冲突重做账号")
	proj := f.createProject(t, "槽位冲突重做")
	target, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateNodeConfig(ctx, target.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("reference"),
		Prompt:     promptTokensPtr("冲突槽位"),
	}); err != nil {
		t.Fatal(err)
	}
	first, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReferences(ctx, []string{first.Node.ID, second.Node.ID}, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	original := wireSlotsOf(t, f, target.Node.ID)
	if len(original) != 2 || original[0].ID == "" || original[1].ID == "" {
		t.Fatalf("original wire slots = %#v", original)
	}
	if res, err := f.undo.Undo(ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindAddReferences {
		t.Fatalf("undo batch add = %#v, err=%v", res, err)
	}
	occupied := f.importPNG(t, proj.ID, "occupied-slot.png", 1)
	config, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.References = []node.ReferenceSlot{{
		ID: original[0].ID, Kind: "independent_asset", AssetID: occupied.ID, Role: "reference",
	}}
	if _, err := f.nodes.SaveNodeConfig(ctx, target.Node.ID, config); err != nil {
		t.Fatal(err)
	}

	redone, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindAddReferences ||
		redone.TargetNodeID != target.Node.ID || redone.OpensConfig || redone.NoticeCode != "" {
		t.Fatalf("redo batch with occupied slot = %#v, err=%v", redone, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	seenIDs := map[string]bool{}
	for _, slot := range restored.References {
		if slot.ID == "" || seenIDs[slot.ID] {
			t.Fatalf("duplicate or empty slot id in %#v", restored.References)
		}
		seenIDs[slot.ID] = true
	}
	wire := wireSlotsOf(t, f, target.Node.ID)
	if len(wire) != 2 || wire[0].SourceNodeID != first.Node.ID || wire[1].SourceNodeID != second.Node.ID {
		t.Fatalf("restored wire slots = %#v", wire)
	}
	freshFirstID := wire[0].ID
	if freshFirstID == original[0].ID || freshFirstID == "" {
		t.Fatalf("conflicted slot id = %q, want fresh id != %q", freshFirstID, original[0].ID)
	}
	if wire[1].ID != original[1].ID {
		t.Fatalf("unconflicted slot id = %q, want %q", wire[1].ID, original[1].ID)
	}
	independentCount := 0
	for _, slot := range restored.References {
		if slot.Kind == "independent_asset" && slot.ID == original[0].ID && slot.AssetID == occupied.ID {
			independentCount++
		}
	}
	if independentCount != 1 {
		t.Fatalf("occupied independent slot missing in %#v", restored.References)
	}

	// 再次撤销再重做：实际落盘的去重 SlotID 被写回反向快照并稳定恢复
	if res, err := f.undo.Undo(ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindAddReferences {
		t.Fatalf("undo dedup batch = %#v, err=%v", res, err)
	}
	if res, err := f.undo.Redo(ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindAddReferences {
		t.Fatalf("redo dedup batch again = %#v, err=%v", res, err)
	}
	again := wireSlotsOf(t, f, target.Node.ID)
	if len(again) != 2 || again[0].ID != freshFirstID || again[1].ID != original[1].ID {
		t.Fatalf("wire slots after second round trip = %#v", again)
	}
}

func TestRedoAddReferencesRollsBackWhenSourceDeleted(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	proj := f.createProject(t, "批量连线缺失来源")
	target, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	first, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReferences(ctx, []string{first.Node.ID, second.Node.ID}, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindAddReferences {
		t.Fatalf("undo batch = %#v, err=%v", res, err)
	}
	if err := f.projects.DeleteCanvasNodes(ctx, proj.ID, []string{second.Node.ID}); err != nil {
		t.Fatal(err)
	}
	revisionBefore := configRevision(t, f, target.Node.ID)
	skipped, err := f.undo.Redo(ctx, proj.ID)
	if err == nil || skipped.Applied {
		t.Fatalf("redo with deleted source = %#v, err=%v", skipped, err)
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "node_not_found" {
		t.Fatalf("redo error = %v, want node_not_found", err)
	}
	if revision := configRevision(t, f, target.Node.ID); revision != revisionBefore {
		t.Fatalf("failed batch redo bumped revision to %d", revision)
	}
	if got := wireSlotsOf(t, f, target.Node.ID); len(got) != 0 {
		t.Fatalf("failed batch redo wrote slots = %#v", got)
	}
	detail, err := f.nodes.GetNode(ctx, target.Node.ID)
	if err != nil || len(detail.NodeReferences) != 0 {
		t.Fatalf("failed batch redo wrote edges = %#v, err=%v", detail.NodeReferences, err)
	}
	state, err := f.undo.State(ctx, proj.ID)
	if err != nil || state.CanRedo || state.RedoDepth != 0 {
		t.Fatalf("state after failed batch redo = %#v, err=%v", state, err)
	}
}

func TestRedoReferenceWorksWhileTargetTaskLocked(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	provider := createTimelineProvider(t, f, "连线锁定账号")
	proj := f.createProject(t, "连线锁定重做")
	target, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	first, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(ctx, first.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	original := wireSlotsOf(t, f, target.Node.ID)
	if len(original) != 1 || original[0].ID == "" {
		t.Fatalf("original wire slots = %#v", original)
	}
	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('reference-lock-task',?,?,'image',?,'image-01','text','x','{}','running',?,?)`,
		Args: []any{proj.ID, target.Node.ID, provider.ID, now, now},
	}}); err != nil {
		t.Fatal(err)
	}

	undone, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindAddReference ||
		undone.TargetNodeID != target.Node.ID || undone.OpensConfig {
		t.Fatalf("locked undo single reference = %#v, err=%v", undone, err)
	}
	redone, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindAddReference ||
		redone.TargetNodeID != target.Node.ID || redone.OpensConfig {
		t.Fatalf("locked redo single reference = %#v, err=%v", redone, err)
	}
	restored := wireSlotsOf(t, f, target.Node.ID)
	if len(restored) != 1 || restored[0].ID != original[0].ID {
		t.Fatalf("locked restored wire slots = %#v, want %#v", restored, original)
	}

	second, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	third, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 200)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReferences(ctx, []string{second.Node.ID, third.Node.ID}, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	batchBefore := wireSlotsOf(t, f, target.Node.ID)
	if len(batchBefore) != 3 {
		t.Fatalf("wire slots before locked batch undo = %#v", batchBefore)
	}
	batchUndone, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !batchUndone.Applied || batchUndone.Kind != undo.KindAddReferences ||
		batchUndone.TargetNodeID != target.Node.ID || batchUndone.OpensConfig {
		t.Fatalf("locked undo batch references = %#v, err=%v", batchUndone, err)
	}
	batchRedone, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !batchRedone.Applied || batchRedone.Kind != undo.KindAddReferences ||
		batchRedone.TargetNodeID != target.Node.ID || batchRedone.OpensConfig {
		t.Fatalf("locked redo batch references = %#v, err=%v", batchRedone, err)
	}
	batchAfter := wireSlotsOf(t, f, target.Node.ID)
	if len(batchAfter) != 3 {
		t.Fatalf("wire slots after locked batch redo = %#v", batchAfter)
	}
	for index := range batchBefore {
		if batchAfter[index].ID != batchBefore[index].ID ||
			batchAfter[index].SourceNodeID != batchBefore[index].SourceNodeID {
			t.Fatalf("locked batch slot[%d] = %#v, want %#v", index, batchAfter[index], batchBefore[index])
		}
	}
}
