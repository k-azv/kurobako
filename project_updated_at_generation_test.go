package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestAssembledProjectUpdatedAtGenerationArchiveAndTaskLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("media_archive_advances", func(t *testing.T) {
		t.Parallel()
		s := openAppServices(t, withFastEngine)
		proj := must(s.projects.CreateProject(ctx, "更新时间-媒体归档"))(t)
		nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
		provider := createMediaProvider(t, s, "归档账号")
		saveConfig(t, s, nodeView.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "归档提示词", nil)
		resetProjectUpdatedAt(t, s, proj.ID)
		task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
		})
		if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" {
			t.Fatalf("media task = %#v", finished)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got <= pastProjectUpdatedAt {
			t.Fatalf("media archive updated_at = %d, want > %d", got, pastProjectUpdatedAt)
		}
	})

	t.Run("text_archive_advances", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			writeSSEChatStream(w, "生成正文")
		}))
		t.Cleanup(srv.Close)
		s := openAppServices(t, withFastEngine)
		proj := must(s.projects.CreateProject(ctx, "更新时间-文本归档"))(t)
		nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
		provider, modelID := createTextProvider(t, s, "文本归档账号", srv.URL)
		saveConfig(t, s, nodeView.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "生成正文", nil)
		resetProjectUpdatedAt(t, s, proj.ID)
		task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
		})
		if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" {
			t.Fatalf("text task = %#v", finished)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got <= pastProjectUpdatedAt {
			t.Fatalf("text archive updated_at = %d, want > %d", got, pastProjectUpdatedAt)
		}
	})

	t.Run("submit_poll_cancel_do_not_advance", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("queued")
		s := openAppServices(t, withFastEngine)
		proj := must(s.projects.CreateProject(ctx, "更新时间-任务轮询"))(t)
		nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
		provider := createMediaProviderAtURL(t, s, "轮询账号", fake.URL())
		saveConfig(t, s, nodeView.Node.ID, provider.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "轮询提示词", nil)
		resetProjectUpdatedAt(t, s, proj.ID)
		task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusQueued
		})
		if got := projectUpdatedAt(t, s, proj.ID); got != pastProjectUpdatedAt {
			t.Fatalf("submit/queued updated_at = %d, want %d", got, pastProjectUpdatedAt)
		}
		resetProjectUpdatedAt(t, s, proj.ID)
		refreshed := must(s.catalog.RefreshTask(ctx, task.ID))(t)
		if refreshed.ID != task.ID {
			t.Fatalf("refreshed task = %#v", refreshed)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got != pastProjectUpdatedAt {
			t.Fatalf("poll updated_at = %d, want %d", got, pastProjectUpdatedAt)
		}
		resetProjectUpdatedAt(t, s, proj.ID)
		cancelled := must(s.catalog.CancelTask(ctx, task.ID))(t)
		if cancelled.Task.Status != generation.TaskStatusCancelled {
			t.Fatalf("cancel result = %#v", cancelled)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got != pastProjectUpdatedAt {
			t.Fatalf("cancel updated_at = %d, want %d", got, pastProjectUpdatedAt)
		}
	})

	t.Run("failed_task_does_not_advance", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("failed")
		s := openAppServices(t, withFastEngine)
		proj := must(s.projects.CreateProject(ctx, "更新时间-任务失败"))(t)
		nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
		provider := createMediaProviderAtURL(t, s, "失败账号", fake.URL())
		saveConfig(t, s, nodeView.Node.ID, provider.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "失败提示词", nil)
		resetProjectUpdatedAt(t, s, proj.ID)
		task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		failed := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusFailed || summary.Status == generation.TaskStatusSucceeded
		})
		if failed.Status != generation.TaskStatusFailed {
			t.Fatalf("failed task = %#v", failed)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got != pastProjectUpdatedAt {
			t.Fatalf("failed task updated_at = %d, want %d", got, pastProjectUpdatedAt)
		}
	})
}

func TestAssembledProjectUpdatedAtViewportReconcileAndTextStopRestore(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("viewport_and_reconcile_do_not_advance", func(t *testing.T) {
		t.Parallel()
		s := openAppServices(t)
		proj := must(s.projects.CreateProject(ctx, "更新时间-非内容"))(t)
		assertUpdatedAtUnchanged(t, "UpdateViewport", s, proj.ID, func() {
			must(s.projects.UpdateViewport(ctx, proj.ID, project.Viewport{X: 12, Y: -8, Zoom: 1.5}))(t)
		})

		nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
		imageAsset := mustImportPNG(t, s, proj.ID, "reconcile.png", 4, 4, 8)
		mustOK(t, s.nodes.SetConfigAsset(ctx, nodeView.Node.ID, "reference", imageAsset.ID))
		mustExec(t, s.store, sqlite.Statement{
			SQL:  "DELETE FROM node_config_assets WHERE node_id=?",
			Args: []any{nodeView.Node.ID},
		})
		assertUpdatedAtUnchanged(t, "ReconcileConfigAssetIndex", s, proj.ID, func() {
			mustOK(t, s.nodes.ReconcileConfigAssetIndex(ctx))
		})
		if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM node_config_assets WHERE node_id=?", nodeView.Node.ID) != 1 {
			t.Fatal("ReconcileConfigAssetIndex did not rebuild index")
		}
	})

	t.Run("text_stop_keep_advances", func(t *testing.T) {
		t.Parallel()
		started := make(chan struct{})
		release := make(chan struct{})
		var startOnce, releaseOnce sync.Once
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			delta, _ := json.Marshal(map[string]any{
				"choices": []any{map[string]any{"delta": map[string]string{"content": "保留正文"}}},
			})
			_, _ = fmt.Fprintf(w, "data: %s\n\n", delta)
			if flusher != nil {
				flusher.Flush()
			}
			startOnce.Do(func() { close(started) })
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}))
		t.Cleanup(func() {
			releaseOnce.Do(func() { close(release) })
			srv.Close()
		})
		s := openAppServices(t, withFastEngine)
		proj := must(s.projects.CreateProject(ctx, "更新时间-文本保留"))(t)
		nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
		must(s.nodes.UpdateTextNodeBody(ctx, nodeView.Node.ID, "原正文"))(t)
		provider, modelID := createTextProvider(t, s, "停止保留账号", srv.URL)
		saveConfig(t, s, nodeView.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "继续写", nil)
		task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			t.Fatal("text stream did not start")
		}
		var frozenText string
		testkit.Eventually(t, 5*time.Second, "streamed text snapshot", func() bool {
			snapshot := s.catalog.AttachTextTaskStream(task.ID)
			if snapshot.Attached && snapshot.Text != "" {
				frozenText = snapshot.Text
				return true
			}
			return false
		})
		resetProjectUpdatedAt(t, s, proj.ID)
		stopped := must(s.catalog.StopTextTask(ctx, task.ID))(t)
		if stopped.Outcome != generation.StopTextAwaitingDecision {
			t.Fatalf("stop outcome = %#v", stopped)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got != pastProjectUpdatedAt {
			t.Fatalf("stop updated_at = %d, want %d", got, pastProjectUpdatedAt)
		}
		resetProjectUpdatedAt(t, s, proj.ID)
		resolved := must(s.catalog.ResolveStoppedTextTask(ctx, task.ID, generation.StoppedTextDecisionKeep))(t)
		if resolved.Status != generation.TaskStatusCancelled {
			t.Fatalf("keep task = %#v", resolved)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got <= pastProjectUpdatedAt {
			t.Fatalf("text keep updated_at = %d, want > %d", got, pastProjectUpdatedAt)
		}
		if detail := must(s.nodes.GetNode(ctx, nodeView.Node.ID))(t); detail.TextBody != frozenText {
			t.Fatalf("keep text = %q, want %q", detail.TextBody, frozenText)
		}
	})

	t.Run("text_stop_restore_does_not_advance", func(t *testing.T) {
		t.Parallel()
		started := make(chan struct{})
		release := make(chan struct{})
		var startOnce, releaseOnce sync.Once
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			delta, _ := json.Marshal(map[string]any{
				"choices": []any{map[string]any{"delta": map[string]string{"content": "部分正文"}}},
			})
			_, _ = fmt.Fprintf(w, "data: %s\n\n", delta)
			if flusher != nil {
				flusher.Flush()
			}
			startOnce.Do(func() { close(started) })
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}))
		t.Cleanup(func() {
			releaseOnce.Do(func() { close(release) })
			srv.Close()
		})
		s := openAppServices(t, withFastEngine)
		proj := must(s.projects.CreateProject(ctx, "更新时间-文本停止"))(t)
		nodeView := must(s.projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
		original := must(s.nodes.UpdateTextNodeBody(ctx, nodeView.Node.ID, "原正文"))(t)
		provider, modelID := createTextProvider(t, s, "停止恢复账号", srv.URL)
		saveConfig(t, s, nodeView.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "继续写", nil)
		task := must(s.nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			t.Fatal("text stream did not start")
		}
		testkit.Eventually(t, 5*time.Second, "streamed text snapshot", func() bool {
			snapshot := s.catalog.AttachTextTaskStream(task.ID)
			return snapshot.Attached && snapshot.Text != ""
		})
		resetProjectUpdatedAt(t, s, proj.ID)
		stopped := must(s.catalog.StopTextTask(ctx, task.ID))(t)
		if stopped.Outcome != generation.StopTextAwaitingDecision {
			t.Fatalf("stop outcome = %#v", stopped)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got != pastProjectUpdatedAt {
			t.Fatalf("stop updated_at = %d, want %d", got, pastProjectUpdatedAt)
		}
		resetProjectUpdatedAt(t, s, proj.ID)
		resolved := must(s.catalog.ResolveStoppedTextTask(ctx, task.ID, generation.StoppedTextDecisionRestore))(t)
		if resolved.Status != generation.TaskStatusCancelled {
			t.Fatalf("restore task = %#v", resolved)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got != pastProjectUpdatedAt {
			t.Fatalf("text restore updated_at = %d, want %d", got, pastProjectUpdatedAt)
		}
		if detail := must(s.nodes.GetNode(ctx, nodeView.Node.ID))(t); detail.TextBody != "原正文" || detail.CurrentAssetID != original.CurrentAssetID {
			t.Fatalf("restore mutated node = %#v", detail)
		}
	})
}
