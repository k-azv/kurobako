package mediajob_test

import (
	"context"
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestEnqueueWithCommitAdmissionLifecycle(t *testing.T) {
	t.Parallel()

	newPassOp := func(id string, validateCalls *atomic.Int32) mediajob.OperationSpec {
		return mediajob.OperationSpec{
			ID:         id,
			OutputKind: "audio",
			Validate: func(req mediajob.EnqueueRequest) (mediajob.OperationPlan, error) {
				if validateCalls != nil {
					validateCalls.Add(1)
				}
				if req.SourceNodeID == "invalid" {
					return mediajob.OperationPlan{}, platform.NewAppError("custom_invalid", nil)
				}
				return mediajob.OperationPlan{
					ExpectedDurationUS: 200_000,
					OutputKind:         "audio",
					OutputFileName:     "out.wav",
					ArchiveSuffix:      "-ok",
					ParamsJSON:         "{}",
				}, nil
			},
			Prepare: func(ctx context.Context, env mediajob.ExecutionEnv, job mediajob.JobSnapshot, workDir string) (mediajob.ExecutionPlan, error) {
				src, err := env.Assets.ResolveBlobPath(ctx, job.Inputs[0].BlobID)
				if err != nil {
					return mediajob.ExecutionPlan{}, err
				}
				outPath := filepath.Join(workDir, job.OutputFileName)
				return mediajob.ExecutionPlan{
					Args:               []string{"-i", src, "-c:a", "pcm_s16le", "-f", "wav", outPath},
					OutputPath:         outPath,
					ExpectedDurationUS: 200_000,
				}, nil
			},
		}
	}

	t.Run("validates_once_and_commit_failure_leaves_no_job", func(t *testing.T) {
		t.Parallel()
		var validateCalls atomic.Int32
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.ExtraOperations = []mediajob.OperationSpec{newPassOp("commit_op", &validateCalls)}
		})
		src := importTestWAV(t, f, "proj-c1", "src.wav", 440, "0.2")

		commitCalled := false
		var appErr *platform.AppError
		_, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
			ProjectID:      "proj-c1",
			Operation:      "commit_op",
			SourceNodeID:   "invalid",
			SourceNodeName: "Clip",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		}, func() error {
			commitCalled = true
			return nil
		})
		if !errors.As(err, &appErr) || appErr.Code != "custom_invalid" {
			t.Fatalf("invalid err = %v, want custom_invalid", err)
		}
		if commitCalled || validateCalls.Load() != 1 {
			t.Fatalf("commitCalled=%v validateCalls=%d, want false and 1", commitCalled, validateCalls.Load())
		}

		validateCalls.Store(0)
		sentinel := errors.New("sqlite reuse failed")
		_, err = f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
			ProjectID:      "proj-c1",
			Operation:      "commit_op",
			SourceNodeID:   "n1",
			SourceNodeName: "Clip",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		}, func() error {
			return sentinel
		})
		if !errors.Is(err, sentinel) {
			t.Fatalf("commit failure err = %v, want sentinel", err)
		}
		if validateCalls.Load() != 1 {
			t.Fatalf("validateCalls = %d, want 1", validateCalls.Load())
		}
		if jobs := f.service.ListProjectJobs("proj-c1"); len(jobs) != 0 || f.service.ActiveCount() != 0 {
			t.Fatalf("expected zero jobs after commit failure, got %#v active=%d", jobs, f.service.ActiveCount())
		}
	})

	t.Run("pause_drains_admitting_and_interrupts_without_dispatch", func(t *testing.T) {
		t.Parallel()
		var dispatched atomic.Bool
		op := newPassOp("drain_op", nil)
		origPrepare := op.Prepare
		op.Prepare = func(ctx context.Context, env mediajob.ExecutionEnv, job mediajob.JobSnapshot, workDir string) (mediajob.ExecutionPlan, error) {
			dispatched.Store(true)
			return origPrepare(ctx, env, job, workDir)
		}
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.ExtraOperations = []mediajob.OperationSpec{op}
		})
		src := importTestWAV(t, f, "proj-drain", "src.wav", 440, "0.2")

		inCommit := make(chan struct{})
		releaseCommit := make(chan struct{})
		enqueueDone := make(chan struct {
			job mediajob.JobSummary
			err error
		}, 1)
		go func() {
			job, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
				ProjectID:      "proj-drain",
				Operation:      "drain_op",
				SourceNodeID:   "n1",
				SourceNodeName: "Admitting",
				SourceNodeKind: "audio",
				Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
			}, func() error {
				close(inCommit)
				<-releaseCommit
				return nil
			})
			enqueueDone <- struct {
				job mediajob.JobSummary
				err error
			}{job, err}
		}()
		<-inCommit

		pauseErr := make(chan error, 1)
		go func() {
			ctx, cancel := context.WithTimeout(f.ctx, 3*time.Second)
			defer cancel()
			pauseErr <- f.service.PauseForQuit(ctx)
		}()

		// PauseForQuit 进入 pausing 后应拒绝新准入且不触发新 commitFn；未进入前探测回调返回错误以避免误注册任务
		probeNotPaused := errors.New("probe: not paused yet")
		testkit.Eventually(t, 2*time.Second, "new admission rejected during pausing", func() bool {
			called := false
			_, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
				ProjectID:      "proj-drain",
				Operation:      "drain_op",
				SourceNodeID:   "n2",
				SourceNodeName: "Rejected",
				SourceNodeKind: "audio",
				Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
			}, func() error {
				called = true
				return probeNotPaused
			})
			var appErr *platform.AppError
			return !called && errors.As(err, &appErr) && appErr.Code == mediajob.CodeLocalTranscodeInterrupted
		})

		select {
		case err := <-pauseErr:
			t.Fatalf("PauseForQuit returned before admitting commitFn exited: %v", err)
		case <-time.After(30 * time.Millisecond):
		}

		close(releaseCommit)
		enq := <-enqueueDone
		if enq.err != nil {
			t.Fatalf("in-flight EnqueueWithCommit err = %v", enq.err)
		}
		if err := <-pauseErr; err != nil {
			t.Fatalf("PauseForQuit err = %v", err)
		}
		if dispatched.Load() {
			t.Fatal("job admitted during pausing must not dispatch worker")
		}
		jobs := f.service.ListProjectJobs("proj-drain")
		if len(jobs) != 1 || jobs[0].ID != enq.job.ID || jobs[0].Status != mediajob.StatusFailed || jobs[0].ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
			t.Fatalf("jobs after pause = %#v, want failed(%s)", jobs, mediajob.CodeLocalTranscodeInterrupted)
		}

		f.service.ResumeFromQuit()
		resumed, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
			ProjectID:      "proj-drain",
			Operation:      "drain_op",
			SourceNodeID:   "n3",
			SourceNodeName: "Resumed",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		}, func() error { return nil })
		if err != nil {
			t.Fatalf("EnqueueWithCommit after ResumeFromQuit: %v", err)
		}
		done := waitForJobTerminal(t, f.service, "proj-drain", resumed.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("resumed job = %#v, want succeeded", done)
		}
	})

	t.Run("pause_timeout_then_resume_recovers_admission", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.ExtraOperations = []mediajob.OperationSpec{newPassOp("timeout_op", nil)}
		})
		src := importTestWAV(t, f, "proj-timeout", "src.wav", 440, "0.2")

		inCommit := make(chan struct{})
		releaseCommit := make(chan struct{})
		enqueueDone := make(chan error, 1)
		var admittedID atomic.Value
		go func() {
			job, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
				ProjectID:      "proj-timeout",
				Operation:      "timeout_op",
				SourceNodeID:   "n1",
				SourceNodeName: "SlowCommit",
				SourceNodeKind: "audio",
				Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
			}, func() error {
				close(inCommit)
				<-releaseCommit
				return nil
			})
			if err == nil {
				admittedID.Store(job.ID)
			}
			enqueueDone <- err
		}()
		<-inCommit

		shortCtx, cancel := context.WithTimeout(f.ctx, 50*time.Millisecond)
		defer cancel()
		if err := f.service.PauseForQuit(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("PauseForQuit err = %v, want DeadlineExceeded", err)
		}
		// 超时后未调用 ResumeFromQuit 前仍应拒绝新准入
		var appErr *platform.AppError
		if _, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
			ProjectID:      "proj-timeout",
			Operation:      "timeout_op",
			SourceNodeID:   "n2",
			SourceNodeName: "Blocked",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		}, func() error { return nil }); !errors.As(err, &appErr) || appErr.Code != mediajob.CodeLocalTranscodeInterrupted {
			t.Fatalf("enqueue after timeout err = %v, want %s", err, mediajob.CodeLocalTranscodeInterrupted)
		}

		f.service.ResumeFromQuit()
		close(releaseCommit)
		if err := <-enqueueDone; err != nil {
			t.Fatalf("slow commit after ResumeFromQuit err = %v", err)
		}
		done := waitForJobTerminal(t, f.service, "proj-timeout", admittedID.Load().(string))
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("slow job after ResumeFromQuit = %#v, want succeeded", done)
		}
	})

	t.Run("close_timeout_and_concurrent_resume_prevent_zombie_job", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.ExtraOperations = []mediajob.OperationSpec{newPassOp("close_op", nil)}
		})
		src := importTestWAV(t, f, "proj-close", "src.wav", 440, "0.2")

		inCommit := make(chan struct{})
		releaseCommit := make(chan struct{})
		enqueueRes := make(chan struct {
			summary mediajob.JobSummary
			err     error
		}, 1)
		go func() {
			summary, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
				ProjectID:      "proj-close",
				Operation:      "close_op",
				SourceNodeID:   "n1",
				SourceNodeName: "LateCommit",
				SourceNodeKind: "audio",
				Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
			}, func() error {
				close(inCommit)
				<-releaseCommit
				return nil
			})
			enqueueRes <- struct {
				summary mediajob.JobSummary
				err     error
			}{summary, err}
		}()
		<-inCommit

		closeDone := make(chan error, 1)
		go func() {
			closeDone <- f.service.Close()
		}()
		// 等待 Close() 进入 pausing/closing 后尝试并发 ResumeFromQuit()，不得重新放开准入
		probeNotClosing := errors.New("probe: not closing yet")
		testkit.Eventually(t, 2*time.Second, "closing blocks admission", func() bool {
			f.service.ResumeFromQuit()
			called := false
			_, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
				ProjectID:      "proj-close",
				Operation:      "close_op",
				SourceNodeID:   "n2",
				SourceNodeName: "AfterResumeDuringClose",
				SourceNodeKind: "audio",
				Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
			}, func() error {
				called = true
				return probeNotClosing
			})
			var appErr *platform.AppError
			return !called && errors.As(err, &appErr) && appErr.Code == mediajob.CodeLocalTranscodeInterrupted
		})
		// 确定进入 closing 后再次 ResumeFromQuit，仍必须拒绝准入
		f.service.ResumeFromQuit()
		calledAfterResume := false
		var resumeErr *platform.AppError
		if _, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
			ProjectID:      "proj-close",
			Operation:      "close_op",
			SourceNodeID:   "n3",
			SourceNodeName: "StillClosed",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		}, func() error {
			calledAfterResume = true
			return nil
		}); calledAfterResume || !errors.As(err, &resumeErr) || resumeErr.Code != mediajob.CodeLocalTranscodeInterrupted {
			t.Fatalf("after ResumeFromQuit during closing: called=%v err=%v", calledAfterResume, err)
		}

		if err := <-closeDone; !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Close err = %v, want DeadlineExceeded", err)
		}
		close(releaseCommit)
		res := <-enqueueRes
		if res.err != nil {
			t.Fatalf("late commit err = %v, want nil with settled terminal summary", res.err)
		}
		if res.summary.Status != mediajob.StatusFailed || res.summary.ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
			t.Fatalf("late commit summary = %#v, want failed(%s)", res.summary, mediajob.CodeLocalTranscodeInterrupted)
		}
		jobs := f.service.ListProjectJobs("proj-close")
		if f.service.ActiveCount() != 0 || len(jobs) != 1 || jobs[0].ID != res.summary.ID || jobs[0].Status != mediajob.StatusFailed || jobs[0].ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
			t.Fatalf("zombie job detected after Close timeout: %#v active=%d", jobs, f.service.ActiveCount())
		}
	})

	t.Run("close_timeout_with_multiple_concurrent_commits_leaves_no_queued_job", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.ExtraOperations = []mediajob.OperationSpec{newPassOp("close_multi_op", nil)}
		})
		src := importTestWAV(t, f, "proj-close-multi", "src.wav", 440, "0.2")

		type enqueueResult struct {
			summary mediajob.JobSummary
			err     error
		}
		startCommit := func(nodeID, nodeName string) (inCommit chan struct{}, release chan struct{}, done chan enqueueResult) {
			inCommit = make(chan struct{})
			release = make(chan struct{})
			done = make(chan enqueueResult, 1)
			go func() {
				summary, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
					ProjectID:      "proj-close-multi",
					Operation:      "close_multi_op",
					SourceNodeID:   nodeID,
					SourceNodeName: nodeName,
					SourceNodeKind: "audio",
					Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
				}, func() error {
					close(inCommit)
					<-release
					return nil
				})
				done <- enqueueResult{summary: summary, err: err}
			}()
			return inCommit, release, done
		}

		inCommit1, releaseCommit1, resCh1 := startCommit("n1", "DuringClosing")
		inCommit2, releaseCommit2, resCh2 := startCommit("n2", "AfterCloseTimeout")
		<-inCommit1
		<-inCommit2

		closeDone := make(chan error, 1)
		go func() {
			closeDone <- f.service.Close()
		}()

		probeNotClosing := errors.New("probe: not closing yet")
		testkit.Eventually(t, 2*time.Second, "close entered closing", func() bool {
			f.service.ResumeFromQuit()
			called := false
			_, err := f.service.EnqueueWithCommit(mediajob.EnqueueRequest{
				ProjectID:      "proj-close-multi",
				Operation:      "close_multi_op",
				SourceNodeID:   "n-probe",
				SourceNodeName: "Probe",
				SourceNodeKind: "audio",
				Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
			}, func() error {
				called = true
				return probeNotClosing
			})
			var appErr *platform.AppError
			return !called && errors.As(err, &appErr) && appErr.Code == mediajob.CodeLocalTranscodeInterrupted
		})

		// 第一笔在 closing 期间完成，此时 Close() 仍被第二笔阻塞未超时
		close(releaseCommit1)
		res1 := <-resCh1
		if res1.err != nil {
			t.Fatalf("first commit during closing err = %v, want nil", res1.err)
		}
		if res1.summary.Status != mediajob.StatusFailed || res1.summary.ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
			t.Fatalf("first commit summary = %#v, want failed(%s)", res1.summary, mediajob.CodeLocalTranscodeInterrupted)
		}
		select {
		case err := <-closeDone:
			t.Fatalf("Close returned before second commit timed out: %v", err)
		default:
		}
		if f.service.ActiveCount() != 0 {
			t.Fatalf("active count after first commit during closing = %d, want 0", f.service.ActiveCount())
		}

		// 等待 Close() 超时返回后再释放第二笔
		if err := <-closeDone; !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Close err = %v, want DeadlineExceeded", err)
		}
		close(releaseCommit2)
		res2 := <-resCh2
		if res2.err != nil {
			t.Fatalf("second commit after close timeout err = %v, want nil", res2.err)
		}
		if res2.summary.Status != mediajob.StatusFailed || res2.summary.ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
			t.Fatalf("second commit summary = %#v, want failed(%s)", res2.summary, mediajob.CodeLocalTranscodeInterrupted)
		}

		jobs := f.service.ListProjectJobs("proj-close-multi")
		if f.service.ActiveCount() != 0 || len(jobs) != 2 {
			t.Fatalf("unexpected jobs after close timeout: len=%d active=%d jobs=%#v", len(jobs), f.service.ActiveCount(), jobs)
		}
		for _, job := range jobs {
			if job.Status != mediajob.StatusFailed || job.ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
				t.Fatalf("residual non-failed job = %#v, want failed(%s)", job, mediajob.CodeLocalTranscodeInterrupted)
			}
		}
	})
}
