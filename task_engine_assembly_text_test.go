package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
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
