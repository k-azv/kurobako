//go:build !windows

package mediajob_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func writeExecutableScript(t *testing.T, name, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatalf("write script %s: %v", name, err)
	}
	return path
}

func assertProcessGone(t *testing.T, pid int) {
	t.Helper()
	testkit.Eventually(t, 3*time.Second, fmt.Sprintf("pid %d gone", pid), func() bool {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return true
		}
		// Linux 下子进程未回收前可能处于 zombie（Z）状态，也视为已终止
		stat, readErr := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if readErr != nil {
			return true
		}
		fields := strings.Fields(string(stat))
		return len(fields) >= 3 && fields[2] == "Z"
	})
}

func simpleAudioOp(id string, expectedUS int64) mediajob.OperationSpec {
	return mediajob.OperationSpec{
		ID:         id,
		OutputKind: "audio",
		Validate: func(req mediajob.EnqueueRequest) (mediajob.OperationPlan, error) {
			return mediajob.OperationPlan{
				ExpectedDurationUS: expectedUS,
				OutputKind:         "audio",
				OutputFileName:     "out.wav",
				ArchiveSuffix:      "-test",
				ParamsJSON:         "{}",
			}, nil
		},
		Prepare: func(ctx context.Context, env mediajob.ExecutionEnv, job mediajob.JobSnapshot, workDir string) (mediajob.ExecutionPlan, error) {
			outPath := filepath.Join(workDir, job.OutputFileName)
			return mediajob.ExecutionPlan{
				Args:               []string{outPath},
				OutputPath:         outPath,
				ExpectedDurationUS: expectedUS,
			}, nil
		},
	}
}

func TestProgressFallbackThrottlingAndCap(t *testing.T) {
	t.Parallel()
	wavPath := filepath.Join(t.TempDir(), "valid.wav")
	if err := os.WriteFile(wavPath, testkit.MinimalWAV(), 0o600); err != nil {
		t.Fatal(err)
	}
	script := writeExecutableScript(t, "fake-ffmpeg-progress", fmt.Sprintf(`
out=""
for arg in "$@"; do out="$arg"; done
# 验证引擎统一注入了 -nostdin -progress pipe:1 -nostats
case " $* " in
  *" -nostdin "*|*" -progress pipe:1 "*|*" -nostats "*) ;;
  *) echo "missing required flags: $*" >&2; exit 2 ;;
esac
echo "out_time_us=N/A"
echo "out_time_ms=100000"
echo "progress=continue"
echo "out_time_us=102000"
echo "progress=continue"
echo "out_time_us=500000"
echo "progress=continue"
echo "out_time_us=1500000"
echo "progress=end"
cp %q "$out"
`, wavPath))

	f := newTestFixture(t, func(cfg *mediajob.Config) {
		cfg.FFmpegPath = script
		cfg.ProgressThrottle = 150 * time.Millisecond
		cfg.ExtraOperations = []mediajob.OperationSpec{simpleAudioOp("test_progress", 1_000_000)}
	})
	src := importTestWAV(t, f, "proj-prog", "src.wav", 440, "0.2")

	job, err := f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      "proj-prog",
		Operation:      "test_progress",
		SourceNodeID:   "n1",
		SourceNodeName: "Clip",
		SourceNodeKind: "audio",
		Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
	})
	if err != nil {
		t.Fatal(err)
	}
	done := waitForJobTerminal(t, f.service, "proj-prog", job.ID)
	if done.Status != mediajob.StatusSucceeded || done.Progress != 1 {
		t.Fatalf("done = %#v", done)
	}
	f.service.Close()

	var progressPoints []float64
	for _, ev := range f.events.snapshot() {
		if ev.ID != job.ID {
			continue
		}
		if ev.Status == mediajob.StatusRunning || ev.Status == mediajob.StatusArchiving {
			if ev.Progress > 0.99 {
				t.Fatalf("non-terminal progress exceeded 0.99: %#v", ev)
			}
			if ev.Progress > 0 && (len(progressPoints) == 0 || ev.Progress > progressPoints[len(progressPoints)-1]) {
				progressPoints = append(progressPoints, ev.Progress)
			}
		}
	}
	// 100000us (0.10, out_time_ms 回退), 102000us 被节流丢弃, 500000us (0.50), 1500000us 封顶 0.99
	want := []float64{0.10, 0.50, 0.99}
	if len(progressPoints) != len(want) {
		t.Fatalf("progressPoints = %v, want %v", progressPoints, want)
	}
	for i := range want {
		if diff := progressPoints[i] - want[i]; diff < -0.0001 || diff > 0.0001 {
			t.Fatalf("progressPoints[%d] = %v, want %v", i, progressPoints[i], want[i])
		}
	}
}

func TestCancelQueuedAndRunningKillsProcessTree(t *testing.T) {
	t.Parallel()
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	script := writeExecutableScript(t, "fake-ffmpeg-tree", fmt.Sprintf(`
sleep 60 &
echo $! > %q
wait
`, pidFile))

	f := newTestFixture(t, func(cfg *mediajob.Config) {
		cfg.MaxConcurrency = 1
		cfg.FFmpegPath = script
		cfg.TermGrace = 100 * time.Millisecond
		cfg.ExtraOperations = []mediajob.OperationSpec{simpleAudioOp("test_tree", 1_000_000)}
	})
	src := importTestWAV(t, f, "proj-cancel", "src.wav", 440, "0.2")

	runningJob, err := f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      "proj-cancel",
		Operation:      "test_tree",
		SourceNodeID:   "n1",
		SourceNodeName: "Running",
		SourceNodeKind: "audio",
		Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
	})
	if err != nil {
		t.Fatal(err)
	}
	queuedJob, err := f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      "proj-cancel",
		Operation:      "test_tree",
		SourceNodeID:   "n2",
		SourceNodeName: "Queued",
		SourceNodeKind: "audio",
		Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
	})
	if err != nil {
		t.Fatal(err)
	}

	var childPID int
	testkit.Eventually(t, 3*time.Second, "child pid written", func() bool {
		raw, err := os.ReadFile(pidFile)
		if err != nil {
			return false
		}
		parsed, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || parsed <= 0 {
			return false
		}
		childPID = parsed
		return true
	})

	// 排队任务先取消：立即出队置 cancelled
	cancelledQueued, err := f.service.CancelJob(queuedJob.ID)
	if err != nil || cancelledQueued.Status != mediajob.StatusCancelled {
		t.Fatalf("cancel queued = %#v err=%v", cancelledQueued, err)
	}
	// 运行中任务取消：终止整棵进程树并清理临时目录
	cancelledRunning, err := f.service.CancelJob(runningJob.ID)
	if err != nil || cancelledRunning.Status != mediajob.StatusCancelled {
		t.Fatalf("cancel running = %#v err=%v", cancelledRunning, err)
	}
	assertProcessGone(t, childPID)
	if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
		t.Fatalf("expected empty tempRoot after cancel, got %v err=%v", entries, err)
	}
	var appErr *platform.AppError
	if _, err := f.service.CancelJob(runningJob.ID); !errors.As(err, &appErr) || appErr.Code != mediajob.CodeLocalJobStateConflict {
		t.Fatalf("cancel terminal err = %v, want %s", err, mediajob.CodeLocalJobStateConflict)
	}
}

func TestCancelKillsOrphanDescendantIgnoringSIGTERM(t *testing.T) {
	t.Parallel()
	pidFile := filepath.Join(t.TempDir(), "orphan.pid")
	script := writeExecutableScript(t, "fake-ffmpeg-orphan-term", fmt.Sprintf(`
(trap '' TERM; exec sleep 60) </dev/null >/dev/null 2>&1 &
echo $! > %q
trap 'exit 0' TERM
while :; do
  sleep 0.05
done
`, pidFile))

	f := newTestFixture(t, func(cfg *mediajob.Config) {
		cfg.MaxConcurrency = 1
		cfg.FFmpegPath = script
		cfg.TermGrace = 2 * time.Second
		cfg.ExtraOperations = []mediajob.OperationSpec{simpleAudioOp("test_orphan", 1_000_000)}
	})
	src := importTestWAV(t, f, "proj-orphan", "src.wav", 440, "0.2")
	job, err := f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      "proj-orphan",
		Operation:      "test_orphan",
		SourceNodeID:   "n1",
		SourceNodeName: "Orphan",
		SourceNodeKind: "audio",
		Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var orphanPID int
	testkit.Eventually(t, 3*time.Second, "orphan pid written", func() bool {
		raw, err := os.ReadFile(pidFile)
		if err != nil {
			return false
		}
		parsed, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || parsed <= 0 {
			return false
		}
		orphanPID = parsed
		return true
	})

	// 无论断言是否通过，退出时兜底清理可能残留的 sleep 60 进程
	t.Cleanup(func() { _ = syscall.Kill(orphanPID, syscall.SIGKILL) })
	cancelled, err := f.service.CancelJob(job.ID)
	if err != nil || cancelled.Status != mediajob.StatusCancelled {
		t.Fatalf("cancel orphan = %#v err=%v", cancelled, err)
	}
	assertProcessGone(t, orphanPID)
}

func TestCancelArchivingPrepareAndCommitBoundary(t *testing.T) {
	t.Parallel()
	wavPath := filepath.Join(t.TempDir(), "valid.wav")
	if err := os.WriteFile(wavPath, testkit.MinimalWAV(), 0o600); err != nil {
		t.Fatal(err)
	}
	copyScript := writeExecutableScript(t, "fake-ffmpeg-copy", fmt.Sprintf(`
out=""
for arg in "$@"; do out="$arg"; done
cp %q "$out"
`, wavPath))

	t.Run("cancel_in_archiving_prepare_releases_uncommitted_blob", func(t *testing.T) {
		t.Parallel()
		entered := make(chan struct{})
		release := make(chan struct{})
		var txCalled bool
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = copyScript
			cfg.ExtraOperations = []mediajob.OperationSpec{simpleAudioOp("test_arch_prep", 100_000)}
		})
		src := importTestWAV(t, f, "proj-ap", "src.wav", 440, "0.2")
		baselineFiles := countRegularFiles(t, f.media.Root())
		baselineBlobs := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs")

		f.committer.hook = func(ctx context.Context, req mediajob.CommitDerivedOutputRequest) (mediajob.CommittedDerivedOutput, error) {
			close(entered)
			<-release
			if err := req.BeforeTransaction(); err != nil {
				return mediajob.CommittedDerivedOutput{}, err
			}
			txCalled = true
			req.PreparedMedia.Commit()
			return mediajob.CommittedDerivedOutput{OutputNodeID: "bad"}, nil
		}

		job, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-ap",
			Operation:      "test_arch_prep",
			SourceNodeID:   "n1",
			SourceNodeName: "Clip",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		})
		if err != nil {
			t.Fatal(err)
		}
		<-entered

		cancelDone := make(chan mediajob.JobSummary, 1)
		cancelErr := make(chan error, 1)
		go func() {
			got, err := f.service.CancelJob(job.ID)
			cancelDone <- got
			cancelErr <- err
		}()
		// 等 CancelJob 标记 cancelReq 后再放行，使 BeforeTransaction 仲裁生效
		time.Sleep(30 * time.Millisecond)
		close(release)
		if err := <-cancelErr; err != nil {
			t.Fatalf("CancelJob err: %v", err)
		}
		got := <-cancelDone
		if got.Status != mediajob.StatusCancelled {
			t.Fatalf("status = %s, want cancelled", got.Status)
		}
		if txCalled {
			t.Fatal("transaction should not run after archiving prepare cancellation")
		}
		if after := countRegularFiles(t, f.media.Root()); after != baselineFiles {
			t.Fatalf("managed media files = %d, want %d (leaked uncommitted blob)", after, baselineFiles)
		}
		if blobs := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs"); blobs != baselineBlobs {
			t.Fatalf("blobs count = %d, want %d", blobs, baselineBlobs)
		}
		if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})

	t.Run("cancel_after_before_transaction_waits_for_succeeded", func(t *testing.T) {
		t.Parallel()
		inTx := make(chan struct{})
		release := make(chan struct{})
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = copyScript
			cfg.ExtraOperations = []mediajob.OperationSpec{simpleAudioOp("test_arch_commit", 100_000)}
		})
		src := importTestWAV(t, f, "proj-ac", "src.wav", 440, "0.2")
		f.committer.hook = func(ctx context.Context, req mediajob.CommitDerivedOutputRequest) (mediajob.CommittedDerivedOutput, error) {
			if err := req.BeforeTransaction(); err != nil {
				return mediajob.CommittedDerivedOutput{}, err
			}
			close(inTx)
			<-release
			req.PreparedMedia.Commit()
			return mediajob.CommittedDerivedOutput{
				OutputNodeID:   "committed-node",
				OutputNodeName: "Committed",
				OutputNodeKind: "audio",
				OutputAssetID:  req.PreparedMedia.Asset.ID,
			}, nil
		}

		job, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-ac",
			Operation:      "test_arch_commit",
			SourceNodeID:   "n1",
			SourceNodeName: "Clip",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		})
		if err != nil {
			t.Fatal(err)
		}
		<-inTx

		cancelDone := make(chan mediajob.JobSummary, 1)
		go func() {
			got, _ := f.service.CancelJob(job.ID)
			cancelDone <- got
		}()
		select {
		case early := <-cancelDone:
			t.Fatalf("CancelJob returned before commit settled: %#v", early)
		case <-time.After(40 * time.Millisecond):
		}
		close(release)
		got := <-cancelDone
		if got.Status != mediajob.StatusSucceeded || got.Progress != 1 || got.OutputNodeID != "committed-node" {
			t.Fatalf("got = %#v, want succeeded commit outcome", got)
		}
	})

	t.Run("commit_failure_with_cancel_settles_failed_and_cleans_up", func(t *testing.T) {
		t.Parallel()
		inTx := make(chan struct{})
		release := make(chan struct{})
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = copyScript
			cfg.ExtraOperations = []mediajob.OperationSpec{simpleAudioOp("test_arch_fail", 100_000)}
		})
		src := importTestWAV(t, f, "proj-af", "src.wav", 440, "0.2")
		baselineFiles := countRegularFiles(t, f.media.Root())

		f.committer.hook = func(ctx context.Context, req mediajob.CommitDerivedOutputRequest) (mediajob.CommittedDerivedOutput, error) {
			if err := req.BeforeTransaction(); err != nil {
				return mediajob.CommittedDerivedOutput{}, err
			}
			close(inTx)
			<-release
			return mediajob.CommittedDerivedOutput{}, errors.New("simulated sqlite failure")
		}

		job, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-af",
			Operation:      "test_arch_fail",
			SourceNodeID:   "n1",
			SourceNodeName: "Clip",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		})
		if err != nil {
			t.Fatal(err)
		}
		<-inTx
		cancelDone := make(chan mediajob.JobSummary, 1)
		go func() {
			got, _ := f.service.CancelJob(job.ID)
			cancelDone <- got
		}()
		time.Sleep(30 * time.Millisecond)
		close(release)
		got := <-cancelDone
		if got.Status != mediajob.StatusFailed || got.ErrorCode != mediajob.CodeLocalTranscodeFailed {
			t.Fatalf("got = %#v, want failed(%s)", got, mediajob.CodeLocalTranscodeFailed)
		}
		if after := countRegularFiles(t, f.media.Root()); after != baselineFiles {
			t.Fatalf("managed media files = %d, want %d (leaked blob on tx failure)", after, baselineFiles)
		}
		if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})
}

func TestMissingFFmpegAndQuitPauseResume(t *testing.T) {
	t.Parallel()

	t.Run("missing_ffmpeg_error_code", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = filepath.Join(t.TempDir(), "nonexistent-ffmpeg")
			cfg.ExtraOperations = []mediajob.OperationSpec{simpleAudioOp("test_missing", 100_000)}
		})
		src := importTestWAV(t, f, "proj-miss", "src.wav", 440, "0.2")
		job, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-miss",
			Operation:      "test_missing",
			SourceNodeID:   "n1",
			SourceNodeName: "Clip",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		})
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-miss", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeFFmpegNotFound || len(done.ErrorParams) != 0 {
			t.Fatalf("done = %#v, want failed(%s) without leaked stderr", done, mediajob.CodeFFmpegNotFound)
		}
	})

	t.Run("pause_for_quit_interrupts_and_resume_accepts_new_jobs", func(t *testing.T) {
		t.Parallel()
		pidFile := filepath.Join(t.TempDir(), "quit-child.pid")
		wavPath := filepath.Join(t.TempDir(), "valid.wav")
		if err := os.WriteFile(wavPath, testkit.MinimalWAV(), 0o600); err != nil {
			t.Fatal(err)
		}
		script := writeExecutableScript(t, "fake-ffmpeg-quit", fmt.Sprintf(`
out=""
for arg in "$@"; do out="$arg"; done
if [ ! -f %q ]; then
  sleep 60 &
  echo $! > %q
  wait
  exit 0
fi
cp %q "$out"
`, pidFile, pidFile, wavPath))

		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.MaxConcurrency = 1
			cfg.FFmpegPath = script
			cfg.TermGrace = 100 * time.Millisecond
			cfg.ExtraOperations = []mediajob.OperationSpec{simpleAudioOp("test_quit", 100_000)}
		})
		src := importTestWAV(t, f, "proj-quit", "src.wav", 440, "0.2")

		first, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-quit",
			Operation:      "test_quit",
			SourceNodeID:   "n1",
			SourceNodeName: "First",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		})
		if err != nil {
			t.Fatal(err)
		}
		second, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-quit",
			Operation:      "test_quit",
			SourceNodeID:   "n2",
			SourceNodeName: "Second",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		})
		if err != nil {
			t.Fatal(err)
		}

		var childPID int
		testkit.Eventually(t, 3*time.Second, "quit child pid written", func() bool {
			raw, err := os.ReadFile(pidFile)
			if err != nil {
				return false
			}
			parsed, err := strconv.Atoi(strings.TrimSpace(string(raw)))
			if err != nil || parsed <= 0 {
				return false
			}
			childPID = parsed
			return true
		})

		quitCtx, cancel := context.WithTimeout(f.ctx, 3*time.Second)
		defer cancel()
		if err := f.service.PauseForQuit(quitCtx); err != nil {
			t.Fatalf("PauseForQuit: %v", err)
		}
		assertProcessGone(t, childPID)
		if f.service.ActiveCount() != 0 {
			t.Fatalf("active count after PauseForQuit = %d", f.service.ActiveCount())
		}
		if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot after PauseForQuit = %v err=%v", entries, err)
		}
		seenInterrupted := map[string]bool{}
		for _, ev := range f.events.snapshot() {
			if ev.Status == mediajob.StatusFailed && ev.ErrorCode == mediajob.CodeLocalTranscodeInterrupted {
				seenInterrupted[ev.ID] = true
			}
		}
		if !seenInterrupted[first.ID] || !seenInterrupted[second.ID] {
			t.Fatalf("expected interrupted events delivered before PauseForQuit returned, got %v", seenInterrupted)
		}

		var appErr *platform.AppError
		if _, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-quit",
			Operation:      "test_quit",
			SourceNodeID:   "n3",
			SourceNodeName: "Blocked",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		}); !errors.As(err, &appErr) || appErr.Code != mediajob.CodeLocalTranscodeInterrupted {
			t.Fatalf("enqueue while paused err = %v, want %s", err, mediajob.CodeLocalTranscodeInterrupted)
		}

		f.service.ResumeFromQuit()
		resumed, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-quit",
			Operation:      "test_quit",
			SourceNodeID:   "n4",
			SourceNodeName: "Resumed",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		})
		if err != nil {
			t.Fatalf("enqueue after ResumeFromQuit: %v", err)
		}
		done := waitForJobTerminal(t, f.service, "proj-quit", resumed.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("resumed job = %#v, want succeeded", done)
		}
	})

	t.Run("pause_for_quit_waits_for_in_flight_commit", func(t *testing.T) {
		t.Parallel()
		wavPath := filepath.Join(t.TempDir(), "valid.wav")
		if err := os.WriteFile(wavPath, testkit.MinimalWAV(), 0o600); err != nil {
			t.Fatal(err)
		}
		copyScript := writeExecutableScript(t, "fake-ffmpeg-quit-commit", fmt.Sprintf(`
out=""
for arg in "$@"; do out="$arg"; done
cp %q "$out"
`, wavPath))
		inTx := make(chan struct{})
		release := make(chan struct{})
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = copyScript
			cfg.ExtraOperations = []mediajob.OperationSpec{simpleAudioOp("test_quit_commit", 100_000)}
		})
		src := importTestWAV(t, f, "proj-qc", "src.wav", 440, "0.2")
		f.committer.hook = func(ctx context.Context, req mediajob.CommitDerivedOutputRequest) (mediajob.CommittedDerivedOutput, error) {
			if err := req.BeforeTransaction(); err != nil {
				return mediajob.CommittedDerivedOutput{}, err
			}
			close(inTx)
			<-release
			req.PreparedMedia.Commit()
			return mediajob.CommittedDerivedOutput{
				OutputNodeID:   "qc-node",
				OutputNodeName: "QC",
				OutputNodeKind: "audio",
				OutputAssetID:  req.PreparedMedia.Asset.ID,
			}, nil
		}
		job, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-qc",
			Operation:      "test_quit_commit",
			SourceNodeID:   "n1",
			SourceNodeName: "Commit",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
		})
		if err != nil {
			t.Fatal(err)
		}
		<-inTx
		pauseDone := make(chan error, 1)
		go func() {
			ctx, cancel := context.WithTimeout(f.ctx, 3*time.Second)
			defer cancel()
			pauseDone <- f.service.PauseForQuit(ctx)
		}()
		select {
		case err := <-pauseDone:
			t.Fatalf("PauseForQuit returned before in-flight commit settled: %v", err)
		case <-time.After(40 * time.Millisecond):
		}
		close(release)
		if err := <-pauseDone; err != nil {
			t.Fatalf("PauseForQuit: %v", err)
		}
		got := f.service.ListProjectJobs("proj-qc")
		if len(got) != 1 || got[0].ID != job.ID || got[0].Status != mediajob.StatusSucceeded {
			t.Fatalf("jobs after PauseForQuit = %#v, want succeeded", got)
		}
	})
}
