package undo_test

import (
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

func lockNodeWithPendingTask(t *testing.T, f *undoFixture, projectID, nodeID string) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('group-lock-task',?,?,'image','running','p','m','generate',1,1)`,
		Args: []any{projectID, nodeID},
	}}); err != nil {
		t.Fatal(err)
	}
}

func TestCanvasGroupUndoRedoLifecycleAndTaskLockExemption(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "编组撤销测试")
	n1, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	n2, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 260, 0)
	if err != nil {
		t.Fatal(err)
	}
	// Put an active (pending) generation task on n2 so it is task-locked.
	lockNodeWithPendingTask(t, f, proj.ID, n2.Node.ID)

	// 1. Create group succeeds while n2 is task-locked.
	created, err := f.undo.CreateCanvasGroup(f.ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}, "编组")
	if err != nil {
		t.Fatal(err)
	}
	if !created.Changed || created.Group.Name != "编组 1" {
		t.Fatalf("created = %+v", created)
	}

	// Idempotent regroup must not push a new undo entry.
	stateBefore, _ := f.undo.State(f.ctx, proj.ID)
	same, err := f.undo.CreateCanvasGroup(f.ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}, "编组")
	if err != nil || same.Changed {
		t.Fatalf("idempotent regroup = %+v, err=%v", same, err)
	}
	if stateAfter, _ := f.undo.State(f.ctx, proj.ID); stateAfter.Depth != stateBefore.Depth {
		t.Fatalf("idempotent regroup pushed undo entry: %+v -> %+v", stateBefore, stateAfter)
	}

	// 2. Rename group (task-lock-exempt).
	renamed, err := f.undo.RenameCanvasGroup(f.ctx, proj.ID, created.Group.ID, "场次一", "编组")
	if err != nil || renamed.Name != "场次一" || renamed.NameIsAuto {
		t.Fatalf("renamed = %+v, err=%v", renamed, err)
	}

	// 3. Recolor group (task-lock-exempt).
	recolored, err := f.undo.UpdateCanvasGroupColor(f.ctx, proj.ID, created.Group.ID, "sage")
	if err != nil || recolored.Color != "sage" {
		t.Fatalf("recolored = %+v, err=%v", recolored, err)
	}

	// 4. Move group updates group z_index + member positions symmetrically.
	if err := f.undo.MoveCanvasGroup(f.ctx, proj.ID, created.Group.ID, 12, []project.Position{
		{ID: n1.Node.ID, X: 100, Y: 50, ZIndex: 20},
		{ID: n2.Node.ID, X: 360, Y: 50, ZIndex: 21},
	}); err != nil {
		t.Fatal(err)
	}

	// 5. Ungroup (task-lock-exempt).
	ungrouped, err := f.undo.UngroupCanvasGroup(f.ctx, proj.ID, created.Group.ID)
	if err != nil || !ungrouped.Changed {
		t.Fatalf("ungrouped = %+v, err=%v", ungrouped, err)
	}

	// Undo ungroup -> recreates group and returns target_group_id (no opens_config).
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindUngroup || res.TargetGroupID != created.Group.ID || res.TargetNodeID != "" || res.OpensConfig {
		t.Fatalf("undo ungroup = %+v, err=%v", res, err)
	}

	// Undo move_nodes -> restores group z_index and member positions.
	res, err = f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindMoveNodes || res.TargetGroupID != created.Group.ID {
		t.Fatalf("undo move group = %+v, err=%v", res, err)
	}
	canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID)
	if canvas.Groups[0].ZIndex != created.Group.ZIndex {
		t.Fatalf("group z_index after undo move = %d, want %d", canvas.Groups[0].ZIndex, created.Group.ZIndex)
	}

	// Undo recolor -> neutral.
	res, err = f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindRecolorGroup || res.TargetGroupID != created.Group.ID {
		t.Fatalf("undo recolor = %+v, err=%v", res, err)
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	if canvas.Groups[0].Color != "neutral" {
		t.Fatalf("group color after undo = %q, want neutral", canvas.Groups[0].Color)
	}

	// Undo rename -> auto name "编组 1".
	res, err = f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindRenameGroup || res.TargetGroupID != created.Group.ID {
		t.Fatalf("undo rename = %+v, err=%v", res, err)
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	if canvas.Groups[0].Name != "编组 1" || !canvas.Groups[0].NameIsAuto {
		t.Fatalf("group after undo rename = %+v", canvas.Groups[0])
	}

	// Undo create_group -> deletes group and frees both members.
	res, err = f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindCreateGroup || res.TargetGroupID != "" {
		t.Fatalf("undo create_group = %+v, err=%v", res, err)
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	if len(canvas.Groups) != 0 {
		t.Fatalf("groups after undo create = %+v, want empty", canvas.Groups)
	}

	// Full symmetric redo round-trip!
	for _, wantKind := range []string{undo.KindCreateGroup, undo.KindRenameGroup, undo.KindRecolorGroup, undo.KindMoveNodes} {
		res, err = f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != wantKind || res.TargetGroupID != created.Group.ID {
			t.Fatalf("redo %s = %+v, err=%v", wantKind, res, err)
		}
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	if canvas.Groups[0].Name != "场次一" || canvas.Groups[0].Color != "sage" || canvas.Groups[0].ZIndex != 12 {
		t.Fatalf("group after redo = %+v", canvas.Groups[0])
	}
	res, err = f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindUngroup || res.TargetGroupID != "" {
		t.Fatalf("redo ungroup = %+v, err=%v", res, err)
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	if len(canvas.Groups) != 0 {
		t.Fatalf("groups after redo ungroup = %+v, want empty", canvas.Groups)
	}
}

func TestUngroupUndoDoesNotPullNodesFromNewerGroupAndDeleteConsumesDeadTargets(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "取消编组部分恢复")
	n1, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	n2, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 260, 0)

	g1, err := f.undo.CreateCanvasGroup(f.ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}, "Group")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UngroupCanvasGroup(f.ctx, proj.ID, g1.Group.ID); err != nil {
		t.Fatal(err)
	}
	// Bypass undo stack (simulating drift) by placing n2 into a newer group g2.
	g2, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n2.Node.ID}, "Group")
	if err != nil {
		t.Fatal(err)
	}

	// Undo ungroup must recreate g1 with n1 only and leave n2 in g2.
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.TargetGroupID != g1.Group.ID {
		t.Fatalf("undo ungroup partial = %+v, err=%v", res, err)
	}
	canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID)
	groupByNode := map[string]string{}
	for _, entry := range canvas.Nodes {
		groupByNode[entry.Node.ID] = entry.GroupID
	}
	if groupByNode[n1.Node.ID] != g1.Group.ID || groupByNode[n2.Node.ID] != g2.Group.ID {
		t.Fatalf("groupByNode = %+v", groupByNode)
	}

	// Redo ungroup must only clear n1 and leave n2 inside g2.
	res, err = f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !res.Applied {
		t.Fatalf("redo ungroup partial = %+v, err=%v", res, err)
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	groupByNode = map[string]string{}
	for _, entry := range canvas.Nodes {
		groupByNode[entry.Node.ID] = entry.GroupID
	}
	if groupByNode[n1.Node.ID] != "" || groupByNode[n2.Node.ID] != g2.Group.ID {
		t.Fatalf("groupByNode after redo = %+v", groupByNode)
	}

	// Rename/recolor on deleted group returns targets_unavailable_skipped and consumes dead entry.
	g3, err := f.projects.CreateCanvasGroup(f.ctx, proj.ID, []string{n1.Node.ID}, "Group")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RenameCanvasGroup(f.ctx, proj.ID, g3.Group.ID, "待删", "Group"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.projects.UngroupCanvasGroup(f.ctx, proj.ID, g3.Group.ID); err != nil {
		t.Fatal(err)
	}
	res, err = f.undo.Undo(f.ctx, proj.ID)
	if err != nil || res.Applied || res.NoticeCode != undo.NoticeTargetsUnavailableSkipped {
		t.Fatalf("rename missing group undo = %+v, err=%v", res, err)
	}
}

func TestDeleteGroupedSelectionUndoReturnsTargetGroupID(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "删编组恢复目标")
	n1, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	n2, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 260, 0)
	g1, err := f.undo.CreateCanvasGroup(f.ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}, "编组")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindDeleteSelection || res.TargetGroupID != g1.Group.ID || res.TargetNodeID != "" || res.OpensConfig {
		t.Fatalf("undo delete group = %+v, err=%v", res, err)
	}
}

func TestDeleteGroupedSelectionTaskLockPartialRestoreAndStaggeredRedo(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "编组删除与分次恢复守卫")

	nA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, nA.Node.ID, "镜头文本"); err != nil {
		t.Fatal(err)
	}
	nB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 260, 0)
	if err != nil {
		t.Fatal(err)
	}
	assetB := f.importPNG(t, proj.ID, "b.png", 12)
	if _, err := f.nodes.SetNodeContent(f.ctx, nB.Node.ID, assetB.ID); err != nil {
		t.Fatal(err)
	}

	g, err := f.undo.CreateCanvasGroup(f.ctx, proj.ID, []string{nA.Node.ID, nB.Node.ID}, "编组")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RenameCanvasGroup(f.ctx, proj.ID, g.Group.ID, "场次乙", "编组"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateCanvasGroupColor(f.ctx, proj.ID, g.Group.ID, "violet"); err != nil {
		t.Fatal(err)
	}

	// 任务锁阻断整组删除且保留编组
	lockNodeWithPendingTask(t, f, proj.ID, nB.Node.ID)
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nA.Node.ID, nB.Node.ID}, nil); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked group delete err = %v, want ErrNodeLocked", err)
	}
	if canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID); len(canvas.Groups) != 1 || len(canvas.Nodes) != 2 {
		t.Fatalf("locked group delete mutated canvas: %+v", canvas)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='cancelled' WHERE id='group-lock-task'",
	}}); err != nil {
		t.Fatal(err)
	}

	// 分次删除：先删 A，再删最后成员 B（编组解散），永久删除 B 素材致撤销 B 失败消耗，再撤销 A 仍补建原编组
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nA.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{nB.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	deleteUnusedAssetForTest(t, f, assetB.ID)

	if _, err := f.undo.Undo(f.ctx, proj.ID); !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("undo deleted B err = %v, want ErrRestoreMediaDeleted", err)
	}
	undoneA, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undoneA.Applied || undoneA.TargetGroupID != g.Group.ID || undoneA.TargetNodeID != "" {
		t.Fatalf("undo A after B failed = %+v, err=%v", undoneA, err)
	}
	canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID)
	if len(canvas.Groups) != 1 || canvas.Groups[0].ID != g.Group.ID ||
		canvas.Groups[0].Name != "场次乙" || canvas.Groups[0].Color != "violet" {
		t.Fatalf("restored group after staggered delete = %+v", canvas.Groups)
	}

	// 恢复后产生新内容变化 => 重做删除受 new_outputs 守卫保护并保留编组
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, nA.Node.ID, "更新后正文"); err != nil {
		t.Fatal(err)
	}
	redoRes, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || redoRes.Applied || redoRes.NoticeCode != undo.NoticeDeleteSkippedNewOutputs {
		t.Fatalf("redo delete A with output drift = %+v, err=%v", redoRes, err)
	}
	if canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID); len(canvas.Groups) != 1 || len(canvas.Nodes) != 1 {
		t.Fatalf("guarded redo mutated canvas: %+v", canvas)
	}

	// 整组删除后部分主素材永久删除再撤销：仍复活原编组并仅恢复存活成员（Return TargetGroupID）
	pText, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 520, 0)
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, pText.Node.ID, "存活剧本"); err != nil {
		t.Fatal(err)
	}
	pImg, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 780, 0)
	pImgAsset := f.importPNG(t, proj.ID, "pimg.png", 10)
	if _, err := f.nodes.SetNodeContent(f.ctx, pImg.Node.ID, pImgAsset.ID); err != nil {
		t.Fatal(err)
	}
	pg, err := f.undo.CreateCanvasGroup(f.ctx, proj.ID, []string{pText.Node.ID, pImg.Node.ID}, "编组")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{pText.Node.ID, pImg.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	deleteUnusedAssetForTest(t, f, pImgAsset.ID)

	partialUndo, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !partialUndo.Applied || partialUndo.TargetGroupID != pg.Group.ID ||
		partialUndo.NoticeCode != undo.NoticeRestoredWithSkipped ||
		partialUndo.NoticeParams == nil || partialUndo.NoticeParams.SkippedAssets != 1 {
		t.Fatalf("partial undo deleted group = %+v, err=%v", partialUndo, err)
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	foundPG := false
	for _, grp := range canvas.Groups {
		if grp.ID == pg.Group.ID {
			foundPG = true
		}
	}
	if !foundPG {
		t.Fatalf("group %s missing after partial undo delete", pg.Group.ID)
	}
}
