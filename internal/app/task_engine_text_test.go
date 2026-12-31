package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestAssembledTextOverwriteUndoRestoresOldScript(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeSSEChatStream(w, "生成的新剧本")
	}))
	t.Cleanup(srv.Close)
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "文本覆写撤销"))(t)
	cn := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	downstream := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 200, 0))(t)
	if _, err := s.Nodes.UpdateTextNodeBody(ctx, cn.Node.ID, "旧剧本正文"); err != nil {
		t.Fatal(err)
	}
	if err := s.Nodes.AddNodeReference(ctx, cn.Node.ID, downstream.Node.ID); err != nil {
		t.Fatal(err)
	}
	provider, modelID := createTextProvider(t, s, "文本撤销账号", srv.URL)
	saveConfig(t, s, cn.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "续写剧本", nil)

	task := must(s.Nodes.SubmitNodeTask(ctx, cn.Node.ID))(t)
	finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" {
		t.Fatalf("finished task = %#v", finished)
	}
	generated := must(s.Nodes.GetNode(ctx, cn.Node.ID))(t)
	if generated.TextBody != "生成的新剧本" || generated.CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("generated node = %#v", generated)
	}
	downstreamAfter := must(s.Nodes.GetNode(ctx, downstream.Node.ID))(t)
	if len(downstreamAfter.NodeReferences) != 1 || downstreamAfter.NodeReferences[0].CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("downstream after generation = %#v", downstreamAfter.NodeReferences)
	}
	// RecordTextOverwrite runs right after releasing taskMu/WithWrite following the succeeded commit.
	testkit.Eventually(t, 5*time.Second, "undo state registered after text overwrite", func() bool {
		cur, err := s.Undo.State(ctx, proj.ID)
		return err == nil && cur.CanUndo && cur.Depth == 1 && cur.NextKind == undo.KindTextBody
	})
	result := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !result.Applied || result.Kind != undo.KindTextBody || result.TargetNodeID != cn.Node.ID || result.OpensConfig {
		t.Fatalf("undo result = %#v", result)
	}
	restored := must(s.Nodes.GetNode(ctx, cn.Node.ID))(t)
	if restored.TextBody != "旧剧本正文" {
		t.Fatalf("restored body = %#v", restored)
	}
	downstreamRestored := must(s.Nodes.GetNode(ctx, downstream.Node.ID))(t)
	if len(downstreamRestored.NodeReferences) != 1 ||
		downstreamRestored.NodeReferences[0].CurrentAssetID != restored.CurrentAssetID {
		t.Fatalf("downstream after undo = %#v, node = %#v", downstreamRestored.NodeReferences, restored)
	}
	second := must(s.Undo.Undo(ctx, proj.ID))(t)
	if second.Applied || second.State.CanUndo {
		t.Fatalf("second undo = %#v", second)
	}
}

func TestAssembledTextOverwriteClearsRedoAndRedoRestoresGeneratedBody(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeSSEChatStream(w, "生成的新剧本")
	}))
	t.Cleanup(srv.Close)
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "文本覆写重做"))(t)
	cn := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	holder := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 200, 0))(t)
	oldNode := must(s.Nodes.UpdateTextNodeBody(ctx, cn.Node.ID, "旧剧本正文"))(t)
	oldAssetID := oldNode.CurrentAssetID
	mustExec(t, s.Store, sqlite.Statement{
		SQL:  `UPDATE nodes SET current_asset_id=?, type_locked=1 WHERE id=?`,
		Args: []any{oldAssetID, holder.Node.ID},
	})
	if _, err := s.Undo.RenameNode(ctx, cn.Node.ID, "覆写前名称"); err != nil {
		t.Fatal(err)
	}
	undoneRename := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undoneRename.Applied || !undoneRename.State.CanRedo || undoneRename.State.RedoDepth != 1 ||
		undoneRename.State.NextRedoKind != undo.KindRenameNode {
		t.Fatalf("seed redo before overwrite = %#v", undoneRename)
	}
	provider, modelID := createTextProvider(t, s, "文本覆写重做账号", srv.URL)
	saveConfig(t, s, cn.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "续写重做", nil)

	task := must(s.Nodes.SubmitNodeTask(ctx, cn.Node.ID))(t)
	finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" ||
		finished.OutputAssetID == oldAssetID {
		t.Fatalf("finished task = %#v, want new copy-on-write output distinct from %s", finished, oldAssetID)
	}
	generated := must(s.Nodes.GetNode(ctx, cn.Node.ID))(t)
	if generated.TextBody != "生成的新剧本" || generated.CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("generated node = %#v", generated)
	}
	held := must(s.Nodes.GetNode(ctx, holder.Node.ID))(t)
	if held.CurrentAssetID != oldAssetID || held.TextBody != "旧剧本正文" {
		t.Fatalf("shared old asset mutated = %#v", held)
	}
	// WithProjectExecLock pushes the text_body undo entry after commit releases taskMu and the SQLite write tx.
	testkit.Eventually(t, 5*time.Second, "undo state registered after text overwrite clears redo", func() bool {
		state, err := s.Undo.State(ctx, proj.ID)
		return err == nil && state.CanUndo && state.Depth == 1 && state.NextKind == undo.KindTextBody &&
			!state.CanRedo && state.RedoDepth == 0
	})

	undone := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindTextBody || undone.TargetNodeID != cn.Node.ID ||
		undone.OpensConfig || !undone.State.CanRedo || undone.State.RedoDepth != 1 ||
		undone.State.NextRedoKind != undo.KindTextBody {
		t.Fatalf("undo overwrite = %#v", undone)
	}
	restored := must(s.Nodes.GetNode(ctx, cn.Node.ID))(t)
	if restored.TextBody != "旧剧本正文" || restored.CurrentAssetID != oldAssetID {
		t.Fatalf("restored node = %#v", restored)
	}
	redone := must(s.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindTextBody || redone.TargetNodeID != cn.Node.ID ||
		redone.OpensConfig || !redone.State.CanUndo || redone.State.NextKind != undo.KindTextBody {
		t.Fatalf("redo overwrite = %#v", redone)
	}
	redoneNode := must(s.Nodes.GetNode(ctx, cn.Node.ID))(t)
	if redoneNode.TextBody != "生成的新剧本" || redoneNode.CurrentAssetID != finished.OutputAssetID ||
		redoneNode.SelectedVersionID != "" {
		t.Fatalf("redone node = %#v", redoneNode)
	}
}

func TestAssembledTextContentRedoSkipsAfterEmptyAssetGeneration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeSSEChatStream(w, "异步生成正文")
	}))
	t.Cleanup(srv.Close)
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "文本内容重做保护"))(t)
	cn := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	libText := must(s.Libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, Name: "库正文", TextBody: "替换正文",
	}))(t)
	if _, err := s.Undo.FillEmptyTextNodeFromLibraryItem(ctx, cn.Node.ID, libText.ID); err != nil {
		t.Fatal(err)
	}
	undone := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindNodeContent ||
		undone.TargetNodeID != cn.Node.ID || undone.OpensConfig {
		t.Fatalf("undo fill = %#v", undone)
	}
	restored := must(s.Nodes.GetNode(ctx, cn.Node.ID))(t)
	if restored.CurrentAssetID != "" || restored.TextBody != "" {
		t.Fatalf("restored node = %#v", restored)
	}
	provider, modelID := createTextProvider(t, s, "文本内容重做账号", srv.URL)
	saveConfig(t, s, cn.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "异步生成正文", nil)

	task := must(s.Nodes.SubmitNodeTask(ctx, cn.Node.ID))(t)
	finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" {
		t.Fatalf("finished task = %#v", finished)
	}
	generated := must(s.Nodes.GetNode(ctx, cn.Node.ID))(t)
	if generated.CurrentAssetID != finished.OutputAssetID || generated.TextBody != "异步生成正文" {
		t.Fatalf("generated node = %#v", generated)
	}
	state := must(s.Undo.State(ctx, proj.ID))(t)
	if !state.CanRedo || state.RedoDepth != 1 || state.NextRedoKind != undo.KindNodeContent {
		t.Fatalf("state after empty-body generation = %#v", state)
	}
	skipped := must(s.Undo.Redo(ctx, proj.ID))(t)
	if skipped.Applied || skipped.Kind != undo.KindNodeContent ||
		skipped.NoticeCode != undo.NoticeContentChangedSkipped ||
		skipped.TargetNodeID != cn.Node.ID || skipped.OpensConfig {
		t.Fatalf("redo content after generation = %#v", skipped)
	}
	protected := must(s.Nodes.GetNode(ctx, cn.Node.ID))(t)
	if protected.CurrentAssetID != finished.OutputAssetID || protected.TextBody != "异步生成正文" {
		t.Fatalf("generated node clobbered = %#v", protected)
	}
}

func TestAssembledTextEmptyNodeGenerationAndFailureLeaveUndoUntouched(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var failMode atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if failMode.Load() {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			delta, _ := json.Marshal(map[string]any{
				"choices": []any{map[string]any{"delta": map[string]string{"content": "半截正文"}}},
			})
			_, _ = fmt.Fprintf(w, "data: %s\n\n", delta)
			// 未发送完成信号即断开，模拟异常 EOF
			if flusher != nil {
				flusher.Flush()
			}
			return
		}
		writeSSEChatStream(w, "空节点首版正文")
	}))
	t.Cleanup(srv.Close)
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "文本空节点"))(t)
	provider, modelID := createTextProvider(t, s, "文本空节点账号", srv.URL)

	emptyNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	if _, err := s.Undo.RenameNode(ctx, emptyNode.Node.ID, "生成前名称"); err != nil {
		t.Fatal(err)
	}
	undoneRename := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undoneRename.Applied || !undoneRename.State.CanRedo || undoneRename.State.RedoDepth != 1 ||
		undoneRename.State.NextRedoKind != undo.KindRenameNode {
		t.Fatalf("seed redo before empty generation = %#v", undoneRename)
	}
	saveConfig(t, s, emptyNode.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "写第一版", nil)
	task := must(s.Nodes.SubmitNodeTask(ctx, emptyNode.Node.ID))(t)
	finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("empty node task = %#v", finished)
	}
	n := must(s.Nodes.GetNode(ctx, emptyNode.Node.ID))(t)
	if n.TextBody != "空节点首版正文" {
		t.Fatalf("empty node generated = %#v", n)
	}
	state := must(s.Undo.State(ctx, proj.ID))(t)
	if state.Depth != 0 || state.CanUndo || !state.CanRedo || state.RedoDepth != 1 ||
		state.NextRedoKind != undo.KindRenameNode {
		t.Fatalf("first generation altered redo stack: %#v", state)
	}

	failNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 200, 0))(t)
	if _, err := s.Nodes.UpdateTextNodeBody(ctx, failNode.Node.ID, "保留原稿"); err != nil {
		t.Fatal(err)
	}
	saveConfig(t, s, failNode.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "再写一版", nil)
	failMode.Store(true)
	failTask := must(s.Nodes.SubmitNodeTask(ctx, failNode.Node.ID))(t)
	failed := waitTask(t, s.Catalog, failTask.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})
	if failed.ErrorCode != "stream_truncated" {
		t.Fatalf("failed task = %#v", failed)
	}
	preserved := must(s.Nodes.GetNode(ctx, failNode.Node.ID))(t)
	if preserved.TextBody != "保留原稿" {
		t.Fatalf("failed generation mutated node = %#v", preserved)
	}
	state = must(s.Undo.State(ctx, proj.ID))(t)
	if state.Depth != 0 || state.CanUndo || !state.CanRedo || state.RedoDepth != 1 ||
		state.NextRedoKind != undo.KindRenameNode {
		t.Fatalf("failed generation altered redo stack: %#v", state)
	}
}

func TestAssembledTextStreamOutlastsMediaRequestTimeout(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, started, releaseFn := startBlockingTextStream(t, "流式生成完成", true)
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "文本流超时"))(t)
	cn := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	if _, err := s.Nodes.UpdateTextNodeBody(ctx, cn.Node.ID, "原正文"); err != nil {
		t.Fatal(err)
	}
	prov, modelID := createTextProvider(t, s, "流式账号", srv.URL)
	saveConfig(t, s, cn.Node.ID, prov.ID, modelID, generation.NodeKindText, "script", "生成正文", nil)
	task := must(s.Nodes.SubmitNodeTask(ctx, cn.Node.ID))(t)
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("text stream did not start")
	}
	waitStoredTaskStatus(t, s.Store, task.ID, generation.TaskStatusRunning)
	releaseFn()
	finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("text stream task = %#v", finished)
	}
	if detail := must(s.Nodes.GetNode(ctx, cn.Node.ID))(t); detail.TextBody != "流式生成完成" {
		t.Fatalf("node body = %q", detail.TextBody)
	}
}

func TestAssembledTextRevisionPersistsAndDownstreamFollowsAcrossReopen(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeSSEChatStream(w, "修订后正文")
	}))
	t.Cleanup(srv.Close)
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "文本重开"))(t)
	txt := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	down := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	if _, err := s.Nodes.UpdateTextNodeBody(ctx, txt.Node.ID, "修订前正文"); err != nil {
		t.Fatal(err)
	}
	if err := s.Nodes.AddNodeReference(ctx, txt.Node.ID, down.Node.ID); err != nil {
		t.Fatal(err)
	}
	prov, modelID := createTextProvider(t, s, "文本重开账号", srv.URL)
	saveConfig(t, s, txt.Node.ID, prov.ID, modelID, generation.NodeKindText, "script", "生成", nil)
	task := must(s.Nodes.SubmitNodeTask(ctx, txt.Node.ID))(t)
	finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" {
		t.Fatalf("finished = %#v", finished)
	}
	mustOK(t, s.Close())
	reopened := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	detail := must(reopened.Nodes.GetNode(ctx, txt.Node.ID))(t)
	if detail.TextBody != "修订后正文" || detail.CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("reopened text = %#v", detail)
	}
	downAfter := must(reopened.Nodes.GetNode(ctx, down.Node.ID))(t)
	if len(downAfter.NodeReferences) != 1 || downAfter.NodeReferences[0].CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("reopened downstream = %#v", downAfter.NodeReferences)
	}
}

func TestAssembledTextRestartConvergesUncommittedStreamToFailed(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, started, _ := startBlockingTextStream(t, "半截正文", false)
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "文本收敛"))(t)
	txt := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	down := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	if _, err := s.Nodes.UpdateTextNodeBody(ctx, txt.Node.ID, "重启前原正文"); err != nil {
		t.Fatal(err)
	}
	if err := s.Nodes.AddNodeReference(ctx, txt.Node.ID, down.Node.ID); err != nil {
		t.Fatal(err)
	}
	oldNode := must(s.Nodes.GetNode(ctx, txt.Node.ID))(t)
	if oldNode.CurrentAssetID == "" {
		t.Fatal("original text node has no asset")
	}
	prov, modelID := createTextProvider(t, s, "文本收敛账号", srv.URL)
	saveConfig(t, s, txt.Node.ID, prov.ID, modelID, generation.NodeKindText, "script", "生成", nil)
	task := must(s.Nodes.SubmitNodeTask(ctx, txt.Node.ID))(t)
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("text stream did not start")
	}
	waitStoredTaskStatus(t, s.Store, task.ID, generation.TaskStatusRunning)
	s.Store.StopWrites()
	_ = s.Close()

	reopened := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	got := waitTask(t, reopened.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})
	if got.ErrorCode != generation.CodeTextInterruptedOnRestart || got.FinishedAt == 0 ||
		len(got.AllowedActions) != 1 || got.AllowedActions[0] != generation.TaskActionRetry {
		t.Fatalf("reconciled text task = %#v", got)
	}
	if testkit.RowCount(t, reopened.Store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 {
		t.Fatal("reconciled text task retained frozen inputs")
	}
	detail := must(reopened.Nodes.GetNode(ctx, txt.Node.ID))(t)
	if detail.TextBody != "重启前原正文" || detail.CurrentAssetID != oldNode.CurrentAssetID {
		t.Fatalf("reopened text node = %#v", detail)
	}
	downAfter := must(reopened.Nodes.GetNode(ctx, down.Node.ID))(t)
	if len(downAfter.NodeReferences) != 1 || downAfter.NodeReferences[0].CurrentAssetID != oldNode.CurrentAssetID {
		t.Fatalf("reopened downstream = %#v", downAfter.NodeReferences)
	}
	if _, err := reopened.Nodes.UpdateTextNodeBody(ctx, txt.Node.ID, "重启后解锁正文"); err != nil {
		t.Fatalf("reconciled node stayed locked: %v", err)
	}
}
