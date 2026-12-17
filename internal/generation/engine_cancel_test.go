package generation_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type testCancelResult struct {
	result generation.CancelTaskResult
	err    error
}

func waitCancelCall(t *testing.T, done <-chan testCancelResult, label string) testCancelResult {
	t.Helper()
	select {
	case res := <-done:
		return res
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for %s", label)
		return testCancelResult{}
	}
}

func remoteQueuedSubmit(remoteID string) func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
	return func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
		return generation.SubmitOutcome{
			Remote:        &generation.RemoteHandle{ID: remoteID},
			InitialStatus: generation.RemoteStatusQueued,
		}, nil
	}
}

func newUncertainRemoteFixture(t *testing.T, remoteID string) (*mediaTestFixture, generation.TaskSummary) {
	t.Helper()
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.options.PollMaxFailCount = 1
		f.protocol.setSubmit(remoteQueuedSubmit(remoteID))
		f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{}, &generation.TaskError{Code: "transport_error", Retryable: true}
		})
	})
	input := fixture.importImageInput(0)
	summary := fixture.submit("node-uncertain", "待确认任务", []generation.FrozenInput{input})
	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == remoteID
	})
	fixture.advanceToNextPoll(summary.ID)
	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusUncertain && task.RemoteTaskID == remoteID
	})
	return fixture, summary
}

func TestCancelTaskFourOutcomesAndBoundedVerify(t *testing.T) {
	t.Parallel()
	t.Run("cancelled_confirms_remote_and_releases_inputs", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setSubmit(remoteQueuedSubmit("remote-cancelled"))
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{
					Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled,
				}, nil
			})
		})
		input := fixture.importImageInput(0)
		recorder := testkit.NewChangeRecorder(t, fixture.changes)
		summary := fixture.submit("node-cancel-cancelled", "确认取消", []generation.FrozenInput{input})
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-cancelled"
		})
		result, err := fixture.service.CancelTask(fixture.ctx, summary.ID)
		if err != nil || result.Outcome != generation.CancelOutcomeCancelled ||
			result.Task.Status != generation.TaskStatusCancelled || result.Task.FinishedAt == 0 ||
			result.Task.ErrorCode != "" || len(result.Task.AllowedActions) != 0 {
			t.Fatalf("cancel = %#v err=%v", result, err)
		}
		if fixture.protocol.cancelCount() != 1 || fixture.protocol.cancelCalls[0].ID != "remote-cancelled" ||
			fixture.protocol.lastCancelConn().APIKey != "test-mock-key-1" ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 {
			t.Fatalf("cancel calls=%d inputs=%d", fixture.protocol.cancelCount(),
				fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID))
		}
		var taskUpdated, providerChanged bool
		for _, change := range recorder.Snapshot() {
			if change.Resource == platform.TaskResource && change.ID == summary.ID && change.Kind == "updated" {
				taskUpdated = true
			}
			if change.Resource == platform.ProviderResource && change.ID == fixture.provider.ID && change.Kind == "tasks_changed" {
				providerChanged = true
			}
		}
		if !taskUpdated || !providerChanged {
			t.Fatalf("missing terminal events task=%v provider=%v", taskUpdated, providerChanged)
		}
	})

	t.Run("accepted_verify_confirms_cancelled", func(t *testing.T) {
		t.Parallel()
		pollEntered, pollRelease := make(chan struct{}), make(chan struct{})
		var pollOnce sync.Once
		var releaseOnce sync.Once
		release := func() { releaseOnce.Do(func() { close(pollRelease) }) }
		t.Cleanup(release)
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setSubmit(remoteQueuedSubmit("remote-verify-cancel"))
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{
					Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusQueued,
				}, nil
			})
			f.protocol.setPoll(func(ctx context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
				if handle.ID != "remote-verify-cancel" {
					return generation.PollResult{}, errors.New("unexpected remote id")
				}
				pollOnce.Do(func() {
					close(pollEntered)
					select {
					case <-pollRelease:
					case <-ctx.Done():
					}
				})
				return generation.PollResult{
					Status: generation.RemoteStatusCancelled, Error: &generation.TaskError{Code: "remote_cancelled"},
				}, nil
			})
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-accepted-cancelled", "核验取消", []generation.FrozenInput{input})
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-verify-cancel"
		})
		done := make(chan testCancelResult, 1)
		go func() {
			result, err := fixture.service.CancelTask(fixture.ctx, summary.ID)
			done <- testCancelResult{result: result, err: err}
		}()
		select {
		case <-pollEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("cancel verification poll did not start")
		}
		release()
		got := waitCancelCall(t, done, "accepted cancel verification")
		if got.err != nil || got.result.Outcome != generation.CancelOutcomeCancelled ||
			got.result.Task.Status != generation.TaskStatusCancelled || got.result.Task.FinishedAt == 0 ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 {
			t.Fatalf("cancel = %#v err=%v", got.result, got.err)
		}
		if fixture.protocol.cancelCount() != 1 || fixture.protocol.pollCount() != 1 {
			t.Fatalf("cancel=%d poll=%d", fixture.protocol.cancelCount(), fixture.protocol.pollCount())
		}
	})

	t.Run("accepted_verify_confirms_completed_and_archives", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setSubmit(remoteQueuedSubmit("remote-verify-completed"))
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{
					Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusQueued,
				}, nil
			})
			f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
				return generation.PollResult{
					Status: generation.RemoteStatusCompleted, Progress: 0.9,
					UpdatedMeta: map[string]string{"url": "https://cdn.example.test/done.png"},
				}, nil
			})
			f.protocol.setDownload(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (*generation.ArtifactStream, error) {
				if handle.Meta["url"] != "https://cdn.example.test/done.png" {
					return nil, errors.New("missing updated meta")
				}
				return newPNGArtifactStream(t, testkit.PNG(4, 4)), nil
			})
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-accepted-completed", "核验已完成", []generation.FrozenInput{input})
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-verify-completed"
		})
		result, err := fixture.service.CancelTask(fixture.ctx, summary.ID)
		if err != nil || result.Outcome != generation.CancelOutcomeAlreadyCompleted ||
			result.Task.Status != generation.TaskStatusArchiving {
			t.Fatalf("cancel = %#v err=%v", result, err)
		}
		finished := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 1 ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 ||
			fixture.protocol.submitCount() != 1 || fixture.protocol.cancelCount() != 1 ||
			fixture.protocol.pollCount() != 1 || fixture.protocol.downloadCount() != 1 {
			t.Fatalf("finished=%#v submits=%d cancels=%d polls=%d downloads=%d", finished,
				fixture.protocol.submitCount(), fixture.protocol.cancelCount(),
				fixture.protocol.pollCount(), fixture.protocol.downloadCount())
		}
	})

	t.Run("accepted_verify_failed_marks_failed", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setSubmit(remoteQueuedSubmit("remote-verify-failed"))
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{
					Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusQueued,
				}, nil
			})
			f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
				return generation.PollResult{
					Status: generation.RemoteStatusFailed, Error: &generation.TaskError{Code: "remote_failed_code"},
				}, nil
			})
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-accepted-failed", "核验失败", []generation.FrozenInput{input})
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-verify-failed"
		})
		result, err := fixture.service.CancelTask(fixture.ctx, summary.ID)
		if err != nil || result.Outcome != generation.CancelOutcomeUnsupportedInState ||
			result.Task.Status != generation.TaskStatusFailed || result.Task.ErrorCode != "remote_failed_code" ||
			result.Task.FinishedAt == 0 ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 {
			t.Fatalf("cancel = %#v err=%v", result, err)
		}
	})

	t.Run("accepted_timeout_falls_to_uncertain", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.options.CancelVerifyWindow = 1 * time.Second
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setSubmit(remoteQueuedSubmit("remote-verify-timeout"))
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{
					Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusQueued,
				}, nil
			})
			f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
				return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
			})
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-accepted-timeout", "核验超时", []generation.FrozenInput{input})
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-verify-timeout"
		})
		marker := fixture.clock.AfterSeq()
		done := make(chan testCancelResult, 1)
		go func() {
			result, err := fixture.service.CancelTask(fixture.ctx, summary.ID)
			done <- testCancelResult{result: result, err: err}
		}()
		testkit.Eventually(t, 3*time.Second, "cancel verification poll", func() bool {
			return fixture.protocol.pollCount() == 1
		})
		fixture.clock.WaitAfterSince(t, marker, time.Second)
		fixture.clock.Advance(time.Second)
		got := waitCancelCall(t, done, "cancel verification timeout")
		if got.err != nil || got.result.Outcome != generation.CancelOutcomeAccepted ||
			got.result.Task.Status != generation.TaskStatusUncertain ||
			got.result.Task.ErrorCode != "cancel_timeout" || got.result.Task.FinishedAt != 0 ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 1 {
			t.Fatalf("cancel = %#v err=%v", got.result, got.err)
		}
		if !slicesContainAll(got.result.Task.AllowedActions, generation.TaskActionRefresh, generation.TaskActionAbandon) {
			t.Fatalf("uncertain allowed actions = %v", got.result.Task.AllowedActions)
		}
		record := fixture.taskRecord(summary.ID)
		if record.Status != generation.TaskStatusUncertain || record.ErrorCode != "cancel_timeout" ||
			record.NextPollAt != 0 || record.RemoteTaskID != "remote-verify-timeout" {
			t.Fatalf("uncertain record = %#v", record)
		}
	})

	t.Run("already_completed_archives_immediately", func(t *testing.T) {
		t.Parallel()
		downloadMeta := make(chan map[string]string, 1)
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setSubmit(remoteQueuedSubmit("remote-already-done"))
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{
					Outcome: generation.CancelOutcomeAlreadyCompleted, RemoteStatus: generation.RemoteStatusCompleted,
					Progress: 0.75, UpdatedMeta: map[string]string{"url": "https://cdn.example.test/ready.png"},
				}, nil
			})
			f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
				t.Error("cancel already_completed must not poll")
				return generation.PollResult{}, errors.New("unexpected poll")
			})
			f.protocol.setDownload(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (*generation.ArtifactStream, error) {
				downloadMeta <- cloneTestMeta(handle.Meta)
				return newPNGArtifactStream(t, testkit.PNG(5, 5)), nil
			})
		})
		summary := fixture.submitTextOnly("node-already-completed", "已完成")
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-already-done"
		})
		result, err := fixture.service.CancelTask(fixture.ctx, summary.ID)
		if err != nil || result.Outcome != generation.CancelOutcomeAlreadyCompleted ||
			result.Task.Status != generation.TaskStatusArchiving {
			t.Fatalf("cancel = %#v err=%v", result, err)
		}
		finished := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 1 ||
			fixture.protocol.submitCount() != 1 || fixture.protocol.pollCount() != 0 ||
			fixture.protocol.downloadCount() != 1 {
			t.Fatalf("finished=%#v submits=%d polls=%d downloads=%d", finished,
				fixture.protocol.submitCount(), fixture.protocol.pollCount(), fixture.protocol.downloadCount())
		}
		select {
		case meta := <-downloadMeta:
			if meta["url"] != "https://cdn.example.test/ready.png" {
				t.Fatalf("download meta = %v", meta)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("download did not observe merged meta")
		}
	})

	t.Run("unsupported_in_state_updates_nonterminal_progress", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setSubmit(remoteQueuedSubmit("remote-left-queued"))
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{
					Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: generation.RemoteStatusRunning,
					Progress: 0.4, UpdatedMeta: map[string]string{"stage": "decode"},
				}, nil
			})
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-unsupported-running", "状态推进", []generation.FrozenInput{input})
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-left-queued"
		})
		before := fixture.taskRecord(summary.ID)
		result, err := fixture.service.CancelTask(fixture.ctx, summary.ID)
		if err != nil || result.Outcome != generation.CancelOutcomeUnsupportedInState ||
			result.Task.Status != generation.TaskStatusRunning || result.Task.Progress != 0.4 ||
			result.Task.ErrorCode != "" || result.Task.FinishedAt != 0 {
			t.Fatalf("cancel = %#v err=%v", result, err)
		}
		after := fixture.taskRecord(summary.ID)
		if after.Status != generation.TaskStatusRunning || after.Progress != 0.4 ||
			after.NextPollAt != before.NextPollAt || after.RemoteMeta.HandleMeta["stage"] != "decode" ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 1 {
			t.Fatalf("record before=%#v after=%#v", before, after)
		}
	})

	for _, tc := range []struct {
		name     string
		status   generation.RemoteStatus
		taskErr  *generation.TaskError
		wantCode string
	}{
		{
			name: "remote_failed", status: generation.RemoteStatusFailed,
			taskErr: &generation.TaskError{Code: "remote_failed_code"}, wantCode: "remote_failed_code",
		},
		{
			name: "remote_failed_fallback", status: generation.RemoteStatusFailed,
			wantCode: "remote_task_failed",
		},
		{
			name: "remote_deleted", status: generation.RemoteStatusNotFound,
			taskErr: &generation.TaskError{Code: "remote_deleted"}, wantCode: "remote_deleted",
		},
	} {
		tc := tc
		t.Run("unsupported_in_state_"+tc.name, func(t *testing.T) {
			t.Parallel()
			fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
				f.protocol.setCancelCapability(generation.CancelCapabilityActive)
				f.protocol.setSubmit(remoteQueuedSubmit("remote-unsupported-" + tc.name))
				f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
					return generation.CancelResponse{
						Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: tc.status, Error: tc.taskErr,
					}, nil
				})
			})
			input := fixture.importImageInput(0)
			summary := fixture.submit("node-unsupported-"+tc.name, "远端终态", []generation.FrozenInput{input})
			fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
				return task.Status == generation.TaskStatusQueued
			})
			result, err := fixture.service.CancelTask(fixture.ctx, summary.ID)
			if err != nil || result.Outcome != generation.CancelOutcomeUnsupportedInState ||
				result.Task.Status != generation.TaskStatusFailed || result.Task.ErrorCode != tc.wantCode ||
				result.Task.FinishedAt == 0 ||
				fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 {
				t.Fatalf("cancel = %#v err=%v", result, err)
			}
		})
	}

	t.Run("accepted_verify_yields_to_concurrent_abandon", func(t *testing.T) {
		t.Parallel()
		pollEntered, pollRelease := make(chan struct{}), make(chan struct{})
		var pollOnce, releaseOnce sync.Once
		release := func() { releaseOnce.Do(func() { close(pollRelease) }) }
		t.Cleanup(release)
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setCancelCapability(generation.CancelCapabilityActive)
			f.protocol.setSubmit(remoteQueuedSubmit("remote-abandon-during-verify"))
			f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
				return generation.CancelResponse{
					Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusQueued,
				}, nil
			})
			f.protocol.setPoll(func(ctx context.Context, _ generation.Connection, _ generation.RemoteHandle) (generation.PollResult, error) {
				pollOnce.Do(func() {
					close(pollEntered)
					select {
					case <-pollRelease:
					case <-ctx.Done():
					}
				})
				return generation.PollResult{Status: generation.RemoteStatusCancelled}, nil
			})
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-abandon-verify", "并发放弃", []generation.FrozenInput{input})
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued
		})
		done := make(chan testCancelResult, 1)
		go func() {
			result, err := fixture.service.CancelTask(fixture.ctx, summary.ID)
			done <- testCancelResult{result: result, err: err}
		}()
		select {
		case <-pollEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("verification poll did not start")
		}
		abandoned, err := fixture.service.AbandonTask(fixture.ctx, summary.ID)
		if err != nil || abandoned.Status != generation.TaskStatusAbandoned || abandoned.FinishedAt == 0 ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 {
			t.Fatalf("abandon = %#v err=%v", abandoned, err)
		}
		release()
		got := waitCancelCall(t, done, "cancel after concurrent abandon")
		if got.err != nil || got.result.Task.Status != generation.TaskStatusAbandoned ||
			got.result.Task.FinishedAt != abandoned.FinishedAt {
			t.Fatalf("cancel = %#v err=%v", got.result, got.err)
		}
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusAbandoned
		})
		if final.OutputAssetID != "" || fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 0 ||
			fixture.rowsCount("SELECT COUNT(*) FROM project_assets") != 1 {
			t.Fatalf("abandoned task leaked archive state: %#v", final)
		}
	})
}

func TestCancelAndRefreshBypassFullSlots(t *testing.T) {
	t.Parallel()
	holderEntered := make(chan struct{})
	holderRelease := make(chan struct{})
	var holderOnce, releaseOnce sync.Once
	releaseHolder := func() { releaseOnce.Do(func() { close(holderRelease) }) }
	t.Cleanup(releaseHolder)
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.options.GlobalSlotLimit = 1
		f.options.PerProviderSlotLimit = 1
		f.protocol.setCancelCapability(generation.CancelCapabilityActive)
		f.protocol.setSubmit(func(ctx context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			switch archivedPromptPlain(req.Prompt) {
			case "取消目标":
				return remoteQueuedSubmit("remote-full-cancel")(ctx, generation.Connection{}, req)
			case "刷新目标":
				return remoteQueuedSubmit("remote-full-refresh")(ctx, generation.Connection{}, req)
			default:
				holderOnce.Do(func() { close(holderEntered) })
				select {
				case <-holderRelease:
				case <-ctx.Done():
					return generation.SubmitOutcome{}, ctx.Err()
				}
				return remoteQueuedSubmit("remote-full-holder")(ctx, generation.Connection{}, req)
			}
		})
		f.protocol.setCancel(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.CancelResponse, error) {
			return generation.CancelResponse{
				Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled,
			}, nil
		})
		f.protocol.setPoll(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
			if handle.ID != "remote-full-refresh" {
				return generation.PollResult{}, errors.New("unexpected poll target")
			}
			return generation.PollResult{Status: generation.RemoteStatusRunning, Progress: 0.5}, nil
		})
	})
	cancelTarget := fixture.submitTextOnly("node-full-cancel", "取消目标")
	fixture.waitTaskStatus(cancelTarget.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-full-cancel"
	})
	refreshTarget := fixture.submitTextOnly("node-full-refresh", "刷新目标")
	fixture.waitTaskStatus(refreshTarget.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-full-refresh"
	})
	holder := fixture.submitTextOnly("node-full-holder", "占槽目标")
	select {
	case <-holderEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("holder submit did not occupy the slot")
	}
	holderBefore, err := fixture.service.GetTask(fixture.ctx, holder.ID)
	if err != nil || holderBefore.Status != generation.TaskStatusSubmitting {
		t.Fatalf("holder before = %#v err=%v", holderBefore, err)
	}

	cancelDone := make(chan testCancelResult, 1)
	go func() {
		result, err := fixture.service.CancelTask(fixture.ctx, cancelTarget.ID)
		cancelDone <- testCancelResult{result: result, err: err}
	}()
	got := waitCancelCall(t, cancelDone, "cancel while slots full")
	if got.err != nil || got.result.Outcome != generation.CancelOutcomeCancelled ||
		got.result.Task.Status != generation.TaskStatusCancelled {
		t.Fatalf("cancel = %#v err=%v", got.result, got.err)
	}

	type refreshResult struct {
		task generation.TaskSummary
		err  error
	}
	refreshDone := make(chan refreshResult, 1)
	go func() {
		task, err := fixture.service.RefreshTask(fixture.ctx, refreshTarget.ID)
		refreshDone <- refreshResult{task: task, err: err}
	}()
	var refreshed refreshResult
	select {
	case refreshed = <-refreshDone:
	case <-time.After(3 * time.Second):
		t.Fatal("refresh blocked while slots were full")
	}
	if refreshed.err != nil || refreshed.task.Status != generation.TaskStatusRunning ||
		refreshed.task.Progress != 0.5 || refreshed.task.ErrorCode != "" {
		t.Fatalf("refresh = %#v err=%v", refreshed.task, refreshed.err)
	}
	holderAfter, err := fixture.service.GetTask(fixture.ctx, holder.ID)
	if err != nil || holderAfter.Status != generation.TaskStatusSubmitting {
		t.Fatalf("holder after = %#v err=%v", holderAfter, err)
	}
	if fixture.protocol.cancelCount() != 1 || fixture.protocol.pollCount() != 1 ||
		fixture.protocol.submitCount() != 3 {
		t.Fatalf("cancel=%d poll=%d submit=%d",
			fixture.protocol.cancelCount(), fixture.protocol.pollCount(), fixture.protocol.submitCount())
	}
	releaseHolder()
	fixture.waitTaskStatus(holder.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-full-holder"
	})
}

func TestRefreshDirectURLUncertainRedownloadsWithoutResubmit(t *testing.T) {
	t.Parallel()
	var fail atomic.Bool
	fail.Store(true)
	var requests atomic.Int64
	pngBytes := testkit.PNG(6, 3)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		requests.Add(1)
		if request.URL.Path != "/media/out.png" {
			http.NotFound(writer, request)
			return
		}
		if fail.Load() {
			writer.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		writer.Header().Set("Content-Type", "image/png")
		_, _ = writer.Write(pngBytes)
	}))
	t.Cleanup(server.Close)
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{Direct: &generation.DirectOutput{
				URL: server.URL + "/media/out.png", Name: "out.png", MIMEType: "image/png",
			}}, nil
		})
	})
	marker := fixture.clock.AfterSeq()
	summary := fixture.submitTextOnly("node-direct-refresh", "直出续下")
	for _, want := range []time.Duration{time.Second, 2 * time.Second, 4 * time.Second} {
		marker = fixture.clock.WaitAfterSince(t, marker, want)
		fixture.clock.Advance(want)
	}
	uncertain := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusUncertain
	})
	if uncertain.SubmitEvidence != generation.SubmitEvidenceAccepted ||
		uncertain.ErrorCode != "remote_server_error" || uncertain.RemoteTaskID != "" ||
		fixture.protocol.submitCount() != 1 || requests.Load() != 4 {
		t.Fatalf("uncertain=%#v submits=%d requests=%d", uncertain, fixture.protocol.submitCount(), requests.Load())
	}
	if !slicesContainAll(uncertain.AllowedActions, generation.TaskActionRefresh, generation.TaskActionAbandon) {
		t.Fatalf("uncertain allowed actions = %v", uncertain.AllowedActions)
	}
	record := fixture.taskRecord(summary.ID)
	if record.RemoteMeta.DirectOutput == nil || record.RemoteMeta.DirectOutput.URL != server.URL+"/media/out.png" {
		t.Fatalf("direct output locator lost: %#v", record.RemoteMeta)
	}

	fail.Store(false)
	refreshed, err := fixture.service.RefreshTask(fixture.ctx, summary.ID)
	if err != nil || refreshed.Status != generation.TaskStatusArchiving || refreshed.ErrorCode != "" {
		t.Fatalf("refresh = %#v err=%v", refreshed, err)
	}
	if fixture.protocol.submitCount() != 1 {
		t.Fatalf("direct URL refresh re-submitted generation: %d", fixture.protocol.submitCount())
	}
	finished := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || finished.SubmitEvidence != generation.SubmitEvidenceAccepted ||
		finished.ErrorCode != "" || fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 1 ||
		fixture.protocol.submitCount() != 1 || requests.Load() != 5 {
		t.Fatalf("finished=%#v submits=%d requests=%d", finished, fixture.protocol.submitCount(), requests.Load())
	}
	archived, err := fixture.assets.GetAsset(fixture.ctx, finished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := fixture.assets.OpenBlob(fixture.ctx, archived.BlobID)
	if err != nil {
		t.Fatal(err)
	}
	data, readErr := io.ReadAll(reader)
	_ = reader.Close()
	if readErr != nil || !bytes.Equal(data, pngBytes) {
		t.Fatalf("archived bytes mismatch readErr=%v", readErr)
	}
}

func TestRefreshRemoteTaskRecoveryAndTerminalOutcomes(t *testing.T) {
	t.Parallel()
	t.Run("uncertain_recovers_to_running", func(t *testing.T) {
		t.Parallel()
		fixture, summary := newUncertainRemoteFixture(t, "remote-refresh-running")
		fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{
				Status: generation.RemoteStatusRunning, Progress: 0.6,
				UpdatedMeta: map[string]string{"stage": "rendering"},
			}, nil
		})
		refreshed, err := fixture.service.RefreshTask(fixture.ctx, summary.ID)
		if err != nil || refreshed.Status != generation.TaskStatusRunning || refreshed.Progress != 0.6 ||
			refreshed.ErrorCode != "" || refreshed.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			fixture.protocol.submitCount() != 1 {
			t.Fatalf("refresh = %#v err=%v submits=%d", refreshed, err, fixture.protocol.submitCount())
		}
		record := fixture.taskRecord(summary.ID)
		if record.Status != generation.TaskStatusRunning || record.ErrorCode != "" ||
			record.PollFailCount != 0 || record.NextPollAt <= fixture.clock.NowMs() ||
			record.RemoteMeta.HandleMeta["stage"] != "rendering" {
			t.Fatalf("recovered record = %#v", record)
		}
		if fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 1 {
			t.Fatal("recovered task lost frozen inputs")
		}
	})

	t.Run("uncertain_completed_archives", func(t *testing.T) {
		t.Parallel()
		fixture, summary := newUncertainRemoteFixture(t, "remote-refresh-completed")
		fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
		})
		fixture.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			return newPNGArtifactStream(t, testkit.PNG(4, 5)), nil
		})
		refreshed, err := fixture.service.RefreshTask(fixture.ctx, summary.ID)
		if err != nil || refreshed.Status != generation.TaskStatusArchiving || fixture.protocol.submitCount() != 1 {
			t.Fatalf("refresh = %#v err=%v submits=%d", refreshed, err, fixture.protocol.submitCount())
		}
		finished := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 1 ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 ||
			fixture.protocol.submitCount() != 1 || fixture.protocol.downloadCount() != 1 {
			t.Fatalf("finished=%#v submits=%d downloads=%d", finished,
				fixture.protocol.submitCount(), fixture.protocol.downloadCount())
		}
	})

	for _, tc := range []struct {
		name       string
		remote     generation.RemoteStatus
		taskErr    *generation.TaskError
		wantStatus generation.TaskStatus
		wantCode   string
	}{
		{
			name: "failed", remote: generation.RemoteStatusFailed,
			wantStatus: generation.TaskStatusFailed, wantCode: "remote_task_failed",
		},
		{
			name: "cancelled", remote: generation.RemoteStatusCancelled,
			wantStatus: generation.TaskStatusCancelled, wantCode: "",
		},
		{
			name: "not_found", remote: generation.RemoteStatusNotFound,
			wantStatus: generation.TaskStatusFailed, wantCode: "remote_task_not_found",
		},
	} {
		tc := tc
		t.Run("uncertain_"+tc.name+"_settles_terminal", func(t *testing.T) {
			t.Parallel()
			fixture, summary := newUncertainRemoteFixture(t, "remote-refresh-"+tc.name)
			fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
				return generation.PollResult{Status: tc.remote, Error: tc.taskErr}, nil
			})
			refreshed, err := fixture.service.RefreshTask(fixture.ctx, summary.ID)
			if err != nil || refreshed.Status != tc.wantStatus || refreshed.ErrorCode != tc.wantCode ||
				refreshed.FinishedAt == 0 ||
				fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 ||
				fixture.protocol.submitCount() != 1 {
				t.Fatalf("refresh = %#v err=%v submits=%d", refreshed, err, fixture.protocol.submitCount())
			}
		})
	}
}

func TestArchiveWinsCASAndAbandonReturnsConflict(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.setSubmit(remoteQueuedSubmit("remote-archive-wins"))
		f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
		})
		f.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			return newPNGArtifactStream(t, testkit.PNG(5, 4)), nil
		})
	})
	input := fixture.importImageInput(0)
	summary := fixture.submit("node-archive-wins", "归档先胜出", []generation.FrozenInput{input})
	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued
	})
	fixture.advanceToNextPoll(summary.ID)
	finished := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	abandoned, err := fixture.service.AbandonTask(fixture.ctx, summary.ID)
	if !errors.Is(err, generation.ErrTaskStateConflict) || abandoned.ID != "" {
		t.Fatalf("abandon after archive = %#v err=%v", abandoned, err)
	}
	record := fixture.taskRecord(summary.ID)
	if record.Status != generation.TaskStatusSucceeded || record.OutputAssetID != finished.OutputAssetID ||
		record.OutputAssetID == "" || fixture.rowsCount("SELECT COUNT(*) FROM generation_versions WHERE task_id=?", summary.ID) != 1 ||
		fixture.rowsCount("SELECT COUNT(*) FROM project_assets WHERE id=?", record.OutputAssetID) != 1 {
		t.Fatalf("archived version damaged by abandon: finished=%#v record=%#v", finished, record)
	}
}

func TestArchiveAndAbandonConcurrentRaceKeepsSingleWinner(t *testing.T) {
	t.Parallel()
	archiveEntered := make(chan struct{})
	startRace := make(chan struct{})
	var hookOnce, startOnce sync.Once
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.setSubmit(remoteQueuedSubmit("remote-race-winner"))
		f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
		})
		f.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			return newPNGArtifactStream(t, testkit.PNG(4, 4)), nil
		})
		f.options.Hooks = &generation.EngineTestHooks{
			OnBeforeArchiveCommit: func(ctx context.Context, _ string) {
				hookOnce.Do(func() { close(archiveEntered) })
				select {
				case <-startRace:
				case <-ctx.Done():
				}
			},
		}
	})
	summary := fixture.submitTextOnly("node-race-winner", "并发归档放弃")
	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-race-winner"
	})
	refreshed, err := fixture.service.RefreshTask(fixture.ctx, summary.ID)
	if err != nil || refreshed.Status != generation.TaskStatusArchiving {
		t.Fatalf("refresh = %#v err=%v", refreshed, err)
	}
	select {
	case <-archiveEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("archive commit hook did not start")
	}
	type abandonOutcome struct {
		summary generation.TaskSummary
		err     error
	}
	abandonedCh := make(chan abandonOutcome, 1)
	go func() {
		<-startRace
		summary, err := fixture.service.AbandonTask(fixture.ctx, summary.ID)
		abandonedCh <- abandonOutcome{summary: summary, err: err}
	}()
	startOnce.Do(func() { close(startRace) })
	abandoned := <-abandonedCh
	final := fixture.taskRecord(summary.ID)
	switch final.Status {
	case generation.TaskStatusSucceeded:
		if !errors.Is(abandoned.err, generation.ErrTaskStateConflict) || abandoned.summary.ID != "" ||
			final.OutputAssetID == "" || fixture.rowsCount("SELECT COUNT(*) FROM generation_versions WHERE task_id=?", summary.ID) != 1 ||
			fixture.rowsCount("SELECT COUNT(*) FROM project_assets WHERE id=?", final.OutputAssetID) != 1 ||
			len(fixture.mediaFiles()) != 1 {
			t.Fatalf("archive winner inconsistent: abandon=%#v err=%v final=%#v files=%v",
				abandoned.summary, abandoned.err, final, fixture.mediaFiles())
		}
	case generation.TaskStatusAbandoned:
		if abandoned.err != nil || abandoned.summary.Status != generation.TaskStatusAbandoned ||
			final.OutputAssetID != "" {
			t.Fatalf("abandon winner inconsistent: abandon=%#v err=%v final=%#v", abandoned.summary, abandoned.err, final)
		}
		testkit.Eventually(t, 3*time.Second, "abandon winner cleanup", func() bool {
			return fixture.rowsCount("SELECT COUNT(*) FROM generation_versions WHERE task_id=?", summary.ID) == 0 &&
				fixture.rowsCount("SELECT COUNT(*) FROM project_assets") == 0 &&
				len(fixture.mediaFiles()) == 0
		})
	default:
		t.Fatalf("unexpected race terminal status: %#v", final)
	}
}

func slicesContainAll[T comparable](values []T, want ...T) bool {
	for _, target := range want {
		found := false
		for _, value := range values {
			if value == target {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func cloneTestMeta(meta map[string]string) map[string]string {
	clone := make(map[string]string, len(meta))
	for key, value := range meta {
		clone[key] = value
	}
	return clone
}
