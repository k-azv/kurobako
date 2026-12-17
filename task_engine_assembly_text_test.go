package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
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
	proj := must(s.projects.CreateProject(ctx, "文本覆写撤销"))(t)
	node := must(s.projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	downstream := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 200, 0))(t)
	if _, err := s.nodes.UpdateTextNodeBody(ctx, node.Node.ID, "旧剧本正文"); err != nil {
		t.Fatal(err)
	}
	if err := s.nodes.AddNodeReference(ctx, node.Node.ID, downstream.Node.ID); err != nil {
		t.Fatal(err)
	}
	provider, modelID := createTextProvider(t, s, "文本撤销账号", srv.URL)
	saveConfig(t, s, node.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "续写剧本", nil)

	task := must(s.nodes.SubmitNodeTask(ctx, node.Node.ID))(t)
	finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" {
		t.Fatalf("finished task = %#v", finished)
	}
	generated := must(s.nodes.GetNode(ctx, node.Node.ID))(t)
	if generated.TextBody != "生成的新剧本" || generated.CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("generated node = %#v", generated)
	}
	downstreamAfter := must(s.nodes.GetNode(ctx, downstream.Node.ID))(t)
	if len(downstreamAfter.NodeReferences) != 1 || downstreamAfter.NodeReferences[0].CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("downstream after generation = %#v", downstreamAfter.NodeReferences)
	}
	state := must(s.undo.State(ctx, proj.ID))(t)
	if !state.CanUndo || state.Depth != 1 || state.NextKind != undo.KindTextBody {
		t.Fatalf("undo state after generation = %#v", state)
	}
	result := must((undoAPI{service: s.undo}).Undo(ctx, proj.ID))(t)
	if !result.Applied || result.Kind != undo.KindTextBody || result.TargetNodeID != node.Node.ID || result.OpensConfig {
		t.Fatalf("undo result = %#v", result)
	}
	restored := must(s.nodes.GetNode(ctx, node.Node.ID))(t)
	if restored.TextBody != "旧剧本正文" {
		t.Fatalf("restored body = %#v", restored)
	}
	downstreamRestored := must(s.nodes.GetNode(ctx, downstream.Node.ID))(t)
	if len(downstreamRestored.NodeReferences) != 1 ||
		downstreamRestored.NodeReferences[0].CurrentAssetID != restored.CurrentAssetID {
		t.Fatalf("downstream after undo = %#v, node = %#v", downstreamRestored.NodeReferences, restored)
	}
	second := must(s.undo.Undo(ctx, proj.ID))(t)
	if second.Applied || second.State.CanUndo {
		t.Fatalf("second undo = %#v", second)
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
			// 未发送完成信号即断开，模拟异常 EOF。
			if flusher != nil {
				flusher.Flush()
			}
			return
		}
		writeSSEChatStream(w, "空节点首版正文")
	}))
	t.Cleanup(srv.Close)
	s := openAppServices(t, withFastEngine)
	proj := must(s.projects.CreateProject(ctx, "文本空节点"))(t)
	provider, modelID := createTextProvider(t, s, "文本空节点账号", srv.URL)

	emptyNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	saveConfig(t, s, emptyNode.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "写第一版", nil)
	task := must(s.nodes.SubmitNodeTask(ctx, emptyNode.Node.ID))(t)
	finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("empty node task = %#v", finished)
	}
	node := must(s.nodes.GetNode(ctx, emptyNode.Node.ID))(t)
	if node.TextBody != "空节点首版正文" {
		t.Fatalf("empty node generated = %#v", node)
	}
	if state := must(s.undo.State(ctx, proj.ID))(t); state.Depth != 0 || state.CanUndo {
		t.Fatalf("first generation pushed undo: %#v", state)
	}

	failNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "text", 200, 0))(t)
	if _, err := s.nodes.UpdateTextNodeBody(ctx, failNode.Node.ID, "保留原稿"); err != nil {
		t.Fatal(err)
	}
	saveConfig(t, s, failNode.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "再写一版", nil)
	failMode.Store(true)
	failTask := must(s.nodes.SubmitNodeTask(ctx, failNode.Node.ID))(t)
	failed := waitTask(t, s.catalog, failTask.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})
	if failed.ErrorCode != "stream_truncated" {
		t.Fatalf("failed task = %#v", failed)
	}
	preserved := must(s.nodes.GetNode(ctx, failNode.Node.ID))(t)
	if preserved.TextBody != "保留原稿" {
		t.Fatalf("failed generation mutated node = %#v", preserved)
	}
	if state := must(s.undo.State(ctx, proj.ID))(t); state.Depth != 0 || state.CanUndo {
		t.Fatalf("failed generation pushed undo: %#v", state)
	}
}

func TestAssembledTextStreamOutlastsMediaRequestTimeout(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{})
	release := make(chan struct{})
	var startOnce, releaseOnce sync.Once
	releaseFn := func() { releaseOnce.Do(func() { close(release) }) }
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		delta, _ := json.Marshal(map[string]any{
			"choices": []any{map[string]any{"delta": map[string]string{"content": "流式生成完成"}}},
		})
		_, _ = fmt.Fprintf(w, "data: %s\n\n", delta)
		if flusher != nil {
			flusher.Flush()
		}
		startOnce.Do(func() { close(started) })
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	t.Cleanup(func() {
		releaseFn()
		srv.Close()
	})
	s := openAppServices(t, withFastEngine)
	proj := must(s.projects.CreateProject(ctx, "文本流超时"))(t)
	node := must(s.projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	if _, err := s.nodes.UpdateTextNodeBody(ctx, node.Node.ID, "原正文"); err != nil {
		t.Fatal(err)
	}
	prov, modelID := createTextProvider(t, s, "流式账号", srv.URL)
	saveConfig(t, s, node.Node.ID, prov.ID, modelID, generation.NodeKindText, "script", "生成正文", nil)
	task := must(s.nodes.SubmitNodeTask(ctx, node.Node.ID))(t)
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("text stream did not start")
	}
	waitStoredTaskStatus(t, s.store, task.ID, generation.TaskStatusRunning)
	releaseFn()
	finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("text stream task = %#v", finished)
	}
	if detail := must(s.nodes.GetNode(ctx, node.Node.ID))(t); detail.TextBody != "流式生成完成" {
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
	proj := must(s.projects.CreateProject(ctx, "文本重开"))(t)
	txt := must(s.projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	down := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	if _, err := s.nodes.UpdateTextNodeBody(ctx, txt.Node.ID, "修订前正文"); err != nil {
		t.Fatal(err)
	}
	if err := s.nodes.AddNodeReference(ctx, txt.Node.ID, down.Node.ID); err != nil {
		t.Fatal(err)
	}
	prov, modelID := createTextProvider(t, s, "文本重开账号", srv.URL)
	saveConfig(t, s, txt.Node.ID, prov.ID, modelID, generation.NodeKindText, "script", "生成", nil)
	task := must(s.nodes.SubmitNodeTask(ctx, txt.Node.ID))(t)
	finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" {
		t.Fatalf("finished = %#v", finished)
	}
	if err := closeAssembledServices(s); err != nil {
		t.Fatal(err)
	}
	reopened := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	detail := must(reopened.nodes.GetNode(ctx, txt.Node.ID))(t)
	if detail.TextBody != "修订后正文" || detail.CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("reopened text = %#v", detail)
	}
	downAfter := must(reopened.nodes.GetNode(ctx, down.Node.ID))(t)
	if len(downAfter.NodeReferences) != 1 || downAfter.NodeReferences[0].CurrentAssetID != finished.OutputAssetID {
		t.Fatalf("reopened downstream = %#v", downAfter.NodeReferences)
	}
}

func TestAssembledTextRestartConvergesUncommittedStreamToFailed(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{})
	gate := make(chan struct{})
	var startOnce, gateOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		delta, _ := json.Marshal(map[string]any{
			"choices": []any{map[string]any{"delta": map[string]string{"content": "半截正文"}}},
		})
		_, _ = fmt.Fprintf(w, "data: %s\n\n", delta)
		if flusher != nil {
			flusher.Flush()
		}
		startOnce.Do(func() { close(started) })
		select {
		case <-r.Context().Done():
		case <-gate:
		}
	}))
	t.Cleanup(func() {
		gateOnce.Do(func() { close(gate) })
		srv.Close()
	})
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	proj := must(s.projects.CreateProject(ctx, "文本收敛"))(t)
	txt := must(s.projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	down := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	if _, err := s.nodes.UpdateTextNodeBody(ctx, txt.Node.ID, "重启前原正文"); err != nil {
		t.Fatal(err)
	}
	if err := s.nodes.AddNodeReference(ctx, txt.Node.ID, down.Node.ID); err != nil {
		t.Fatal(err)
	}
	oldNode := must(s.nodes.GetNode(ctx, txt.Node.ID))(t)
	if oldNode.CurrentAssetID == "" {
		t.Fatal("original text node has no asset")
	}
	prov, modelID := createTextProvider(t, s, "文本收敛账号", srv.URL)
	saveConfig(t, s, txt.Node.ID, prov.ID, modelID, generation.NodeKindText, "script", "生成", nil)
	task := must(s.nodes.SubmitNodeTask(ctx, txt.Node.ID))(t)
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("text stream did not start")
	}
	waitStoredTaskStatus(t, s.store, task.ID, generation.TaskStatusRunning)
	s.store.StopWrites()
	_ = closeAssembledServices(s)

	reopened := openAppServicesAt(t, dataDir, dbPath, withFastEngine)
	got := waitTask(t, reopened.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})
	if got.ErrorCode != generation.CodeTextInterruptedOnRestart || got.FinishedAt == 0 ||
		len(got.AllowedActions) != 0 {
		t.Fatalf("reconciled text task = %#v", got)
	}
	if testkit.RowCount(t, reopened.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 {
		t.Fatal("reconciled text task retained frozen inputs")
	}
	detail := must(reopened.nodes.GetNode(ctx, txt.Node.ID))(t)
	if detail.TextBody != "重启前原正文" || detail.CurrentAssetID != oldNode.CurrentAssetID {
		t.Fatalf("reopened text node = %#v", detail)
	}
	downAfter := must(reopened.nodes.GetNode(ctx, down.Node.ID))(t)
	if len(downAfter.NodeReferences) != 1 || downAfter.NodeReferences[0].CurrentAssetID != oldNode.CurrentAssetID {
		t.Fatalf("reopened downstream = %#v", downAfter.NodeReferences)
	}
	if _, err := reopened.nodes.UpdateTextNodeBody(ctx, txt.Node.ID, "重启后解锁正文"); err != nil {
		t.Fatalf("reconciled node stayed locked: %v", err)
	}
}
