package undo_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestRedoMoveAndRenameRoundTrip(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "移动与重命名重做")
	nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	nodeB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 30, 40)
	if err != nil {
		t.Fatal(err)
	}

	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: nodeA.Node.ID, X: 110, Y: 120, ZIndex: nodeA.ZIndex},
		{ID: nodeB.Node.ID, X: 130, Y: 140, ZIndex: nodeB.ZIndex + 1},
	}); err != nil {
		t.Fatal(err)
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || !state.CanUndo || state.Depth != 1 || state.NextKind != undo.KindMoveNodes ||
		state.CanRedo || state.RedoDepth != 0 || state.NextRedoKind != "" {
		t.Fatalf("state after move = %#v, err=%v", state, err)
	}

	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindMoveNodes ||
		undone.TargetNodeID != nodeA.Node.ID || undone.OpensConfig ||
		undone.State.CanUndo || undone.State.Depth != 0 ||
		!undone.State.CanRedo || undone.State.RedoDepth != 1 ||
		undone.State.NextRedoKind != undo.KindMoveNodes || undone.State.HeadCommandID != "" {
		t.Fatalf("undo move = %#v, err=%v", undone, err)
	}
	assertPositions(t, f, proj.ID, map[string]project.Position{
		nodeA.Node.ID: {X: 10, Y: 20, ZIndex: nodeA.ZIndex},
		nodeB.Node.ID: {X: 30, Y: 40, ZIndex: nodeB.ZIndex},
	})

	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindMoveNodes ||
		redone.TargetNodeID != nodeA.Node.ID || redone.OpensConfig ||
		!redone.State.CanUndo || redone.State.Depth != 1 || redone.State.NextKind != undo.KindMoveNodes ||
		redone.State.CanRedo || redone.State.RedoDepth != 0 {
		t.Fatalf("redo move = %#v, err=%v", redone, err)
	}
	assertPositions(t, f, proj.ID, map[string]project.Position{
		nodeA.Node.ID: {X: 110, Y: 120, ZIndex: nodeA.ZIndex},
		nodeB.Node.ID: {X: 130, Y: 140, ZIndex: nodeB.ZIndex + 1},
	})

	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindMoveNodes {
		t.Fatalf("second undo move = %#v, err=%v", res, err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindMoveNodes {
		t.Fatalf("second redo move = %#v, err=%v", res, err)
	}

	if _, err := f.undo.RenameNode(f.ctx, nodeA.Node.ID, "手工名称"); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindRenameNode ||
		res.TargetNodeID != nodeA.Node.ID || res.OpensConfig || res.State.NextRedoKind != undo.KindRenameNode {
		t.Fatalf("undo rename = %#v, err=%v", res, err)
	}
	restored, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	restoredNode := findCanvasNode(t, restored, nodeA.Node.ID)
	if restoredNode.Node.Name != nodeA.Node.Name || !restoredNode.Node.NameIsAuto {
		t.Fatalf("rename undo node = %#v", restoredNode.Node)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindRenameNode ||
		res.TargetNodeID != nodeA.Node.ID || res.State.NextKind != undo.KindRenameNode {
		t.Fatalf("redo rename = %#v, err=%v", res, err)
	}
	restored, err = f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	restoredNode = findCanvasNode(t, restored, nodeA.Node.ID)
	if restoredNode.Node.Name != "手工名称" || restoredNode.Node.NameIsAuto {
		t.Fatalf("rename redo node = %#v", restoredNode.Node)
	}

	// 清空回退自动命名与手动命名往返
	if _, err := f.undo.RenameNode(f.ctx, nodeA.Node.ID, ""); err != nil {
		t.Fatal(err)
	}
	autoName, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	autoNode := findCanvasNode(t, autoName, nodeA.Node.ID)
	if !autoNode.Node.NameIsAuto {
		t.Fatalf("clear rename should be auto = %#v", autoNode.Node)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindRenameNode {
		t.Fatalf("undo auto rename = %#v, err=%v", res, err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindRenameNode {
		t.Fatalf("redo auto rename = %#v, err=%v", res, err)
	}
	redoneAuto, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got := findCanvasNode(t, redoneAuto, nodeA.Node.ID).Node; got.Name != autoNode.Node.Name || !got.NameIsAuto {
		t.Fatalf("auto rename redo node = %#v, want %#v", got, autoNode.Node)
	}
}

func TestRedoRenameWorksWhileTaskLockedAndConsumesDeletedNode(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "锁定改名与失效")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	provider := createTimelineProvider(t, f, "锁定改名账号")
	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('rename-lock-task',?,?,'image',?,'image-01','text','x','{}','running',?,?)`,
		Args: []any{proj.ID, created.Node.ID, provider.ID, now, now},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RenameNode(f.ctx, created.Node.ID, "锁定中改名"); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindRenameNode {
		t.Fatalf("locked undo rename = %#v, err=%v", res, err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindRenameNode {
		t.Fatalf("locked redo rename = %#v, err=%v", res, err)
	}
	got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
	if err != nil || got.Name != "锁定中改名" {
		t.Fatalf("locked rename redo node = %#v, err=%v", got, err)
	}

	// 撤销改名后节点被删除，重做返回 node_not_found 并消耗重做条目
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
		t.Fatalf("undo rename before delete = %#v, err=%v", res, err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='failed',finished_at=? WHERE id='rename-lock-task'", Args: []any{now},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{created.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err == nil || res.Applied {
		t.Fatalf("redo deleted rename = %#v, err=%v", res, err)
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || state.CanRedo || state.RedoDepth != 0 || state.NextRedoKind != "" {
		t.Fatalf("state after dead rename redo = %#v, err=%v", state, err)
	}
}

func TestRedoMovePartialAndMissingTargets(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "移动部分缺失")
	nodeA, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	nodeB, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 200, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: nodeA.Node.ID, X: 50, Y: 60, ZIndex: nodeA.ZIndex},
		{ID: nodeB.Node.ID, X: 250, Y: 260, ZIndex: nodeB.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
		t.Fatalf("undo move = %#v, err=%v", res, err)
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeB.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindMoveNodes ||
		redone.TargetNodeID != nodeA.Node.ID || redone.NoticeCode != "" {
		t.Fatalf("partial redo move = %#v, err=%v", redone, err)
	}
	assertPositions(t, f, proj.ID, map[string]project.Position{
		nodeA.Node.ID: {X: 50, Y: 60, ZIndex: nodeA.ZIndex},
	})
	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindMoveNodes || undone.TargetNodeID != nodeA.Node.ID {
		t.Fatalf("partial undo move = %#v, err=%v", undone, err)
	}
	assertPositions(t, f, proj.ID, map[string]project.Position{
		nodeA.Node.ID: {X: 0, Y: 0, ZIndex: nodeA.ZIndex},
	})

	// 全部缺失：目标不可用跳过并消耗重做条目
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: nodeA.Node.ID, X: 80, Y: 90, ZIndex: nodeA.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
		t.Fatalf("undo second move = %#v, err=%v", res, err)
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{nodeA.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	skipped, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || skipped.Applied || skipped.Kind != undo.KindMoveNodes ||
		skipped.NoticeCode != undo.NoticeTargetsUnavailableSkipped ||
		skipped.State.CanRedo || skipped.State.RedoDepth != 0 {
		t.Fatalf("all-missing redo move = %#v, err=%v", skipped, err)
	}
}

func TestRedoSharedCapacityBranchInvalidationAndIsolation(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	projA := f.createProject(t, "双栈容量 A")
	projB := f.createProject(t, "双栈容量 B")
	nodeA, err := f.projects.CreateCanvasNode(f.ctx, projA.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	nodeB, err := f.projects.CreateCanvasNode(f.ctx, projB.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	for i := range undo.DefaultMaxDepth {
		x := float64((i + 1) * 10)
		if err := f.undo.UpdateNodePositions(f.ctx, projA.ID, []project.Position{
			{ID: nodeA.Node.ID, X: x, Y: 0, ZIndex: nodeA.ZIndex},
		}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.undo.RenameNode(f.ctx, nodeB.Node.ID, "项目B改名"); err != nil {
		t.Fatal(err)
	}
	stateA, _ := f.undo.State(f.ctx, projA.ID)
	if stateA.Depth != undo.DefaultMaxDepth || stateA.CanRedo {
		t.Fatalf("stateA full = %#v", stateA)
	}
	for range 60 {
		if res, err := f.undo.Undo(f.ctx, projA.ID); err != nil || !res.Applied {
			t.Fatalf("undo A = %#v, err=%v", res, err)
		}
	}
	stateA, _ = f.undo.State(f.ctx, projA.ID)
	if stateA.Depth != 40 || stateA.RedoDepth != 60 || !stateA.CanRedo {
		t.Fatalf("stateA after 60 undos = %#v", stateA)
	}
	if stateB, _ := f.undo.State(f.ctx, projB.ID); !stateB.CanUndo || stateB.RedoDepth != 0 {
		t.Fatalf("stateB isolated = %#v", stateB)
	}
	if _, err := f.undo.Undo(f.ctx, projB.ID); err != nil {
		t.Fatal(err)
	}
	stateB, _ := f.undo.State(f.ctx, projB.ID)
	if !stateB.CanRedo || stateB.RedoDepth != 1 || stateB.NextRedoKind != undo.KindRenameNode {
		t.Fatalf("stateB after undo = %#v", stateB)
	}
	// 项目 A 新写入清空 A 的 Redo 栈且不影响项目 B 的 Redo 栈
	if err := f.undo.UpdateNodePositions(f.ctx, projA.ID, []project.Position{
		{ID: nodeA.Node.ID, X: 999, Y: 0, ZIndex: nodeA.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	stateA, _ = f.undo.State(f.ctx, projA.ID)
	if stateA.Depth != 41 || stateA.CanRedo || stateA.RedoDepth != 0 {
		t.Fatalf("stateA after new branch = %#v", stateA)
	}
	stateB, _ = f.undo.State(f.ctx, projB.ID)
	if !stateB.CanRedo || stateB.RedoDepth != 1 {
		t.Fatalf("stateB affected by A branch = %#v", stateB)
	}
	// 反向推入上限：清空后推满 100 条且再 undo 全部后可重做 100 条
	if err := f.undo.ClearProject(f.ctx, projA.ID); err != nil {
		t.Fatal(err)
	}
	for i := range undo.DefaultMaxDepth {
		if res, err := f.undo.Redo(f.ctx, projA.ID); err != nil || res.Applied {
			t.Fatalf("redo after clear = %#v, err=%v", res, err)
		}
		if err := f.undo.UpdateNodePositions(f.ctx, projA.ID, []project.Position{
			{ID: nodeA.Node.ID, X: float64(1000 + i), Y: 0, ZIndex: nodeA.ZIndex},
		}); err != nil {
			t.Fatal(err)
		}
	}
	for range undo.DefaultMaxDepth {
		if res, err := f.undo.Undo(f.ctx, projA.ID); err != nil || !res.Applied {
			t.Fatalf("undo full = %#v, err=%v", res, err)
		}
	}
	stateA, _ = f.undo.State(f.ctx, projA.ID)
	if stateA.CanUndo || stateA.Depth != 0 || !stateA.CanRedo || stateA.RedoDepth != undo.DefaultMaxDepth ||
		stateA.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("stateA full redo = %#v", stateA)
	}
	// 清空 A 同时清空双栈并发布一次事件，不影响 B
	var (
		mu     sync.Mutex
		events []platform.Change
	)
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.UndoResource || change.ID != projA.ID {
			return
		}
		mu.Lock()
		events = append(events, change)
		mu.Unlock()
	})
	defer unsub()
	if err := f.undo.ClearProject(f.ctx, projA.ID); err != nil {
		t.Fatal(err)
	}
	stateA, _ = f.undo.State(f.ctx, projA.ID)
	if stateA.CanUndo || stateA.CanRedo || stateA.Depth != 0 || stateA.RedoDepth != 0 {
		t.Fatalf("stateA after clear = %#v", stateA)
	}
	mu.Lock()
	eventCount := len(events)
	mu.Unlock()
	if eventCount != 1 {
		t.Fatalf("clear undo events = %d, want 1", eventCount)
	}
	stateB, _ = f.undo.State(f.ctx, projB.ID)
	if !stateB.CanRedo || stateB.RedoDepth != 1 {
		t.Fatalf("stateB affected by clear A = %#v", stateB)
	}
}

func TestRedoBranchInvalidationBoundariesAndEmptyOrRetryableSettlement(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "分支失效账号")
	proj := f.createProject(t, "分支失效边界")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: created.Node.ID, X: 90, Y: 90, ZIndex: created.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
		t.Fatalf("undo move = %#v, err=%v", res, err)
	}
	state, _ := f.undo.State(f.ctx, proj.ID)
	if !state.CanRedo || state.RedoDepth != 1 {
		t.Fatalf("redo stack before zero-net writes = %#v", state)
	}

	// 零位移移动、重复名称、纯提示词草稿、配置无净变化均不清空 Redo
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: created.Node.ID, X: 0, Y: 0, ZIndex: created.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.RenameNode(f.ctx, created.Node.ID, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, created.Node.ID, node.NodeConfigPatch{
		Prompt: promptTokensPtr("草稿提示词"),
	}); err != nil {
		t.Fatal(err)
	}
	state, _ = f.undo.State(f.ctx, proj.ID)
	if !state.CanRedo || state.RedoDepth != 1 {
		t.Fatalf("redo stack after zero-net writes = %#v", state)
	}

	// 失败/锁定写入不清空 Redo：锁定节点时修改配置失败
	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('branch-lock-task',?,?,'image',?,'image-01','text','x','{}','running',?,?)`,
		Args: []any{proj.ID, created.Node.ID, provider.ID, now, now},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, created.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
	}); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked config err = %v, want ErrNodeLocked", err)
	}
	state, _ = f.undo.State(f.ctx, proj.ID)
	if !state.CanRedo || state.RedoDepth != 1 {
		t.Fatalf("redo stack after locked write = %#v", state)
	}

	// 上下文取消重试：保留源栈顶与对侧栈，不发布事件
	var (
		mu     sync.Mutex
		events []platform.Change
	)
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.UndoResource || change.ID != proj.ID {
			return
		}
		mu.Lock()
		events = append(events, change)
		mu.Unlock()
	})
	defer unsub()
	canceled, cancel := context.WithCancel(f.ctx)
	cancel()
	if res, err := f.undo.Redo(canceled, proj.ID); !errors.Is(err, context.Canceled) || res.Applied {
		t.Fatalf("canceled redo = %#v, err=%v, want context.Canceled", res, err)
	}
	state, _ = f.undo.State(f.ctx, proj.ID)
	if !state.CanRedo || state.RedoDepth != 1 || state.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("state after canceled redo = %#v", state)
	}
	mu.Lock()
	eventCount := len(events)
	mu.Unlock()
	if eventCount != 0 {
		t.Fatalf("canceled redo published %d undo events", eventCount)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindMoveNodes {
		t.Fatalf("retry redo = %#v, err=%v", res, err)
	}

	// 空重做栈返回未应用且不发布事件
	empty, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || empty.Applied || empty.State.CanRedo || empty.State.RedoDepth != 0 {
		t.Fatalf("empty redo = %#v, err=%v", empty, err)
	}
	// edit_config 撤销后将反向条目压入 Redo 栈
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='failed',finished_at=? WHERE id='branch-lock-task'", Args: []any{now},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, created.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: created.Node.ID, X: 150, Y: 160, ZIndex: created.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindMoveNodes ||
		!res.State.CanRedo || res.State.RedoDepth != 1 {
		t.Fatalf("undo move before edit_config = %#v, err=%v", res, err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindEditConfig ||
		!res.State.CanRedo || res.State.RedoDepth != 2 || res.State.NextRedoKind != undo.KindEditConfig {
		t.Fatalf("undo edit_config = %#v, err=%v", res, err)
	}
	// create_node 撤销后将恢复命令压入 Redo 栈
	if res, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0); err != nil {
		t.Fatal(err)
	} else if res.Node.ID == "" {
		t.Fatal("missing created node")
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode ||
		!res.State.CanRedo || res.State.RedoDepth != 1 || res.State.NextRedoKind != undo.KindCreateNode {
		t.Fatalf("undo create_node = %#v, err=%v", res, err)
	}
}

func TestRedoUndoCommandTopOnlyAndUpdatedAt(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "定向撤销与重做")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	markUpdatedAt := func(t *testing.T, projectID string, value int64) {
		t.Helper()
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL:  "UPDATE projects SET updated_at=? WHERE id=?",
			Args: []any{value, projectID},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	projectUpdatedAt := func(t *testing.T, projectID string) int64 {
		t.Helper()
		rec, err := f.projects.GetProject(f.ctx, projectID)
		if err != nil {
			t.Fatal(err)
		}
		return rec.UpdatedAt
	}

	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: created.Node.ID, X: 40, Y: 50, ZIndex: created.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	state, _ := f.undo.State(f.ctx, proj.ID)
	commandID := state.HeadCommandID
	if commandID == "" {
		t.Fatal("missing head command id")
	}
	markUpdatedAt(t, proj.ID, 12345)
	if res, err := f.undo.UndoCommand(f.ctx, proj.ID, commandID); err != nil || !res.Applied ||
		res.CommandID != commandID || !res.State.CanRedo || res.State.RedoDepth != 1 {
		t.Fatalf("UndoCommand = %#v, err=%v", res, err)
	}
	if got := projectUpdatedAt(t, proj.ID); got <= 12345 {
		t.Fatalf("undo updated_at = %d, want > 12345", got)
	}
	// 已进入 Redo 栈的命令定向撤销返回 already_undone_or_expired 且两栈不变
	stale, err := f.undo.UndoCommand(f.ctx, proj.ID, commandID)
	if err != nil || stale.Applied || stale.NoticeCode != undo.NoticeAlreadyUndoneOrExpired ||
		!stale.State.CanRedo || stale.State.RedoDepth != 1 {
		t.Fatalf("UndoCommand on redo entry = %#v, err=%v", stale, err)
	}

	// 跳过守卫（目标全部缺失）不推进项目 updated_at
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: created.Node.ID, X: 80, Y: 90, ZIndex: created.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
		t.Fatalf("undo for guard test = %#v, err=%v", res, err)
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{created.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	markUpdatedAt(t, proj.ID, 54321)
	skipped, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || skipped.Applied || skipped.NoticeCode != undo.NoticeTargetsUnavailableSkipped {
		t.Fatalf("skipped redo = %#v, err=%v", skipped, err)
	}
	if got := projectUpdatedAt(t, proj.ID); got != 54321 {
		t.Fatalf("skipped redo updated_at = %d, want 54321", got)
	}
}

func TestRedoConcurrentClearProjectClearsBothStacks(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "并发清空双栈")
	created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	for round := range 12 {
		if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
			{ID: created.Node.ID, X: float64(round*10 + 10), Y: 0, ZIndex: created.ZIndex},
		}); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo round %d = %#v, err=%v", round, res, err)
		}
		if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
			{ID: created.Node.ID, X: float64(round*10 + 5), Y: 0, ZIndex: created.ZIndex},
		}); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
			t.Fatalf("undo2 round %d = %#v, err=%v", round, res, err)
		}
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _ = f.undo.Redo(f.ctx, proj.ID)
		}()
		go func() {
			defer wg.Done()
			_ = f.undo.ClearProject(f.ctx, proj.ID)
		}()
		wg.Wait()
	}
	if err := f.undo.ClearProject(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || state.CanUndo || state.CanRedo || state.Depth != 0 || state.RedoDepth != 0 {
		t.Fatalf("state after concurrent clear = %#v, err=%v", state, err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || res.Applied {
		t.Fatalf("redo after clear = %#v, err=%v", res, err)
	}
}

func assertPositions(t *testing.T, f *undoFixture, projectID string, want map[string]project.Position) {
	t.Helper()
	ids := make([]string, 0, len(want))
	for id := range want {
		ids = append(ids, id)
	}
	got, err := f.projects.GetCanvasPositions(f.ctx, projectID, ids)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != len(want) {
		t.Fatalf("positions = %#v, want %d entries", got, len(want))
	}
	for _, pos := range got {
		expected := want[pos.ID]
		if pos.X != expected.X || pos.Y != expected.Y || pos.ZIndex != expected.ZIndex {
			t.Fatalf("position %s = %#v, want (%v,%v,%v)", pos.ID, pos, expected.X, expected.Y, expected.ZIndex)
		}
	}
}

func findCanvasNode(t *testing.T, canvas project.Canvas, nodeID string) project.CanvasNode {
	t.Helper()
	for _, entry := range canvas.Nodes {
		if entry.Node.ID == nodeID {
			return entry
		}
	}
	t.Fatalf("canvas node %s not found", nodeID)
	return project.CanvasNode{}
}
