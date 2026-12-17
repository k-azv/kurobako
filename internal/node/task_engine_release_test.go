package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type lateMediaDriver struct {
	stubDriver
	downloadMode           bool
	status                 atomic.Value
	entered, gate, ctxDone chan struct{}
	body                   *trackedBody
	releases, downloads    atomic.Int64
	enterOnce              sync.Once
	statusReturned         chan struct{}
}

func (d *lateMediaDriver) Submit(ctx context.Context, _ generation.Connection, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
	if d.downloadMode {
		return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "late-download", Status: generation.RemoteStatusQueued}, nil
	}
	d.enterOnce.Do(func() { close(d.entered) })
	select {
	case <-ctx.Done():
		if d.ctxDone != nil {
			close(d.ctxDone)
		}
		<-d.gate
	case <-d.gate:
	}
	return generation.SubmitResult{Mode: generation.SubmitModeSyncMedia, Output: &generation.MediaOutput{Body: d.body, Name: "late.png", MIMEType: "image/png", Release: func() { d.releases.Add(1) }}}, nil
}

func (d *lateMediaDriver) GetTask(_ context.Context, _ generation.Connection, remoteID string) (generation.RemoteTask, error) {
	status, _ := d.status.Load().(generation.RemoteStatus)
	if status == "" {
		status = generation.RemoteStatusQueued
	}
	if d.statusReturned != nil {
		select {
		case d.statusReturned <- struct{}{}:
		default:
		}
	}
	return generation.RemoteTask{RemoteTaskID: remoteID, Status: status}, nil
}

func (d *lateMediaDriver) Download(_ context.Context, _ generation.Connection, _ string, _ *generation.RemoteOutput) (*generation.MediaOutput, error) {
	d.downloads.Add(1)
	d.enterOnce.Do(func() { close(d.entered) })
	<-d.gate
	return &generation.MediaOutput{Body: d.body, Name: "late.png", MIMEType: "image/png", Release: func() { d.releases.Add(1) }}, nil
}

func TestAbandonAndCloseReleaseLateMediaOnce(t *testing.T) {
	t.Parallel()
	for _, downloadMode := range []bool{false, true} {
		downloadMode := downloadMode
		name := "abandon_late_submit"
		if downloadMode {
			name = "abandon_late_download"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			d := &lateMediaDriver{downloadMode: downloadMode, entered: make(chan struct{}), gate: make(chan struct{}), body: &trackedBody{}, statusReturned: make(chan struct{}, 16)}
			d.status.Store(generation.RemoteStatusQueued)
			f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
			release := gateReleaser(t, d.gate)
			var successes atomic.Int64
			unsub := f.changes.Subscribe(func(c platform.Change) {
				if c.Resource == platform.TaskResource && c.Kind == "updated" {
					if task, err := f.catalog.GetTask(context.Background(), c.ID); err == nil && task.Status == generation.TaskStatusSucceeded {
						successes.Add(1)
					}
				}
			})
			defer unsub()

			task := submitImageTask(t, f, "", "释放测试")
			if downloadMode {
				waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
				d.status.Store(generation.RemoteStatusCompleted)
			}
			<-d.entered
			_, _ = f.catalog.AbandonTask(f.ctx, task.ID)
			release()
			testkit.Eventually(t, 3*time.Second, "late release", func() bool { return d.body.closes.Load() == 1 && d.releases.Load() == 1 })
			cur, _ := f.catalog.GetTask(f.ctx, task.ID)
			if cur.Status != generation.TaskStatusAbandoned || d.body.reads.Load() != 0 || successes.Load() != 0 ||
				countRows(t, f, "generation_versions") != 0 || countRows(t, f, "project_assets") != 0 || (downloadMode && d.downloads.Load() != 1) {
				t.Fatalf("late media task=%#v reads=%d successes=%d downloads=%d", cur, d.body.reads.Load(), successes.Load(), d.downloads.Load())
			}
		})
	}

	t.Run("close_closes_late_submit_once", func(t *testing.T) {
		t.Parallel()
		d := &lateMediaDriver{entered: make(chan struct{}), gate: make(chan struct{}), ctxDone: make(chan struct{}), body: &trackedBody{}}
		f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		release := gateReleaser(t, d.gate)
		submitImageTask(t, f, "", "关闭释放")
		<-d.entered
		closeRes, closeDone := make(chan error, 1), make(chan struct{})
		go func() { defer close(closeDone); closeRes <- f.catalog.Close() }()
		t.Cleanup(func() { release(); <-closeDone })
		<-d.ctxDone
		release()
		select {
		case <-closeDone:
			if err := <-closeRes; err != nil {
				t.Fatal(err)
			}
		case <-waitDeadline(t):
			t.Fatal("engine close did not wait for late submit")
		}
		if d.body.closes.Load() != 1 || d.releases.Load() != 1 || d.body.reads.Load() != 0 {
			t.Fatalf("closes=%d releases=%d reads=%d", d.body.closes.Load(), d.releases.Load(), d.body.reads.Load())
		}
	})
}

func TestRefreshAwakensNonBlockingAndRemoteExpiry(t *testing.T) {
	t.Parallel()
	t.Run("awakens_running_polling_task", func(t *testing.T) {
		t.Parallel()
		d := &asyncMediaDriver{status: generation.RemoteStatusRunning, output: testkit.PNG(5, 5), downloadReady: make(chan struct{}, 1)}
		const pollInterval = 5 * time.Second
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: pollInterval,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		task := submitImageTask(t, f, "", "唤醒轮询")
		waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusRunning })
		d.setStatus(generation.RemoteStatusCompleted)
		start := time.Now()
		refreshed, err := f.catalog.RefreshTask(f.ctx, task.ID)
		if err != nil || time.Since(start) >= pollInterval/2 || refreshed.Status != generation.TaskStatusDownloadingArchiving || d.getTaskCount.Load() != 2 {
			t.Fatalf("refresh = %#v elapsed=%s queries=%d err=%v", refreshed, time.Since(start), d.getTaskCount.Load(), err)
		}
		<-d.downloadReady
		if fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded }); fin.OutputAssetID == "" || d.downloadCount.Load() != 1 {
			t.Fatalf("refreshed = %#v", fin)
		}
	})

	t.Run("non_blocking_archives_once", func(t *testing.T) {
		t.Parallel()
		d := &asyncMediaDriver{
			submitBlock: true, submitPartial: "refresh-remote", status: generation.RemoteStatusCompleted,
			output: testkit.PNG(4, 4), downloadReady: make(chan struct{}, 1), downloadGate: make(chan struct{}),
		}
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 5 * time.Millisecond,
			RequestTimeout: 40 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		rel := gateReleaser(t, d.downloadGate)
		task := submitImageTask(t, f, "", "并发刷新")
		waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
		ref, err := f.catalog.RefreshTask(f.ctx, task.ID)
		if err != nil || ref.Status != generation.TaskStatusDownloadingArchiving {
			t.Fatalf("refresh = %#v, %v", ref, err)
		}
		<-d.downloadReady
		if _, err := f.catalog.RefreshTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskBusy) {
			t.Fatalf("overlapping refresh = %v", err)
		}
		rel()
		if fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded }); fin.OutputAssetID == "" || d.downloadCount.Load() != 1 || countRows(t, f, "generation_versions") != 1 {
			t.Fatalf("fin = %#v", fin)
		}
	})

	t.Run("loopback_busy_and_remote_expiry", func(t *testing.T) {
		t.Parallel()
		output := testkit.PNG(5, 3)
		var targetID atomic.Value
		targetID.Store("")
		var otherCompleted, targetExpired atomic.Bool
		otherReady := make(chan struct{}, 1)
		var mu sync.Mutex
		statusByID, downloadByID := map[string]int{}, map[string]int{}
		d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/submit":
				rid := "other-remote"
				if targetID.CompareAndSwap("", "target-remote") {
					rid = "target-remote"
				}
				_ = json.NewEncoder(w).Encode(map[string]string{"id": rid, "status": "queued"})
			case "/status":
				id := r.URL.Query().Get("id")
				mu.Lock()
				statusByID[id]++
				mu.Unlock()
				if id == "target-remote" {
					if targetExpired.Load() {
						_ = json.NewEncoder(w).Encode(map[string]string{"id": id, "status": "not_found"})
						return
					}
					http.Error(w, "temporary", http.StatusServiceUnavailable)
					return
				}
				st := "queued"
				if otherCompleted.Load() {
					st = "completed"
				}
				select {
				case otherReady <- struct{}{}:
				default:
				}
				_ = json.NewEncoder(w).Encode(map[string]string{"id": id, "status": st})
			case "/download":
				mu.Lock()
				downloadByID[r.URL.Query().Get("id")]++
				mu.Unlock()
				w.Header().Set("Content-Type", "image/png")
				_, _ = w.Write(output)
			}
		})
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		tp, input, model := setupReferenceFixture(t, f)
		target := submitReferenceTask(t, f, tp.ID, model, input.ID, "远端过期")
		waitForTask(t, f.catalog, target.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
		op, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "占槽", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		other := submitReferenceTask(t, f, op.ID, model, input.ID, "占槽")
		waitForTask(t, f.catalog, other.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
		<-otherReady
		configBefore, _ := f.nodes.GetNodeConfig(f.ctx, target.NodeID)
		mu.Lock()
		stBefore, dlBefore := statusByID["target-remote"], downloadByID["target-remote"]
		mu.Unlock()
		if _, err := f.catalog.RefreshTask(f.ctx, target.ID); !errors.Is(err, generation.ErrTaskBusy) {
			t.Fatalf("busy refresh = %v", err)
		}
		mu.Lock()
		if statusByID["target-remote"] != stBefore || downloadByID["target-remote"] != dlBefore {
			mu.Unlock()
			t.Fatal("busy refresh hit remote provider")
		}
		mu.Unlock()

		otherCompleted.Store(true)
		waitForTask(t, f.catalog, other.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		targetExpired.Store(true)
		var ref generation.TaskSummary
		testkit.Eventually(t, 2*time.Second, "refresh after release", func() bool {
			var err error
			ref, err = f.catalog.RefreshTask(f.ctx, target.ID)
			if err != nil && !errors.Is(err, generation.ErrTaskBusy) {
				t.Fatalf("unexpected refresh err: %v", err)
			}
			return err == nil
		})
		mu.Lock()
		stAfter, dlAfter := statusByID["target-remote"], downloadByID["target-remote"]
		mu.Unlock()
		failed := waitForTask(t, f.catalog, target.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusFailed })
		config, _ := f.nodes.GetNodeConfig(f.ctx, target.NodeID)
		if stAfter != stBefore+1 || dlAfter != dlBefore || ref.Status != generation.TaskStatusFailed ||
			failed.RemoteTaskID != "target-remote" || countRows(t, f, "generation_task_inputs") != 0 ||
			d.submitCount.Load() != 2 || !reflect.DeepEqual(config, configBefore) {
			t.Fatalf("expired=%#v st=%d->%d", failed, stBefore, stAfter)
		}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, target.NodeID, config); err != nil {
			t.Fatalf("expired task kept lock: %v", err)
		}
	})
}
