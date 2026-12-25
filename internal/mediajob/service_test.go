package mediajob_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type fakeCommitter struct {
	mu           sync.Mutex
	calls        []mediajob.CommitDerivedOutputRequest
	hook         func(ctx context.Context, req mediajob.CommitDerivedOutputRequest) (mediajob.CommittedDerivedOutput, error)
	skipTxHook   bool
	defaultDelay time.Duration
}

func (c *fakeCommitter) CommitDerivedOutput(ctx context.Context, req mediajob.CommitDerivedOutputRequest) (mediajob.CommittedDerivedOutput, error) {
	c.mu.Lock()
	c.calls = append(c.calls, req)
	hook := c.hook
	skipTx := c.skipTxHook
	delay := c.defaultDelay
	c.mu.Unlock()

	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			if !skipTx && req.BeforeTransaction != nil {
				if err := req.BeforeTransaction(); err != nil {
					return mediajob.CommittedDerivedOutput{}, err
				}
			}
			return mediajob.CommittedDerivedOutput{}, ctx.Err()
		}
	}
	if hook != nil {
		return hook(ctx, req)
	}
	if !skipTx && req.BeforeTransaction != nil {
		if err := req.BeforeTransaction(); err != nil {
			return mediajob.CommittedDerivedOutput{}, err
		}
	}
	if req.PreparedMedia != nil {
		req.PreparedMedia.Commit()
	}
	return mediajob.CommittedDerivedOutput{
		OutputNodeID:   "out-node-" + req.Operation,
		OutputNodeName: req.SourceNodeName + " · Out",
		OutputNodeKind: req.OutputKind,
		OutputAssetID:  req.PreparedMedia.Asset.ID,
	}, nil
}

type eventLog struct {
	mu     sync.Mutex
	events []mediajob.JobSummary
}

func (l *eventLog) record(summary mediajob.JobSummary) {
	l.mu.Lock()
	l.events = append(l.events, summary)
	l.mu.Unlock()
}

func (l *eventLog) snapshot() []mediajob.JobSummary {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]mediajob.JobSummary, len(l.events))
	copy(out, l.events)
	return out
}

type testFixture struct {
	ctx       context.Context
	store     *platform.Store
	media     *platform.MediaServer
	assets    *asset.Service
	tempRoot  string
	committer *fakeCommitter
	events    *eventLog
	service   *mediajob.Service
}

func newTestFixture(t *testing.T, mutate func(cfg *mediajob.Config)) *testFixture {
	t.Helper()
	store := testkit.OpenStore(t, asset.Migrations()...)
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{
		{SQL: "CREATE TABLE projects(id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL DEFAULT 0)"},
	}); err != nil {
		t.Fatalf("create minimal projects table: %v", err)
	}
	media := testkit.NewMediaServer(t)
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, media)
	tempRoot := filepath.Join(t.TempDir(), "tmp", "media-jobs")
	committer := &fakeCommitter{}
	events := &eventLog{}
	cfg := mediajob.Config{
		Assets:    assets,
		Committer: committer,
		TempRoot:  tempRoot,
		OnEvent:   events.record,
	}
	if mutate != nil {
		mutate(&cfg)
	}
	svc, err := mediajob.New(cfg)
	if err != nil {
		t.Fatalf("mediajob.New: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	assets.RegisterUsageChecker(svc)
	return &testFixture{
		ctx:       context.Background(),
		store:     store,
		media:     media,
		assets:    assets,
		tempRoot:  tempRoot,
		committer: committer,
		events:    events,
		service:   svc,
	}
}

func runFFmpegTest(t *testing.T, args ...string) {
	t.Helper()
	out, err := exec.Command("ffmpeg", append([]string{"-y", "-v", "error"}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("ffmpeg %v: %v %s", args, err, out)
	}
}

func importTestWAV(t *testing.T, f *testFixture, projectID, name string, freq int, seconds string) asset.Asset {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	runFFmpegTest(t, "-f", "lavfi", "-i", fmt.Sprintf("sine=frequency=%d:duration=%s", freq, seconds), "-c:a", "pcm_s16le", path)
	rec, err := f.assets.ImportMediaFile(f.ctx, projectID, path)
	if err != nil {
		t.Fatalf("import %s: %v", name, err)
	}
	return rec
}

func syntheticAudioMixOp() mediajob.OperationSpec {
	return mediajob.OperationSpec{
		ID:         "test_audio_mix",
		OutputKind: "audio",
		Validate: func(req mediajob.EnqueueRequest) (mediajob.OperationPlan, error) {
			if len(req.Inputs) != 2 {
				return mediajob.OperationPlan{}, platform.NewAppError("invalid_mix_inputs", nil)
			}
			return mediajob.OperationPlan{
				ExpectedDurationUS: 500_000,
				OutputKind:         "audio",
				OutputFileName:     "mixed.wav",
				ArchiveSuffix:      "-mix",
				ParamsJSON:         `{"mode":"mix"}`,
			}, nil
		},
		Prepare: func(ctx context.Context, env mediajob.ExecutionEnv, job mediajob.JobSnapshot, workDir string) (mediajob.ExecutionPlan, error) {
			first, err := env.Assets.ResolveBlobPath(ctx, job.Inputs[0].BlobID)
			if err != nil {
				return mediajob.ExecutionPlan{}, err
			}
			second, err := env.Assets.ResolveBlobPath(ctx, job.Inputs[1].BlobID)
			if err != nil {
				return mediajob.ExecutionPlan{}, err
			}
			outPath := filepath.Join(workDir, job.OutputFileName)
			return mediajob.ExecutionPlan{
				Args: []string{
					"-i", first,
					"-i", second,
					"-filter_complex", "[0:a][1:a]amix=inputs=2:duration=shortest",
					"-c:a", "pcm_s16le",
					"-f", "wav",
					outPath,
				},
				OutputPath:         outPath,
				ExpectedDurationUS: 500_000,
			}, nil
		},
	}
}

func waitForJobTerminal(t *testing.T, svc *mediajob.Service, projectID, jobID string) mediajob.JobSummary {
	t.Helper()
	var got mediajob.JobSummary
	testkit.Eventually(t, 10*time.Second, "job "+jobID+" terminal", func() bool {
		for _, item := range svc.ListProjectJobs(projectID) {
			if item.ID == jobID && item.Status.IsTerminal() {
				got = item
				return true
			}
		}
		return false
	})
	return got
}

func TestSyntheticMultiInputAudioOperationAndUsageChecker(t *testing.T) {
	t.Parallel()
	gate := make(chan struct{})
	entered := make(chan struct{})
	f := newTestFixture(t, func(cfg *mediajob.Config) {
		cfg.ExtraOperations = []mediajob.OperationSpec{syntheticAudioMixOp()}
	})
	f.committer.hook = func(ctx context.Context, req mediajob.CommitDerivedOutputRequest) (mediajob.CommittedDerivedOutput, error) {
		close(entered)
		<-gate
		if err := req.BeforeTransaction(); err != nil {
			return mediajob.CommittedDerivedOutput{}, err
		}
		req.PreparedMedia.Commit()
		return mediajob.CommittedDerivedOutput{
			OutputNodeID:   "audio-out-node",
			OutputNodeName: "Mixed Audio",
			OutputNodeKind: req.OutputKind,
			OutputAssetID:  req.PreparedMedia.Asset.ID,
		}, nil
	}

	a1 := importTestWAV(t, f, "proj-a", "a1.wav", 440, "0.5")
	a2 := importTestWAV(t, f, "proj-a", "a2.wav", 660, "0.5")

	job, err := f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      "proj-a",
		Operation:      "test_audio_mix",
		SourceNodeID:   "node-audio-1",
		SourceNodeName: "Track 1",
		SourceNodeKind: "audio",
		Inputs: []mediajob.InputRef{
			{SlotIndex: 0, Role: "primary", Kind: "audio", AssetID: a1.ID, BlobID: a1.BlobID, Name: a1.Name},
			{SlotIndex: 1, Role: "secondary", Kind: "audio", AssetID: a2.ID, BlobID: a2.BlobID, Name: a2.Name},
		},
	})
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if job.Status != mediajob.StatusQueued {
		t.Fatalf("initial status = %s, want queued", job.Status)
	}
	if f.service.ActiveCount() != 1 || !f.service.HasActiveProjectJobs("proj-a") {
		t.Fatalf("expected active count=1 and proj-a active")
	}
	<-entered

	// 活跃任务输入必须触发 Tier 1 硬阻塞保护
	for idx, input := range []struct {
		assetID string
		role    string
	}{{a1.ID, "primary"}, {a2.ID, "secondary"}} {
		usages, err := f.assets.AssetUsages(f.ctx, input.assetID)
		if err != nil {
			t.Fatalf("AssetUsages(%s): %v", input.assetID, err)
		}
		wantLoc := fmt.Sprintf("local_media_job:%s:%d:%s", job.ID, idx, input.role)
		if len(usages) != 1 || usages[0].Tier != asset.UsageTierBlocking ||
			usages[0].Kind != mediajob.UsageKindLocalMediaJobInput ||
			usages[0].NodeID != "node-audio-1" ||
			usages[0].NodeName != "Track 1" ||
			usages[0].Location != wantLoc {
			t.Fatalf("usages[%s] = %#v, want tier=1 kind=%s node_name=Track 1 loc=%s", input.assetID, usages, mediajob.UsageKindLocalMediaJobInput, wantLoc)
		}
	}

	close(gate)
	done := waitForJobTerminal(t, f.service, "proj-a", job.ID)
	if done.Status != mediajob.StatusSucceeded || done.Progress != 1 ||
		done.OutputNodeID != "audio-out-node" || done.OutputNodeKind != "audio" || done.OutputAssetID == "" {
		t.Fatalf("terminal job = %#v", done)
	}
	if f.service.ActiveCount() != 0 || f.service.HasActiveProjectJobs("proj-a") {
		t.Fatalf("expected no active jobs after success")
	}
	usages, err := f.assets.AssetUsages(f.ctx, a1.ID)
	if err != nil || len(usages) != 0 {
		t.Fatalf("expected usages cleared after completion, got %#v err=%v", usages, err)
	}
	if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
		t.Fatalf("expected empty tempRoot, got %v err=%v", entries, err)
	}
	f.committer.mu.Lock()
	call := f.committer.calls[0]
	f.committer.mu.Unlock()
	if call.OutputKind != "audio" || call.ArchiveSuffix != "-mix" || call.ParamsJSON != `{"mode":"mix"}` || len(call.Inputs) != 2 {
		t.Fatalf("committer call = %#v", call)
	}
}

func TestQueueConcurrencyFIFOAndTerminalRetentionAndClearProject(t *testing.T) {
	t.Parallel()
	var inFlight atomic.Int32
	var maxSeen atomic.Int32
	var orderMu sync.Mutex
	var execOrder []string
	release := make(chan struct{})
	firstStarted := make(chan struct{})

	op := mediajob.OperationSpec{
		ID:         "test_gate",
		OutputKind: "audio",
		Validate: func(req mediajob.EnqueueRequest) (mediajob.OperationPlan, error) {
			return mediajob.OperationPlan{
				ExpectedDurationUS: 100_000,
				OutputKind:         "audio",
				OutputFileName:     "out.wav",
				ArchiveSuffix:      "-gate",
				ParamsJSON:         "{}",
			}, nil
		},
		Prepare: func(ctx context.Context, env mediajob.ExecutionEnv, job mediajob.JobSnapshot, workDir string) (mediajob.ExecutionPlan, error) {
			cur := inFlight.Add(1)
			for {
				prev := maxSeen.Load()
				if cur <= prev || maxSeen.CompareAndSwap(prev, cur) {
					break
				}
			}
			orderMu.Lock()
			execOrder = append(execOrder, job.SourceNodeName)
			idx := len(execOrder)
			orderMu.Unlock()
			if idx == 1 {
				close(firstStarted)
				<-release
			}
			inFlight.Add(-1)
			src, err := env.Assets.ResolveBlobPath(ctx, job.Inputs[0].BlobID)
			if err != nil {
				return mediajob.ExecutionPlan{}, err
			}
			outPath := filepath.Join(workDir, job.OutputFileName)
			return mediajob.ExecutionPlan{
				Args:               []string{"-i", src, "-c:a", "pcm_s16le", "-f", "wav", outPath},
				OutputPath:         outPath,
				ExpectedDurationUS: 100_000,
			}, nil
		},
	}

	f := newTestFixture(t, func(cfg *mediajob.Config) {
		cfg.MaxConcurrency = 1
		cfg.MaxTerminalPerProject = 50
		cfg.ExtraOperations = []mediajob.OperationSpec{op}
	})
	a := importTestWAV(t, f, "proj-fifo", "src.wav", 440, "0.2")

	var ids []string
	for i := range 3 {
		name := fmt.Sprintf("job-%d", i)
		job, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-fifo",
			Operation:      "test_gate",
			SourceNodeID:   "node-" + name,
			SourceNodeName: name,
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: a.ID, BlobID: a.BlobID, Name: a.Name}},
		})
		if err != nil {
			t.Fatalf("Enqueue %s: %v", name, err)
		}
		ids = append(ids, job.ID)
	}
	<-firstStarted
	if queued := f.service.ListProjectJobs("proj-fifo"); len(queued) != 3 {
		t.Fatalf("expected 3 jobs, got %d", len(queued))
	}
	close(release)
	for _, id := range ids {
		got := waitForJobTerminal(t, f.service, "proj-fifo", id)
		if got.Status != mediajob.StatusSucceeded {
			t.Fatalf("job %s status=%s err=%s", id, got.Status, got.ErrorCode)
		}
	}
	if maxSeen.Load() != 1 {
		t.Fatalf("max concurrency observed = %d, want 1", maxSeen.Load())
	}
	orderMu.Lock()
	gotOrder := append([]string(nil), execOrder...)
	orderMu.Unlock()
	if fmt.Sprint(gotOrder) != "[job-0 job-1 job-2]" {
		t.Fatalf("exec order = %v, want [job-0 job-1 job-2]", gotOrder)
	}

	// 验证单项目最多保留 50 条终态记录，淘汰最旧终态
	b := importTestWAV(t, f, "proj-other", "other.wav", 520, "0.2")
	otherJob, err := f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      "proj-other",
		Operation:      "test_gate",
		SourceNodeID:   "node-other",
		SourceNodeName: "other",
		SourceNodeKind: "audio",
		Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: b.ID, BlobID: b.BlobID, Name: b.Name}},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitForJobTerminal(t, f.service, "proj-other", otherJob.ID)

	for i := 3; i < 53; i++ {
		name := fmt.Sprintf("job-%d", i)
		job, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-fifo",
			Operation:      "test_gate",
			SourceNodeID:   "node-" + name,
			SourceNodeName: name,
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: a.ID, BlobID: a.BlobID, Name: a.Name}},
		})
		if err != nil {
			t.Fatal(err)
		}
		waitForJobTerminal(t, f.service, "proj-fifo", job.ID)
	}
	retained := f.service.ListProjectJobs("proj-fifo")
	if len(retained) != 50 {
		t.Fatalf("retained terminal jobs = %d, want 50", len(retained))
	}
	seenOld := map[string]bool{}
	for _, item := range retained {
		seenOld[item.SourceNodeName] = true
	}
	for _, evicted := range []string{"job-0", "job-1", "job-2"} {
		if seenOld[evicted] {
			t.Fatalf("expected %s to be evicted", evicted)
		}
	}
	if !seenOld["job-52"] {
		t.Fatalf("expected newest job-52 to be retained")
	}

	// ClearProject 只清目标项目，不影响其他项目
	f.service.ClearProject("proj-fifo")
	if got := f.service.ListProjectJobs("proj-fifo"); len(got) != 0 {
		t.Fatalf("expected proj-fifo cleared, got %d", len(got))
	}
	if got := f.service.ListProjectJobs("proj-other"); len(got) != 1 {
		t.Fatalf("expected proj-other untouched, got %d", len(got))
	}
	var errNoJob *platform.AppError
	if _, err := f.service.CancelJob("missing"); !errors.As(err, &errNoJob) || errNoJob.Code != mediajob.CodeLocalJobNotFound {
		t.Fatalf("CancelJob(missing) err=%v, want %s", err, mediajob.CodeLocalJobNotFound)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "SELECT 1"}}); err != nil {
		t.Fatalf("store sanity check: %v", err)
	}
}

func TestCleanupTempRootSweepsStaleEntries(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t, nil)
	staleDir := filepath.Join(f.tempRoot, "stale-job-id")
	if err := os.MkdirAll(staleDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(staleDir, "partial.mp4"), []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.tempRoot, "leftover.tmp"), []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := f.service.CleanupTempRoot(); err != nil {
		t.Fatalf("CleanupTempRoot: %v", err)
	}
	entries, err := os.ReadDir(f.tempRoot)
	if err != nil {
		t.Fatalf("ReadDir(tempRoot): %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected empty tempRoot after cleanup, got %v", entries)
	}
}

func countRegularFiles(t *testing.T, root string) int {
	t.Helper()
	count := 0
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if !d.IsDir() {
			count++
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", root, err)
	}
	return count
}
