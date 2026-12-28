package generation_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

func waitEnginePaused(t *testing.T, fixture *mediaTestFixture, lockedNodeID string) {
	t.Helper()
	submission := generation.TaskSubmission{
		ProjectID: "project", NodeID: lockedNodeID, NodeKind: generation.NodeKindImage,
		ProviderID: fixture.provider.ID, ModelID: fixture.modelID, InputMode: "text-to-image",
	}
	testkit.Eventually(t, 3*time.Second, "task engine paused", func() bool {
		_, _, err := fixture.service.SubmitTask(context.Background(), submission)
		return errors.Is(err, generation.ErrTaskEnginePaused)
	})
}

func waitChannel(t *testing.T, ch <-chan struct{}, desc string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for %s", desc)
	}
}

func TestPauseForQuitAndResumeFromQuitConvergence(t *testing.T) {
	t.Parallel()

	t.Run("preupload_cancels_immediately_and_stops_dispatch", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 1
			f.options.PerProviderSlotLimit = 1
		})
		uploadStarted := make(chan struct{})
		uploadCanceled := make(chan struct{})
		uploadReturned := make(chan struct{})
		releaseUpload := make(chan struct{})
		var once sync.Once
		var closeRelease sync.Once
		t.Cleanup(func() { closeRelease.Do(func() { close(releaseUpload) }) })
		fixture.uploader.setUploadFn(func(ctx context.Context, _ generation.Connection, _ generation.FileUploadInput) (string, error) {
			once.Do(func() { close(uploadStarted) })
			<-ctx.Done()
			close(uploadCanceled)
			<-releaseUpload
			close(uploadReturned)
			return "", ctx.Err()
		})
		input := fixture.importImageInput(0)
		first := fixture.submit("node-quit-preupload", "预上传中断", []generation.FrozenInput{input})
		waitChannel(t, uploadStarted, "pre-upload start")

		fixture.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{
				Remote:        &generation.RemoteHandle{ID: "remote-after-resume"},
				InitialStatus: generation.RemoteStatusQueued,
			}, nil
		})
		second := fixture.submitTextOnly("node-quit-pending", "等待派发")
		if got, err := fixture.service.GetTask(fixture.ctx, second.ID); err != nil || got.Status != generation.TaskStatusPending {
			t.Fatalf("second before pause = %#v, %v", got, err)
		}

		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		select {
		case <-uploadCanceled:
		default:
			t.Fatal("pre-upload context was not canceled before PauseForQuit returned")
		}
		firstAfter, err := fixture.service.GetTask(fixture.ctx, first.ID)
		noErr(t, err)
		if firstAfter.Status != generation.TaskStatusFailed ||
			firstAfter.SubmitEvidence != generation.SubmitEvidenceNotSent ||
			firstAfter.ErrorCode != generation.CodeLocalQueuedInterrupted ||
			firstAfter.FinishedAt == 0 ||
			len(firstAfter.AllowedActions) != 1 || firstAfter.AllowedActions[0] != generation.TaskActionRetry {
			t.Fatalf("first after pause = %#v", firstAfter)
		}
		if count := testkit.RowCount(t, fixture.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", first.ID); count != 0 {
			t.Fatalf("first frozen inputs = %d", count)
		}
		noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-quit-preupload"))
		secondAfter, err := fixture.service.GetTask(fixture.ctx, second.ID)
		noErr(t, err)
		if secondAfter.Status != generation.TaskStatusPending || secondAfter.SubmitEvidence != generation.SubmitEvidenceNotSent {
			t.Fatalf("second after pause = %#v", secondAfter)
		}
		if fixture.protocol.submitCount() != 0 {
			t.Fatalf("preupload submit count = %d", fixture.protocol.submitCount())
		}
		closeRelease.Do(func() { close(releaseUpload) })
		waitChannel(t, uploadReturned, "pre-upload return")

		fixture.service.ResumeFromQuit()
		resumed := fixture.waitTaskStatus(second.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-after-resume"
		})
		if resumed.SubmitEvidence != generation.SubmitEvidenceAccepted || fixture.protocol.submitCount() != 1 {
			t.Fatalf("resumed = %#v submit=%d", resumed, fixture.protocol.submitCount())
		}
		noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-quit-preupload"))
	})

	t.Run("ambiguous_grace_persists_direct_url_then_resume_archives_without_resubmit", func(t *testing.T) {
		t.Parallel()
		png := testkit.PNG(6, 5)
		var requests atomic.Int64
		server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			requests.Add(1)
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png)
		}))
		t.Cleanup(server.Close)
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.baseURL = server.URL
		})
		submitEntered := make(chan struct{})
		submitRelease := make(chan struct{})
		var once sync.Once
		fixture.protocol.setSubmit(func(ctx context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
			once.Do(func() { close(submitEntered) })
			select {
			case <-submitRelease:
				return generation.SubmitOutcome{Direct: &generation.DirectOutput{
					URL: server.URL + "/artifact", Name: "artifact.png", MIMEType: "image/png",
				}}, nil
			case <-ctx.Done():
				return generation.SubmitOutcome{}, ctx.Err()
			}
		})
		task := fixture.submitTextOnly("node-quit-direct-grace", "宽限内直出 URL")
		waitChannel(t, submitEntered, "submit entered ambiguous")

		pauseDone := make(chan error, 1)
		go func() {
			pauseDone <- fixture.service.PauseForQuit(context.Background(), 2*time.Second)
		}()
		waitEnginePaused(t, fixture, task.NodeID)
		close(submitRelease)
		noErr(t, <-pauseDone)

		archiving, err := fixture.service.GetTask(fixture.ctx, task.ID)
		noErr(t, err)
		if archiving.Status != generation.TaskStatusArchiving ||
			archiving.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			archiving.RemoteTaskID != "" || fixture.protocol.submitCount() != 1 {
			t.Fatalf("archiving after grace = %#v submit=%d", archiving, fixture.protocol.submitCount())
		}
		record := fixture.taskRecord(task.ID)
		if record.RemoteMeta.DirectOutput == nil || record.RemoteMeta.DirectOutput.URL != server.URL+"/artifact" {
			t.Fatalf("persisted direct output = %#v", record.RemoteMeta)
		}
		if requests.Load() != 0 {
			t.Fatalf("download started while paused: %d", requests.Load())
		}

		fixture.service.ResumeFromQuit()
		finished := fixture.waitTaskStatus(task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded || current.Status == generation.TaskStatusFailed
		})
		if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" ||
			fixture.protocol.submitCount() != 1 || requests.Load() != 1 {
			t.Fatalf("finished = %#v submit=%d requests=%d",
				finished, fixture.protocol.submitCount(), requests.Load())
		}
		noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, task.NodeID))
	})

	t.Run("ambiguous_grace_expired_converges_uncertain_and_keeps_single_post", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.withUploader = false
		})
		submitEntered := make(chan struct{})
		var once sync.Once
		fixture.protocol.setSubmit(func(ctx context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
			once.Do(func() { close(submitEntered) })
			<-ctx.Done()
			return generation.SubmitOutcome{}, ctx.Err()
		})
		input := fixture.importImageInput(0)
		task := fixture.submit("node-quit-grace-expire", "宽限耗尽", []generation.FrozenInput{input})
		waitChannel(t, submitEntered, "submit entered ambiguous")

		noErr(t, fixture.service.PauseForQuit(fixture.ctx, 25*time.Millisecond))
		uncertain, err := fixture.service.GetTask(fixture.ctx, task.ID)
		noErr(t, err)
		if uncertain.Status != generation.TaskStatusUncertain ||
			uncertain.ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			uncertain.SubmitEvidence != generation.SubmitEvidenceAmbiguous ||
			uncertain.ProtectedMode || uncertain.FinishedAt != 0 ||
			!slices.Equal(uncertain.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionAbandon}) {
			t.Fatalf("uncertain after grace = %#v", uncertain)
		}
		if record := fixture.taskRecord(task.ID); record.NextPollAt != 0 || fixture.protocol.pollCount() != 0 {
			t.Fatalf("record = %#v polls=%d", record, fixture.protocol.pollCount())
		}
		if count := testkit.RowCount(t, fixture.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID); count != 1 {
			t.Fatalf("uncertain frozen inputs = %d", count)
		}
		if err := generation.EnsureNodeWritable(fixture.ctx, fixture.store, task.NodeID); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("uncertain node lock = %v, want ErrNodeLocked", err)
		}
		if fixture.protocol.submitCount() != 1 {
			t.Fatalf("submit POST count = %d, want 1", fixture.protocol.submitCount())
		}

		fixture.service.ResumeFromQuit()
		afterResume, err := fixture.service.GetTask(fixture.ctx, task.ID)
		noErr(t, err)
		if afterResume.Status != generation.TaskStatusUncertain ||
			afterResume.ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			!slices.Equal(afterResume.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionAbandon}) ||
			fixture.protocol.submitCount() != 1 {
			t.Fatalf("after resume = %#v submit=%d", afterResume, fixture.protocol.submitCount())
		}
		if err := generation.EnsureNodeWritable(fixture.ctx, fixture.store, task.NodeID); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("after resume node lock = %v", err)
		}
		abandoned, err := fixture.service.AbandonTask(fixture.ctx, task.ID)
		noErr(t, err)
		if abandoned.Status != generation.TaskStatusAbandoned || len(abandoned.AllowedActions) != 0 {
			t.Fatalf("abandoned = %#v", abandoned)
		}
		noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, task.NodeID))
		if count := testkit.RowCount(t, fixture.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID); count != 0 {
			t.Fatalf("abandoned frozen inputs = %d", count)
		}
	})

	t.Run("extreme_budget_canceled_ctx_and_orphan_resume_convergence", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, nil)
		submitEntered := make(chan struct{})
		var once sync.Once
		fixture.protocol.setSubmit(func(ctx context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
			once.Do(func() { close(submitEntered) })
			<-ctx.Done()
			return generation.SubmitOutcome{}, ctx.Err()
		})
		task := fixture.submitTextOnly("node-quit-extreme", "极限退出预算")
		waitChannel(t, submitEntered, "submit entered ambiguous")

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		noErr(t, fixture.service.PauseForQuit(canceledCtx, 4*time.Second))
		fixture.service.ResumeFromQuit()
		eventuallyTask := fixture.waitTaskStatus(task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusUncertain
		})
		if eventuallyTask.ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			fixture.protocol.submitCount() != 1 ||
			!slices.Equal(eventuallyTask.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionAbandon}) {
			t.Fatalf("extreme budget task = %#v submit=%d", eventuallyTask, fixture.protocol.submitCount())
		}

		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		seedRecoveryAsset(t, fixture, "asset-quit-orphan", "文本原正文")
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "orphan-ambiguous", nodeID: "node-orphan-ambiguous",
			status:         string(generation.TaskStatusSubmitting),
			submitEvidence: string(generation.SubmitEvidenceAmbiguous), frozenAssetID: "asset-quit-orphan",
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "orphan-not-sent", nodeID: "node-orphan-not-sent",
			status:         string(generation.TaskStatusSubmitting),
			submitEvidence: string(generation.SubmitEvidenceNotSent), frozenAssetID: "asset-quit-orphan",
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "orphan-archiving-body", nodeID: "node-orphan-archiving-body",
			status:         string(generation.TaskStatusArchiving),
			submitEvidence: string(generation.SubmitEvidenceAccepted), frozenAssetID: "asset-quit-orphan",
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "orphan-text-running", nodeID: "node-orphan-text-running", nodeKind: generation.NodeKindText,
			status: string(generation.TaskStatusRunning), inputMode: "script",
			submitEvidence: string(generation.SubmitEvidenceAccepted), frozenAssetID: "asset-quit-orphan",
		})
		fixture.service.ResumeFromQuit()

		ambiguous, err := fixture.service.GetTask(fixture.ctx, "orphan-ambiguous")
		noErr(t, err)
		if ambiguous.Status != generation.TaskStatusUncertain ||
			ambiguous.ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			!slices.Equal(ambiguous.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionAbandon}) ||
			fixture.protocol.submitCount() != 1 {
			t.Fatalf("orphan ambiguous = %#v submit=%d", ambiguous, fixture.protocol.submitCount())
		}
		if record := fixture.taskRecord("orphan-ambiguous"); record.NextPollAt != 0 {
			t.Fatalf("orphan ambiguous next_poll_at = %d", record.NextPollAt)
		}
		if count := testkit.RowCount(t, fixture.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='orphan-ambiguous'"); count != 1 {
			t.Fatalf("orphan ambiguous inputs = %d", count)
		}
		for _, tc := range []struct{ id, code string }{
			{"orphan-not-sent", generation.CodeLocalQueuedInterrupted},
			{"orphan-archiving-body", generation.CodeSyncArchiveInterrupted},
			{"orphan-text-running", generation.CodeTextStreamInterrupted},
		} {
			got, err := fixture.service.GetTask(fixture.ctx, tc.id)
			noErr(t, err)
			if got.Status != generation.TaskStatusFailed || got.ErrorCode != tc.code || got.FinishedAt == 0 ||
				len(got.AllowedActions) != 1 || got.AllowedActions[0] != generation.TaskActionRetry {
				t.Fatalf("%s = %#v", tc.id, got)
			}
			if count := testkit.RowCount(t, fixture.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", tc.id); count != 0 {
				t.Fatalf("%s frozen inputs = %d", tc.id, count)
			}
			noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, "node-"+tc.id))
		}
	})

	t.Run("body_archive_cancels_to_failed_and_remote_archive_resumes_without_resubmit", func(t *testing.T) {
		t.Parallel()
		var bodyHookCalls atomic.Int64
		bodyEntered := make(chan struct{})
		var bodyOnce sync.Once
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.options.Hooks = &generation.EngineTestHooks{
				OnBeforeArchiveCommit: func(ctx context.Context, taskID string) {
					call := bodyHookCalls.Add(1)
					if call == 1 {
						bodyOnce.Do(func() { close(bodyEntered) })
						<-ctx.Done()
					}
				},
			}
		})
		fixture.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{Direct: &generation.DirectOutput{
				Body: io.NopCloser(bytes.NewReader(testkit.PNG(4, 4))), Name: "body.png", MIMEType: "image/png",
			}}, nil
		})
		bodyTask := fixture.submitTextOnly("node-quit-body-archive", "纯内存 Body 归档")
		waitChannel(t, bodyEntered, "body archive hook")
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		bodySummary, err := fixture.service.GetTask(fixture.ctx, bodyTask.ID)
		noErr(t, err)
		if bodySummary.Status != generation.TaskStatusFailed ||
			bodySummary.ErrorCode != generation.CodeSyncArchiveInterrupted ||
			bodySummary.FinishedAt == 0 ||
			len(bodySummary.AllowedActions) != 1 || bodySummary.AllowedActions[0] != generation.TaskActionRetry {
			t.Fatalf("body archive after pause = %#v", bodySummary)
		}
		noErr(t, generation.EnsureNodeWritable(fixture.ctx, fixture.store, bodyTask.NodeID))
		if fixture.protocol.submitCount() != 1 {
			t.Fatalf("body submit count = %d", fixture.protocol.submitCount())
		}
		fixture.service.ResumeFromQuit()

		remoteEntered := make(chan struct{})
		var remoteOnce sync.Once
		downloadCalls := atomic.Int64{}
		remoteFixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.options.Hooks = &generation.EngineTestHooks{
				OnBeforeArchiveCommit: func(ctx context.Context, taskID string) {
					if downloadCalls.Load() == 1 {
						remoteOnce.Do(func() { close(remoteEntered) })
						<-ctx.Done()
					}
				},
			}
			f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
				return generation.SubmitOutcome{
					Remote:        &generation.RemoteHandle{ID: "remote-download"},
					InitialStatus: generation.RemoteStatusQueued,
				}, nil
			})
			f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
				return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
			})
			f.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
				downloadCalls.Add(1)
				return newPNGArtifactStream(f.t, testkit.PNG(5, 4)), nil
			})
		})
		remoteTask := remoteFixture.submitTextOnly("node-quit-remote-archive", "远端归档中断")
		remoteFixture.waitTaskStatus(remoteTask.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-download"
		})
		remoteFixture.advanceToNextPoll(remoteTask.ID)
		waitChannel(t, remoteEntered, "remote archive hook")
		noErr(t, remoteFixture.service.PauseForQuit(remoteFixture.ctx, time.Second))
		archiving, err := remoteFixture.service.GetTask(remoteFixture.ctx, remoteTask.ID)
		noErr(t, err)
		if archiving.Status != generation.TaskStatusArchiving ||
			archiving.RemoteTaskID != "remote-download" ||
			archiving.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			downloadCalls.Load() != 1 || remoteFixture.protocol.submitCount() != 1 {
			t.Fatalf("remote archive after pause = %#v downloads=%d submit=%d",
				archiving, downloadCalls.Load(), remoteFixture.protocol.submitCount())
		}
		remoteFixture.service.ResumeFromQuit()
		finished := remoteFixture.waitTaskStatus(remoteTask.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded || current.Status == generation.TaskStatusFailed
		})
		if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" ||
			downloadCalls.Load() != 2 || remoteFixture.protocol.submitCount() != 1 {
			t.Fatalf("resumed remote archive = %#v downloads=%d submit=%d",
				finished, downloadCalls.Load(), remoteFixture.protocol.submitCount())
		}
		noErr(t, generation.EnsureNodeWritable(remoteFixture.ctx, remoteFixture.store, remoteTask.NodeID))
	})
}
