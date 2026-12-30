package generation_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type fakeLocalRunner struct {
	op  string
	run func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error)
}

func (r fakeLocalRunner) Operation() string { return r.op }

func (r fakeLocalRunner) Run(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
	return r.run(ctx, req)
}

type fakeDerivedCommitter struct {
	build func(ctx context.Context, req generation.DerivedOutputRequest) (generation.DerivedOutputPlan, error)
}

func (c fakeDerivedCommitter) BuildDerivedOutputStatements(
	ctx context.Context,
	req generation.DerivedOutputRequest,
) (generation.DerivedOutputPlan, error) {
	return c.build(ctx, req)
}

type localTestFixture struct {
	t          *testing.T
	ctx        context.Context
	store      *platform.Store
	changes    *platform.Changes
	media      *platform.MediaServer
	assets     *asset.Service
	service    *generation.Service
	dataDir    string
	tempRoot   string
	clock      *mediaTestManualClock
	progressMu sync.Mutex
	progress   []generation.TaskProgressEvent
	eventsMu   sync.Mutex
	events     []platform.Change
	startOpts  generation.EngineOptions
}

func newLocalTestFixture(t *testing.T, opts ...func(*generation.EngineOptions)) *localTestFixture {
	t.Helper()
	return newLocalTestFixtureMode(t, false, opts...)
}

func newLocalTestFixtureMode(t *testing.T, protected bool, opts ...func(*generation.EngineOptions)) *localTestFixture {
	t.Helper()
	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	media := testkit.NewMediaServer(t)
	assets := asset.New(store, changes, media)
	dataDir := t.TempDir()
	tempRoot := filepath.Join(dataDir, "tmp", "local-tasks")
	if protected {
		noErr(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), []byte(`{broken`), 0o600))
		noErr(t, os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), []byte(`{broken`), 0o600))
	}
	service := generation.New(store, changes, dataDir)
	registerTestRegistry(t, service.Registry(), dataDir)
	noErr(t, service.LoadProviders())
	service.AttachAssets(assets)
	if protected && service.StoreStatus() != generation.ProviderStoreStatusReadOnlyProtected {
		t.Fatalf("store status = %s, want read_only_protected", service.StoreStatus())
	}
	mustExec(t, store, sqlite.Statement{
		SQL:  `INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('project','Project',0,0,1,1,1)`,
		Args: nil,
	})
	clock := newTestManualClock()
	f := &localTestFixture{
		t: t, ctx: context.Background(), store: store, changes: changes,
		media: media, assets: assets, service: service, dataDir: dataDir,
		tempRoot: tempRoot, clock: clock,
	}
	unsub := changes.Subscribe(func(change platform.Change) {
		f.eventsMu.Lock()
		f.events = append(f.events, change)
		f.eventsMu.Unlock()
	})
	t.Cleanup(unsub)
	t.Cleanup(func() { _ = service.Close() })

	engineOpts := generation.EngineOptions{
		GlobalSlotLimit:      1,
		PerProviderSlotLimit: 1,
		LocalSlotLimit:       2,
		LocalTempRoot:        tempRoot,
		Now:                  clock.Now,
		After:                clock.After,
		OnLocalTaskProgress: func(ev generation.TaskProgressEvent) {
			f.progressMu.Lock()
			f.progress = append(f.progress, ev)
			f.progressMu.Unlock()
		},
	}
	for _, opt := range opts {
		opt(&engineOpts)
	}
	f.startOpts = engineOpts
	return f
}

func (f *localTestFixture) start(opts ...func(*generation.EngineOptions)) {
	f.t.Helper()
	o := f.startOpts
	for _, opt := range opts {
		opt(&o)
	}
	noErr(f.t, f.service.Start(f.ctx, o))
}

func (f *localTestFixture) importVideo(name string) generation.FrozenInput {
	f.t.Helper()
	prepared, err := f.assets.PrepareMedia(f.ctx, "project", name, "image/png", bytes.NewReader(testkit.PNG(8, 8)), generation.NodeKindImage)
	noErr(f.t, err)
	mustExec(f.t, f.store, prepared.Statements...)
	prepared.Commit()
	return generation.FrozenInput{
		SlotIndex: 0, Role: "source", Kind: generation.NodeKindImage,
		Name: prepared.Asset.Name, AssetID: prepared.Asset.ID, BlobID: prepared.Asset.BlobID,
	}
}

func (f *localTestFixture) waitTaskTerminal(taskID string) generation.TaskSummary {
	f.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		task, err := f.service.GetTask(f.ctx, taskID)
		noErr(f.t, err)
		switch task.Status {
		case generation.TaskStatusSucceeded, generation.TaskStatusFailed, generation.TaskStatusCancelled, generation.TaskStatusAbandoned:
			return task
		}
		time.Sleep(10 * time.Millisecond)
	}
	task, err := f.service.GetTask(f.ctx, taskID)
	noErr(f.t, err)
	f.t.Fatalf("task %s did not reach terminal state in time; status=%s", taskID, task.Status)
	return generation.TaskSummary{}
}

func (f *localTestFixture) waitTaskStatus(taskID string, want generation.TaskStatus) generation.TaskSummary {
	f.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		task, err := f.service.GetTask(f.ctx, taskID)
		noErr(f.t, err)
		if task.Status == want {
			return task
		}
		time.Sleep(10 * time.Millisecond)
	}
	task, err := f.service.GetTask(f.ctx, taskID)
	noErr(f.t, err)
	f.t.Fatalf("task %s status = %s, want %s", taskID, task.Status, want)
	return generation.TaskSummary{}
}

func (f *localTestFixture) inputCount(taskID string) int64 {
	f.t.Helper()
	rows := mustQuery(f.t, f.store, `SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?`, taskID)
	return rows.Values[0][0].(int64)
}

func (f *localTestFixture) snapshotProgress(taskID string) []generation.TaskProgressEvent {
	f.progressMu.Lock()
	defer f.progressMu.Unlock()
	var out []generation.TaskProgressEvent
	for _, ev := range f.progress {
		if ev.TaskID == taskID {
			out = append(out, ev)
		}
	}
	return out
}

func (f *localTestFixture) prepareOutput(outKind string) *asset.PreparedMedia {
	f.t.Helper()
	prepared, err := f.assets.PrepareMedia(f.ctx, "project", "derived.png", "image/png", bytes.NewReader(testkit.PNG(12, 12)), outKind)
	noErr(f.t, err)
	return prepared
}

func TestLocalRunnerCommitAndProgress(t *testing.T) {
	t.Parallel()
	f := newLocalTestFixture(t)
	src := f.importVideo("src.png")

	var (
		outputDiskPath string
		revBeforeProg  uint64
		revAfterProg   uint64
		capturedReq    generation.DerivedOutputRequest
	)
	noErr(t, f.service.RegisterLocalRunner(fakeLocalRunner{
		op: "fake_op",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			if _, err := os.Stat(req.WorkDir); err != nil {
				return generation.LocalRunOutput{}, err
			}
			revBeforeProg = f.changes.CurrentRevision()
			req.OnProgress("running", 25)
			req.OnProgress("running", 75)
			revAfterProg = f.changes.CurrentRevision()
			prepared := f.prepareOutput(generation.NodeKindImage)
			outputDiskPath = filepath.Join(f.media.Root(), filepath.FromSlash(prepared.Blob.RelativePath))
			return generation.LocalRunOutput{
				PreparedMedia: prepared,
				OutputKind:    generation.NodeKindImage,
				ArchiveSuffix: "-fake",
				ParamsJSON:    `{"factor":2}`,
			}, nil
		},
	}))
	f.service.AttachDerivedOutputCommitter(fakeDerivedCommitter{
		build: func(ctx context.Context, req generation.DerivedOutputRequest) (generation.DerivedOutputPlan, error) {
			capturedReq = req
			return generation.DerivedOutputPlan{
				Statements:    req.PreparedMedia.Statements,
				OutputNodeID:  "out-node-1",
				OutputAssetID: req.PreparedMedia.Asset.ID,
				Changes: []platform.Change{
					{Resource: platform.AssetResource, ID: req.PreparedMedia.Asset.ID, Kind: "created"},
					{Resource: platform.NodeResource, ID: "out-node-1", Kind: "created"},
				},
			}, nil
		},
	})
	f.start()

	submitted, commit, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID:         "project",
		Operation:         "fake_op",
		OutputKind:        generation.NodeKindImage,
		SourceNodeID:      "src-node-1",
		SourceNodeName:    "Source",
		SourceNodeKind:    generation.NodeKindImage,
		SourceBounds:      generation.LocalSourceBounds{X: 10, Y: 20, Width: 100, Height: 80, Valid: true},
		DerivedParamsJSON: `{"factor":1}`,
		ArchiveSuffix:     "-orig",
		Inputs:            []generation.FrozenInput{src},
	})
	noErr(t, err)
	if got := f.inputCount(submitted.ID); got != 1 {
		t.Fatalf("frozen input count after submit = %d, want 1", got)
	}
	commit()

	settled := f.waitTaskTerminal(submitted.ID)
	if settled.Status != generation.TaskStatusSucceeded {
		t.Fatalf("status = %s, error = %s", settled.Status, settled.ErrorCode)
	}
	if settled.OutputNodeID != "out-node-1" || settled.OutputAssetID == "" {
		t.Fatalf("output fields = (%q, %q), want out-node-1 and non-empty asset", settled.OutputNodeID, settled.OutputAssetID)
	}
	if f.inputCount(submitted.ID) != 0 {
		t.Fatalf("frozen inputs not released on success")
	}
	if capturedReq.ParamsJSON != `{"factor":2}` || capturedReq.ArchiveSuffix != "-fake" || len(capturedReq.Inputs) != 1 {
		t.Fatalf("unexpected committer request: %+v", capturedReq)
	}
	data, err := os.ReadFile(outputDiskPath)
	noErr(t, err)
	if len(data) == 0 {
		t.Fatalf("committed output file on disk is empty")
	}
	if revAfterProg != revBeforeProg {
		t.Fatalf("progress updates bumped global changes revision: %d -> %d", revBeforeProg, revAfterProg)
	}
	prog := f.snapshotProgress(submitted.ID)
	if len(prog) < 4 {
		t.Fatalf("progress events = %+v, want at least 4 (running 0, 25, 75, archiving 100)", prog)
	}
	var prevSeq uint64
	for _, ev := range prog {
		if ev.Seq <= prevSeq {
			t.Fatalf("non-monotonic progress seq: %+v", prog)
		}
		prevSeq = ev.Seq
	}
	if prog[len(prog)-1].Phase != "archiving" || prog[len(prog)-1].Percent != 100 {
		t.Fatalf("last progress event = %+v, want archiving/100", prog[len(prog)-1])
	}
	testkit.Eventually(t, 3*time.Second, "task temp dir removed", func() bool { _, err := os.Stat(filepath.Join(f.tempRoot, submitted.ID)); return os.IsNotExist(err) })
}

func TestLocalRunnerRollbackReleasesPreparedMediaOnCommitAndRunError(t *testing.T) {
	t.Parallel()
	f := newLocalTestFixture(t)
	src := f.importVideo("src.png")

	var (
		commitFailPath string
		runFailPath    string
	)
	noErr(t, f.service.RegisterLocalRunner(fakeLocalRunner{
		op: "commit_fail",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			prepared := f.prepareOutput(generation.NodeKindImage)
			commitFailPath = filepath.Join(f.media.Root(), filepath.FromSlash(prepared.Blob.RelativePath))
			return generation.LocalRunOutput{PreparedMedia: prepared, OutputKind: generation.NodeKindImage}, nil
		},
	}))
	noErr(t, f.service.RegisterLocalRunner(fakeLocalRunner{
		op: "run_fail",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			prepared := f.prepareOutput(generation.NodeKindImage)
			runFailPath = filepath.Join(f.media.Root(), filepath.FromSlash(prepared.Blob.RelativePath))
			return generation.LocalRunOutput{PreparedMedia: prepared, OutputKind: generation.NodeKindImage}, errors.New("boom")
		},
	}))
	f.service.AttachDerivedOutputCommitter(fakeDerivedCommitter{
		build: func(ctx context.Context, req generation.DerivedOutputRequest) (generation.DerivedOutputPlan, error) {
			return generation.DerivedOutputPlan{}, platform.NewAppError("commit_rejected", nil)
		},
	})
	f.start()

	task1, commit1, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "commit_fail", OutputKind: generation.NodeKindImage,
		Inputs: []generation.FrozenInput{src},
	})
	noErr(t, err)
	commit1()
	settled1 := f.waitTaskTerminal(task1.ID)
	if settled1.Status != generation.TaskStatusFailed || settled1.ErrorCode != "commit_rejected" {
		t.Fatalf("commit_fail settled = %s/%s, want failed/commit_rejected", settled1.Status, settled1.ErrorCode)
	}
	if settled1.OutputNodeID != "" || settled1.OutputAssetID != "" || f.inputCount(task1.ID) != 0 {
		t.Fatalf("commit_fail left residue: %+v inputs=%d", settled1, f.inputCount(task1.ID))
	}
	if _, err := os.Stat(commitFailPath); !os.IsNotExist(err) {
		t.Fatalf("commit_fail prepared media file still exists on disk: %s (err=%v)", commitFailPath, err)
	}

	task2, commit2, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "run_fail", OutputKind: generation.NodeKindImage,
		Inputs: []generation.FrozenInput{src},
	})
	noErr(t, err)
	commit2()
	settled2 := f.waitTaskTerminal(task2.ID)
	if settled2.Status != generation.TaskStatusFailed || settled2.ErrorCode != generation.CodeLocalTranscodeFailed {
		t.Fatalf("run_fail settled = %s/%s, want failed/%s", settled2.Status, settled2.ErrorCode, generation.CodeLocalTranscodeFailed)
	}
	if _, err := os.Stat(runFailPath); !os.IsNotExist(err) {
		t.Fatalf("run_fail prepared media file still exists on disk: %s (err=%v)", runFailPath, err)
	}
}

func TestLocalTaskIndependentOfCloudSlotsAndNodeLock(t *testing.T) {
	t.Parallel()
	cloudEntered := make(chan struct{})
	releaseCloud := make(chan struct{})
	var cloudOnce sync.Once

	mf := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.options.GlobalSlotLimit = 1
		f.options.PerProviderSlotLimit = 1
		f.options.LocalSlotLimit = 2
		f.protocol.submitFn = func(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			cloudOnce.Do(func() { close(cloudEntered) })
			<-releaseCloud
			return generation.SubmitOutcome{}, &generation.TaskError{
				Code: "cancelled_for_test", Disposition: generation.FailureRejected,
			}
		}
	})
	defer func() {
		select {
		case <-releaseCloud:
		default:
			close(releaseCloud)
		}
	}()

	noErr(t, mf.service.RegisterLocalRunner(fakeLocalRunner{
		op: "local_concurrent",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			prepared, err := mf.assets.PrepareMedia(mf.ctx, "project", "out.png", "image/png", bytes.NewReader(testkit.PNG(6, 6)), generation.NodeKindImage)
			if err != nil {
				return generation.LocalRunOutput{}, err
			}
			return generation.LocalRunOutput{PreparedMedia: prepared, OutputKind: generation.NodeKindImage}, nil
		},
	}))
	mf.service.AttachDerivedOutputCommitter(fakeDerivedCommitter{
		build: func(ctx context.Context, req generation.DerivedOutputRequest) (generation.DerivedOutputPlan, error) {
			return generation.DerivedOutputPlan{
				Statements:    req.PreparedMedia.Statements,
				OutputNodeID:  "derived-" + req.PreparedMedia.Asset.ID,
				OutputAssetID: req.PreparedMedia.Asset.ID,
			}, nil
		},
	})

	cloudTask, cloudCommit, err := mf.service.SubmitTask(mf.ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "source-node-1", NodeKind: generation.NodeKindImage,
		ProviderID: mf.provider.ID, ModelID: mf.modelID, InputMode: "text-to-image",
		Prompt: asset.ArchivedPromptTokensFromText("block cloud slot"),
	})
	noErr(t, err)
	cloudCommit()
	select {
	case <-cloudEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("cloud task did not occupy global slot in time")
	}

	// Cloud slot is saturated and source-node-1 is locked by cloudTask.
	localTask, localCommit, err := mf.service.SubmitLocalTask(mf.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "local_concurrent", OutputKind: generation.NodeKindImage,
		SourceNodeID: "source-node-1", SourceNodeName: "Source", SourceNodeKind: generation.NodeKindImage,
	})
	noErr(t, err)
	localCommit()

	deadline := time.Now().Add(5 * time.Second)
	for {
		got, err := mf.service.GetTask(mf.ctx, localTask.ID)
		noErr(t, err)
		if got.Status == generation.TaskStatusSucceeded {
			break
		}
		if got.Status == generation.TaskStatusFailed {
			t.Fatalf("local task failed while cloud slot occupied: %s", got.ErrorCode)
		}
		if time.Now().After(deadline) {
			t.Fatalf("local task blocked behind cloud slot; status=%s", got.Status)
		}
		time.Sleep(10 * time.Millisecond)
	}

	if err := generation.EnsureNodeWritable(mf.ctx, mf.store, "source-node-1"); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("EnsureNodeWritable(source-node-1) = %v, want ErrNodeLocked", err)
	}
	snap, err := mf.service.GetProjectTasksSnapshot(mf.ctx, "project", 10)
	noErr(t, err)
	if len(snap.NodeLatestTasks) != 1 || snap.NodeLatestTasks[0].ID != cloudTask.ID {
		t.Fatalf("NodeLatestTasks = %+v, want only cloud task %s", snap.NodeLatestTasks, cloudTask.ID)
	}
	close(releaseCloud)
}

func TestLocalTaskBoundedConcurrencyAndProtectedMode(t *testing.T) {
	t.Parallel()
	f := newLocalTestFixtureMode(t, true)
	var active, peak atomic.Int32
	gate := make(chan struct{})
	noErr(t, f.service.RegisterLocalRunner(fakeLocalRunner{
		op: "bounded_op",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			cur := active.Add(1)
			for {
				prev := peak.Load()
				if cur <= prev || peak.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer active.Add(-1)
			<-gate
			return generation.LocalRunOutput{PreparedMedia: f.prepareOutput(generation.NodeKindImage), OutputKind: generation.NodeKindImage}, nil
		},
	}))
	f.service.AttachDerivedOutputCommitter(fakeDerivedCommitter{
		build: func(ctx context.Context, req generation.DerivedOutputRequest) (generation.DerivedOutputPlan, error) {
			return generation.DerivedOutputPlan{
				Statements:    req.PreparedMedia.Statements,
				OutputNodeID:  "n-" + req.PreparedMedia.Asset.ID,
				OutputAssetID: req.PreparedMedia.Asset.ID,
			}, nil
		},
	})
	f.start()

	ids := make([]string, 0, 4)
	for range 4 {
		submitted, commit, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
			ProjectID: "project", Operation: "bounded_op", OutputKind: generation.NodeKindImage,
		})
		noErr(t, err)
		commit()
		ids = append(ids, submitted.ID)
	}
	deadline := time.Now().Add(3 * time.Second)
	for active.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if active.Load() != 2 {
		t.Fatalf("active local workers = %d, want 2", active.Load())
	}
	time.Sleep(50 * time.Millisecond)
	if peak.Load() != 2 {
		t.Fatalf("peak local workers = %d, want 2 (LocalSlotLimit)", peak.Load())
	}
	close(gate)
	for _, id := range ids {
		if got := f.waitTaskTerminal(id); got.Status != generation.TaskStatusSucceeded {
			t.Fatalf("task %s settled = %s/%s in protected mode", id, got.Status, got.ErrorCode)
		}
	}
}

func TestLocalTaskCancelAndWithdrawInProtectedMode(t *testing.T) {
	t.Parallel()
	f := newLocalTestFixtureMode(t, true, func(o *generation.EngineOptions) { o.LocalSlotLimit = 1 })
	src := f.importVideo("src.png")
	startedCh := make(chan string, 2)
	canceledCh := make(chan string, 2)
	commitEntered := make(chan struct{})
	releaseCommit := make(chan struct{})
	var commitOnce sync.Once

	noErr(t, f.service.RegisterLocalRunner(fakeLocalRunner{
		op: "cancelable",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			startedCh <- req.TaskID
			<-ctx.Done()
			canceledCh <- req.TaskID
			return generation.LocalRunOutput{}, ctx.Err()
		},
	}))
	noErr(t, f.service.RegisterLocalRunner(fakeLocalRunner{
		op: "commit_race",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			return generation.LocalRunOutput{PreparedMedia: f.prepareOutput(generation.NodeKindImage), OutputKind: generation.NodeKindImage}, nil
		},
	}))
	f.service.AttachDerivedOutputCommitter(fakeDerivedCommitter{
		build: func(ctx context.Context, req generation.DerivedOutputRequest) (generation.DerivedOutputPlan, error) {
			commitOnce.Do(func() { close(commitEntered) })
			<-releaseCommit
			return generation.DerivedOutputPlan{
				Statements:    req.PreparedMedia.Statements,
				OutputNodeID:  "race-node",
				OutputAssetID: req.PreparedMedia.Asset.ID,
			}, nil
		},
	})
	f.start()

	// Task 1 occupies the sole local slot; Task 2 waits in pending.
	t1, c1, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "cancelable", OutputKind: generation.NodeKindImage, Inputs: []generation.FrozenInput{src},
	})
	noErr(t, err)
	c1()
	<-startedCh

	t2, c2, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "cancelable", OutputKind: generation.NodeKindImage, Inputs: []generation.FrozenInput{src},
	})
	noErr(t, err)
	c2()
	if !slices.Equal(t2.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionWithdraw}) {
		t.Fatalf("pending local AllowedActions = %v, want [withdraw]", t2.AllowedActions)
	}
	runningT1, err := f.service.GetTask(f.ctx, t1.ID)
	noErr(t, err)
	if !slices.Equal(runningT1.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionCancel}) {
		t.Fatalf("running local AllowedActions = %v, want [cancel]", runningT1.AllowedActions)
	}

	withdrawn, err := f.service.WithdrawTask(f.ctx, t2.ID)
	noErr(t, err)
	if withdrawn.Status != generation.TaskStatusCancelled || len(withdrawn.AllowedActions) != 0 || f.inputCount(t2.ID) != 0 {
		t.Fatalf("withdrawn = %+v inputs=%d", withdrawn, f.inputCount(t2.ID))
	}

	cancelRes, err := f.service.CancelTask(f.ctx, t1.ID)
	noErr(t, err)
	if cancelRes.Outcome != generation.CancelOutcomeCancelled || cancelRes.Task.Status != generation.TaskStatusCancelled || len(cancelRes.Task.AllowedActions) != 0 {
		t.Fatalf("cancelRes = %+v, want cancelled with no retry", cancelRes)
	}
	select {
	case gotID := <-canceledCh:
		if gotID != t1.ID {
			t.Fatalf("canceled task = %s, want %s", gotID, t1.ID)
		}
	default:
		t.Fatal("runner context was not cancelled before CancelTask returned")
	}
	testkit.Eventually(t, 3*time.Second, "cancelled local task temp dir removed and inputs cleared", func() bool {
		_, err := os.Stat(filepath.Join(f.tempRoot, t1.ID))
		return os.IsNotExist(err) && f.inputCount(t1.ID) == 0
	})

	// Task 3 already transitioned to archiving before CancelTask ran, so CancelTask rejects conflict and commit finishes cleanly.
	t3, c3, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "commit_race", OutputKind: generation.NodeKindImage,
	})
	noErr(t, err)
	c3()
	<-commitEntered
	cancelErr := make(chan error, 1)
	go func() {
		_, err := f.service.CancelTask(f.ctx, t3.ID)
		cancelErr <- err
	}()
	time.Sleep(30 * time.Millisecond)
	close(releaseCommit)
	if err := <-cancelErr; !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("CancelTask during archiving err = %v, want ErrTaskStateConflict", err)
	}
	if got := f.waitTaskTerminal(t3.ID); got.Status != generation.TaskStatusSucceeded {
		t.Fatalf("task %s settled = %s/%s, want succeeded", t3.ID, got.Status, got.ErrorCode)
	}
}

func TestLocalTaskStartupRecoveryAndTempCleanup(t *testing.T) {
	t.Parallel()
	f := newLocalTestFixture(t)
	src := f.importVideo("src.png")
	noErr(t, os.MkdirAll(filepath.Join(f.tempRoot, "stale-dir"), 0o700))
	noErr(t, os.WriteFile(filepath.Join(f.tempRoot, "stale-dir", "partial.bin"), []byte("junk"), 0o600))

	var runCalls atomic.Int32
	noErr(t, f.service.RegisterLocalRunner(fakeLocalRunner{
		op: "recover_op",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			runCalls.Add(1)
			return generation.LocalRunOutput{}, errors.New("must never auto-retry on startup")
		},
	}))

	statuses := []string{"pending", "submitting", "running", "archiving", "uncertain"}
	for i, st := range statuses {
		id := "local-rec-" + st
		mustExec(t, f.store,
			sqlite.Statement{
				SQL: `INSERT INTO generation_tasks(
					id,project_id,node_id,node_kind,target_kind,driver_kind,operation,
					status,created_at,updated_at
				) VALUES(?,'project','','image','derived','local','recover_op',?,?,?)`,
				Args: []any{id, st, int64(i + 1), int64(i + 1)},
			},
			sqlite.Statement{
				SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
					VALUES(?,0,'source','image',?,?,?)`,
				Args: []any{id, src.Name, src.AssetID, src.BlobID},
			},
		)
	}

	f.start()

	for _, st := range statuses {
		id := "local-rec-" + st
		got, err := f.service.GetTask(f.ctx, id)
		noErr(t, err)
		if got.Status != generation.TaskStatusFailed || got.ErrorCode != generation.CodeLocalQueuedInterrupted {
			t.Fatalf("%s settled = %s/%s, want failed/%s", id, got.Status, got.ErrorCode, generation.CodeLocalQueuedInterrupted)
		}
		if f.inputCount(id) != 0 {
			t.Fatalf("%s inputs not cleaned on startup recovery", id)
		}
	}
	entries, err := os.ReadDir(f.tempRoot)
	noErr(t, err)
	if len(entries) != 0 {
		t.Fatalf("LocalTempRoot not cleaned on startup: %v", entries)
	}
	time.Sleep(50 * time.Millisecond)
	if runCalls.Load() != 0 {
		t.Fatalf("startup recovery auto-ran local runner %d times", runCalls.Load())
	}
}

func TestLocalTaskPauseForQuitAndResumeFromQuit(t *testing.T) {
	t.Parallel()
	f := newLocalTestFixture(t, func(o *generation.EngineOptions) {
		o.LocalSlotLimit = 1
	})
	src := f.importVideo("src.png")
	started := make(chan string, 2)
	noErr(t, f.service.RegisterLocalRunner(fakeLocalRunner{
		op: "quit_op",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			started <- req.TaskID
			if req.ParamsJSON == `{"mode":"block"}` {
				<-ctx.Done()
				return generation.LocalRunOutput{}, ctx.Err()
			}
			prepared := f.prepareOutput(generation.NodeKindImage)
			return generation.LocalRunOutput{PreparedMedia: prepared, OutputKind: generation.NodeKindImage}, nil
		},
	}))
	f.service.AttachDerivedOutputCommitter(fakeDerivedCommitter{
		build: func(ctx context.Context, req generation.DerivedOutputRequest) (generation.DerivedOutputPlan, error) {
			return generation.DerivedOutputPlan{
				Statements:    req.PreparedMedia.Statements,
				OutputNodeID:  "out-" + req.PreparedMedia.Asset.ID,
				OutputAssetID: req.PreparedMedia.Asset.ID,
			}, nil
		},
	})
	f.start()

	tBlock, cBlock, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "quit_op", OutputKind: generation.NodeKindImage,
		DerivedParamsJSON: `{"mode":"block"}`, Inputs: []generation.FrozenInput{src},
	})
	noErr(t, err)
	cBlock()
	<-started

	tQueued, cQueued, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "quit_op", OutputKind: generation.NodeKindImage,
		DerivedParamsJSON: `{"mode":"fast"}`, Inputs: []generation.FrozenInput{src},
	})
	noErr(t, err)
	cQueued()

	if count, err := f.service.ActiveLocalTaskCount(f.ctx); err != nil || count != 2 {
		t.Fatalf("ActiveLocalTaskCount = %d, %v, want 2", count, err)
	}

	canceledCtx, cancel := context.WithCancel(f.ctx)
	cancel()
	noErr(t, f.service.PauseForQuit(canceledCtx, time.Second))

	afterBlock, err := f.service.GetTask(f.ctx, tBlock.ID)
	noErr(t, err)
	if afterBlock.Status != generation.TaskStatusFailed || afterBlock.ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("blocked local task after PauseForQuit = %s/%s, want failed/%s",
			afterBlock.Status, afterBlock.ErrorCode, generation.CodeLocalQueuedInterrupted)
	}
	if f.inputCount(tBlock.ID) != 0 {
		t.Fatalf("blocked local task inputs not released after PauseForQuit")
	}
	if _, _, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "quit_op", OutputKind: generation.NodeKindImage,
	}); !errors.Is(err, generation.ErrTaskEnginePaused) {
		t.Fatalf("submit while paused err = %v, want ErrTaskEnginePaused", err)
	}

	// Seed an orphaned running local task to verify ResumeFromQuit settles it cleanly.
	mustExec(t, f.store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,target_kind,driver_kind,operation,
			status,created_at,updated_at
		) VALUES('local-orphan','project','','image','derived','local','quit_op','running',1,1)`,
	})

	f.service.ResumeFromQuit()

	orphan, err := f.service.GetTask(f.ctx, "local-orphan")
	noErr(t, err)
	if orphan.Status != generation.TaskStatusFailed || orphan.ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("orphan after ResumeFromQuit = %s/%s, want failed/%s",
			orphan.Status, orphan.ErrorCode, generation.CodeLocalQueuedInterrupted)
	}

	settledQueued := f.waitTaskTerminal(tQueued.ID)
	if settledQueued.Status != generation.TaskStatusSucceeded {
		t.Fatalf("queued local task after ResumeFromQuit = %s/%s, want succeeded",
			settledQueued.Status, settledQueued.ErrorCode)
	}
}

func TestLocalTaskRetryInProtectedModeAndAfterRestart(t *testing.T) {
	t.Parallel()
	f := newLocalTestFixtureMode(t, true, func(o *generation.EngineOptions) { o.LocalSlotLimit = 1 })
	src := f.importVideo("src.png")
	noErr(t, f.service.Close())

	makeService := func(withRunner bool, shouldFail *atomic.Bool, captured *generation.DerivedOutputRequest, gate, entered chan struct{}) *generation.Service {
		svc := newRegisteredService(t, f.store, f.changes, f.dataDir)
		svc.AttachAssets(f.assets)
		if withRunner {
			noErr(t, svc.RegisterLocalRunner(fakeLocalRunner{
				op: "retry_op",
				run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
					if entered != nil {
						select {
						case entered <- struct{}{}:
						default:
						}
					}
					if gate != nil {
						<-gate
					}
					if shouldFail.Load() {
						return generation.LocalRunOutput{}, platform.NewAppError("transient_local_fail", nil)
					}
					return generation.LocalRunOutput{PreparedMedia: f.prepareOutput(generation.NodeKindImage), OutputKind: generation.NodeKindImage}, nil
				},
			}))
		}
		svc.AttachDerivedOutputCommitter(fakeDerivedCommitter{
			build: func(ctx context.Context, req generation.DerivedOutputRequest) (generation.DerivedOutputPlan, error) {
				if captured != nil {
					*captured = req
				}
				return generation.DerivedOutputPlan{
					Statements:    req.PreparedMedia.Statements,
					OutputNodeID:  "retried-node",
					OutputAssetID: req.PreparedMedia.Asset.ID,
				}, nil
			},
		})
		noErr(t, svc.Start(f.ctx, f.startOpts))
		return svc
	}

	var shouldFail atomic.Bool
	shouldFail.Store(true)
	f.service = makeService(true, &shouldFail, nil, nil, nil)

	wantBounds := generation.LocalSourceBounds{X: 50, Y: 60, Width: 200, Height: 120, Valid: true}
	wantParams := `{"lines":"line1\nline2"}`
	submitted, commit, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "retry_op", OutputKind: generation.NodeKindImage,
		SourceNodeID: "deleted-src", SourceNodeName: "Deleted Src", SourceNodeKind: generation.NodeKindImage,
		SourceBounds: wantBounds, DerivedParamsJSON: wantParams, ArchiveSuffix: "-sub",
		Inputs: []generation.FrozenInput{src},
	})
	noErr(t, err)
	origCreatedAt := submitted.CreatedAt
	commit()

	failed := f.waitTaskTerminal(submitted.ID)
	if failed.Status != generation.TaskStatusFailed || failed.ErrorCode != "transient_local_fail" ||
		!slices.Equal(failed.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionRetry}) || f.inputCount(submitted.ID) != 0 {
		t.Fatalf("first run = %+v inputs=%d", failed, f.inputCount(submitted.ID))
	}
	if hidden, err := f.service.HideTask(f.ctx, submitted.ID); err != nil || hidden.HiddenAt == 0 {
		t.Fatalf("HideTask = %+v, %v", hidden, err)
	}
	noErr(t, f.service.Close())

	// Restart without runner: AllowedActions suppresses retry and RetryTask returns ErrExecutionDriverUnavailable.
	f.service = makeService(false, &shouldFail, nil, nil, nil)
	if view, err := f.service.GetTask(f.ctx, submitted.ID); err != nil || len(view.AllowedActions) != 0 {
		t.Fatalf("without runner view = %+v, %v", view, err)
	}
	if _, err := f.service.RetryTask(f.ctx, submitted.ID); !errors.Is(err, generation.ErrExecutionDriverUnavailable) {
		t.Fatalf("retry without runner err = %v, want ErrExecutionDriverUnavailable", err)
	}
	noErr(t, f.service.Close())

	// Restart with runner in protected mode: RetryTask succeeds, clears hidden_at, preserves created_at, re-inserts inputs.
	shouldFail.Store(false)
	var captured generation.DerivedOutputRequest
	entered, gate := make(chan struct{}, 1), make(chan struct{})
	f.service = makeService(true, &shouldFail, &captured, gate, entered)
	t.Cleanup(func() { _ = f.service.Close() })

	reopened, err := f.service.RetryTask(f.ctx, submitted.ID)
	noErr(t, err)
	if reopened.Status != generation.TaskStatusPending || reopened.HiddenAt != 0 || reopened.CreatedAt != origCreatedAt {
		t.Fatalf("reopened = %+v (origCreatedAt=%d)", reopened, origCreatedAt)
	}
	if _, err := f.service.RetryTask(f.ctx, submitted.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("duplicate RetryTask err = %v, want ErrTaskStateConflict", err)
	}
	<-entered
	if f.inputCount(submitted.ID) != 1 {
		t.Fatalf("retried active inputs count = %d, want 1", f.inputCount(submitted.ID))
	}
	close(gate)

	if got := f.waitTaskTerminal(submitted.ID); got.Status != generation.TaskStatusSucceeded || got.OutputNodeID != "retried-node" || len(got.AllowedActions) != 0 {
		t.Fatalf("succeeded after retry = %+v", got)
	}
	if captured.SourceNodeID != "deleted-src" || captured.SourceNodeName != "Deleted Src" ||
		captured.SourceBounds != wantBounds || captured.ParamsJSON != wantParams || captured.ArchiveSuffix != "-sub" {
		t.Fatalf("committer did not receive frozen retry snapshot: %+v", captured)
	}

	mustExec(t, f.store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,target_kind,driver_kind,operation,status,created_at,updated_at,finished_at
		) VALUES('local-cancelled','project','','image','derived','local','retry_op','cancelled',1,1,2)`,
	})
	if view, err := f.service.GetTask(f.ctx, "local-cancelled"); err != nil || len(view.AllowedActions) != 0 {
		t.Fatalf("cancelled local view = %+v, %v", view, err)
	}
	if _, err := f.service.RetryTask(f.ctx, "local-cancelled"); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("retry cancelled err = %v, want ErrTaskStateConflict", err)
	}

	missingBlob := f.importVideo("gone.png")
	blob, err := f.assets.GetBlob(f.ctx, missingBlob.BlobID)
	noErr(t, err)
	noErr(t, os.Remove(filepath.Join(f.media.Root(), filepath.FromSlash(blob.RelativePath))))
	shouldFail.Store(true)
	goneTask, goneCommit, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "retry_op", OutputKind: generation.NodeKindImage,
		Inputs: []generation.FrozenInput{missingBlob},
	})
	noErr(t, err)
	goneCommit()
	f.waitTaskTerminal(goneTask.ID)
	_, err = f.service.RetryTask(f.ctx, goneTask.ID)
	if appErr := appErrorCode(t, err); appErr.Code != "blob_not_found" {
		t.Fatalf("retry missing blob code = %s, want blob_not_found", appErr.Code)
	}
}

func TestLocalTaskPreStatementsSecondaryInput(t *testing.T) {
	t.Parallel()
	f := newLocalTestFixture(t)
	src := f.importVideo("src.png")
	var receivedInputs []generation.LocalRunInput
	noErr(t, f.service.RegisterLocalRunner(fakeLocalRunner{
		op: "dual_input",
		run: func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			receivedInputs = req.Inputs
			prepared := f.prepareOutput(generation.NodeKindImage)
			return generation.LocalRunOutput{PreparedMedia: prepared, OutputKind: generation.NodeKindImage}, nil
		},
	}))
	f.service.AttachDerivedOutputCommitter(fakeDerivedCommitter{
		build: func(ctx context.Context, req generation.DerivedOutputRequest) (generation.DerivedOutputPlan, error) {
			return generation.DerivedOutputPlan{
				Statements:    req.PreparedMedia.Statements,
				OutputNodeID:  "dual-out",
				OutputAssetID: req.PreparedMedia.Asset.ID,
			}, nil
		},
	})
	f.start()

	secondary, err := f.assets.PrepareMedia(f.ctx, "project", "watermark.png", "image/png", bytes.NewReader(testkit.PNG(5, 5)), generation.NodeKindImage)
	noErr(t, err)
	defer secondary.Release()

	// Rejected submit must not persist PreStatements.
	_, _, err = f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "unregistered_op", OutputKind: generation.NodeKindImage,
		PreStatements: secondary.Statements,
		PendingAssets: map[string]asset.AssetRecord{
			secondary.Asset.ID: {
				ID: secondary.Asset.ID, ProjectID: "project", Kind: generation.NodeKindImage,
				BlobID: secondary.Asset.BlobID,
			},
		},
		Inputs: []generation.FrozenInput{
			src,
			{SlotIndex: 1, Role: "watermark", Kind: generation.NodeKindImage, Name: secondary.Asset.Name, AssetID: secondary.Asset.ID, BlobID: secondary.Asset.BlobID},
		},
	})
	if !errors.Is(err, generation.ErrExecutionDriverUnavailable) {
		t.Fatalf("unregistered submit err = %v, want ErrExecutionDriverUnavailable", err)
	}
	if got := mustQuery(f.t, f.store, `SELECT COUNT(*) FROM project_assets WHERE id=?`, secondary.Asset.ID).Values[0][0].(int64); got != 0 {
		t.Fatalf("rejected submit leaked secondary asset row")
	}

	task, commit, err := f.service.SubmitLocalTask(f.ctx, generation.LocalTaskSubmission{
		ProjectID: "project", Operation: "dual_input", OutputKind: generation.NodeKindImage,
		PreStatements: secondary.Statements,
		PendingAssets: map[string]asset.AssetRecord{
			secondary.Asset.ID: {
				ID: secondary.Asset.ID, ProjectID: "project", Kind: generation.NodeKindImage,
				BlobID: secondary.Asset.BlobID,
			},
		},
		Inputs: []generation.FrozenInput{
			src,
			{SlotIndex: 1, Role: "watermark", Kind: generation.NodeKindImage, Name: secondary.Asset.Name, AssetID: secondary.Asset.ID, BlobID: secondary.Asset.BlobID},
		},
	})
	noErr(t, err)
	secondary.Commit()
	commit()

	settled := f.waitTaskTerminal(task.ID)
	if settled.Status != generation.TaskStatusSucceeded {
		t.Fatalf("dual_input settled = %s/%s", settled.Status, settled.ErrorCode)
	}
	if len(receivedInputs) != 2 || receivedInputs[1].AssetID != secondary.Asset.ID || receivedInputs[1].Path == "" {
		t.Fatalf("runner did not receive resolved dual inputs: %+v", receivedInputs)
	}
}
