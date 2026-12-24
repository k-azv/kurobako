package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestAssembledProjectUpdatedAtGenerationArchiveAndTaskLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("media_archive_advances", func(t *testing.T) {
		t.Parallel()
		s := openAppServices(t, withFastEngine)
		proj := must(s.Projects.CreateProject(ctx, "更新时间-媒体归档"))(t)
		nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
		provider := createMediaProvider(t, s, "归档账号")
		saveConfig(t, s, nodeView.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "归档提示词", nil)
		resetProjectUpdatedAt(t, s, proj.ID)
		task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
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
		proj := must(s.Projects.CreateProject(ctx, "更新时间-文本归档"))(t)
		nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
		provider, modelID := createTextProvider(t, s, "文本归档账号", srv.URL)
		saveConfig(t, s, nodeView.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "生成正文", nil)
		resetProjectUpdatedAt(t, s, proj.ID)
		task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		finished := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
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
		proj := must(s.Projects.CreateProject(ctx, "更新时间-任务轮询"))(t)
		nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
		provider := createMediaProviderAtURL(t, s, "轮询账号", fake.URL())
		saveConfig(t, s, nodeView.Node.ID, provider.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "轮询提示词", nil)
		resetProjectUpdatedAt(t, s, proj.ID)
		task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusQueued
		})
		if got := projectUpdatedAt(t, s, proj.ID); got != pastProjectUpdatedAt {
			t.Fatalf("submit/queued updated_at = %d, want %d", got, pastProjectUpdatedAt)
		}
		assertUpdatedAtUnchanged(t, "RefreshTask", s, proj.ID, func() {
			if refreshed := must(s.Catalog.RefreshTask(ctx, task.ID))(t); refreshed.ID != task.ID {
				t.Fatalf("refreshed task = %#v", refreshed)
			}
		})
		assertUpdatedAtUnchanged(t, "CancelTask", s, proj.ID, func() {
			if cancelled := must(s.Catalog.CancelTask(ctx, task.ID))(t); cancelled.Task.Status != generation.TaskStatusCancelled {
				t.Fatalf("cancel result = %#v", cancelled)
			}
		})
	})

	t.Run("candidate_control_does_not_advance", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("queued")
		s := openAppServices(t, withFastEngine)
		proj := must(s.Projects.CreateProject(ctx, "更新时间-候选控制"))(t)
		nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
		provider := createMediaProviderAtURL(t, s, "候选账号", fake.URL())
		saveConfig(t, s, nodeView.Node.ID, provider.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "候选提示词", nil)
		resetProjectUpdatedAt(t, s, proj.ID)
		task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusQueued && len(summary.Candidates) == 1
		})
		assertUpdatedAtUnchanged(t, "RefreshCandidate", s, proj.ID, func() {
			if refreshed := must(s.Catalog.RefreshCandidate(ctx, task.ID, 0))(t); refreshed.ID != task.ID {
				t.Fatalf("refreshed candidate task = %#v", refreshed)
			}
		})
		assertUpdatedAtUnchanged(t, "CancelCandidate", s, proj.ID, func() {
			if cancelled := must(s.Catalog.CancelCandidate(ctx, task.ID, 0))(t); cancelled.Task.Candidates[0].Status != generation.TaskStatusCancelled {
				t.Fatalf("cancel candidate result = %#v", cancelled)
			}
		})
	})

	t.Run("failed_task_does_not_advance", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("failed")
		s := openAppServices(t, withFastEngine)
		proj := must(s.Projects.CreateProject(ctx, "更新时间-任务失败"))(t)
		nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
		provider := createMediaProviderAtURL(t, s, "失败账号", fake.URL())
		saveConfig(t, s, nodeView.Node.ID, provider.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "失败提示词", nil)
		resetProjectUpdatedAt(t, s, proj.ID)
		task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
		failed := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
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
		proj := must(s.Projects.CreateProject(ctx, "更新时间-非内容"))(t)
		assertUpdatedAtUnchanged(t, "UpdateViewport", s, proj.ID, func() {
			must(s.Projects.UpdateViewport(ctx, proj.ID, project.Viewport{X: 12, Y: -8, Zoom: 1.5}))(t)
		})
		nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
		imageAsset := mustImportPNG(t, s, proj.ID, "reconcile.png", 4, 4, 8)
		mustOK(t, s.Nodes.SetConfigAsset(ctx, nodeView.Node.ID, "reference", imageAsset.ID))
		mustExec(t, s.Store, sqlite.Statement{SQL: "DELETE FROM node_config_assets WHERE node_id=?", Args: []any{nodeView.Node.ID}})
		assertUpdatedAtUnchanged(t, "ReconcileConfigAssetIndex", s, proj.ID, func() {
			mustOK(t, s.Nodes.ReconcileConfigAssetIndex(ctx))
		})
		if testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM node_config_assets WHERE node_id=?", nodeView.Node.ID) != 1 {
			t.Fatal("ReconcileConfigAssetIndex did not rebuild index")
		}
	})

	for _, tc := range []struct {
		name     string
		chunk    string
		decision generation.StoppedTextDecision
		advances bool
	}{
		{"text_stop_keep_advances", "保留正文", generation.StoppedTextDecisionKeep, true},
		{"text_stop_restore_does_not_advance", "部分正文", generation.StoppedTextDecisionRestore, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, started, _ := startBlockingTextStream(t, tc.chunk, false)
			s := openAppServices(t, withFastEngine)
			proj := must(s.Projects.CreateProject(ctx, "更新时间-"+tc.name))(t)
			nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
			original := must(s.Nodes.UpdateTextNodeBody(ctx, nodeView.Node.ID, "原正文"))(t)
			if _, err := s.Undo.RenameNode(ctx, nodeView.Node.ID, "停止前名称"); err != nil {
				t.Fatal(err)
			}
			undoneRename := must(s.Undo.Undo(ctx, proj.ID))(t)
			if !undoneRename.Applied || !undoneRename.State.CanRedo || undoneRename.State.RedoDepth != 1 ||
				undoneRename.State.NextRedoKind != undo.KindRenameNode {
				t.Fatalf("seed redo before stop = %#v", undoneRename)
			}
			provider, modelID := createTextProvider(t, s, "停止账号", srv.URL)
			saveConfig(t, s, nodeView.Node.ID, provider.ID, modelID, generation.NodeKindText, "script", "继续写", nil)
			task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("text stream did not start")
			}
			var frozenText string
			testkit.Eventually(t, 5*time.Second, "streamed text snapshot", func() bool {
				snapshot := s.Catalog.AttachTextTaskStream(task.ID)
				if snapshot.Attached && snapshot.Text != "" {
					frozenText = snapshot.Text
					return true
				}
				return false
			})
			assertUpdatedAtUnchanged(t, "StopTextTask", s, proj.ID, func() {
				if stopped := must(s.Catalog.StopTextTask(ctx, task.ID))(t); stopped.Outcome != generation.StopTextAwaitingDecision {
					t.Fatalf("stop outcome = %#v", stopped)
				}
			})
			resolve := func() {
				if resolved := must(s.Catalog.ResolveStoppedTextTask(ctx, task.ID, tc.decision))(t); resolved.Status != generation.TaskStatusCancelled {
					t.Fatalf("resolve task = %#v", resolved)
				}
			}
			if tc.advances {
				assertUpdatedAtAdvances(t, "ResolveStoppedTextTask keep", s, proj.ID, resolve)
				if detail := must(s.Nodes.GetNode(ctx, nodeView.Node.ID))(t); detail.TextBody != frozenText {
					t.Fatalf("keep text = %q, want %q", detail.TextBody, frozenText)
				}
				state := must(s.Undo.State(ctx, proj.ID))(t)
				if !state.CanUndo || state.Depth != 1 || state.NextKind != undo.KindTextBody ||
					state.CanRedo || state.RedoDepth != 0 {
					t.Fatalf("keep state = %#v", state)
				}
			} else {
				assertUpdatedAtUnchanged(t, "ResolveStoppedTextTask restore", s, proj.ID, resolve)
				if detail := must(s.Nodes.GetNode(ctx, nodeView.Node.ID))(t); detail.TextBody != "原正文" || detail.CurrentAssetID != original.CurrentAssetID {
					t.Fatalf("restore mutated node = %#v", detail)
				}
				state := must(s.Undo.State(ctx, proj.ID))(t)
				if state.CanUndo || state.Depth != 0 || !state.CanRedo || state.RedoDepth != 1 ||
					state.NextRedoKind != undo.KindRenameNode {
					t.Fatalf("restore state = %#v", state)
				}
			}
		})
	}
}

func TestAssembledProjectUpdatedAtAppliedUndoPathsAdvance(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	projectID := must(s.Projects.CreateProject(ctx, "更新时间-撤销"))(t).ID
	imageAsset := mustImportPNG(t, s, projectID, "undo-source.png", 4, 4, 4)

	assertUndoAdvance := func(label, wantKind string, action func()) {
		t.Helper()
		action()
		assertUpdatedAtAdvances(t, label+" undo", s, projectID, func() {
			if result := must(s.Undo.Undo(ctx, projectID))(t); !result.Applied || result.Kind != wantKind {
				t.Fatalf("%s undo = %#v", label, result)
			}
		})
	}

	assertUndoAdvance("create node", undo.KindCreateNode, func() {
		must(s.Undo.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t)
	})
	contentNode := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	assertUndoAdvance("node content", undo.KindNodeContent, func() {
		must(s.Undo.FillEmptyNodeFromAsset(ctx, contentNode.Node.ID, imageAsset.ID))(t)
	})
	textNode := must(s.Projects.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t)
	assertUndoAdvance("text body", undo.KindTextBody, func() {
		must(s.Undo.UpdateTextNodeBody(ctx, textNode.Node.ID, "撤销前正文"))(t)
	})
	configNode := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	assertUndoAdvance("edit config", undo.KindEditConfig, func() {
		config := must(s.Nodes.GetNodeConfig(ctx, configNode.Node.ID))(t)
		config.Prompt = generation.PromptTokensFromText("撤销前配置")
		must(s.Undo.SaveNodeConfig(ctx, configNode.Node.ID, config))(t)
	})
	renameNode := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	assertUndoAdvance("rename node", undo.KindRenameNode, func() {
		must(s.Undo.RenameNode(ctx, renameNode.Node.ID, "撤销前名称"))(t)
	})
	typeNode := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	assertUndoAdvance("change type", undo.KindChangeNodeType, func() {
		must(s.Undo.ChangeNodeType(ctx, typeNode.Node.ID, "video"))(t)
	})
	versionNode := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	versionOutput := mustImportPNG(t, s, projectID, "undo-version.png", 4, 4, 5)
	mustExec(t, s.Store, sqlite.Statement{
		SQL:  `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('undo-version',?,?,NULL,1,?,1)`,
		Args: []any{projectID, versionNode.Node.ID, versionOutput.ID},
	})
	assertUndoAdvance("select version", undo.KindSelectVersion, func() {
		must(s.Undo.SelectNodeVersion(ctx, versionNode.Node.ID, "undo-version"))(t)
	})
	refSource := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	refTarget := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	mustOK(t, s.Nodes.AddNodeReference(ctx, refSource.Node.ID, refTarget.Node.ID))
	assertUndoAdvance("remove reference", undo.KindRemoveReference, func() {
		mustOK(t, s.Undo.RemoveNodeReference(ctx, refSource.Node.ID, refTarget.Node.ID))
	})
}
