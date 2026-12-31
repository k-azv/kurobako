package node_test

import (
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
)

func wireSlotsOf(refs []node.ReferenceSlot) []node.ReferenceSlot {
	slots := make([]node.ReferenceSlot, 0, len(refs))
	for _, slot := range refs {
		if slot.Kind == "node_reference" {
			slots = append(slots, slot)
		}
	}
	return slots
}

func TestRemoveAndRestoreNodeReferencesCapturedKeepsIdentityOrderAndRoles(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	target := f.createNode(t, "video")
	config, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.InputMode = "first-last-frame"
	if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	first := f.createNode(t, "image")
	second := f.createNode(t, "image")
	third := f.createNode(t, "image")

	_, added, err := f.nodes.AddNodeReferencesCaptured(ctx, []string{first.ID, second.ID, third.ID}, target.ID)
	if err != nil || !slices.Equal(added, []string{first.ID, second.ID, third.ID}) {
		t.Fatalf("added = %v, err=%v", added, err)
	}
	before, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	beforeSlots := wireSlotsOf(before.References)
	if len(beforeSlots) != 3 {
		t.Fatalf("before wire slots = %#v", before.References)
	}
	wantRoles := []string{"first_frame", "last_frame", "reference"}
	for index, slot := range beforeSlots {
		if slot.SourceNodeID != []string{first.ID, second.ID, third.ID}[index] || slot.Role != wantRoles[index] {
			t.Fatalf("before slot[%d] = %#v", index, slot)
		}
	}
	originalIDs := requireDistinctSlotIDs(t, beforeSlots, 3)

	_, removed, err := f.nodes.RemoveNodeReferencesCaptured(
		ctx, []string{first.ID, second.ID, first.ID, third.ID}, target.ID,
	)
	if err != nil || len(removed) != 3 {
		t.Fatalf("removed = %#v, err=%v", removed, err)
	}
	for index, snapshot := range removed {
		want := beforeSlots[index]
		if snapshot.SourceNodeID != want.SourceNodeID || snapshot.TargetNodeID != target.ID ||
			snapshot.Role != want.Role || snapshot.SlotIndex != index || snapshot.SlotID != want.ID {
			t.Fatalf("removed[%d] = %#v, want slot %#v at index %d", index, snapshot, want, index)
		}
	}
	if revision := requireConfigRevision(t, ctx, f.nodes, target.ID); revision != before.Revision+1 {
		t.Fatalf("revision after removal = %d, want %d", revision, before.Revision+1)
	}
	afterRemoval, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil || len(wireSlotsOf(afterRemoval.References)) != 0 {
		t.Fatalf("after removal refs = %#v, err=%v", afterRemoval.References, err)
	}

	projectID, restoredIDs, err := f.nodes.RestoreNodeReferences(ctx, removed)
	if err != nil || projectID != target.ProjectID || !slices.Equal(restoredIDs, []string{first.ID, second.ID, third.ID}) {
		t.Fatalf("restore project=%q added=%v err=%v", projectID, restoredIDs, err)
	}
	if revision := requireConfigRevision(t, ctx, f.nodes, target.ID); revision != before.Revision+2 {
		t.Fatalf("revision after restore = %d, want %d", revision, before.Revision+2)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	restoredSlots := wireSlotsOf(restored.References)
	if got := referenceSlotIDs(restoredSlots); len(got) != 3 ||
		got[0] != originalIDs[0] || got[1] != originalIDs[1] || got[2] != originalIDs[2] {
		t.Fatalf("restored slot ids = %#v, want %#v", got, originalIDs)
	}
	for index, slot := range restoredSlots {
		if slot.SourceNodeID != []string{first.ID, second.ID, third.ID}[index] || slot.Role != wantRoles[index] {
			t.Fatalf("restored slot[%d] = %#v", index, slot)
		}
	}
	requireNodeReferenceOrder(t, ctx, f.nodes, target.ID, []string{first.ID, second.ID, third.ID})

	revisionBeforeNoOp := requireConfigRevision(t, ctx, f.nodes, target.ID)
	_, addedAgain, err := f.nodes.RestoreNodeReferences(ctx, removed)
	if err != nil || len(addedAgain) != 0 {
		t.Fatalf("repeat restore added=%v err=%v", addedAgain, err)
	}
	if revision := requireConfigRevision(t, ctx, f.nodes, target.ID); revision != revisionBeforeNoOp {
		t.Fatalf("repeat restore bumped revision to %d", revision)
	}

	disconnected := f.createNode(t, "image")
	_, removedEmpty, err := f.nodes.RemoveNodeReferencesCaptured(ctx, []string{disconnected.ID}, target.ID)
	if err != nil || len(removedEmpty) != 0 {
		t.Fatalf("empty removal = %#v, err=%v", removedEmpty, err)
	}
	if revision := requireConfigRevision(t, ctx, f.nodes, target.ID); revision != revisionBeforeNoOp {
		t.Fatalf("empty removal bumped revision to %d", revision)
	}
}

func TestRestoreNodeReferencesDeduplicatesOccupiedSlotID(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	target := f.createNode(t, "image")
	first := f.createNode(t, "image")
	second := f.createNode(t, "image")
	if _, _, err := f.nodes.AddNodeReferencesCaptured(ctx, []string{first.ID, second.ID}, target.ID); err != nil {
		t.Fatal(err)
	}
	before, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	originalIDs := requireDistinctSlotIDs(t, wireSlotsOf(before.References), 2)
	_, removed, err := f.nodes.RemoveNodeReferencesCaptured(ctx, []string{first.ID, second.ID}, target.ID)
	if err != nil || len(removed) != 2 {
		t.Fatalf("removed = %#v, err=%v", removed, err)
	}
	occupied := f.importImage(t, "occupied-slot.png")
	config, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.References = []node.ReferenceSlot{{
		ID: originalIDs[0], Kind: "independent_asset", AssetID: occupied.ID, Role: "reference",
	}}
	if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	revisionBefore := requireConfigRevision(t, ctx, f.nodes, target.ID)

	_, added, err := f.nodes.RestoreNodeReferences(ctx, removed)
	if err != nil || !slices.Equal(added, []string{first.ID, second.ID}) {
		t.Fatalf("added = %v, err=%v", added, err)
	}
	if revision := requireConfigRevision(t, ctx, f.nodes, target.ID); revision != revisionBefore+1 {
		t.Fatalf("restore revision = %d, want %d", revision, revisionBefore+1)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	requireDistinctSlotIDs(t, restored.References, 3)
	var independentSlot node.ReferenceSlot
	wireSlots := wireSlotsOf(restored.References)
	if len(wireSlots) != 2 || wireSlots[0].SourceNodeID != first.ID || wireSlots[1].SourceNodeID != second.ID {
		t.Fatalf("wire slots = %#v", wireSlots)
	}
	if wireSlots[0].ID == originalIDs[0] || wireSlots[0].ID == "" {
		t.Fatalf("conflicted slot id = %q, want fresh id != %q", wireSlots[0].ID, originalIDs[0])
	}
	if wireSlots[1].ID != originalIDs[1] {
		t.Fatalf("unconflicted slot id = %q, want %q", wireSlots[1].ID, originalIDs[1])
	}
	for _, slot := range restored.References {
		if slot.Kind == "independent_asset" {
			independentSlot = slot
		}
	}
	if independentSlot.ID != originalIDs[0] || independentSlot.AssetID != occupied.ID {
		t.Fatalf("occupied slot = %#v", independentSlot)
	}
	requireNodeReferenceOrder(t, ctx, f.nodes, target.ID, []string{first.ID, second.ID})
}

func TestRestoreNodeReferencesRollsBackInvalidBatch(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	target := f.createNode(t, "image")
	valid := f.createNode(t, "image")
	otherProject, err := f.nodes.CreateNodeForTest(ctx, "other-project", "image")
	if err != nil {
		t.Fatal(err)
	}
	revisionBefore := requireConfigRevision(t, ctx, f.nodes, target.ID)
	notifications, unsubscribe := countNodeUpdated(f.changes, target.ID)
	defer unsubscribe()

	batches := [][]node.DeletedReferenceSnapshot{
		{
			{SourceNodeID: valid.ID, TargetNodeID: target.ID, Role: "reference", SlotIndex: 0},
			{SourceNodeID: "missing-source", TargetNodeID: target.ID, Role: "reference", SlotIndex: 1},
		},
		{
			{SourceNodeID: valid.ID, TargetNodeID: target.ID, Role: "reference", SlotIndex: 0},
			{SourceNodeID: otherProject.ID, TargetNodeID: target.ID, Role: "reference", SlotIndex: 1},
		},
		{
			{SourceNodeID: valid.ID, TargetNodeID: target.ID, Role: "reference", SlotIndex: 0},
			{SourceNodeID: target.ID, TargetNodeID: target.ID, Role: "reference", SlotIndex: 1},
		},
	}
	for _, batch := range batches {
		if _, added, err := f.nodes.RestoreNodeReferences(ctx, batch); err == nil || len(added) != 0 {
			t.Fatalf("invalid batch %#v accepted: added=%v err=%v", batch, added, err)
		}
		if revision := requireConfigRevision(t, ctx, f.nodes, target.ID); revision != revisionBefore {
			t.Fatalf("failed batch bumped revision to %d", revision)
		}
		config, err := f.nodes.GetNodeConfig(ctx, target.ID)
		if err != nil || len(config.References) != 0 {
			t.Fatalf("failed batch changed config: %#v err=%v", config.References, err)
		}
		requireNodeReferenceOrder(t, ctx, f.nodes, target.ID, []string{})
	}
	if got := notifications(); got != 0 {
		t.Fatalf("failed batches published %d notifications", got)
	}
}

func TestRestoreNodeReferenceSkipsExistingEdgeAndAllowsTaskLockedTarget(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	target := f.createNode(t, "image")
	source := f.createNode(t, "image")
	if err := f.nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	added, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	original := wireSlotsOf(added.References)[0]
	revisionBeforeSkip := added.Revision
	notifications, unsubscribe := countNodeUpdated(f.changes, target.ID)
	defer unsubscribe()
	if _, applied, err := f.nodes.RestoreNodeReferenceCaptured(ctx, node.DeletedReferenceSnapshot{
		SourceNodeID: source.ID, TargetNodeID: target.ID, Role: original.Role, SlotIndex: 0, SlotID: original.ID,
	}); err != nil || applied {
		t.Fatalf("restore existing edge applied=%v err=%v", applied, err)
	}
	if revision := requireConfigRevision(t, ctx, f.nodes, target.ID); revision != revisionBeforeSkip {
		t.Fatalf("skipped restore bumped revision to %d", revision)
	}
	if got := notifications(); got != 0 {
		t.Fatalf("skipped restore published %d notifications", got)
	}

	_, removed, removedOK, err := f.nodes.RemoveNodeReferenceCaptured(ctx, source.ID, target.ID)
	if err != nil || !removedOK || removed.SlotID != original.ID {
		t.Fatalf("removed = %#v ok=%v err=%v", removed, removedOK, err)
	}
	if _, err := f.store.Transaction(ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('restore-lock-task',?,?,'image','running','provider','model','text-to-image',1,1)`,
		Args: []any{target.ProjectID, target.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	revisionBeforeRestore := requireConfigRevision(t, ctx, f.nodes, target.ID)
	restored, applied, err := f.nodes.RestoreNodeReferenceCaptured(ctx, removed)
	if err != nil || !applied || restored.SlotID != original.ID || restored.Role != removed.Role ||
		restored.SlotIndex != removed.SlotIndex {
		t.Fatalf("locked restore = %#v applied=%v err=%v", restored, applied, err)
	}
	if revision := requireConfigRevision(t, ctx, f.nodes, target.ID); revision != revisionBeforeRestore+1 {
		t.Fatalf("restore revision = %d, want %d", revision, revisionBeforeRestore+1)
	}
	requireNodeReferenceOrder(t, ctx, f.nodes, target.ID, []string{source.ID})

	_, removedAgain, removedAgainOK, err := f.nodes.RemoveNodeReferenceCaptured(ctx, source.ID, target.ID)
	if err != nil || !removedAgainOK || removedAgain.SlotID != original.ID {
		t.Fatalf("locked removal = %#v ok=%v err=%v", removedAgain, removedAgainOK, err)
	}
	_, addedIDs, err := f.nodes.RestoreNodeReferences(ctx, []node.DeletedReferenceSnapshot{removedAgain})
	if err != nil || !slices.Equal(addedIDs, []string{source.ID}) {
		t.Fatalf("locked batch restore added=%v err=%v", addedIDs, err)
	}
	requireNodeReferenceOrder(t, ctx, f.nodes, target.ID, []string{source.ID})
}
