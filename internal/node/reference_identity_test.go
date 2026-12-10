package node_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/node"
)

func referenceSlotIDs(refs []node.ReferenceSlot) []string {
	ids := make([]string, len(refs))
	for index, slot := range refs {
		ids[index] = slot.ID
	}
	return ids
}

func requireDistinctSlotIDs(t *testing.T, refs []node.ReferenceSlot, want int) []string {
	t.Helper()
	if len(refs) != want {
		t.Fatalf("references = %#v, want %d slots", refs, want)
	}
	ids := referenceSlotIDs(refs)
	seen := map[string]bool{}
	for index, id := range ids {
		if id == "" {
			t.Fatalf("slot %d has empty id: %#v", index, refs)
		}
		if seen[id] {
			t.Fatalf("duplicate slot id %q in %#v", id, ids)
		}
		seen[id] = true
	}
	return ids
}

func planReferenceEdit(t *testing.T, f *draftPlanFixture, nodeID string, req node.PlanNodeDraftEditRequest) node.NodeDraft {
	t.Helper()
	planned, err := f.nodes.PlanNodeDraftEdit(f.ctx, nodeID, req)
	if err != nil {
		t.Fatal(err)
	}
	return planned
}

func savePlannedReferences(t *testing.T, f *draftPlanFixture, nodeID string, planned node.NodeDraft) node.NodeDraft {
	t.Helper()
	current, err := f.nodes.GetNodeDraft(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	revision := current.Revision
	saved, err := f.nodes.UpdateNodeConfig(f.ctx, nodeID, node.NodeConfigPatch{
		ExpectedRevision: &revision,
		References:       &planned.References,
	})
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func TestReferenceSlotIDsStayStableAcrossAddReorderRoleAndModeEdits(t *testing.T) {
	t.Parallel()
	f := newDraftPlanFixture(t)
	target := f.createNode(t, "video")
	draft, err := f.nodes.GetNodeDraft(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	draft.InputMode, draft.Prompt = "omni-reference", promptTokens("身份稳定性")
	if _, err := f.nodes.SaveNodeDraft(f.ctx, target.ID, draft); err != nil {
		t.Fatal(err)
	}
	shared := f.importImage(t, "shared.png")
	other := f.importImage(t, "other.png")

	// 同一素材以独立素材形式加入两次，再加一条不同素材
	for _, assetID := range []string{shared.ID, shared.ID, other.ID} {
		current, err := f.nodes.GetNodeDraft(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		planned := planReferenceEdit(t, f, target.ID, node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditAddIndependentAsset,
			Draft:     current,
			AssetID:   assetID,
			Kind:      "image",
		})
		savePlannedReferences(t, f, target.ID, planned)
	}
	saved, err := f.nodes.GetNodeDraft(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	initialIDs := requireDistinctSlotIDs(t, saved.References, 3)
	if saved.References[0].AssetID != shared.ID || saved.References[1].AssetID != shared.ID || saved.References[2].AssetID != other.ID {
		t.Fatalf("added references = %#v", saved.References)
	}

	// 重排：把第三条移到最前，身份随槽位移动而不是跟随位置
	reordered := planReferenceEdit(t, f, target.ID, node.PlanNodeDraftEditRequest{
		Operation:     node.DraftEditReorderReferences,
		Draft:         saved,
		FromSlotIndex: intPointer(2),
		ToSlotIndex:   intPointer(0),
	})
	saved = savePlannedReferences(t, f, target.ID, reordered)
	if got := referenceSlotIDs(saved.References); len(got) != 3 ||
		got[0] != initialIDs[2] || got[1] != initialIDs[0] || got[2] != initialIDs[1] {
		t.Fatalf("ids after reorder = %#v, want %#v", got, []string{initialIDs[2], initialIDs[0], initialIDs[1]})
	}

	// 角色变更不改变身份
	roleEdited := planReferenceEdit(t, f, target.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditSetReferenceRole,
		Draft:     saved,
		SlotIndex: intPointer(1),
		Role:      "reference",
	})
	saved = savePlannedReferences(t, f, target.ID, roleEdited)
	if got := referenceSlotIDs(saved.References); len(got) != 3 ||
		got[0] != initialIDs[2] || got[1] != initialIDs[0] || got[2] != initialIDs[1] {
		t.Fatalf("ids after role edit = %#v", got)
	}

	// 输入模式切换同样保留身份
	modeSwitched := planReferenceEdit(t, f, target.ID, node.PlanNodeDraftEditRequest{
		Operation:    node.DraftEditSwitchInputMode,
		Draft:        saved,
		TargetModeID: "first-frame",
	})
	saved = savePlannedReferences(t, f, target.ID, modeSwitched)
	if got := referenceSlotIDs(saved.References); len(got) != 3 ||
		got[0] != initialIDs[2] || got[1] != initialIDs[0] || got[2] != initialIDs[1] {
		t.Fatalf("ids after mode switch = %#v", got)
	}
}

func TestReferencePatchWithoutIDsAllocatesDistinctPersistentIDs(t *testing.T) {
	t.Parallel()
	f := newDraftPlanFixture(t)
	target := f.createNode(t, "video")
	draft, err := f.nodes.GetNodeDraft(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	draft.InputMode, draft.Prompt = "omni-reference", promptTokens("同一素材两次")
	draft, err = f.nodes.SaveNodeDraft(f.ctx, target.ID, draft)
	if err != nil {
		t.Fatal(err)
	}
	img := f.importImage(t, "duplicate.png")
	refs := []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: img.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: img.ID, Role: "reference"},
	}
	revision := draft.Revision
	saved, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		ExpectedRevision: &revision,
		References:       &refs,
	})
	if err != nil {
		t.Fatal(err)
	}
	ids := requireDistinctSlotIDs(t, saved.References, 2)

	// 后续仅调整提示词也必须保留既有身份
	prompt := promptTokensPtr("只改提示词")
	reloaded, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{Prompt: prompt})
	if err != nil {
		t.Fatal(err)
	}
	if got := referenceSlotIDs(reloaded.References); len(got) != 2 || got[0] != ids[0] || got[1] != ids[1] {
		t.Fatalf("ids after prompt-only patch = %#v, want %#v", got, ids)
	}
}

func TestTypeChangePersistsLiveWireSlotIDs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f := newDraftPlanFixture(t)
	target := f.createNode(t, "video")
	source := f.createNode(t, "image")
	if err := f.nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	before, err := f.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	originalIDs := requireDistinctSlotIDs(t, before.References, 1)

	if _, err := f.nodes.ChangeNodeType(ctx, target.ID, "audio"); err != nil {
		t.Fatal(err)
	}
	first, err := f.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	firstIDs := requireDistinctSlotIDs(t, first.References, 1)
	if firstIDs[0] == originalIDs[0] {
		t.Fatalf("type change should allocate a fresh wire slot id, got %q", firstIDs[0])
	}
	if second.References[0].ID != firstIDs[0] {
		t.Fatalf("wire slot id drifted across reads: %q -> %q", firstIDs[0], second.References[0].ID)
	}
}

func TestRemoveAndRestoreReferenceKeepsSlotIdentity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f := newDraftPlanFixture(t)
	target := f.createNode(t, "video")
	source := f.createNode(t, "image")
	if err := f.nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	added, err := f.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	addedIDs := requireDistinctSlotIDs(t, added.References, 1)
	originalID := addedIDs[0]

	_, removed, ok, err := f.nodes.RemoveNodeReferenceCaptured(ctx, source.ID, target.ID)
	if err != nil || !ok {
		t.Fatalf("remove reference = %#v, %v, %v", removed, ok, err)
	}
	if removed.SlotID != originalID {
		t.Fatalf("removed snapshot slot id = %q, want %q", removed.SlotID, originalID)
	}
	if err := f.nodes.RestoreNodeReference(ctx, removed); err != nil {
		t.Fatal(err)
	}
	restored, err := f.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got := referenceSlotIDs(restored.References); len(got) != 1 || got[0] != originalID {
		t.Fatalf("restored slot id = %#v, want %q", got, originalID)
	}

	// 普通重新连线分配新身份，旧失效引用不得被误复活
	if err := f.nodes.RemoveNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	rewired, err := f.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	rewiredIDs := requireDistinctSlotIDs(t, rewired.References, 1)
	if rewiredIDs[0] == originalID {
		t.Fatalf("normal re-attach reused removed slot id %q", originalID)
	}
}

func TestDuplicateReferenceSlotIDRejectedOnConfigWrite(t *testing.T) {
	t.Parallel()
	f := newDraftPlanFixture(t)
	target := f.createNode(t, "video")
	img1 := f.importImage(t, "dup-id-1.png")
	img2 := f.importImage(t, "dup-id-2.png")

	draft, err := f.nodes.GetNodeDraft(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	dupRefs := []node.ReferenceSlot{
		{ID: "dup-slot-id", Kind: "independent_asset", AssetID: img1.ID, Role: "reference"},
		{ID: "dup-slot-id", Kind: "independent_asset", AssetID: img2.ID, Role: "reference"},
	}

	// SaveNodeDraft 必须拒绝重复非空 ReferenceSlot.ID
	draft.References = dupRefs
	if _, err := f.nodes.SaveNodeDraft(f.ctx, target.ID, draft); err == nil {
		t.Fatalf("SaveNodeDraft accepted duplicate ReferenceSlot.ID")
	}

	// UpdateNodeConfig 必须拒绝重复非空 ReferenceSlot.ID
	rev := draft.Revision
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		ExpectedRevision: &rev,
		References:       &dupRefs,
	}); err == nil {
		t.Fatalf("UpdateNodeConfig accepted duplicate ReferenceSlot.ID")
	}
}

func TestRestoreReferenceAndNodeDeduplicateCollidingSlotIDs(t *testing.T) {
	t.Parallel()
	f := newDraftPlanFixture(t)
	target := f.createNode(t, "video")
	src1 := f.createNode(t, "image")
	src2 := f.createNode(t, "image")
	indep := f.importImage(t, "occupied.png")

	draft, err := f.nodes.GetNodeDraft(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	draft.References = []node.ReferenceSlot{
		{ID: "shared-slot-id", Kind: "independent_asset", AssetID: indep.ID, Role: "reference"},
	}
	if _, err := f.nodes.SaveNodeDraft(f.ctx, target.ID, draft); err != nil {
		t.Fatal(err)
	}

	// 1. RestoreNodeReference 遇到已被占用的 SlotID 时必须重新分配唯一 ID，不能写入重复 ID
	if err := f.nodes.RestoreNodeReference(f.ctx, node.DeletedReferenceSnapshot{
		SourceNodeID: src1.ID,
		TargetNodeID: target.ID,
		Role:         "reference",
		SlotIndex:    0,
		SlotID:       "shared-slot-id",
	}); err != nil {
		t.Fatal(err)
	}
	afterRefRestore, err := f.nodes.GetNodeDraft(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	requireDistinctSlotIDs(t, afterRefRestore.References, 2)

	// 2. RestoreNodesStatements 恢复软删节点连线时，若快照 SlotID 已被目标占用，同样必须去重分配新 ID
	deleted, err := f.nodes.DeleteSelectionStatements(f.ctx, []string{src2.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, deleted.Statements); err != nil {
		t.Fatal(err)
	}
	restoreStmts, _, err := f.nodes.RestoreNodesStatements(
		f.ctx,
		target.ProjectID,
		deleted.DeletedNodes,
		[]node.DeletedReferenceSnapshot{{
			SourceNodeID: src2.ID,
			TargetNodeID: target.ID,
			Role:         "reference",
			SlotIndex:    1,
			SlotID:       "shared-slot-id",
		}},
	)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, restoreStmts); err != nil {
		t.Fatal(err)
	}
	afterNodeRestore, err := f.nodes.GetNodeDraft(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	requireDistinctSlotIDs(t, afterNodeRestore.References, 3)
}
