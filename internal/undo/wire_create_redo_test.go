package undo_test

import (
	"errors"
	"math"
	"reflect"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func insertActiveTaskForUndoTest(t *testing.T, f *undoFixture, projectID, nodeID, nodeKind, taskID string) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES(?,?,?,?,'provider','model','mode','','{}','running',1,1)`,
		Args: []any{taskID, projectID, nodeID, nodeKind},
	}}); err != nil {
		t.Fatal(err)
	}
}

func hailuo02UndoProvider(t *testing.T, f *undoFixture) string {
	t.Helper()
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-Hailuo-02", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return provider.ID
}

func TestWireCreateUndoRedoRoundTripAndStackRules(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	pid := hailuo02UndoProvider(t, f)
	proj := f.createProject(t, "拖线创建撤销重做")
	src1, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	src2, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 180)
	if err != nil {
		t.Fatal(err)
	}
	// 制造一个重做项，确认失败调用不清空重做栈，成功创建才清空
	if _, err := f.undo.Undo(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	src2, err = f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 180)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RenameNode(f.ctx, src1.Node.ID, "首帧源"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.Undo(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	stateBefore, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || !stateBefore.CanRedo || stateBefore.RedoDepth != 1 {
		t.Fatalf("state before = %#v, err=%v", stateBefore, err)
	}

	if _, err := f.undo.CreateCanvasNodeWithReferences(f.ctx, proj.ID, "video", math.NaN(), 0, []string{src1.Node.ID}); err == nil {
		t.Fatal("non-finite position succeeded")
	}
	if _, err := f.undo.CreateCanvasNodeWithReferences(f.ctx, proj.ID, "video", 260, 80, []string{"missing-source"}); err == nil {
		t.Fatal("missing source succeeded")
	}
	stateAfterFail, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || stateAfterFail.Depth != stateBefore.Depth || !stateAfterFail.CanRedo || stateAfterFail.RedoDepth != 1 {
		t.Fatalf("state after failed wire create = %#v, want depth=%d redo=1", stateAfterFail, stateBefore.Depth)
	}

	recorder := testkit.NewChangeRecorder(t, f.changes)
	res, err := f.undo.CreateCanvasNodeWithReferences(
		f.ctx, proj.ID, "video", 280, 60, []string{src1.Node.ID, src2.Node.ID},
	)
	if err != nil {
		t.Fatal(err)
	}
	createdID := res.Node.Node.ID
	full, err := f.nodes.GetNode(f.ctx, createdID)
	if err != nil {
		t.Fatal(err)
	}
	if full.Config == nil || full.Config.ProviderID != pid || full.Config.ModelID != "MiniMax-Hailuo-02" ||
		full.Config.InputMode != "first-last-frame" || len(full.Config.References) != 2 ||
		full.Config.References[0].Role != "first_frame" || full.Config.References[1].Role != "last_frame" {
		t.Fatalf("created config = %#v", full.Config)
	}
	stateAfterCreate, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || !stateAfterCreate.CanUndo || stateAfterCreate.NextKind != undo.KindCreateNode ||
		stateAfterCreate.Depth != stateBefore.Depth+1 || stateAfterCreate.CanRedo || stateAfterCreate.RedoDepth != 0 {
		t.Fatalf("state after create = %#v, err=%v", stateAfterCreate, err)
	}
	hasUndoEvent := false
	for _, ev := range recorder.Snapshot() {
		if ev.Resource == platform.UndoResource && ev.ID == proj.ID && ev.Kind == "updated" {
			hasUndoEvent = true
			break
		}
	}
	if !hasUndoEvent {
		t.Fatalf("missing undo resource change event: %#v", recorder.Snapshot())
	}

	// 一步撤销级联删除新节点与全部入边，源节点不受影响
	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindCreateNode || undone.OpensConfig {
		t.Fatalf("undo wire create = %#v, err=%v", undone, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, createdID); err == nil {
		t.Fatal("wired node survived undo")
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM node_references WHERE target_node_id=?", createdID) != 0 {
		t.Fatal("incoming references survived undo")
	}
	if _, err := f.nodes.GetNode(f.ctx, src1.Node.ID); err != nil {
		t.Fatalf("src1 lost: %v", err)
	}
	if _, err := f.nodes.GetNode(f.ctx, src2.Node.ID); err != nil {
		t.Fatalf("src2 lost: %v", err)
	}

	// 一步重做按原 ID、布局、名称、模式配置与持久化 SlotID 精确复活
	restored := assertCreateRedoRestores(t, f, proj.ID, res.Node, full)
	if restored.Config == nil ||
		restored.Config.ProviderID != pid ||
		restored.Config.ModelID != "MiniMax-Hailuo-02" ||
		restored.Config.InputMode != "first-last-frame" ||
		!reflect.DeepEqual(restored.Config.Params, full.Config.Params) ||
		!reflect.DeepEqual(restored.Config.References, full.Config.References) {
		t.Fatalf("restored config = %#v, want %#v", restored.Config, full.Config)
	}

	// 再次撤销与重做保持对称
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
		t.Fatalf("second undo = %#v, err=%v", res, err)
	}
	assertCreateRedoRestores(t, f, proj.ID, res.Node, full)

	// 无成果但存在活跃生成任务：返回 ErrNodeLocked 且保留栈顶可重试
	insertActiveTaskForUndoTest(t, f, proj.ID, createdID, "video", "wire-active-task")
	if _, err := f.undo.Undo(f.ctx, proj.ID); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked undo err = %v, want ErrNodeLocked", err)
	}
	if st, err := f.undo.State(f.ctx, proj.ID); err != nil || !st.CanUndo || st.NextKind != undo.KindCreateNode {
		t.Fatalf("stack top lost after ErrNodeLocked: %#v, err=%v", st, err)
	}

	// 既有生成成果又存在活跃任务时：成果守卫优先，返回 create_skipped_has_outputs 并消耗记录
	insertSucceededTaskForTest(t, f, proj.ID, createdID, "video", "wire-succeeded-task")
	guarded, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || guarded.Applied || guarded.Kind != undo.KindCreateNode ||
		guarded.NoticeCode != undo.NoticeCreateSkippedHasOutputs || guarded.State.CanRedo ||
		guarded.State.Depth != stateBefore.Depth {
		t.Fatalf("guarded undo = %#v, err=%v", guarded, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, createdID); err != nil {
		t.Fatalf("node deleted despite output guard: %v", err)
	}
}

func TestWireCreateRedoWithDeletedSourceSkipsMissingEdge(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	hailuo02UndoProvider(t, f)
	proj := f.createProject(t, "重做部分源节点已删")
	src1, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	src2, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 180)
	if err != nil {
		t.Fatal(err)
	}
	res, err := f.undo.CreateCanvasNodeWithReferences(
		f.ctx, proj.ID, "video", 280, 60, []string{src1.Node.ID, src2.Node.ID},
	)
	if err != nil {
		t.Fatal(err)
	}
	createdID := res.Node.Node.ID
	full, err := f.nodes.GetNode(f.ctx, createdID)
	if err != nil {
		t.Fatal(err)
	}
	survivingSlot := full.Config.References[1]

	if undone, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !undone.Applied {
		t.Fatalf("undo = %#v, err=%v", undone, err)
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{src1.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}

	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindCreateNode ||
		redone.TargetNodeID != createdID || redone.OpensConfig ||
		redone.NoticeCode != undo.NoticeRestoredWithSkipped || redone.NoticeParams == nil ||
		*redone.NoticeParams != (undo.UndoNoticeParams{SkippedEdges: 1}) {
		t.Fatalf("redo with deleted source = %#v, err=%v", redone, err)
	}
	restored, err := f.nodes.GetNode(f.ctx, createdID)
	if err != nil {
		t.Fatal(err)
	}
	if len(restored.NodeReferences) != 1 || restored.NodeReferences[0].SourceNodeID != src2.Node.ID ||
		restored.Config == nil || len(restored.Config.References) != 1 ||
		restored.Config.References[0].ID != survivingSlot.ID ||
		restored.Config.References[0].SourceNodeID != src2.Node.ID ||
		restored.Config.References[0].Role != survivingSlot.Role {
		t.Fatalf("restored node after partial source deletion = %#v, want slot %#v", restored, survivingSlot)
	}

	if undone, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !undone.Applied || undone.Kind != undo.KindCreateNode {
		t.Fatalf("chained undo after partial redo = %#v, err=%v", undone, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, createdID); err == nil {
		t.Fatal("node survived chained undo")
	}
}
