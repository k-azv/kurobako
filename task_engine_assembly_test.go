package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/locales"
)

// TODO(issue-24/25/26/28): restore media polling, cancel, text stream and quit lifecycle assembly
// tests after the unified execution drivers land:
//   - TestQuitCancelDoesNotPauseScheduler
//   - TestQuitConfirmationDelayDoesNotConsumeFinalizeBudget
//   - TestQuitDoesNotConfirmForOnlyUncertainTasks
//   - TestQuitSaveFailureResumesSchedulerAndRestartRecoversRemoteTask
//   - TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState
//   - TestAssembledServicesEnforceTaskAndLockWiring
//   - TestAssembledTextStreamOutlastsMediaRequestTimeout
//   - TestAssembledTextRevisionPersistsAndDownstreamFollowsAcrossReopen
//   - TestAssembledTextRestartConvergesUncommittedStreamToFailed
//   - TestAssembledArchiveFailureRollsBackAndResumes

func TestQuitConfirmationStatesActiveCountAndConsequence(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		locale, title, message string
		buttons                []string
		count                  int
	}{
		{
			locale: "zh-Hans", title: "确认退出 Kurobako", count: 3,
			message: "当前仍有 3 个进行中的任务，退出后将中断本地未发出的排队任务，已发往远端的任务会在下次启动时继续接回",
			buttons: []string{"取消", "确认退出"},
		},
		{
			locale: "en", title: "Quit Kurobako?", count: 1,
			message: "There is 1 task still in progress. Quitting will interrupt unsent locally queued tasks, while tasks already sent remotely will resume on the next launch.",
			buttons: []string{"Cancel", "Quit"},
		},
		{
			locale: "en", title: "Quit Kurobako?", count: 3,
			message: "There are 3 tasks still in progress. Quitting will interrupt unsent locally queued tasks, while tasks already sent remotely will resume on the next launch.",
			buttons: []string{"Cancel", "Quit"},
		},
	} {
		spec := quitConfirmation(locales.In(tc.locale), tc.count)
		if spec.Title != tc.title || spec.Message != tc.message || !slices.Equal(spec.Buttons, tc.buttons) {
			t.Fatalf("quitConfirmation(%q, %d) = (%q, %q, %q), want (%q, %q, %q)", tc.locale, tc.count, spec.Title, spec.Message, spec.Buttons, tc.title, tc.message, tc.buttons)
		}
	}
}

func TestAssembledServicesSubmitTaskAndUnwiredFailure(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	proj := must(s.projects.CreateProject(ctx, "装配任务"))(t)
	node := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	provider := createMediaProvider(t, s, "装配账号")
	saveConfig(t, s, node.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "装配提交", nil)

	rec := testkit.NewChangeRecorder(t, s.changes)
	task := must(s.nodes.SubmitNodeTask(ctx, node.Node.ID))(t)
	if task.Status != generation.TaskStatusPending || task.SubmitEvidence != generation.SubmitEvidenceNotSent ||
		task.CancelCapability != generation.CancelCapabilityNone || task.ProtectedMode ||
		!slices.Equal(task.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionWithdraw}) {
		t.Fatalf("submitted task = %#v", task)
	}
	finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})
	if finished.SubmitEvidence != generation.SubmitEvidenceNotSent ||
		finished.ErrorCode != generation.CodeExecutionDriverUnavailable ||
		finished.FinishedAt == 0 || len(finished.AllowedActions) != 0 || len(finished.ErrorParams) != 0 {
		t.Fatalf("unwired failure = %#v", finished)
	}
	got, err := (generationAPI{service: s.catalog}).GetTask(ctx, task.ID)
	if err != nil || got.Status != generation.TaskStatusFailed || got.ErrorCode != generation.CodeExecutionDriverUnavailable {
		t.Fatalf("generationAPI.GetTask = %#v, %v", got, err)
	}
	listed, err := (generationAPI{service: s.catalog}).ListProjectTasks(ctx, proj.ID)
	if err != nil || len(listed) != 1 || listed[0].ID != task.ID || listed[0].AllowedActions == nil || listed[0].ErrorParams == nil {
		t.Fatalf("ListProjectTasks = %#v, %v", listed, err)
	}
	rows := must(s.store.Query(ctx, "SELECT execution_snapshot_json FROM generation_tasks WHERE id=?", task.ID))(t)
	if len(rows.Values) != 1 {
		t.Fatalf("snapshot rows = %d", len(rows.Values))
	}
	raw, _ := rows.Values[0][0].(string)
	var snapshot generation.ExecutionSnapshot
	if err := json.Unmarshal([]byte(raw), &snapshot); err != nil {
		t.Fatalf("snapshot json = %s: %v", raw, err)
	}
	if snapshot.Version != 1 || snapshot.Binding != generation.ModelBinding("minimax", "image-01").String() ||
		snapshot.EffectiveBaseURL != "https://api.minimaxi.com" || snapshot.ModelID != "image-01" ||
		snapshot.NodeKind != generation.NodeKindImage || snapshot.InputMode != "text-to-image" ||
		snapshot.CancelCapability != generation.CancelCapabilityNone {
		t.Fatalf("snapshot = %#v", snapshot)
	}
	if len(snapshot.Prompt) != 1 || snapshot.Params["aspect_ratio"] == "" {
		t.Fatalf("snapshot params/prompt = %#v / %#v", snapshot.Params, snapshot.Prompt)
	}
	saveConfig(t, s, node.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "解锁后提交", nil)
	rec.WaitFor(t, 2*time.Second, "task updated event", func(change platform.Change) bool {
		return change.Resource == platform.TaskResource && change.ID == task.ID && change.Kind == "updated"
	})
	rec.WaitFor(t, 2*time.Second, "provider tasks_changed event", func(change platform.Change) bool {
		return change.Resource == platform.ProviderResource && change.ID == provider.ID && change.Kind == "tasks_changed"
	})
	if count := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID); count != 0 {
		t.Fatalf("terminal task retained %d frozen inputs", count)
	}
}

func TestAssembledConfigValidationBlocksSubmitAndContinuesAfterFix(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	proj := must(s.projects.CreateProject(ctx, "装配校验"))(t)
	node := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	provider := createMediaProvider(t, s, "装配校验账号")
	saveConfig(t, s, node.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "", nil)
	rec := testkit.NewChangeRecorder(t, s.changes)
	if _, err := s.nodes.SubmitNodeTask(ctx, node.Node.ID); err == nil {
		t.Fatal("blank prompt submit unexpectedly succeeded")
	} else {
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != "config_validation_failed" || len(appErr.Issues) == 0 ||
			appErr.Issues[0].Code != "prompt_required" {
			t.Fatalf("blank prompt err = %v", err)
		}
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
		t.Fatal("rejected submit created task rows")
	}
	if events := rec.Snapshot(); len(events) != 0 {
		t.Fatalf("rejected submit published events: %#v", events)
	}
	saveConfig(t, s, node.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "text-to-image", "修正提示词", nil)
	task, err := s.nodes.SubmitNodeTask(ctx, node.Node.ID)
	if err != nil {
		t.Fatalf("submit after fix: %v", err)
	}
	waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})
}

func TestAssembleAppServicesErrorPaths(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	if _, err := assembleAppServices(ctx, appServiceOptions{}); err == nil {
		t.Fatal("expected error for empty options")
	}
	dir := t.TempDir()
	wantErr := errors.New("register fail")
	if _, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dir, DBPath: filepath.Join(dir, "k.db"),
		RegisterRegistry: func(*generation.Registry) error { return wantErr },
	}); !errors.Is(err, wantErr) {
		t.Fatalf("RegisterRegistry error = %v, want %v", err, wantErr)
	}
}
