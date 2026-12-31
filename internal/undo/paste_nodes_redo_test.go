package undo_test

import (
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestPasteAndDuplicatePushSinglePasteNodesAndRoundTrip(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "粘贴撤销重做")

	ext, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", -200, 0)
	if err != nil {
		t.Fatal(err)
	}
	srcA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	assetA := f.importPNG(t, proj.ID, "a.png", 10)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, srcA.Node.ID, assetA.ID); err != nil {
		t.Fatal(err)
	}
	srcB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "video", 260, 40)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, ext.Node.ID, srcA.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, srcA.Node.ID, srcB.Node.ID); err != nil {
		t.Fatal(err)
	}

	copied, err := f.projects.CopyCanvasSelection(f.ctx, proj.ID, []string{srcA.Node.ID, srcB.Node.ID})
	if err != nil {
		t.Fatal(err)
	}

	// 准备一条待重做项，验证失败的粘贴不清空重做栈
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{{ID: srcA.Node.ID, X: 12, Y: 14, ZIndex: srcA.ZIndex}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.Undo(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.PasteCanvasClipboard(f.ctx, proj.ID, "bad-token", "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 36, OffsetY: 36,
	}); err == nil {
		t.Fatal("expected error for bad clipboard token")
	}
	if st, _ := f.undo.State(f.ctx, proj.ID); !st.CanRedo || st.RedoDepth != 1 {
		t.Fatalf("failed paste cleared redo stack: %+v", st)
	}

	// 成功粘贴压入单条 paste_nodes 并清空重做栈
	pasted, err := f.undo.PasteCanvasClipboard(f.ctx, proj.ID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 36, OffsetY: 36,
	})
	if err != nil || len(pasted.Nodes) != 2 {
		t.Fatalf("PasteCanvasClipboard = %+v, err=%v", pasted, err)
	}
	st, _ := f.undo.State(f.ctx, proj.ID)
	if !st.CanUndo || st.Depth != 1 || st.NextKind != undo.KindPasteNodes || st.CanRedo {
		t.Fatalf("state after paste = %+v", st)
	}
	copyA, copyB := pasted.Nodes[0], pasted.Nodes[1]
	copyBDetailBefore, err := f.nodes.GetNode(f.ctx, copyB.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	origSlotID := copyBDetailBefore.Config.References[0].ID

	// 单步撤销删除整批副本与关联边，源节点与外部源完好
	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindPasteNodes ||
		undone.TargetNodeID != "" || undone.OpensConfig || undone.NoticeCode != "" {
		t.Fatalf("undo paste_nodes = %+v, err=%v", undone, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, copyA.Node.ID); err == nil {
		t.Fatal("copyA survived undo paste_nodes")
	}
	if _, err := f.nodes.GetNode(f.ctx, copyB.Node.ID); err == nil {
		t.Fatal("copyB survived undo paste_nodes")
	}
	if _, err := f.nodes.GetNode(f.ctx, srcA.Node.ID); err != nil {
		t.Fatalf("srcA removed by undo paste_nodes: %v", err)
	}

	// 单步重做按原 ID、坐标尺寸、名称、内容、配置与原 SlotID 精确复活
	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindPasteNodes ||
		redone.TargetNodeID != copyA.Node.ID || redone.OpensConfig || redone.NoticeCode != "" {
		t.Fatalf("redo paste_nodes = %+v, err=%v", redone, err)
	}
	copyARestored, err := f.nodes.GetNode(f.ctx, copyA.Node.ID)
	if err != nil || copyARestored.CurrentAssetID != assetA.ID || copyARestored.Name != copyA.Node.Name {
		t.Fatalf("restored copyA = %+v, err=%v", copyARestored, err)
	}
	copyBRestored, err := f.nodes.GetNode(f.ctx, copyB.Node.ID)
	if err != nil || copyBRestored.Config == nil || len(copyBRestored.Config.References) != 1 ||
		copyBRestored.Config.References[0].ID != origSlotID ||
		copyBRestored.Config.References[0].SourceNodeID != copyA.Node.ID {
		t.Fatalf("restored copyB = %+v, want slot %q -> %q", copyBRestored, origSlotID, copyA.Node.ID)
	}

	// DuplicateCanvasSelection 同样压入单条 paste_nodes 且可撤销
	dup, err := f.undo.DuplicateCanvasSelection(f.ctx, proj.ID, []string{srcA.Node.ID, srcB.Node.ID}, "副本", 36, 36)
	if err != nil || len(dup.Nodes) != 2 {
		t.Fatalf("DuplicateCanvasSelection = %+v, err=%v", dup, err)
	}
	if st, _ := f.undo.State(f.ctx, proj.ID); st.Depth != 2 || st.NextKind != undo.KindPasteNodes {
		t.Fatalf("state after duplicate = %+v", st)
	}
	if undoneDup, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !undoneDup.Applied || undoneDup.Kind != undo.KindPasteNodes {
		t.Fatalf("undo duplicate = %+v, err=%v", undoneDup, err)
	}
}

func TestPasteNodesUndoLockOutputGuardsAndPartialRedo(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "粘贴守卫与局部重做")

	srcA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	assetA := f.importPNG(t, proj.ID, "a.png", 8)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, srcA.Node.ID, assetA.ID); err != nil {
		t.Fatal(err)
	}
	srcB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 260, 0)
	if err != nil {
		t.Fatal(err)
	}
	assetB := f.importPNG(t, proj.ID, "b.png", 9)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, srcB.Node.ID, assetB.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, srcA.Node.ID, srcB.Node.ID); err != nil {
		t.Fatal(err)
	}

	copied, err := f.projects.CopyCanvasSelection(f.ctx, proj.ID, []string{srcA.Node.ID, srcB.Node.ID})
	if err != nil {
		t.Fatal(err)
	}
	pasted, err := f.undo.PasteCanvasClipboard(f.ctx, proj.ID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 36, OffsetY: 36,
	})
	if err != nil {
		t.Fatal(err)
	}
	copyA, copyB := pasted.Nodes[0], pasted.Nodes[1]

	// 1. 批内任一副本任务锁定时撤销返回 ErrNodeLocked 并保留栈顶且不发 undo 事件
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('paste-lock',?,?,'image','running','p','m','reference',1,1)`,
		Args: []any{proj.ID, copyB.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	rec := testkit.NewChangeRecorder(t, f.changes)
	if _, err := f.undo.Undo(f.ctx, proj.ID); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked undo paste_nodes err = %v, want ErrNodeLocked", err)
	}
	if st, _ := f.undo.State(f.ctx, proj.ID); st.Depth != 1 || st.NextKind != undo.KindPasteNodes {
		t.Fatalf("locked undo popped stack: %+v", st)
	}
	for _, ev := range rec.Snapshot() {
		if ev.Resource == platform.UndoResource {
			t.Fatalf("unexpected undo event on retryable lock error: %+v", ev)
		}
	}

	// 2. 解锁后 copyB 已有成功任务 => 整批跳过并返 create_skipped_has_outputs，消耗死项
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='succeeded' WHERE id='paste-lock'",
	}}); err != nil {
		t.Fatal(err)
	}
	skippedOut, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || skippedOut.Applied || skippedOut.NoticeCode != undo.NoticeCreateSkippedHasOutputs {
		t.Fatalf("output-guarded undo paste_nodes = %+v, err=%v", skippedOut, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, copyA.Node.ID); err != nil {
		t.Fatalf("copyA was deleted despite copyB output: %v", err)
	}
	if st, _ := f.undo.State(f.ctx, proj.ID); st.Depth != 0 {
		t.Fatalf("dead output-guarded command not consumed: %+v", st)
	}

	// 3. 全部副本已被外部删除 => targets_unavailable_skipped 并消耗死项
	pastedGone, err := f.undo.PasteCanvasClipboard(f.ctx, proj.ID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 72, OffsetY: 72,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{pastedGone.Nodes[0].Node.ID, pastedGone.Nodes[1].Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	goneRes, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || goneRes.Applied || goneRes.NoticeCode != undo.NoticeTargetsUnavailableSkipped {
		t.Fatalf("gone undo paste_nodes = %+v, err=%v", goneRes, err)
	}

	// 4. 多节点重做时部分主素材被永久删除 => restored_with_skipped，全删 => ErrRestoreMediaDeleted 并消耗死项
	pastedPartial, err := f.undo.PasteCanvasClipboard(f.ctx, proj.ID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 108, OffsetY: 108,
	})
	if err != nil {
		t.Fatal(err)
	}
	pA, pB := pastedPartial.Nodes[0], pastedPartial.Nodes[1]
	if undone, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !undone.Applied {
		t.Fatalf("undo partial paste = %+v, err=%v", undone, err)
	}
	// 先删除仍引用 assetB 的源节点与旧副本，使 assetB 可被永久删除
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{srcB.Node.ID, copyB.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	deleteUnusedAssetForTest(t, f, assetB.ID)

	redonePartial, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redonePartial.Applied || redonePartial.Kind != undo.KindPasteNodes ||
		redonePartial.NoticeCode != undo.NoticeRestoredWithSkipped ||
		redonePartial.TargetNodeID != pA.Node.ID || redonePartial.OpensConfig ||
		redonePartial.NoticeParams == nil || redonePartial.NoticeParams.SkippedNodes != 1 {
		t.Fatalf("partial redo paste_nodes = %+v, err=%v", redonePartial, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, pB.Node.ID); err == nil {
		t.Fatal("pB with deleted primary asset should not be restored")
	}

	// 撤销后删掉 assetA，再重做 => 全缺失返 ErrRestoreMediaDeleted 并消耗死项
	if undone, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !undone.Applied {
		t.Fatalf("undo surviving pA = %+v, err=%v", undone, err)
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{srcA.Node.ID, copyA.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	deleteUnusedAssetForTest(t, f, assetA.ID)

	_, err = f.undo.Redo(f.ctx, proj.ID)
	if !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("all-deleted redo paste_nodes err = %v, want ErrRestoreMediaDeleted", err)
	}
	if st, _ := f.undo.State(f.ctx, proj.ID); st.CanRedo || st.RedoDepth != 0 {
		t.Fatalf("dead all-deleted redo entry not consumed: %+v", st)
	}
}

func TestPasteAndDuplicateGroupRoundTripAndGuards(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "编组粘贴撤销重做")

	srcA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	assetA := f.importPNG(t, proj.ID, "ga.png", 12)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, srcA.Node.ID, assetA.ID); err != nil {
		t.Fatal(err)
	}
	srcB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 260, 0)
	if err != nil {
		t.Fatal(err)
	}
	assetB := f.importPNG(t, proj.ID, "gb.png", 12)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, srcB.Node.ID, assetB.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, srcA.Node.ID, srcB.Node.ID); err != nil {
		t.Fatal(err)
	}

	g, err := f.undo.CreateCanvasGroup(f.ctx, proj.ID, []string{srcA.Node.ID, srcB.Node.ID}, "编组")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RenameCanvasGroup(f.ctx, proj.ID, g.Group.ID, "场次甲", "编组"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateCanvasGroupColor(f.ctx, proj.ID, g.Group.ID, "sage"); err != nil {
		t.Fatal(err)
	}

	// 再建 G2 但只选其中一个成员，验证混合粘贴中完整组保留副本编组、局部成员产自由节点
	g2A, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 260)
	g2B, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 260, 260)
	if _, err := f.undo.CreateCanvasGroup(f.ctx, proj.ID, []string{g2A.Node.ID, g2B.Node.ID}, "编组"); err != nil {
		t.Fatal(err)
	}

	copied, err := f.projects.CopyCanvasSelection(f.ctx, proj.ID, []string{srcA.Node.ID, srcB.Node.ID, g2A.Node.ID})
	if err != nil {
		t.Fatal(err)
	}
	pasted, err := f.undo.PasteCanvasClipboard(f.ctx, proj.ID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 36, OffsetY: 36,
	})
	if err != nil || len(pasted.Groups) != 1 || len(pasted.Nodes) != 3 {
		t.Fatalf("PasteCanvasClipboard group = %+v, err=%v", pasted, err)
	}
	copyGroup := pasted.Groups[0]
	if copyGroup.Name != "场次甲 副本" || copyGroup.Color != "sage" {
		t.Fatalf("copyGroup = %+v", copyGroup)
	}

	// 撤销 paste_nodes 原子删除副本节点与随附副本编组
	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindPasteNodes || undone.TargetGroupID != "" {
		t.Fatalf("undo group paste = %+v, err=%v", undone, err)
	}
	canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID)
	for _, grp := range canvas.Groups {
		if grp.ID == copyGroup.ID {
			t.Fatalf("copy group %s survived undo paste_nodes", copyGroup.ID)
		}
	}

	// 重做 paste_nodes 精确复活原副本编组 ID、名称、色标、z_index 与成员归属
	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindPasteNodes || redone.TargetGroupID != "" {
		t.Fatalf("redo mixed group paste = %+v, err=%v", redone, err)
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	foundCopy := false
	for _, grp := range canvas.Groups {
		if grp.ID == copyGroup.ID {
			foundCopy = true
			if grp.Name != copyGroup.Name || grp.Color != copyGroup.Color || grp.ZIndex != copyGroup.ZIndex {
				t.Fatalf("restored copy group drifted: got=%+v want=%+v", grp, copyGroup)
			}
		}
	}
	if !foundCopy {
		t.Fatalf("copy group %s missing after redo paste_nodes", copyGroup.ID)
	}

	// 单整组复刻：任务锁与成果守卫保护随附副本编组，重做返回 TargetGroupID
	dup, err := f.undo.DuplicateCanvasSelection(f.ctx, proj.ID, []string{srcA.Node.ID, srcB.Node.ID}, "副本", 48, 48)
	if err != nil || len(dup.Groups) != 1 || len(dup.Nodes) != 2 {
		t.Fatalf("DuplicateCanvasSelection group = %+v, err=%v", dup, err)
	}
	dupGroup := dup.Groups[0]
	dupA, dupB := dup.Nodes[0], dup.Nodes[1]

	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('dup-group-lock',?,?,'image','running','p','m','reference',1,1)`,
		Args: []any{proj.ID, dupB.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.Undo(f.ctx, proj.ID); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked undo duplicate group err = %v, want ErrNodeLocked", err)
	}
	// 解锁并标记为成功任务 => 整批跳过并保留副本编组
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='succeeded' WHERE id='dup-group-lock'",
	}}); err != nil {
		t.Fatal(err)
	}
	skipRes, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || skipRes.Applied || skipRes.NoticeCode != undo.NoticeCreateSkippedHasOutputs {
		t.Fatalf("output-guarded undo duplicate group = %+v, err=%v", skipRes, err)
	}
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	dupStillAlive := false
	for _, grp := range canvas.Groups {
		if grp.ID == dupGroup.ID {
			dupStillAlive = true
		}
	}
	if !dupStillAlive {
		t.Fatalf("dupGroup %s was deleted despite output guard", dupGroup.ID)
	}

	// 单整组复刻局部主素材缺失重做：存活副本复活原副本编组并返回 TargetGroupID
	partialDup, err := f.undo.DuplicateCanvasSelection(f.ctx, proj.ID, []string{srcA.Node.ID, srcB.Node.ID}, "副本", 64, 64)
	if err != nil || len(partialDup.Groups) != 1 {
		t.Fatalf("partialDup = %+v, err=%v", partialDup, err)
	}
	partialGroup := partialDup.Groups[0]
	if undonePartial, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !undonePartial.Applied {
		t.Fatalf("undo partialDup = %+v, err=%v", undonePartial, err)
	}
	// 移除所有仍引用 assetB 的节点后删除 assetB
	canvas, _ = f.projects.GetCanvas(f.ctx, proj.ID)
	var dropB []string
	for _, entry := range canvas.Nodes {
		if entry.Node.CurrentAssetID == assetB.ID {
			dropB = append(dropB, entry.Node.ID)
		}
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, dropB, nil); err != nil {
		t.Fatal(err)
	}
	deleteUnusedAssetForTest(t, f, assetB.ID)

	redonePartial, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redonePartial.Applied || redonePartial.Kind != undo.KindPasteNodes ||
		redonePartial.NoticeCode != undo.NoticeRestoredWithSkipped ||
		redonePartial.TargetGroupID != partialGroup.ID || redonePartial.TargetNodeID != "" || redonePartial.OpensConfig ||
		redonePartial.NoticeParams == nil || redonePartial.NoticeParams.SkippedNodes != 1 {
		t.Fatalf("partial redo group duplicate = %+v, err=%v", redonePartial, err)
	}
	// 确保 dupA/dupB 已被清理引用避免未使用告警
	_ = dupA
}
