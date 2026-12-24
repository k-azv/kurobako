package undo_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/undo"
)

func independentImageSlots(assetID string, count int) []node.ReferenceSlot {
	slots := make([]node.ReferenceSlot, count)
	for index := range slots {
		slots[index] = node.ReferenceSlot{Kind: "independent_asset", AssetID: assetID, Role: "reference"}
	}
	return slots
}

func TestUndoRemoveReferenceRestoresOriginalSlotIdentity(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := context.Background()
	proj := f.createProject(t, "移除连线身份")
	src, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	before, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(before.References) != 1 || before.References[0].ID == "" {
		t.Fatalf("added reference slot = %#v", before.References)
	}
	originalID := before.References[0].ID

	if err := f.undo.RemoveNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	res, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindRemoveReference {
		t.Fatalf("undo remove reference = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(restored.References) != 1 || restored.References[0].ID != originalID {
		t.Fatalf("restored slot id = %#v, want %q", restored.References, originalID)
	}

	// 重新连线属于新身份，不与失效槽位混淆
	if err := f.undo.RemoveNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	rewired, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rewired.References) != 1 || rewired.References[0].ID == "" || rewired.References[0].ID == originalID {
		t.Fatalf("rewired slot = %#v, want fresh id != %q", rewired.References, originalID)
	}
}

func TestUndoAddPickerNodeReference(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := context.Background()
	if _, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(),
	}); err != nil {
		t.Fatal(err)
	}
	proj := f.createProject(t, "拾取器原子连线撤销")
	src, err := f.undo.CreateCanvasNodeWithText(ctx, proj.ID, "文本参考正文", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	added, err := f.undo.AddPickerNodeReference(ctx, src.Node.ID, dst.Node.ID)
	if err != nil {
		t.Fatalf("AddPickerNodeReference failed: %v", err)
	}
	if added.SlotID == "" || len(added.Config.References) != 1 || added.Config.References[0].ID != added.SlotID {
		t.Fatalf("AddPickerNodeReference result = %#v", added)
	}
	afterAdd, err := f.nodes.GetNode(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterAdd.NodeReferences) != 1 || afterAdd.NodeReferences[0].SourceNodeID != src.Node.ID {
		t.Fatalf("afterAdd node_references = %#v", afterAdd.NodeReferences)
	}
	res, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindAddReference {
		t.Fatalf("undo AddPickerNodeReference = %#v, err=%v", res, err)
	}
	afterUndo, err := f.nodes.GetNode(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterUndo.NodeReferences) != 0 {
		t.Fatalf("afterUndo node_references = %#v, want empty", afterUndo.NodeReferences)
	}
	afterUndoConfig, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterUndoConfig.References) != 0 {
		t.Fatalf("afterUndo config references = %#v, want empty", afterUndoConfig.References)
	}
}

func TestUndoDeleteSourceRestoresSlotIdentityOnExistingTarget(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := context.Background()
	proj := f.createProject(t, "删除源节点身份")
	src, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	before, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(before.References) != 1 || before.References[0].ID == "" {
		t.Fatalf("added reference slot = %#v", before.References)
	}
	originalID := before.References[0].ID

	if _, err := f.undo.DeleteCanvasSelection(ctx, proj.ID, []string{src.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindDeleteSelection {
		t.Fatalf("undo delete source = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(restored.References) != 1 || restored.References[0].ID != originalID {
		t.Fatalf("restored slot id = %#v, want %q", restored.References, originalID)
	}
}

func TestUndoDeleteTargetRestoresSnapshotSlotIdentity(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := context.Background()
	proj := f.createProject(t, "删除目标节点身份")
	src, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	before, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(before.References) != 1 || before.References[0].ID == "" {
		t.Fatalf("added reference slot = %#v", before.References)
	}
	originalID := before.References[0].ID

	if _, err := f.undo.DeleteCanvasSelection(ctx, proj.ID, []string{dst.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindDeleteSelection {
		t.Fatalf("undo delete target = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(restored.References) != 1 || restored.References[0].ID != originalID {
		t.Fatalf("restored slot id = %#v, want %q", restored.References, originalID)
	}
}

func TestUndoChangeNodeTypeRestoresOriginalWireSlotIdentity(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := context.Background()
	proj := f.createProject(t, "类型切换身份")
	src, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.undo.CreateCanvasNode(ctx, proj.ID, "video", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	before, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	originalID := before.References[0].ID
	if originalID == "" {
		t.Fatalf("wire slot = %#v", before.References)
	}

	if _, err := f.undo.ChangeNodeType(ctx, dst.Node.ID, "audio"); err != nil {
		t.Fatal(err)
	}
	changed, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(changed.References) != 1 || changed.References[0].ID == "" || changed.References[0].ID == originalID {
		t.Fatalf("changed wire slot = %#v, want fresh id != %q", changed.References, originalID)
	}

	if res, err := f.undo.Undo(ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindChangeNodeType {
		t.Fatalf("undo type change = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(restored.References) != 1 || restored.References[0].ID != originalID {
		t.Fatalf("restored wire slot = %#v, want id %q", restored.References, originalID)
	}
}

func TestUndoSwappedIdenticalIndependentSlotsBySlotIdentity(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := context.Background()
	proj := f.createProject(t, "同素材槽位交换")
	provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	canvasNode, err := f.undo.CreateCanvasNode(ctx, proj.ID, "video", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	initial, err := f.undo.UpdateNodeConfig(ctx, canvasNode.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-H3"),
		InputMode:  strPtr("omni-reference"),
		Prompt:     promptTokensPtr("同素材双槽"),
	})
	if err != nil {
		t.Fatal(err)
	}
	img := f.importPNG(t, proj.ID, "same.png", 1)
	refs := independentImageSlots(img.ID, 2)
	revision := initial.Revision
	added, err := f.undo.UpdateNodeConfig(ctx, canvasNode.Node.ID, node.NodeConfigPatch{
		ExpectedRevision: &revision,
		References:       &refs,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(added.References) != 2 || added.References[0].ID == "" ||
		added.References[0].ID == added.References[1].ID {
		t.Fatalf("identical slots need distinct ids: %#v", added.References)
	}
	originalIDs := []string{added.References[0].ID, added.References[1].ID}

	// 交换两个同素材、同角色槽位：身份不同才构成可撤销的实际变更
	swapped := []node.ReferenceSlot{added.References[1], added.References[0]}
	revision = added.Revision
	afterSwap, err := f.undo.UpdateNodeConfig(ctx, canvasNode.Node.ID, node.NodeConfigPatch{
		ExpectedRevision: &revision,
		References:       &swapped,
	})
	if err != nil {
		t.Fatal(err)
	}
	if afterSwap.References[0].ID != originalIDs[1] || afterSwap.References[1].ID != originalIDs[0] {
		t.Fatalf("swap ids = %#v, want %#v", afterSwap.References, originalIDs)
	}

	res, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindEditConfig {
		t.Fatalf("undo swap = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, canvasNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	got := []string{restored.References[0].ID, restored.References[1].ID}
	if len(restored.References) != 2 || got[0] != originalIDs[0] || got[1] != originalIDs[1] {
		t.Fatalf("restored slot ids = %#v, want %#v", got, originalIDs)
	}
}
