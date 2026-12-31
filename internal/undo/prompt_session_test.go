package undo_test

import (
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/undo"
)

func seedPromptConfig(t *testing.T, f *undoFixture, nodeID, providerID, prompt string) node.NodeConfig {
	t.Helper()
	saved, err := f.nodes.UpdateNodeConfig(f.ctx, nodeID, node.NodeConfigPatch{
		ProviderID: &providerID,
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("reference"),
		Prompt:     promptTokensPtr(prompt),
		Params:     map[string]string{"aspect_ratio": "1:1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func TestUndoCommitPromptEditSessionLifecycle(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "提示词会话账号")
	proj := f.createProject(t, "提示词会话")
	target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	initial := seedPromptConfig(t, f, target.ID, provider.ID, "基线 A")
	baseline := generation.PromptTokensFromText("基线 A")
	final := generation.PromptTokensFromText("最终 B")

	var (
		eventsMu      sync.Mutex
		undoEvents    []platform.Change
		nodeEvents    int
		unsubscribeFn = f.changes.Subscribe(func(change platform.Change) {
			eventsMu.Lock()
			defer eventsMu.Unlock()
			if change.Resource == platform.UndoResource && change.ID == proj.ID {
				undoEvents = append(undoEvents, change)
			}
			if change.Resource == platform.NodeResource && change.ID == target.ID && change.Kind == "updated" {
				nodeEvents++
			}
		})
	)
	defer unsubscribeFn()
	undoEventCount := func() int {
		eventsMu.Lock()
		defer eventsMu.Unlock()
		return len(undoEvents)
	}

	// 1. 正常净变更：写库递增 revision，入栈单条 edit_config 并发布 UndoResource
	saved, err := f.undo.CommitPromptEdit(f.ctx, target.ID, initial.Revision, baseline, final)
	if err != nil || saved.Revision != initial.Revision+1 || promptText(saved.Prompt) != "最终 B" {
		t.Fatalf("CommitPromptEdit = %#v, err=%v", saved, err)
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || state.Depth != 1 || state.NextKind != undo.KindEditConfig || state.HeadCommandID == "" {
		t.Fatalf("state after commit = %#v, err=%v", state, err)
	}
	if undoEventCount() != 1 {
		t.Fatalf("undo push events = %d, want 1", undoEventCount())
	}
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindEditConfig ||
		res.TargetNodeID != target.ID || !res.OpensConfig {
		t.Fatalf("undo prompt edit = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || promptText(restored.Prompt) != "基线 A" {
		t.Fatalf("restored prompt = %#v, err=%v", restored, err)
	}

	// 2. 草稿自动保存（纯提示词补丁）已写入最终值后，CommitPromptEdit 不再写库但按基线压入单条撤销步骤
	autoSaved := generation.PromptTokensFromText("自动保存 B")
	if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		ExpectedRevision: intPtr(restored.Revision),
		Prompt:           &autoSaved,
	}); err != nil {
		t.Fatal(err)
	}
	afterAutoSave, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	nodeEventsBefore := nodeEvents
	eventsBefore := undoEventCount()
	committedDraft, err := f.undo.CommitPromptEdit(f.ctx, target.ID, afterAutoSave.Revision, baseline, autoSaved)
	if err != nil || committedDraft.Revision != afterAutoSave.Revision || nodeEvents != nodeEventsBefore {
		t.Fatalf("CommitPromptEdit after draft = %#v events=%d, err=%v", committedDraft, nodeEvents-nodeEventsBefore, err)
	}
	if undoEventCount() != eventsBefore+1 {
		t.Fatalf("draft commit undo events = %d, want %d", undoEventCount(), eventsBefore+1)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindEditConfig {
		t.Fatalf("undo draft prompt edit = %#v, err=%v", res, err)
	}
	reverted, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || promptText(reverted.Prompt) != "基线 A" {
		t.Fatalf("reverted draft prompt = %#v, err=%v", reverted, err)
	}

	// 3. 基线 A -> 自动保存 B -> 本地撤销回 A -> 结算：先确保 A 落盘，再判定净变更为零不入栈
	if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		ExpectedRevision: intPtr(reverted.Revision),
		Prompt:           &autoSaved,
	}); err != nil {
		t.Fatal(err)
	}
	afterSecondDraft, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	stateBefore := mustUndoState(t, f, proj.ID)
	eventsBefore = undoEventCount()
	nodeEventsBefore = nodeEvents
	revertedSaved, err := f.undo.CommitPromptEdit(f.ctx, target.ID, afterSecondDraft.Revision, baseline, baseline)
	if err != nil {
		t.Fatal(err)
	}
	if revertedSaved.Revision != afterSecondDraft.Revision+1 || promptText(revertedSaved.Prompt) != "基线 A" {
		t.Fatalf("reverted commit = %#v", revertedSaved)
	}
	if nodeEvents != nodeEventsBefore+1 {
		t.Fatalf("reverted commit node events = %d, want 1", nodeEvents-nodeEventsBefore)
	}
	if undoEventCount() != eventsBefore {
		t.Fatalf("baseline==final commit published undo event: %d -> %d", eventsBefore, undoEventCount())
	}
	stateAfter := mustUndoState(t, f, proj.ID)
	if stateAfter.Depth != stateBefore.Depth || stateAfter.HeadCommandID != stateBefore.HeadCommandID {
		t.Fatalf("baseline==final commit changed stack: before=%#v after=%#v", stateBefore, stateAfter)
	}
	persisted, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || promptText(persisted.Prompt) != "基线 A" {
		t.Fatalf("baseline==final did not persist restored prompt: %#v, err=%v", persisted, err)
	}

	// 4. 过期 expectedRevision 返回冲突且不覆盖外部变更
	staleResult, err := f.undo.CommitPromptEdit(f.ctx, target.ID, afterSecondDraft.Revision, baseline, generation.PromptTokensFromText("迟到会话"))
	if !errors.Is(err, node.ErrConfigRevisionConflict) || staleResult.Revision != 0 {
		t.Fatalf("stale commit = %#v, err=%v", staleResult, err)
	}
	if stateAfterStale := mustUndoState(t, f, proj.ID); stateAfterStale.HeadCommandID != stateAfter.HeadCommandID {
		t.Fatalf("stale commit changed stack: %#v", stateAfterStale)
	}
	if current, err := f.nodes.GetNodeConfig(f.ctx, target.ID); err != nil || promptText(current.Prompt) != "基线 A" {
		t.Fatalf("stale commit mutated prompt: %#v, err=%v", current, err)
	}

	// 5. 任务锁定期间拒绝写库与入栈
	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('prompt-session-lock',?,?,'image',?,'image-01','reference','x','{}','running',?,?)`,
		Args: []any{proj.ID, target.ID, provider.ID, now, now},
	}}); err != nil {
		t.Fatal(err)
	}
	eventsBefore = undoEventCount()
	if _, err := f.undo.CommitPromptEdit(f.ctx, target.ID, persisted.Revision, baseline, final); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked commit err = %v, want ErrNodeLocked", err)
	}
	if undoEventCount() != eventsBefore {
		t.Fatalf("locked commit published undo event")
	}
	if stateLocked := mustUndoState(t, f, proj.ID); stateLocked.HeadCommandID != stateAfter.HeadCommandID {
		t.Fatalf("locked commit changed stack: %#v", stateLocked)
	}
}

func mustUndoState(t *testing.T, f *undoFixture, projectID string) undo.StackState {
	t.Helper()
	state, err := f.undo.State(f.ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	return state
}

func TestUndoCommitPromptEditChainsAfterVersionSwitchWithConfig(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "版本提示词链账号")
	proj := f.createProject(t, "版本提示词链")
	target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	v1Asset := f.importPNG(t, proj.ID, "chain-v1.png", 1)
	v2Asset := f.importPNG(t, proj.ID, "chain-v2.png", 2)
	f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-1", proj.ID+"-task-1", 1, v1Asset, provider.ID, "image-01", "reference", "版本一提示词")
	f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-2", proj.ID+"-task-2", 2, v2Asset, provider.ID, "image-01", "reference", "版本二提示词")
	draft := seedPromptConfig(t, f, target.ID, provider.ID, "草稿提示词")

	switched, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, proj.ID+"-ver-1", true, int64(draft.Revision), "[]")
	if err != nil || switched.UndoCommandID == "" {
		t.Fatalf("switch version with config = %#v, err=%v", switched, err)
	}
	baseline := generation.PromptTokensFromText("版本一提示词")
	edited := generation.PromptTokensFromText("切换后手动改的提示词")
	if _, err := f.undo.CommitPromptEdit(f.ctx, target.ID, switched.ApplyResult.Config.Revision, baseline, edited); err != nil {
		t.Fatal(err)
	}

	// 第 1 次撤销：只撤回提示词修改并保留 V1
	first, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !first.Applied || first.Kind != undo.KindEditConfig || first.TargetNodeID != target.ID {
		t.Fatalf("first undo = %#v, err=%v", first, err)
	}
	gotNode, err := f.nodes.GetNode(f.ctx, target.ID)
	if err != nil || gotNode.SelectedVersionID != proj.ID+"-ver-1" || gotNode.CurrentAssetID != v1Asset.ID {
		t.Fatalf("after prompt undo node = %#v, err=%v", gotNode, err)
	}
	gotConfig, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || promptText(gotConfig.Prompt) != "版本一提示词" {
		t.Fatalf("after prompt undo config = %#v, err=%v", gotConfig, err)
	}

	// 第 2 次撤销：撤回 V1 版本切换与配置应用，回到 V2 与草稿提示词
	second, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !second.Applied || second.Kind != undo.KindSelectVersionWithConfig || !second.OpensConfig {
		t.Fatalf("second undo = %#v, err=%v", second, err)
	}
	gotNode, err = f.nodes.GetNode(f.ctx, target.ID)
	if err != nil || gotNode.SelectedVersionID != proj.ID+"-ver-2" || gotNode.CurrentAssetID != v2Asset.ID {
		t.Fatalf("after version undo node = %#v, err=%v", gotNode, err)
	}
	gotConfig, err = f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || promptText(gotConfig.Prompt) != "草稿提示词" {
		t.Fatalf("after version undo config = %#v, err=%v", gotConfig, err)
	}
}

func TestUndoCommitPromptEditConcurrentWritesPushInCommitOrder(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "提示词并发账号")
	proj := f.createProject(t, "提示词并发")
	nodeA, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	nodeB, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	seedPromptConfig(t, f, nodeA.ID, provider.ID, "甲初始")
	seedPromptConfig(t, f, nodeB.ID, provider.ID, "乙初始")

	firstPublished := make(chan struct{})
	releaseFirst := make(chan struct{})
	var once sync.Once
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.NodeResource || change.ID != nodeA.ID || change.Kind != "updated" {
			return
		}
		once.Do(func() {
			close(firstPublished)
			<-releaseFirst
		})
	})
	defer unsub()

	firstDone := make(chan error, 1)
	go func() {
		_, err := f.undo.CommitPromptEdit(
			f.ctx, nodeA.ID, 1,
			generation.PromptTokensFromText("甲初始"),
			generation.PromptTokensFromText("甲提交"),
		)
		firstDone <- err
	}()
	<-firstPublished

	secondDone := make(chan error, 1)
	go func() {
		_, err := f.undo.UpdateNodeConfig(f.ctx, nodeB.ID, node.NodeConfigPatch{
			Params: map[string]string{"aspect_ratio": "16:9"},
		})
		secondDone <- err
	}()
	close(releaseFirst)

	if err := <-firstDone; err != nil {
		t.Fatalf("prompt commit = %v", err)
	}
	if err := <-secondDone; err != nil {
		t.Fatalf("concurrent write = %v", err)
	}
	firstUndo, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !firstUndo.Applied || firstUndo.Kind != undo.KindEditConfig || firstUndo.TargetNodeID != nodeB.ID {
		t.Fatalf("first undo should reverse concurrent write: %#v, err=%v", firstUndo, err)
	}
	secondUndo, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !secondUndo.Applied || secondUndo.Kind != undo.KindEditConfig || secondUndo.TargetNodeID != nodeA.ID {
		t.Fatalf("second undo should reverse prompt commit: %#v, err=%v", secondUndo, err)
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeA.ID)
	if err != nil || promptText(config.Prompt) != "甲初始" {
		t.Fatalf("prompt after undo = %#v, err=%v", config, err)
	}
}
