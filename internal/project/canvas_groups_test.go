package project_test

import (
	"context"
	"errors"
	"math"
	"slices"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

type testDeletionStub struct{}

func (testDeletionStub) HasNonTerminalTasks(context.Context, string) (bool, error) { return false, nil }
func (testDeletionStub) PrepareCleanup(context.Context, string) (project.CleanupPlan, error) {
	return project.CleanupPlan{}, nil
}
func (testDeletionStub) ReclaimBlobs(context.Context, string, []string, []string) error { return nil }

type testDuplicationStub struct {
	nodes *node.Service
}

func (stub testDuplicationStub) PrepareClone(ctx context.Context, srcProjectID, dstProjectID string, nodeOrder []string, _ int64) (project.ClonePlan, error) {
	stmts, nodeIDMap, err := stub.nodes.PrepareProjectClone(ctx, srcProjectID, dstProjectID, nodeOrder, map[string]string{}, map[string]string{})
	if err != nil {
		return project.ClonePlan{}, err
	}
	return project.ClonePlan{Statements: stmts, NodeIDMap: nodeIDMap}, nil
}

func TestCanvasGroupsPersistenceReopenDuplicateAndDeleteProject(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	src, err := f.projects.CreateProject(f.ctx, "编组源项目")
	if err != nil {
		t.Fatal(err)
	}
	n1, err := f.projects.CreateCanvasNode(f.ctx, src.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	n2, err := f.projects.CreateCanvasNode(f.ctx, src.ID, "image", 260, 0)
	if err != nil {
		t.Fatal(err)
	}
	n3, err := f.projects.CreateCanvasNode(f.ctx, src.ID, "video", 520, 0)
	if err != nil {
		t.Fatal(err)
	}

	g1, err := f.projects.CreateCanvasGroup(f.ctx, src.ID, []string{n1.Node.ID, n2.Node.ID}, "编组")
	if err != nil {
		t.Fatal(err)
	}
	if !g1.Changed || g1.Group.Name != "编组 1" || !g1.Group.NameIsAuto || g1.Group.Color != "neutral" {
		t.Fatalf("g1 = %+v", g1)
	}
	g2, err := f.projects.CreateCanvasGroup(f.ctx, src.ID, []string{n3.Node.ID}, "编组")
	if err != nil {
		t.Fatal(err)
	}
	if !g2.Changed || g2.Group.Name != "编组 2" || g2.Group.ZIndex <= g1.Group.ZIndex {
		t.Fatalf("g2 = %+v", g2)
	}
	if _, _, _, err := f.projects.RenameCanvasGroupCaptured(f.ctx, src.ID, g1.Group.ID, "开场镜头", "编组"); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := f.projects.UpdateCanvasGroupColorCaptured(f.ctx, src.ID, g1.Group.ID, "sage"); err != nil {
		t.Fatal(err)
	}

	f.reopen(t)
	canvas, err := f.projects.GetCanvas(f.ctx, src.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canvas.Groups) != 2 {
		t.Fatalf("groups = %+v, want 2", canvas.Groups)
	}
	if canvas.Groups[0].ID != g1.Group.ID || canvas.Groups[0].Name != "开场镜头" || canvas.Groups[0].NameIsAuto || canvas.Groups[0].Color != "sage" {
		t.Fatalf("group[0] = %+v", canvas.Groups[0])
	}
	if canvas.Groups[1].ID != g2.Group.ID || canvas.Groups[1].Name != "编组 2" || !canvas.Groups[1].NameIsAuto {
		t.Fatalf("group[1] = %+v", canvas.Groups[1])
	}
	groupByNode := map[string]string{}
	for _, entry := range canvas.Nodes {
		groupByNode[entry.Node.ID] = entry.GroupID
	}
	if groupByNode[n1.Node.ID] != g1.Group.ID || groupByNode[n2.Node.ID] != g1.Group.ID || groupByNode[n3.Node.ID] != g2.Group.ID {
		t.Fatalf("node groups = %+v", groupByNode)
	}

	// Verify DuplicateProject clones groups with fresh IDs and remaps node group_id.
	f.projects = project.New(f.store, f.changes, project.Dependencies{
		Nodes:       f.nodes,
		Deletion:    testDeletionStub{},
		Duplication: testDuplicationStub{nodes: f.nodes},
	})
	dup, err := f.projects.DuplicateProject(f.ctx, src.ID, "副本")
	if err != nil {
		t.Fatal(err)
	}
	dupCanvas, err := f.projects.GetCanvas(f.ctx, dup.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(dupCanvas.Groups) != 2 {
		t.Fatalf("dup groups = %+v, want 2", dupCanvas.Groups)
	}
	if dupCanvas.Groups[0].ID == g1.Group.ID || dupCanvas.Groups[0].Name != "开场镜头" || dupCanvas.Groups[0].Color != "sage" {
		t.Fatalf("dup group[0] = %+v", dupCanvas.Groups[0])
	}
	if dupCanvas.Groups[1].ID == g2.Group.ID || dupCanvas.Groups[1].Name != "编组 2" || !dupCanvas.Groups[1].NameIsAuto {
		t.Fatalf("dup group[1] = %+v", dupCanvas.Groups[1])
	}
	dupGroupIDs := map[string]int{}
	for _, entry := range dupCanvas.Nodes {
		dupGroupIDs[entry.GroupID]++
	}
	if dupGroupIDs[dupCanvas.Groups[0].ID] != 2 || dupGroupIDs[dupCanvas.Groups[1].ID] != 1 {
		t.Fatalf("dup node group counts = %+v", dupGroupIDs)
	}

	// Verify DeleteProject explicitly cleans canvas_groups even with foreign_keys OFF.
	if err := f.projects.DeleteProject(f.ctx, src.ID); err != nil {
		t.Fatal(err)
	}
	rows, err := f.store.Query(f.ctx, "SELECT COUNT(*) FROM canvas_groups WHERE project_id=?", src.ID)
	if err != nil {
		t.Fatal(err)
	}
	if count := rows.Values[0][0].(int64); count != 0 {
		t.Fatalf("remaining canvas_groups for deleted project = %d, want 0", count)
	}
	rows, err = f.store.Query(f.ctx, "SELECT COUNT(*) FROM canvas_groups WHERE project_id=?", dup.ID)
	if err != nil {
		t.Fatal(err)
	}
	if count := rows.Values[0][0].(int64); count != 2 {
		t.Fatalf("remaining canvas_groups for dup project = %d, want 2", count)
	}
}

func TestCanvasGroupCRUDRegroupIdempotencyColorsAndMove(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "核心操作")
	if err != nil {
		t.Fatal(err)
	}
	n1, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	n2, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 260, 0)
	n3, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "audio", 520, 0)

	chg := testkit.NewChangeRecorder(t, f.changes)

	// Empty prefix falls back to "Group".
	g1, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}, "")
	if err != nil {
		t.Fatal(err)
	}
	if g1.Group.Name != "Group 1" || !g1.Changed {
		t.Fatalf("g1 = %+v", g1)
	}

	// Idempotent regroup of exact same full group performs zero write and emits no event.
	chg.Reset()
	same, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n2.Node.ID, n1.Node.ID}, "Group")
	if err != nil {
		t.Fatal(err)
	}
	if same.Changed || same.Group.ID != g1.Group.ID || len(chg.Snapshot()) != 0 {
		t.Fatalf("idempotent regroup = %+v, events = %+v", same, chg.Snapshot())
	}

	// Regroup n2 (leaving n1 in g1) and n3 into a new group; g1 stays, no empty group.
	g2, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n2.Node.ID, n3.Node.ID}, "Group")
	if err != nil {
		t.Fatal(err)
	}
	if !g2.Changed || g2.Group.Name != "Group 2" {
		t.Fatalf("g2 = %+v", g2)
	}
	if g2.PreviousGroups[n2.Node.ID] != g1.Group.ID || g2.PreviousGroups[n3.Node.ID] != "" {
		t.Fatalf("previous groups = %+v", g2.PreviousGroups)
	}
	// Must freeze ALL affected old groups even when g1 was not emptied.
	if len(g2.AffectedGroups) != 1 || g2.AffectedGroups[0].ID != g1.Group.ID {
		t.Fatalf("affected groups = %+v, want [%s]", g2.AffectedGroups, g1.Group.ID)
	}

	// Regroup n1 and n3 into g3 -> g1 is now empty and must be deleted automatically, while g2 retains n2.
	g3, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n1.Node.ID, n3.Node.ID}, "Group")
	if err != nil {
		t.Fatal(err)
	}
	if !g3.Changed || g3.Group.Name != "Group 3" {
		t.Fatalf("expected next unused name Group 3 before g1 dissolves, got %+v", g3)
	}
	canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, grp := range canvas.Groups {
		if grp.ID == g1.Group.ID {
			t.Fatalf("emptied group %s should have been deleted", g1.Group.ID)
		}
	}

	// Rename empty falls back to auto name; clearing an already-auto group reallocates with active prefix
	// (same prefix yields changed=false, different prefix or copy auto name reallocates and persists).
	renamed, before, changed, err := f.projects.RenameCanvasGroupCaptured(f.ctx, proj.ID, g3.Group.ID, "  第一场  ", "Group")
	if err != nil || !changed || renamed.Name != "第一场" || renamed.NameIsAuto || before.Name != "Group 3" {
		t.Fatalf("rename = %+v before=%+v changed=%v err=%v", renamed, before, changed, err)
	}
	autoAgain, _, changed, err := f.projects.RenameCanvasGroupCaptured(f.ctx, proj.ID, g3.Group.ID, "   ", "Group")
	if err != nil || !changed || autoAgain.Name != "Group 1" || !autoAgain.NameIsAuto {
		t.Fatalf("rename empty = %+v changed=%v err=%v", autoAgain, changed, err)
	}
	chg.Reset()
	sameAuto, _, changed, err := f.projects.RenameCanvasGroupCaptured(f.ctx, proj.ID, g3.Group.ID, "", "Group")
	if err != nil || changed || sameAuto.Name != "Group 1" || len(chg.Snapshot()) != 0 {
		t.Fatalf("rename empty on auto same prefix = %+v changed=%v events=%+v err=%v", sameAuto, changed, chg.Snapshot(), err)
	}
	crossLocaleAuto, _, changed, err := f.projects.RenameCanvasGroupCaptured(f.ctx, proj.ID, g3.Group.ID, "", "编组")
	if err != nil || !changed || crossLocaleAuto.Name != "编组 1" || !crossLocaleAuto.NameIsAuto {
		t.Fatalf("rename empty cross locale = %+v changed=%v err=%v", crossLocaleAuto, changed, err)
	}
	duped, err := f.projects.DuplicateCanvasSelection(f.ctx, proj.ID, []string{n1.Node.ID, n3.Node.ID}, "副本", 40, 40)
	if err != nil || len(duped.Groups) != 1 || duped.Groups[0].Name != "编组 1 副本" || !duped.Groups[0].NameIsAuto {
		t.Fatalf("duplicate group = %+v, err=%v", duped.Groups, err)
	}
	copyCleared, _, changed, err := f.projects.RenameCanvasGroupCaptured(f.ctx, proj.ID, duped.Groups[0].ID, "  ", "Group")
	if err != nil || !changed || copyCleared.Name != "Group 1" || !copyCleared.NameIsAuto {
		t.Fatalf("rename empty on copy auto name = %+v changed=%v err=%v", copyCleared, changed, err)
	}
	var dupMemberIDs []string
	for _, entry := range duped.Nodes {
		dupMemberIDs = append(dupMemberIDs, entry.Node.ID)
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, dupMemberIDs, nil); err != nil {
		t.Fatal(err)
	}

	// Closed color set validation.
	for _, valid := range []string{"neutral", "slate", "amber", "sage", "rose", "violet"} {
		if _, _, _, err := f.projects.UpdateCanvasGroupColorCaptured(f.ctx, proj.ID, g3.Group.ID, valid); err != nil {
			t.Fatalf("valid color %q rejected: %v", valid, err)
		}
	}
	if _, _, _, err := f.projects.UpdateCanvasGroupColorCaptured(f.ctx, proj.ID, g3.Group.ID, "#ff0000"); err == nil {
		t.Fatal("expected raw hex color rejection")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_canvas_group_color" {
		t.Fatalf("color error = %v, want invalid_canvas_group_color", err)
	}

	// MoveCanvasGroupCaptured updates group z_index and member positions atomically, ignores non-members, and publishes canvas-updated.
	chg.Reset()
	beforeZ, zChanged, beforePos, afterPos, err := f.projects.MoveCanvasGroupCaptured(f.ctx, proj.ID, g3.Group.ID, 15, []project.Position{
		{ID: n1.Node.ID, X: 120, Y: 40, ZIndex: 20},
		{ID: n3.Node.ID, X: 620, Y: 40, ZIndex: 21},
		{ID: n2.Node.ID, X: 999, Y: 999, ZIndex: 99},
	})
	if err != nil || !zChanged || beforeZ != g3.Group.ZIndex || len(beforePos) != 2 || len(afterPos) != 2 {
		t.Fatalf("move group = (%d, %v, %+v, %+v, %v)", beforeZ, zChanged, beforePos, afterPos, err)
	}
	for _, pos := range append(slices.Clone(beforePos), afterPos...) {
		if pos.ID == n2.Node.ID {
			t.Fatalf("non-member node %s leaked into move result: before=%+v after=%+v", n2.Node.ID, beforePos, afterPos)
		}
	}
	n2Positions, err := f.projects.GetCanvasPositions(f.ctx, proj.ID, []string{n2.Node.ID})
	if err != nil || len(n2Positions) != 1 || n2Positions[0].X != 260 || n2Positions[0].Y != 0 {
		t.Fatalf("non-member node moved unexpectedly: %+v, err=%v", n2Positions, err)
	}
	if !slices.ContainsFunc(chg.Snapshot(), func(event platform.Change) bool {
		return event.Resource == platform.ProjectResource && event.ID == proj.ID && event.Kind == "canvas-updated"
	}) {
		t.Fatalf("expected canvas-updated event on group move, got %+v", chg.Snapshot())
	}

	// No-op move emits zero event.
	chg.Reset()
	_, zChanged, beforePos, _, err = f.projects.MoveCanvasGroupCaptured(f.ctx, proj.ID, g3.Group.ID, 15, afterPos)
	if err != nil || zChanged || len(beforePos) != 0 || len(chg.Snapshot()) != 0 {
		t.Fatalf("noop move = (%v, %+v, %+v, %v)", zChanged, beforePos, chg.Snapshot(), err)
	}

	// Ungroup dissolves group and clears member group_id.
	ungrouped, err := f.projects.UngroupCanvasGroup(f.ctx, proj.ID, g3.Group.ID)
	if err != nil || !ungrouped.Changed || len(ungrouped.MemberNodeIDs) != 2 {
		t.Fatalf("ungroup = %+v, err=%v", ungrouped, err)
	}
	canvas, err = f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canvas.Groups) != 1 || canvas.Groups[0].ID != g2.Group.ID {
		t.Fatalf("groups after ungroup = %+v", canvas.Groups)
	}
}

func TestStaggeredMemberDeletePartialRestoreRecreatesOriginalGroup(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "分次删除恢复编组")
	if err != nil {
		t.Fatal(err)
	}
	nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, nodeA.Node.ID, "镜头文本"); err != nil {
		t.Fatal(err)
	}
	nodeB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 280, 20)
	if err != nil {
		t.Fatal(err)
	}
	imgB := f.importPNG(t, proj.ID, "b.png", 16, 16)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, nodeB.Node.ID, imgB.ID); err != nil {
		t.Fatal(err)
	}

	created, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{nodeA.Node.ID, nodeB.Node.ID}, "编组")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := f.projects.RenameCanvasGroupCaptured(f.ctx, proj.ID, created.Group.ID, "场次甲", "编组"); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := f.projects.UpdateCanvasGroupColorCaptured(f.ctx, proj.ID, created.Group.ID, "amber"); err != nil {
		t.Fatal(err)
	}

	// Step 1: Delete member A while B still remains in the group.
	// Snapshot A MUST freeze group metadata even though the group is not dissolved yet.
	snapA, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapA.Groups) != 1 || snapA.Groups[0].ID != created.Group.ID || snapA.Groups[0].Name != "场次甲" || snapA.Groups[0].Color != "amber" {
		t.Fatalf("snapA.Groups = %+v", snapA.Groups)
	}

	// Step 2: Delete last member B -> group dissolves.
	snapB, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeB.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID); len(canvas.Groups) != 0 {
		t.Fatalf("expected group dissolved after deleting last member, got %+v", canvas.Groups)
	}

	// Step 3: Permanently delete asset B so restoring B fails (and must NOT create an empty group).
	if err := f.assets.DeleteAsset(f.ctx, imgB.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.projects.RestoreCanvasNodesWithOptions(f.ctx, proj.ID, snapB, node.RestoreNodesOptions{}); !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("restore B err = %v, want ErrRestoreMediaDeleted", err)
	}
	if canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID); len(canvas.Groups) != 0 {
		t.Fatalf("failed restore B must not create empty group: %+v", canvas.Groups)
	}

	// Step 4: Restore A -> must recreate the original group with its original metadata and return TargetGroupID.
	resA, err := f.projects.RestoreCanvasNodesWithOptions(f.ctx, proj.ID, snapA, node.RestoreNodesOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if resA.TargetGroupID != created.Group.ID {
		t.Fatalf("resA.TargetGroupID = %q, want %q", resA.TargetGroupID, created.Group.ID)
	}
	canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canvas.Groups) != 1 || canvas.Groups[0].ID != created.Group.ID || canvas.Groups[0].Name != "场次甲" || canvas.Groups[0].Color != "amber" {
		t.Fatalf("restored groups = %+v", canvas.Groups)
	}
	if len(canvas.Nodes) != 1 || canvas.Nodes[0].GroupID != created.Group.ID {
		t.Fatalf("restored nodes = %+v", canvas.Nodes)
	}

	// Redo delete A cleans emptied group again.
	redoRes, err := f.projects.RedoDeleteCanvasSelection(f.ctx, proj.ID, project.RedoDeleteCanvasSelectionRequest{
		Baselines:  resA.RestoredBaselines,
		References: resA.RestoredReferences,
	})
	if err != nil || !redoRes.Applied {
		t.Fatalf("redo delete A = %+v, err=%v", redoRes, err)
	}
	if len(redoRes.Snapshot.Groups) != 1 || redoRes.Snapshot.Groups[0].ID != created.Group.ID {
		t.Fatalf("redoRes.Snapshot.Groups = %+v", redoRes.Snapshot.Groups)
	}
	if canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID); len(canvas.Groups) != 0 {
		t.Fatalf("expected group dissolved after redo delete, got %+v", canvas.Groups)
	}
}

func TestGetCanvasSnapshotConsistentUnderConcurrentUngroupAndDelete(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "并发快照")
	if err != nil {
		t.Fatal(err)
	}
	for range 20 {
		n, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 10, 20)
		if err != nil {
			t.Fatal(err)
		}
		g, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n.Node.ID}, "Group")
		if err != nil {
			t.Fatal(err)
		}
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _ = f.projects.UngroupCanvasGroup(f.ctx, proj.ID, g.Group.ID)
			_, _ = f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{n.Node.ID}, nil)
		}()
		go func() {
			defer wg.Done()
			for range 10 {
				snap, readErr := f.projects.GetCanvas(f.ctx, proj.ID)
				if readErr != nil {
					t.Errorf("GetCanvas error: %v", readErr)
					return
				}
				groupSet := map[string]bool{}
				for _, grp := range snap.Groups {
					groupSet[grp.ID] = true
				}
				for _, cn := range snap.Nodes {
					if cn.Node.ID == "" {
						t.Errorf("torn GetCanvas produced empty node ID: %+v", cn)
						return
					}
					if cn.GroupID != "" && !groupSet[cn.GroupID] {
						t.Errorf("torn GetCanvas produced dangling group_id %q (groups=%+v)", cn.GroupID, snap.Groups)
						return
					}
				}
			}
		}()
		wg.Wait()
	}
}

func TestApplyCanvasGroupMembershipRespectsOnlyIfCurrentGroup(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "归属回放守卫")
	if err != nil {
		t.Fatal(err)
	}
	n1, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	n2, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 260, 0)
	g1, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}, "Group")
	if err != nil {
		t.Fatal(err)
	}
	ungrouped, err := f.projects.UngroupCanvasGroup(f.ctx, proj.ID, g1.Group.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Move n2 into a newer group g2.
	g2, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n2.Node.ID}, "Group")
	if err != nil {
		t.Fatal(err)
	}

	// Replaying ungroup undo must re-adopt n1 only and leave n2 inside g2.
	replayed, err := f.projects.ApplyCanvasGroupMembership(f.ctx, proj.ID, project.ApplyCanvasGroupMembershipRequest{
		EnsureGroups: []project.CanvasGroup{ungrouped.Group},
		Changes: []project.CanvasGroupMemberChange{
			{NodeID: n1.Node.ID, GroupID: ungrouped.Group.ID},
			{NodeID: n2.Node.ID, GroupID: ungrouped.Group.ID},
		},
		OnlyIfCurrentGroup: map[string]string{
			n1.Node.ID: "",
			n2.Node.ID: "",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !replayed.Changed || len(replayed.AppliedChanges) != 1 || replayed.AppliedChanges[0].NodeID != n1.Node.ID || replayed.TargetGroupID != ungrouped.Group.ID {
		t.Fatalf("replayed = %+v", replayed)
	}
	canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID)
	byNode := map[string]string{}
	for _, entry := range canvas.Nodes {
		byNode[entry.Node.ID] = entry.GroupID
	}
	if byNode[n1.Node.ID] != g1.Group.ID || byNode[n2.Node.ID] != g2.Group.ID {
		t.Fatalf("node groups = %+v, want n1=%s n2=%s", byNode, g1.Group.ID, g2.Group.ID)
	}
}

func TestAddAndRemoveNodesFromGroup(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "拖入吸纳与移出")
	if err != nil {
		t.Fatal(err)
	}
	other, err := f.projects.CreateProject(f.ctx, "其他项目")
	if err != nil {
		t.Fatal(err)
	}
	member, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 100, 100)
	freeA, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 600, 100)
	freeB, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "audio", 600, 300)
	otherNode, _ := f.projects.CreateCanvasNode(f.ctx, other.ID, "text", 0, 0)

	g1, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{member.Node.ID}, "编组")
	if err != nil {
		t.Fatal(err)
	}
	chg := testkit.NewChangeRecorder(t, f.changes)

	// Rejects missing group, non-free node, cross-project node, and non-finite coordinates.
	if _, err := f.projects.AddNodesToGroup(f.ctx, proj.ID, "missing-group", []project.Position{
		{ID: freeA.Node.ID, X: 352, Y: 100, ZIndex: 5},
	}); !errors.Is(err, project.ErrCanvasGroupNotFound) {
		t.Fatalf("missing group err = %v, want ErrCanvasGroupNotFound", err)
	}
	if _, err := f.projects.AddNodesToGroup(f.ctx, proj.ID, g1.Group.ID, []project.Position{
		{ID: member.Node.ID, X: 352, Y: 100, ZIndex: 5},
	}); err == nil {
		t.Fatal("expected rejection for already-grouped node")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "canvas_node_already_grouped" {
		t.Fatalf("already-grouped err = %v, want canvas_node_already_grouped", err)
	}
	if _, err := f.projects.AddNodesToGroup(f.ctx, proj.ID, g1.Group.ID, []project.Position{
		{ID: otherNode.Node.ID, X: 352, Y: 100, ZIndex: 5},
	}); err == nil {
		t.Fatal("expected rejection for node from another project")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "node_not_on_canvas" {
		t.Fatalf("cross-project node err = %v, want node_not_on_canvas", err)
	}
	if _, err := f.projects.AddNodesToGroup(f.ctx, proj.ID, g1.Group.ID, []project.Position{
		{ID: freeA.Node.ID, X: math.NaN(), Y: 100, ZIndex: 5},
	}); err == nil {
		t.Fatal("expected rejection for NaN position")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_canvas_position" {
		t.Fatalf("NaN position err = %v, want invalid_canvas_position", err)
	}
	if len(chg.Snapshot()) != 0 {
		t.Fatalf("failed AddNodesToGroup emitted events: %+v", chg.Snapshot())
	}

	// Atomically adopts multiple free nodes with updated positions and captures pre-write state.
	adopted, err := f.projects.AddNodesToGroup(f.ctx, proj.ID, g1.Group.ID, []project.Position{
		{ID: freeA.Node.ID, X: 352, Y: 100, ZIndex: 10},
		{ID: freeB.Node.ID, X: 352, Y: 254, ZIndex: 11},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !adopted.Changed || adopted.TargetGroupID != g1.Group.ID || len(adopted.AppliedChanges) != 2 || len(adopted.PreviousChanges) != 2 {
		t.Fatalf("adopted = %+v", adopted)
	}
	if prev := adopted.PreviousChanges[0]; prev.NodeID != freeA.Node.ID || prev.GroupID != "" || !prev.HasPos || prev.X != 600 || prev.Y != 100 || prev.ZIndex != freeA.ZIndex {
		t.Fatalf("previous[0] = %+v", prev)
	}
	if !slices.ContainsFunc(chg.Snapshot(), func(event platform.Change) bool {
		return event.Resource == platform.ProjectResource && event.ID == proj.ID && event.Kind == "canvas-updated"
	}) {
		t.Fatalf("expected canvas-updated event on AddNodesToGroup, got %+v", chg.Snapshot())
	}

	canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range canvas.Nodes {
		switch entry.Node.ID {
		case member.Node.ID:
			if entry.GroupID != g1.Group.ID || entry.X != 100 || entry.Y != 100 {
				t.Fatalf("existing member was disturbed: %+v", entry)
			}
		case freeA.Node.ID:
			if entry.GroupID != g1.Group.ID || entry.X != 352 || entry.Y != 100 || entry.ZIndex != 10 {
				t.Fatalf("freeA after adopt = %+v", entry)
			}
		case freeB.Node.ID:
			if entry.GroupID != g1.Group.ID || entry.X != 352 || entry.Y != 254 || entry.ZIndex != 11 {
				t.Fatalf("freeB after adopt = %+v", entry)
			}
		}
	}

	// Remove subset from group keeps g1 alive AND freezes full g1 metadata in AffectedGroups.
	chg.Reset()
	removedSubset, err := f.projects.RemoveNodesFromGroup(f.ctx, proj.ID, []string{freeA.Node.ID, otherNode.Node.ID})
	if err != nil {
		t.Fatal(err)
	}
	if !removedSubset.Changed || len(removedSubset.AppliedChanges) != 1 || len(removedSubset.DeletedGroupIDs) != 0 {
		t.Fatalf("removedSubset = %+v", removedSubset)
	}
	if len(removedSubset.AffectedGroups) != 1 || removedSubset.AffectedGroups[0].ID != g1.Group.ID {
		t.Fatalf("removedSubset.AffectedGroups = %+v, want [%s]", removedSubset.AffectedGroups, g1.Group.ID)
	}
	if removedSubset.PreviousChanges[0].HasPos {
		t.Fatalf("RemoveNodesFromGroup should not lock coordinates: %+v", removedSubset.PreviousChanges[0])
	}

	// Removing already-free node is a zero-write, zero-event no-op.
	chg.Reset()
	noop, err := f.projects.RemoveNodesFromGroup(f.ctx, proj.ID, []string{freeA.Node.ID})
	if err != nil || noop.Changed || len(chg.Snapshot()) != 0 {
		t.Fatalf("noop remove = %+v, events=%+v, err=%v", noop, chg.Snapshot(), err)
	}

	// Removing remaining members auto-dissolves g1 and returns dissolved snapshot.
	removedRest, err := f.projects.RemoveNodesFromGroup(f.ctx, proj.ID, []string{member.Node.ID, freeB.Node.ID})
	if err != nil {
		t.Fatal(err)
	}
	if !removedRest.Changed || !slices.Contains(removedRest.DeletedGroupIDs, g1.Group.ID) || len(removedRest.AffectedGroups) != 1 {
		t.Fatalf("removedRest = %+v", removedRest)
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	if len(canvas.Groups) != 0 {
		t.Fatalf("expected g1 auto-dissolved, got %+v", canvas.Groups)
	}
	for _, entry := range canvas.Nodes {
		if entry.GroupID != "" {
			t.Fatalf("expected free node after eject, got %+v", entry)
		}
	}
}

func TestUpdateCanvasGroupAtomicAndRollback(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	chg := testkit.NewChangeRecorder(t, f.changes)
	proj, err := f.projects.CreateProject(f.ctx, "原子编组更新")
	if err != nil {
		t.Fatal(err)
	}
	otherProj, err := f.projects.CreateProject(f.ctx, "其它项目")
	if err != nil {
		t.Fatal(err)
	}
	n1, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	n2, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 300, 0)
	if err != nil {
		t.Fatal(err)
	}
	n3, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "video", 600, 0)
	if err != nil {
		t.Fatal(err)
	}
	n4, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "audio", 900, 0)
	if err != nil {
		t.Fatal(err)
	}
	otherNode, err := f.projects.CreateCanvasNode(f.ctx, otherProj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}

	g1, err := f.projects.CreateCanvasGroupWithOptions(f.ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}, "Act 1", project.CanvasGroupColorSage, "Group")
	if err != nil {
		t.Fatal(err)
	}
	if g1.Group.Name != "Act 1" || g1.Group.NameIsAuto || g1.Group.Color != project.CanvasGroupColorSage {
		t.Fatalf("CreateCanvasGroupWithOptions = %+v", g1.Group)
	}
	if _, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n4.Node.ID}, "Group"); err != nil {
		t.Fatal(err)
	}

	// Partial invalid updates must roll back completely without emitting any event.
	rollbackCases := []struct {
		name     string
		req      project.UpdateCanvasGroupRequest
		wantCode string
	}{
		{
			name: "invalid_color_with_valid_rename_and_add",
			req: project.UpdateCanvasGroupRequest{
				ProjectID: proj.ID, GroupID: g1.Group.ID,
				HasName: true, Name: "Should Not Persist",
				HasColor: true, Color: "neon",
				AddNodeIDs: []string{n3.Node.ID},
			},
			wantCode: "invalid_canvas_group_color",
		},
		{
			name: "empty_name_rejected",
			req: project.UpdateCanvasGroupRequest{
				ProjectID: proj.ID, GroupID: g1.Group.ID,
				HasName: true, Name: "   ",
				HasColor: true, Color: project.CanvasGroupColorAmber,
			},
			wantCode: "name_required",
		},
		{
			name: "add_node_from_other_group_rejected",
			req: project.UpdateCanvasGroupRequest{
				ProjectID: proj.ID, GroupID: g1.Group.ID,
				HasName: true, Name: "Should Not Persist",
				AddNodeIDs: []string{n3.Node.ID, n4.Node.ID},
			},
			wantCode: "canvas_node_already_grouped",
		},
		{
			name: "add_cross_project_node_rejected",
			req: project.UpdateCanvasGroupRequest{
				ProjectID: proj.ID, GroupID: g1.Group.ID,
				AddNodeIDs: []string{otherNode.Node.ID},
			},
			wantCode: "node_not_on_canvas",
		},
		{
			name: "remove_non_member_rejected",
			req: project.UpdateCanvasGroupRequest{
				ProjectID: proj.ID, GroupID: g1.Group.ID,
				HasName: true, Name: "Should Not Persist",
				RemoveNodeIDs: []string{n3.Node.ID},
			},
			wantCode: "node_not_in_group",
		},
		{
			name: "add_remove_overlap_rejected",
			req: project.UpdateCanvasGroupRequest{
				ProjectID: proj.ID, GroupID: g1.Group.ID,
				AddNodeIDs:    []string{n3.Node.ID},
				RemoveNodeIDs: []string{n3.Node.ID},
			},
			wantCode: "invalid_args",
		},
		{
			name: "emptying_group_rejected",
			req: project.UpdateCanvasGroupRequest{
				ProjectID: proj.ID, GroupID: g1.Group.ID,
				HasName: true, Name: "Should Not Persist",
				RemoveNodeIDs: []string{n1.Node.ID, n2.Node.ID},
			},
			wantCode: "canvas_group_cannot_be_empty",
		},
		{
			name: "wrong_project_rejected",
			req: project.UpdateCanvasGroupRequest{
				ProjectID: otherProj.ID, GroupID: g1.Group.ID,
				HasName: true, Name: "Wrong Project",
			},
			wantCode: "canvas_group_not_found",
		},
	}
	for _, tc := range rollbackCases {
		chg.Reset()
		_, err := f.projects.UpdateCanvasGroup(f.ctx, tc.req)
		if err == nil {
			t.Fatalf("%s: expected error %q", tc.name, tc.wantCode)
		}
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s: got err=%v, want code %q", tc.name, err, tc.wantCode)
		}
		if len(chg.Snapshot()) != 0 {
			t.Fatalf("%s: emitted events on failure: %+v", tc.name, chg.Snapshot())
		}
	}

	// Verify state is untouched after all failed updates.
	canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range canvas.Groups {
		if g.ID == g1.Group.ID && (g.Name != "Act 1" || g.Color != project.CanvasGroupColorSage) {
			t.Fatalf("g1 mutated after rollback: %+v", g)
		}
	}
	for _, n := range canvas.Nodes {
		if n.Node.ID == n3.Node.ID && n.GroupID != "" {
			t.Fatalf("n3 mutated after rollback: %+v", n)
		}
	}

	// Single atomic update with empty ProjectID lookup: rename + recolor + add n3 + remove n1.
	chg.Reset()
	updated, err := f.projects.UpdateCanvasGroup(f.ctx, project.UpdateCanvasGroupRequest{
		GroupID:       g1.Group.ID,
		HasName:       true,
		Name:          "Act 2",
		HasColor:      true,
		Color:         project.CanvasGroupColorAmber,
		AddNodeIDs:    []string{n3.Node.ID},
		RemoveNodeIDs: []string{n1.Node.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !updated.Changed || updated.Group.Name != "Act 2" || updated.Group.NameIsAuto || updated.Group.Color != project.CanvasGroupColorAmber {
		t.Fatalf("updated = %+v", updated)
	}
	if len(updated.MemberNodeIDs) != 2 || !slices.Contains(updated.MemberNodeIDs, n2.Node.ID) || !slices.Contains(updated.MemberNodeIDs, n3.Node.ID) {
		t.Fatalf("member_node_ids = %v, want [%s %s]", updated.MemberNodeIDs, n2.Node.ID, n3.Node.ID)
	}
	if len(chg.Snapshot()) != 1 || chg.Snapshot()[0].Kind != "canvas-updated" {
		t.Fatalf("expected single canvas-updated event, got %+v", chg.Snapshot())
	}
}
