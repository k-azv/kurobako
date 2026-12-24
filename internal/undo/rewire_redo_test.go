package undo_test

import (
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

func insertUndoTaskLock(t *testing.T, f *undoFixture, projectID, nodeID, taskID string) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES(?,?,?,'video','running','p','m','text-to-video',1,1)`,
		Args: []any{taskID, projectID, nodeID},
	}}); err != nil {
		t.Fatal(err)
	}
}

func TestRewireUndoRedoRoundTripClearsRedoAndNavigatesToSource(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	provider := createTimelineProvider(t, f, "批量改接账号")
	proj := f.createProject(t, "批量改接撤销重做")

	srcImage := mustCreateCanvasNode(t, f, proj.ID, "image", 0, 0)
	srcText := mustCreateCanvasNode(t, f, proj.ID, "text", 0, 140)
	srcVideo := mustCreateCanvasNode(t, f, proj.ID, "video", 0, 280)

	// 目标 1：text-to-video 自由连线挂 srcImage，跨类型改接 srcText 后再立即 Undo 无损还原 srcImage
	dstFree := mustCreateCanvasNode(t, f, proj.ID, "video", 240, 0)
	cfgFree, err := f.nodes.GetNodeConfig(ctx, dstFree.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	cfgFree.ProviderID, cfgFree.ModelID, cfgFree.InputMode = provider.ID, "MiniMax-H3", "text-to-video"
	if _, err := f.nodes.SaveNodeConfig(ctx, dstFree.Node.ID, cfgFree); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcImage.Node.ID, dstFree.Node.ID); err != nil {
		t.Fatal(err)
	}
	freeSlotID := wireSlotsOf(t, f, dstFree.Node.ID)[0].ID

	// 目标 2：first-last-frame 混排 [srcImage (first_frame), independentImg (last_frame)]
	dstOrdered := mustCreateCanvasNode(t, f, proj.ID, "video", 240, 160)
	indAsset := f.importPNG(t, proj.ID, "ind.png", 120)
	if err := f.nodes.AddNodeReference(ctx, srcImage.Node.ID, dstOrdered.Node.ID); err != nil {
		t.Fatal(err)
	}
	cfgOrd, _ := f.nodes.GetNodeConfig(ctx, dstOrdered.Node.ID)
	cfgOrd.ProviderID, cfgOrd.ModelID, cfgOrd.InputMode = provider.ID, "MiniMax-H3", "first-last-frame"
	cfgOrd.References = append(cfgOrd.References, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: indAsset.ID, Role: "last_frame",
	})
	cfgOrd, err = f.nodes.SaveNodeConfig(ctx, dstOrdered.Node.ID, cfgOrd)
	if err != nil {
		t.Fatal(err)
	}
	ordSlotID := cfgOrd.References[0].ID

	// 准备一条待重做记录：验证零改接不入栈不清空 redo 栈，非空改接清空 redo 栈
	if err := f.undo.ClearProject(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RenameNode(ctx, dstFree.Node.ID, "镜头一"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.Undo(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}

	undoEvents := 0
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.UndoResource && change.ID == proj.ID {
			undoEvents++
		}
	})
	defer unsub()

	// 零改接（image -> video 对 text-to-video 与 first-last-frame 均不兼容）不入栈、不清空 redo 栈
	zeroRes, err := f.undo.RewireNodeReferences(ctx, srcImage.Node.ID, srcVideo.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(zeroRes.RewiredTargetIDs) != 0 || len(zeroRes.SkippedTargets) != 2 || undoEvents != 0 {
		t.Fatalf("zero rewire = %#v undoEvents=%d", zeroRes, undoEvents)
	}
	stZero, err := f.undo.State(ctx, proj.ID)
	if err != nil || stZero.CanUndo || !stZero.CanRedo || stZero.RedoDepth != 1 {
		t.Fatalf("state after zero rewire = %#v err=%v", stZero, err)
	}

	// 非空改接（image -> text）在活跃任务锁下仍放行、单步入栈并清空 redo 栈
	insertUndoTaskLock(t, f, proj.ID, srcImage.Node.ID, "lock-u-src")
	insertUndoTaskLock(t, f, proj.ID, srcText.Node.ID, "lock-u-dst")
	insertUndoTaskLock(t, f, proj.ID, dstFree.Node.ID, "lock-u-free")

	fwdRes, err := f.undo.RewireNodeReferences(ctx, srcImage.Node.ID, srcText.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(fwdRes.RewiredTargetIDs) != 2 || undoEvents != 1 {
		t.Fatalf("fwd rewire = %#v undoEvents=%d", fwdRes, undoEvents)
	}
	stFwd, err := f.undo.State(ctx, proj.ID)
	if err != nil || !stFwd.CanUndo || stFwd.Depth != 1 || stFwd.NextKind != undo.KindRewireReferences || stFwd.CanRedo {
		t.Fatalf("state after rewire = %#v err=%v", stFwd, err)
	}

	// 一步 Undo 固定定位 srcImage、不开配置面板，并无损恢复自由连线旧源与专职有序图片角色
	undone, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindRewireReferences ||
		undone.TargetNodeID != srcImage.Node.ID || undone.OpensConfig || undone.NoticeCode != "" ||
		!undone.State.CanRedo || undone.State.NextRedoKind != undo.KindRewireReferences {
		t.Fatalf("undo rewire = %#v err=%v", undone, err)
	}
	cfgFreeBack, _ := f.nodes.GetNodeConfig(ctx, dstFree.Node.ID)
	if len(cfgFreeBack.References) != 1 || cfgFreeBack.References[0].ID != freeSlotID || cfgFreeBack.References[0].SourceNodeID != srcImage.Node.ID {
		t.Fatalf("dstFree after undo = %#v", cfgFreeBack.References)
	}
	cfgOrdBack, _ := f.nodes.GetNodeConfig(ctx, dstOrdered.Node.ID)
	if len(cfgOrdBack.References) != 2 ||
		cfgOrdBack.References[0].ID != ordSlotID || cfgOrdBack.References[0].SourceNodeID != srcImage.Node.ID || cfgOrdBack.References[0].Role != "first_frame" ||
		cfgOrdBack.References[1].Kind != "independent_asset" || cfgOrdBack.References[1].Role != "last_frame" {
		t.Fatalf("dstOrdered after undo = %#v", cfgOrdBack.References)
	}

	// 一步 Redo 对称切回 srcText、固定定位 srcText、不开配置面板
	redone, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindRewireReferences ||
		redone.TargetNodeID != srcText.Node.ID || redone.OpensConfig || redone.NoticeCode != "" ||
		!redone.State.CanUndo || redone.State.NextKind != undo.KindRewireReferences || redone.State.CanRedo {
		t.Fatalf("redo rewire = %#v err=%v", redone, err)
	}
	cfgOrdRedone, _ := f.nodes.GetNodeConfig(ctx, dstOrdered.Node.ID)
	if cfgOrdRedone.References[0].ID != ordSlotID || cfgOrdRedone.References[0].SourceNodeID != srcText.Node.ID ||
		cfgOrdRedone.References[0].Role != "reference" || cfgOrdRedone.References[1].Role != "first_frame" {
		t.Fatalf("dstOrdered after redo = %#v", cfgOrdRedone.References)
	}
}

func TestRewireUndoRedoDriftGuardsAndPartialSubsetInverse(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	proj := f.createProject(t, "批量改接防漂移")

	srcA := mustCreateCanvasNode(t, f, proj.ID, "image", 0, 0)
	srcB := mustCreateCanvasNode(t, f, proj.ID, "image", 0, 120)
	t1 := mustCreateCanvasNode(t, f, proj.ID, "image", 200, 0)
	t2 := mustCreateCanvasNode(t, f, proj.ID, "image", 200, 120)
	t3 := mustCreateCanvasNode(t, f, proj.ID, "image", 200, 240)
	for _, dst := range []string{t1.Node.ID, t2.Node.ID, t3.Node.ID} {
		if err := f.nodes.AddNodeReference(ctx, srcA.Node.ID, dst); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.undo.ClearProject(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RewireNodeReferences(ctx, srcA.Node.ID, srcB.Node.ID); err != nil {
		t.Fatal(err)
	}

	// 部分漂移：删除 t1，断线重连 t2（SlotID 变化），保留 t3 完好
	if err := f.nodes.DeleteNode(ctx, t1.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.RemoveNodeReference(ctx, srcB.Node.ID, t2.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcB.Node.ID, t2.Node.ID); err != nil {
		t.Fatal(err)
	}
	undonePartial, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !undonePartial.Applied || undonePartial.Kind != undo.KindRewireReferences ||
		undonePartial.NoticeCode != undo.NoticeRestoredWithSkipped ||
		undonePartial.NoticeParams == nil || undonePartial.NoticeParams.SkippedEdges != 2 ||
		undonePartial.TargetNodeID != srcA.Node.ID || undonePartial.OpensConfig {
		t.Fatalf("partial undo = %#v err=%v", undonePartial, err)
	}
	// Redo 反向命令仅覆盖实际提交的 t3 子集，因此无跳过提示
	redoneSubset, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !redoneSubset.Applied || redoneSubset.NoticeCode != "" ||
		redoneSubset.TargetNodeID != srcB.Node.ID || redoneSubset.OpensConfig {
		t.Fatalf("subset redo = %#v err=%v", redoneSubset, err)
	}

	// 全部漂移（非删除）：消费死项，返回 reference_changed_skipped
	if err := f.nodes.RemoveNodeReference(ctx, srcB.Node.ID, t3.Node.ID); err != nil {
		t.Fatal(err)
	}
	drifted, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || drifted.Applied || drifted.NoticeCode != undo.NoticeReferenceChangedSkipped || drifted.State.CanUndo {
		t.Fatalf("all drifted undo = %#v err=%v", drifted, err)
	}

	// 接收源已删：消费死项，返回 targets_unavailable_skipped
	srcC := mustCreateCanvasNode(t, f, proj.ID, "image", 0, 360)
	t4 := mustCreateCanvasNode(t, f, proj.ID, "image", 200, 360)
	if err := f.nodes.AddNodeReference(ctx, srcC.Node.ID, t4.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.ClearProject(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RewireNodeReferences(ctx, srcC.Node.ID, srcB.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.DeleteNode(ctx, srcC.Node.ID); err != nil {
		t.Fatal(err)
	}
	sourceGone, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || sourceGone.Applied || sourceGone.NoticeCode != undo.NoticeTargetsUnavailableSkipped || sourceGone.State.CanUndo {
		t.Fatalf("source gone undo = %#v err=%v", sourceGone, err)
	}
}

func TestRewireInteroperatesWithPromptEditConfigUndoGuard(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	provider := createTimelineProvider(t, f, "提示词守卫账号")
	proj := f.createProject(t, "改接与提示词撤销往返")

	srcA := mustCreateCanvasNode(t, f, proj.ID, "image", 0, 0)
	srcB := mustCreateCanvasNode(t, f, proj.ID, "image", 0, 120)
	dst := mustCreateCanvasNode(t, f, proj.ID, "video", 200, 0)
	cfg, _ := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	cfg.ProviderID, cfg.ModelID, cfg.InputMode = provider.ID, "MiniMax-H3", "omni-reference"
	if _, err := f.nodes.SaveNodeConfig(ctx, dst.Node.ID, cfg); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcA.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	slotID := wireSlotsOf(t, f, dst.Node.ID)[0].ID
	if err := f.undo.ClearProject(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}

	// 1. 改接前编辑提示词引用 @slotID（期望来源 s -> srcA）
	basePrompt := []generation.PromptToken{{Type: generation.PromptTokenTypeRef, SlotID: slotID}}
	afterPrompt1 := []generation.PromptToken{
		{Type: generation.PromptTokenTypeRef, SlotID: slotID},
		{Type: generation.PromptTokenTypeText, Text: " 镜头"},
	}
	rev1 := configRevision(t, f, dst.Node.ID)
	if _, err := f.undo.CommitPromptEdit(ctx, dst.Node.ID, rev1, generation.PromptTokensFromText("初始"), basePrompt); err != nil {
		t.Fatal(err)
	}
	// 2. 批量改接 srcA -> srcB（保持 slotID）
	if _, err := f.undo.RewireNodeReferences(ctx, srcA.Node.ID, srcB.Node.ID); err != nil {
		t.Fatal(err)
	}
	// 3. 改接后再次编辑提示词（期望来源 s -> srcB）
	rev2 := configRevision(t, f, dst.Node.ID)
	if _, err := f.undo.CommitPromptEdit(ctx, dst.Node.ID, rev2, basePrompt, afterPrompt1); err != nil {
		t.Fatal(err)
	}

	// 逆序全部撤销：提示词2 -> 改接 -> 提示词1 均满足 ExpectedPromptSlotSources
	u3, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !u3.Applied || u3.Kind != undo.KindEditConfig {
		t.Fatalf("undo prompt2 = %#v err=%v", u3, err)
	}
	u2, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !u2.Applied || u2.Kind != undo.KindRewireReferences {
		t.Fatalf("undo rewire = %#v err=%v", u2, err)
	}
	u1, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !u1.Applied || u1.Kind != undo.KindEditConfig {
		t.Fatalf("undo prompt1 = %#v err=%v", u1, err)
	}
	cfgFinal, _ := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if !generation.PromptTokensEqual(cfgFinal.Prompt, generation.PromptTokensFromText("初始")) {
		t.Fatalf("prompt after full undo = %#v", cfgFinal.Prompt)
	}

	// 对称全部重做：提示词1 -> 改接 -> 提示词2
	r1, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !r1.Applied || r1.Kind != undo.KindEditConfig {
		t.Fatalf("redo prompt1 = %#v err=%v", r1, err)
	}
	r2, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !r2.Applied || r2.Kind != undo.KindRewireReferences {
		t.Fatalf("redo rewire = %#v err=%v", r2, err)
	}
	r3, err := f.undo.Redo(ctx, proj.ID)
	if err != nil || !r3.Applied || r3.Kind != undo.KindEditConfig {
		t.Fatalf("redo prompt2 = %#v err=%v", r3, err)
	}
	cfgRedone, _ := f.nodes.GetNodeConfig(ctx, dst.Node.ID)
	if !generation.PromptTokensEqual(cfgRedone.Prompt, afterPrompt1) ||
		cfgRedone.References[0].ID != slotID ||
		cfgRedone.References[0].SourceNodeID != srcB.Node.ID {
		t.Fatalf("config after full redo = %#v", cfgRedone)
	}
}

func mustCreateCanvasNode(t *testing.T, f *undoFixture, projectID, kind string, x, y float64) project.CanvasNode {
	t.Helper()
	res, err := f.projects.CreateCanvasNode(f.ctx, projectID, kind, x, y)
	if err != nil {
		t.Fatal(err)
	}
	return res
}
