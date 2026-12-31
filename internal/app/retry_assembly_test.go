package app

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestAssembledRetryNodeGuardsTimestampsAdoptionAndUndoBaselines(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("deleted_node_and_empty_node_type_switch_reject_with_zero_submits", func(t *testing.T) {
		t.Parallel()
		srv := newBatchImageServer(t,
			[]batchImageSpec{
				{errJSON: `{"message":"blocked","type":"content_filter"}`},
				{errJSON: `{"message":"blocked","type":"content_filter"}`},
			},
			[]batchImageSpec{{png: testkit.PNGShade(6, 4, 1)}},
		)
		s := openAppServices(t, withFastEngine)
		proj := must(s.Projects.CreateProject(ctx, "节点守卫"))(t)
		target := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
		prov := createMediaProviderAtURL(t, s, "守卫账号", srv.server.URL)
		saveImageConfigWithCount(t, s, target.Node.ID, prov.ID, "全失败", 2)

		task := must(s.Nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
		testkit.Eventually(t, 5*time.Second, "all failed batch", func() bool {
			rows, err := s.Catalog.ListBatchTasks(ctx, task.BatchID)
			return err == nil && len(rows) == 2 &&
				rows[0].Status == generation.TaskStatusFailed &&
				rows[1].Status == generation.TaskStatusFailed
		})
		if srv.submits.Load() != 1 {
			t.Fatalf("submits=%d, want 1", srv.submits.Load())
		}

		// 空节点切换类型后必须拒绝原地重试，且不发出远端请求
		must(s.Nodes.ChangeNodeType(ctx, target.Node.ID, "video"))(t)
		resetProjectUpdatedAt(t, s, proj.ID)
		_, err := s.Catalog.RetryBatchFailed(ctx, task.BatchID)
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != "retry_node_kind_mismatch" {
			t.Fatalf("type-switched retry err = %v, want retry_node_kind_mismatch", err)
		}
		if srv.submits.Load() != 1 || projectUpdatedAt(t, s, proj.ID) != pastProjectUpdatedAt {
			t.Fatalf("type-switched retry submitted or touched updated_at: submits=%d updated=%d",
				srv.submits.Load(), projectUpdatedAt(t, s, proj.ID))
		}

		// 删除节点后同样拒绝且不改任务状态
		must(s.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{target.Node.ID}, nil))(t)
		_, err = s.Catalog.RetryTask(ctx, task.ID)
		appErr, ok = platform.AsAppError(err)
		if !ok || appErr.Code != "node_not_found" {
			t.Fatalf("deleted-node retry err = %v, want node_not_found", err)
		}
		if srv.submits.Load() != 1 {
			t.Fatalf("deleted-node retry issued remote submit: %d", srv.submits.Load())
		}
	})

	t.Run("partial_retry_preserves_adopted_updated_at_undo_stack_and_delete_redo_baseline", func(t *testing.T) {
		t.Parallel()
		gate := make(chan struct{})
		hit := make(chan struct{}, 1)
		srv := newBatchImageServer(t,
			[]batchImageSpec{
				{png: testkit.PNGShade(6, 4, 10)},
				{errJSON: `{"message":"blocked","type":"content_filter"}`},
			},
			[]batchImageSpec{
				{png: testkit.PNGShade(8, 6, 30), gate: gate, hit: hit},
			},
		)
		s := openAppServices(t, withFastEngine)
		proj := must(s.Projects.CreateProject(ctx, "重试采用与撤销基线"))(t)
		target := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
		prov := createMediaProviderAtURL(t, s, "重试账号", srv.server.URL)
		saveImageConfigWithCount(t, s, target.Node.ID, prov.ID, "部分成功", 2)

		task := must(s.Nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
		var initialRows []generation.TaskSummary
		testkit.Eventually(t, 5*time.Second, "partial batch settled", func() bool {
			rows, err := s.Catalog.ListBatchTasks(ctx, task.BatchID)
			if err == nil && len(rows) == 2 &&
				rows[0].Status == generation.TaskStatusSucceeded &&
				rows[1].Status == generation.TaskStatusFailed {
				initialRows = rows
				return true
			}
			return false
		})
		origAdopted := initialRows[0].VersionID
		if origAdopted == "" {
			t.Fatalf("partial = %#v", initialRows)
		}

		// 建立 delete -> undo 基线，验证随后原地重试成功会被 delete redo 的成果基线拦截
		must(s.Undo.DeleteCanvasSelection(ctx, proj.ID, []string{target.Node.ID}, nil))(t)
		if res := must(s.Undo.Undo(ctx, proj.ID))(t); !res.Applied || res.Kind != undo.KindDeleteSelection {
			t.Fatalf("undo delete_selection = %#v", res)
		}
		baselineUndo := must(s.Undo.State(ctx, proj.ID))(t)
		resetProjectUpdatedAt(t, s, proj.ID)

		// 重开重试本身不推进 projects.updated_at，也不改变撤销栈；运行期锁定节点拒绝 redo
		reopened := must(s.Catalog.RetryBatchFailed(ctx, task.BatchID))(t)
		if reopened.Tasks[1].Status != generation.TaskStatusPending {
			t.Fatalf("reopened = %#v", reopened)
		}
		if got := projectUpdatedAt(t, s, proj.ID); got != pastProjectUpdatedAt {
			t.Fatalf("retry reopen advanced projects.updated_at: %d > %d", got, pastProjectUpdatedAt)
		}
		if gotUndo := must(s.Undo.State(ctx, proj.ID))(t); gotUndo != baselineUndo {
			t.Fatalf("retry reopen mutated undo stack: got %#v want %#v", gotUndo, baselineUndo)
		}
		<-hit
		if _, err := s.Catalog.RetryBatchFailed(ctx, task.BatchID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("concurrent retry err = %v, want ErrTaskStateConflict", err)
		}
		if _, err := s.Undo.Redo(ctx, proj.ID); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("redo while retried task active err = %v, want ErrNodeLocked", err)
		}

		// 归档新版本后：推进 updated_at、不劫持首采选中版本、递增 V2、不改撤销栈、redo 删除检测新成果跳过
		close(gate)
		testkit.Eventually(t, 5*time.Second, "retried sibling succeeded", func() bool {
			rows, err := s.Catalog.ListBatchTasks(ctx, task.BatchID)
			return err == nil && len(rows) == 2 &&
				rows[0].Status == generation.TaskStatusSucceeded &&
				rows[1].Status == generation.TaskStatusSucceeded
		})
		if got := projectUpdatedAt(t, s, proj.ID); got <= pastProjectUpdatedAt {
			t.Fatalf("retried archive did not advance projects.updated_at: %d <= %d", got, pastProjectUpdatedAt)
		}
		if gotUndo := must(s.Undo.State(ctx, proj.ID))(t); gotUndo != baselineUndo {
			t.Fatalf("retried archive mutated undo stack: got %#v want %#v", gotUndo, baselineUndo)
		}
		versions := must(s.Nodes.ListNodeVersions(ctx, target.Node.ID))(t)
		if len(versions) != 2 || versions[0].VersionNumber != 1 || versions[1].VersionNumber != 2 ||
			versions[0].TaskID != initialRows[0].ID || versions[1].TaskID != initialRows[1].ID ||
			versions[0].BatchID != task.BatchID || versions[1].BatchID != task.BatchID ||
			versions[0].BatchIndex != 0 || versions[1].BatchIndex != 1 ||
			!versions[0].Selected || versions[1].Selected {
			t.Fatalf("versions = %#v, want sequential V1(selected) and V2", versions)
		}
		skippedRedo := must(s.Undo.Redo(ctx, proj.ID))(t)
		if skippedRedo.Applied || skippedRedo.NoticeCode != undo.NoticeDeleteSkippedNewOutputs {
			t.Fatalf("delete redo after retried archive = %#v", skippedRedo)
		}
	})

	t.Run("all_failed_retry_auto_adopts_first_success_and_rejects_when_node_locked", func(t *testing.T) {
		t.Parallel()
		srv := newBatchImageServer(t,
			[]batchImageSpec{
				{errJSON: `{"message":"blocked","type":"content_filter"}`},
				{errJSON: `{"message":"blocked","type":"content_filter"}`},
			},
			[]batchImageSpec{
				{png: testkit.PNGShade(7, 5, 22)},
			},
		)
		s := openAppServices(t, withFastEngine)
		proj := must(s.Projects.CreateProject(ctx, "全失败重试自动采用"))(t)
		target := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
		prov := createMediaProviderAtURL(t, s, "全失败账号", srv.server.URL)
		saveImageConfigWithCount(t, s, target.Node.ID, prov.ID, "首轮全失败", 2)

		first := must(s.Nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
		var failedRows []generation.TaskSummary
		testkit.Eventually(t, 5*time.Second, "all failed initial batch", func() bool {
			rows, err := s.Catalog.ListBatchTasks(ctx, first.BatchID)
			if err == nil && len(rows) == 2 &&
				rows[0].Status == generation.TaskStatusFailed &&
				rows[1].Status == generation.TaskStatusFailed {
				failedRows = rows
				return true
			}
			return false
		})
		if failedRows[0].VersionID != "" || failedRows[1].VersionID != "" {
			t.Fatalf("all-failed batch unexpectedly adopted: %#v", failedRows)
		}

		// 在同一节点提交一个新占位非终态任务，验证历史任务重试报 ErrNodeLocked
		mustExec(t, s.Store, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at)
			 VALUES('blocker',?,?,'image','uncertain',?,'MiniMax-H3-Image','text-to-image',9,9)`,
			Args: []any{proj.ID, target.Node.ID, prov.ID},
		})
		if _, err := s.Catalog.RetryBatchFailed(ctx, first.BatchID); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("locked node retry err = %v, want ErrNodeLocked", err)
		}
		mustExec(t, s.Store, sqlite.Statement{SQL: `DELETE FROM generation_tasks WHERE id='blocker'`})

		must(s.Catalog.RetryTask(ctx, failedRows[1].ID))(t)
		var doneRow generation.TaskSummary
		testkit.Eventually(t, 5*time.Second, "retried sibling #1 succeeded", func() bool {
			row, err := s.Catalog.GetTask(ctx, failedRows[1].ID)
			if err == nil && row.Status == generation.TaskStatusSucceeded {
				doneRow = row
				return true
			}
			return false
		})
		if doneRow.VersionID == "" {
			t.Fatalf("all-failed retry did not auto-adopt first success: %#v", doneRow)
		}
		detail := must(s.Nodes.GetNode(ctx, target.Node.ID))(t)
		if detail.SelectedVersionID != doneRow.VersionID {
			t.Fatalf("node selected version = %q, want %q", detail.SelectedVersionID, doneRow.VersionID)
		}
	})
}
