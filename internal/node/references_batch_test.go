package node_test

import (
	"context"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func countNodeUpdated(changes *platform.Changes, targetID string) (func() int, func()) {
	count := 0
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.NodeResource && change.ID == targetID && change.Kind == "updated" {
			count++
		}
	})
	return func() int { return count }, unsubscribe
}

func requireConfigRevision(t *testing.T, ctx context.Context, nodes *node.Service, nodeID string) int {
	t.Helper()
	config, err := nodes.GetNodeConfig(ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	return config.Revision
}

func requireConfigWireSlots(t *testing.T, ctx context.Context, nodes *node.Service, nodeID string) []node.ReferenceSlot {
	t.Helper()
	config, err := nodes.GetNodeConfig(ctx, nodeID)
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

func requireWireSourceOrder(t *testing.T, ctx context.Context, nodes *node.Service, nodeID string, want []string) {
	t.Helper()
	slots := requireConfigWireSlots(t, ctx, nodes, nodeID)
	if len(slots) != len(want) {
		t.Fatalf("wire slots = %#v, want %v", slots, want)
	}
	for index, sourceID := range want {
		if slots[index].SourceNodeID != sourceID {
			t.Fatalf("wire slots = %#v, want %v", slots, want)
		}
	}
}

func requireNodeReferenceOrder(t *testing.T, ctx context.Context, nodes *node.Service, nodeID string, want []string) {
	t.Helper()
	detail, err := nodes.GetNode(ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	got := make([]string, 0, len(detail.NodeReferences))
	for _, reference := range detail.NodeReferences {
		got = append(got, reference.SourceNodeID)
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("node references = %v, want %v", got, want)
	}
}

func TestAddNodeReferencesBatchAssignsRolesInCallerOrder(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, changes, nodes, _ := newTestNodeStore(t)

	target, err := nodes.CreateNodeForTest(ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	config, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.InputMode = "first-last-frame"
	if _, err := nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	first, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	second, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	third, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	if err := nodes.AddNodeReference(ctx, second.ID, target.ID); err != nil {
		t.Fatal(err)
	}

	revisionBefore := requireConfigRevision(t, ctx, nodes, target.ID)
	notifications, unsubscribe := countNodeUpdated(changes, target.ID)
	defer unsubscribe()

	_, added, err := nodes.AddNodeReferencesCaptured(ctx, []string{third.ID, first.ID, second.ID, first.ID}, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(added) != 2 || added[0] != third.ID || added[1] != first.ID {
		t.Fatalf("added = %v, want %v", added, []string{third.ID, first.ID})
	}
	if revision := requireConfigRevision(t, ctx, nodes, target.ID); revision != revisionBefore+1 {
		t.Fatalf("config revision = %d, want %d", revision, revisionBefore+1)
	}
	if got := notifications(); got != 1 {
		t.Fatalf("node updated notifications = %d, want 1", got)
	}

	requireNodeReferenceOrder(t, ctx, nodes, target.ID, []string{second.ID, third.ID, first.ID})
	slots := requireConfigWireSlots(t, ctx, nodes, target.ID)
	roles := make([]string, len(slots))
	for index, slot := range slots {
		roles[index] = slot.Role
	}
	wantRoles := []string{"first_frame", "last_frame", "reference"}
	for index := range wantRoles {
		if roles[index] != wantRoles[index] {
			t.Fatalf("roles = %v, want %v", roles, wantRoles)
		}
	}
}

func TestAddNodeReferencesBatchMergesLiveEdgeWithoutSlot(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, _, changes, nodes, _ := newTestNodeStore(t)

	target, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	slotted, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	edgeOnly, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	if err := nodes.AddNodeReference(ctx, slotted.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{edgeOnly.ID, target.ID}},
	}); err != nil {
		t.Fatal(err)
	}

	revisionBefore := requireConfigRevision(t, ctx, nodes, target.ID)
	notifications, unsubscribe := countNodeUpdated(changes, target.ID)
	defer unsubscribe()

	_, added, err := nodes.AddNodeReferencesCaptured(ctx, []string{edgeOnly.ID}, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(added) != 0 {
		t.Fatalf("added = %v, want empty", added)
	}
	if revision := requireConfigRevision(t, ctx, nodes, target.ID); revision != revisionBefore {
		t.Fatalf("duplicate-only batch bumped revision to %d", revision)
	}
	if got := notifications(); got != 0 {
		t.Fatalf("node updated notifications = %d, want 0", got)
	}

	// 已有实时边在下一次真实新增时合并进草稿槽位，槽位在新增源之前
	fresh, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	_, added, err = nodes.AddNodeReferencesCaptured(ctx, []string{edgeOnly.ID, fresh.ID}, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(added) != 1 || added[0] != fresh.ID {
		t.Fatalf("added on merge = %v, want %v", added, []string{fresh.ID})
	}
	requireWireSourceOrder(t, ctx, nodes, target.ID, []string{slotted.ID, edgeOnly.ID, fresh.ID})
	if revision := requireConfigRevision(t, ctx, nodes, target.ID); revision != revisionBefore+1 {
		t.Fatalf("merge revision = %d, want %d", revision, revisionBefore+1)
	}
}

func TestAddNodeReferencesBatchRollsBackOnInvalidSource(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, changes, nodes, _ := newTestNodeStore(t)

	target, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	valid, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	otherProject, _ := nodes.CreateNodeForTest(ctx, "other-project", "text")

	revisionBefore := requireConfigRevision(t, ctx, nodes, target.ID)
	notifications, unsubscribe := countNodeUpdated(changes, target.ID)
	defer unsubscribe()

	cases := [][]string{
		{valid.ID, "missing"},
		{valid.ID, otherProject.ID, valid.ID},
	}
	for _, sourceIDs := range cases {
		if _, _, err := nodes.AddNodeReferencesCaptured(ctx, sourceIDs, target.ID); err == nil {
			t.Fatalf("invalid batch %v accepted", sourceIDs)
		}
		requireNodeReferenceOrder(t, ctx, nodes, target.ID, []string{})
		if revision := requireConfigRevision(t, ctx, nodes, target.ID); revision != revisionBefore {
			t.Fatalf("failed batch bumped revision to %d", revision)
		}
	}
	if got := notifications(); got != 0 {
		t.Fatalf("node updated notifications = %d, want 0", got)
	}
}

func TestAddNodeReferencesBatchSkipsSelfAndNoOp(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, _, changes, nodes, _ := newTestNodeStore(t)

	target, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	source, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	revisionBefore := requireConfigRevision(t, ctx, nodes, target.ID)
	notifications, unsubscribe := countNodeUpdated(changes, target.ID)
	defer unsubscribe()

	_, added, err := nodes.AddNodeReferencesCaptured(ctx, []string{source.ID, target.ID, source.ID}, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(added) != 0 {
		t.Fatalf("added = %v, want empty", added)
	}
	if revision := requireConfigRevision(t, ctx, nodes, target.ID); revision != revisionBefore {
		t.Fatalf("no-op revision = %d, want %d", revision, revisionBefore)
	}
	if got := notifications(); got != 0 {
		t.Fatalf("node updated notifications = %d, want 0", got)
	}
	rows, err := store.Query(ctx, "SELECT source_node_id FROM node_references WHERE target_node_id=?", target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 {
		t.Fatalf("reference rows = %#v, want only the existing edge", rows.Values)
	}
}

func TestAddNodeReferencesBatchAllowsTaskLockedTarget(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(t)

	target, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	source, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('batch-locked',?,?,'image','running','provider','model','text-to-image',1,1)`,
		Args: []any{"project", target.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	_, added, err := nodes.AddNodeReferencesCaptured(ctx, []string{source.ID}, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(added) != 1 || added[0] != source.ID {
		t.Fatalf("added = %v", added)
	}
	requireNodeReferenceOrder(t, ctx, nodes, target.ID, []string{source.ID})
}

func TestRemoveNodeReferencesBatchRenormalizesRemainingSlots(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, changes, nodes, _ := newTestNodeStore(t)

	target, _ := nodes.CreateNodeForTest(ctx, "project", "video")
	config, _ := nodes.GetNodeConfig(ctx, target.ID)
	config.InputMode = "first-last-frame"
	if _, err := nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	first, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	second, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	third, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	if _, _, err := nodes.AddNodeReferencesCaptured(ctx, []string{first.ID, second.ID, third.ID}, target.ID); err != nil {
		t.Fatal(err)
	}
	revisionBefore := requireConfigRevision(t, ctx, nodes, target.ID)
	notifications, unsubscribe := countNodeUpdated(changes, target.ID)
	defer unsubscribe()

	if err := nodes.RemoveNodeReferences(ctx, []string{first.ID, second.ID, first.ID}, target.ID); err != nil {
		t.Fatal(err)
	}
	if revision := requireConfigRevision(t, ctx, nodes, target.ID); revision != revisionBefore+1 {
		t.Fatalf("removal revision = %d, want %d", revision, revisionBefore+1)
	}
	if got := notifications(); got != 1 {
		t.Fatalf("node updated notifications = %d, want 1", got)
	}
	requireNodeReferenceOrder(t, ctx, nodes, target.ID, []string{third.ID})
	slots := requireConfigWireSlots(t, ctx, nodes, target.ID)
	if len(slots) != 1 || slots[0].SourceNodeID != third.ID || slots[0].Role != "first_frame" {
		t.Fatalf("remaining slots = %#v", slots)
	}

	notificationsBefore := notifications()
	if err := nodes.RemoveNodeReferences(ctx, []string{first.ID, second.ID}, target.ID); err != nil {
		t.Fatal(err)
	}
	if revision := requireConfigRevision(t, ctx, nodes, target.ID); revision != revisionBefore+1 {
		t.Fatalf("empty removal bumped revision to %d", revision)
	}
	if got := notifications(); got != notificationsBefore {
		t.Fatalf("empty removal published %d notifications", got-notificationsBefore)
	}
}

func TestAddNodeReferencesBatchResolvesMissingSlotExistingImageSourceType(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(t)

	target, err := nodes.CreateNodeForTest(ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	config, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.InputMode = "first-last-frame"
	if _, err := nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}

	existingA, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	sourceB, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	sourceC, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{existingA.ID, target.ID}},
	}); err != nil {
		t.Fatal(err)
	}

	_, added, err := nodes.AddNodeReferencesCaptured(ctx, []string{sourceB.ID, sourceC.ID}, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(added, []string{sourceB.ID, sourceC.ID}) {
		t.Fatalf("added = %v, want %v", added, []string{sourceB.ID, sourceC.ID})
	}

	slots := requireConfigWireSlots(t, ctx, nodes, target.ID)
	wantSources := []string{existingA.ID, sourceB.ID, sourceC.ID}
	wantRoles := []string{"first_frame", "last_frame", "reference"}
	if len(slots) != len(wantSources) {
		t.Fatalf("wire slots = %#v, want %d slots", slots, len(wantSources))
	}
	for index := range wantSources {
		if slots[index].SourceNodeID != wantSources[index] || slots[index].Role != wantRoles[index] {
			t.Fatalf("slot[%d] = %#v, want source=%s role=%s", index, slots[index], wantSources[index], wantRoles[index])
		}
	}
}
