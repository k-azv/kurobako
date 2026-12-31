package undo_test

import (
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

func assertNodeLayout(t *testing.T, f *undoFixture, projectID, nodeID string, want project.NodeLayout) {
	t.Helper()
	got, err := f.projects.GetCanvasLayouts(f.ctx, projectID, []string{nodeID})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0] != want {
		t.Fatalf("layout = %#v, want [%#v]", got, want)
	}
}

func TestResizeNodeUndoRedoRoundTripAndTaskLockCompatibility(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "缩放撤销重做")
	imgNode, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.projects.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: imgNode.Node.ID, X: 10, Y: 20, ZIndex: 7},
	}); err != nil {
		t.Fatal(err)
	}

	// 先产生一条旧操作并撤销，确保重做栈非空，用于验证无变更或失败写入不清空重做栈
	if _, err := f.undo.RenameNode(f.ctx, imgNode.Node.ID, "旧名"); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
		t.Fatalf("seed undo rename = %#v err=%v", res, err)
	}

	// 零变更与越界失败不得入栈也不得清空重做栈
	if err := f.undo.UpdateNodeLayout(f.ctx, proj.ID, project.NodeLayoutUpdate{
		ID: imgNode.Node.ID, X: 10, Y: 20, Width: 224, Height: 126,
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.UpdateNodeLayout(f.ctx, proj.ID, project.NodeLayoutUpdate{
		ID: imgNode.Node.ID, X: 10, Y: 20, Width: 100, Height: 56.25,
	}); err == nil {
		t.Fatal("expected invalid_canvas_layout error")
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || state.CanUndo || !state.CanRedo || state.RedoDepth != 1 {
		t.Fatalf("state after no-op and error = %#v err=%v", state, err)
	}

	// 实际缩放写入入栈并清空重做栈，z_index 保持 7 不变
	resized := project.NodeLayoutUpdate{ID: imgNode.Node.ID, X: -90, Y: -36.25, Width: 324, Height: 182.25}
	if err := f.undo.UpdateNodeLayout(f.ctx, proj.ID, resized); err != nil {
		t.Fatal(err)
	}
	state, err = f.undo.State(f.ctx, proj.ID)
	if err != nil || !state.CanUndo || state.Depth != 1 || state.NextKind != undo.KindResizeNode ||
		state.CanRedo || state.RedoDepth != 0 {
		t.Fatalf("state after resize = %#v err=%v", state, err)
	}

	// 任务锁期间仍允许继续调整、撤销与重做
	provider := createTimelineProvider(t, f, "缩放锁账号")
	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('resize-lock-task',?,?,'image',?,'image-01','text','x','{}','running',?,?)`,
		Args: []any{proj.ID, imgNode.Node.ID, provider.ID, now, now},
	}}); err != nil {
		t.Fatal(err)
	}

	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindResizeNode ||
		undone.TargetNodeID != imgNode.Node.ID || undone.OpensConfig ||
		undone.State.NextRedoKind != undo.KindResizeNode {
		t.Fatalf("undo resize = %#v err=%v", undone, err)
	}
	assertNodeLayout(t, f, proj.ID, imgNode.Node.ID, project.NodeLayout{
		ID: imgNode.Node.ID, X: 10, Y: 20, Width: 224, Height: 126, ZIndex: 7,
	})

	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindResizeNode ||
		redone.TargetNodeID != imgNode.Node.ID || redone.OpensConfig ||
		redone.State.NextKind != undo.KindResizeNode {
		t.Fatalf("redo resize = %#v err=%v", redone, err)
	}
	assertNodeLayout(t, f, proj.ID, imgNode.Node.ID, project.NodeLayout{
		ID: imgNode.Node.ID, X: -90, Y: -36.25, Width: 324, Height: 182.25, ZIndex: 7,
	})
}

func TestResizeNodeCrossTypeInterleavingAndDeletedTargetSkip(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "跨类型交错缩放")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "audio", 10, 20)
	if err != nil {
		t.Fatal(err)
	}

	// audio 改宽 (height 仍为 64) -> 切 text -> text 拉伸 (height=240) -> 移动
	if err := f.undo.UpdateNodeLayout(f.ctx, proj.ID, project.NodeLayoutUpdate{
		ID: created.Node.ID, X: 10, Y: 20, Width: 360, Height: 64,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.ChangeNodeType(f.ctx, created.Node.ID, "text"); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.UpdateNodeLayout(f.ctx, proj.ID, project.NodeLayoutUpdate{
		ID: created.Node.ID, X: 10, Y: 20, Width: 420, Height: 240,
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: created.Node.ID, X: 80, Y: 90, ZIndex: 5},
	}); err != nil {
		t.Fatal(err)
	}

	// 连续撤销 4 步并重做 4 步不卡死（内部恢复路径兼容 text<->audio 历史 height=64/240）
	for step := range 4 {
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied {
			t.Fatalf("undo step %d = %#v err=%v", step, res, err)
		}
	}
	assertNodeLayout(t, f, proj.ID, created.Node.ID, project.NodeLayout{
		ID: created.Node.ID, X: 10, Y: 20, Width: 224, Height: 64, ZIndex: created.ZIndex,
	})
	for step := range 4 {
		res, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !res.Applied {
			t.Fatalf("redo step %d = %#v err=%v", step, res, err)
		}
	}
	assertNodeLayout(t, f, proj.ID, created.Node.ID, project.NodeLayout{
		ID: created.Node.ID, X: 80, Y: 90, Width: 420, Height: 240, ZIndex: 5,
	})

	// 目标节点被外部删除后，撤销 resize_node 返回 targets_unavailable_skipped 并消耗死项
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{created.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	// 先撤掉 move，再撤 resize
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || res.Applied || res.NoticeCode != undo.NoticeTargetsUnavailableSkipped {
		t.Fatalf("undo deleted move = %#v err=%v", res, err)
	}
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || res.Applied || res.NoticeCode != undo.NoticeTargetsUnavailableSkipped || res.State.Depth != 2 {
		t.Fatalf("undo deleted resize = %#v err=%v", res, err)
	}
}

func TestResizeNodeEmptyImageToAudioCrossTypeRoundTrip(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "空图切音频缩放")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 15, 25)
	if err != nil {
		t.Fatal(err)
	}

	// 空图片 224×126 切换为 audio 不改写 canvas_nodes，再将音频宽度调至 360（持久化 height=64）
	if _, err := f.undo.ChangeNodeType(f.ctx, created.Node.ID, "audio"); err != nil {
		t.Fatal(err)
	}
	assertNodeLayout(t, f, proj.ID, created.Node.ID, project.NodeLayout{
		ID: created.Node.ID, X: 15, Y: 25, Width: 224, Height: 126, ZIndex: created.ZIndex,
	})
	if err := f.undo.UpdateNodeLayout(f.ctx, proj.ID, project.NodeLayoutUpdate{
		ID: created.Node.ID, X: 15, Y: 25, Width: 360, Height: 64,
	}); err != nil {
		t.Fatal(err)
	}

	// 连续撤销 2 步回到 image 224×126，再连续重做 2 步回到 audio 360×64，不触发边界校验错误
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindResizeNode {
		t.Fatalf("undo audio resize = %#v err=%v", res, err)
	}
	assertNodeLayout(t, f, proj.ID, created.Node.ID, project.NodeLayout{
		ID: created.Node.ID, X: 15, Y: 25, Width: 224, Height: 126, ZIndex: created.ZIndex,
	})
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindChangeNodeType {
		t.Fatalf("undo type change = %#v err=%v", res, err)
	}
	if nodeRecord, err := f.nodes.GetNode(f.ctx, created.Node.ID); err != nil || nodeRecord.Type != "image" {
		t.Fatalf("restored node type = %#v err=%v", nodeRecord.Type, err)
	}

	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindChangeNodeType {
		t.Fatalf("redo type change = %#v err=%v", res, err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindResizeNode {
		t.Fatalf("redo audio resize = %#v err=%v", res, err)
	}
	assertNodeLayout(t, f, proj.ID, created.Node.ID, project.NodeLayout{
		ID: created.Node.ID, X: 15, Y: 25, Width: 360, Height: 64, ZIndex: created.ZIndex,
	})
}
