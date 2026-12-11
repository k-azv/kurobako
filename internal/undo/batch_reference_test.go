package undo_test

import (
	"testing"

	"github.com/k-azv/kurobako/internal/undo"
)

func TestUndoBatchReferencesRemovesOnlyAddedEdges(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "批量连线")

	target, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 100, 200)
	if err != nil {
		t.Fatal(err)
	}
	existing, _ := f.undo.CreateCanvasNode(f.ctx, proj.ID, "text", 10, 20)
	first, _ := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 200)
	second, _ := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 400)
	if err := f.undo.AddNodeReference(f.ctx, existing.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.ClearProject(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}

	if err := f.undo.AddNodeReferences(f.ctx, []string{existing.Node.ID, first.Node.ID, second.Node.ID, first.Node.ID}, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || !state.CanUndo || state.Depth != 1 || state.NextKind != undo.KindAddReferences {
		t.Fatalf("state after batch add = %#v, err=%v", state, err)
	}
	detail, err := f.nodes.GetNode(f.ctx, target.Node.ID)
	if err != nil || len(detail.NodeReferences) != 3 {
		t.Fatalf("refs after batch add = %#v, err=%v", detail.NodeReferences, err)
	}

	result, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !result.Applied || result.Kind != undo.KindAddReferences {
		t.Fatalf("undo batch add = %#v, err=%v", result, err)
	}
	detail, err = f.nodes.GetNode(f.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != existing.Node.ID {
		t.Fatalf("refs after undo = %#v, want only the existing edge", detail.NodeReferences)
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	wireSlots := 0
	for _, slot := range config.References {
		if slot.Kind == "node_reference" {
			wireSlots++
			if slot.SourceNodeID != existing.Node.ID {
				t.Fatalf("slot %#v survived undo", slot)
			}
		}
	}
	if wireSlots != 1 {
		t.Fatalf("wire slots after undo = %#v", config.References)
	}
}

func TestUndoBatchReferencesNoOpDoesNotPushCommand(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "批量连线空操作")

	target, _ := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 100, 200)
	source, _ := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 20)
	if err := f.undo.AddNodeReference(f.ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.ClearProject(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}

	if err := f.undo.AddNodeReferences(f.ctx, []string{source.Node.ID}, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || state.CanUndo || state.Depth != 0 {
		t.Fatalf("no-op batch pushed a command: %#v, err=%v", state, err)
	}
}
