package node_test

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestCancelRejectsUnsupportedAndRunningTasksWithoutRemoteCall(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, modelID string
		running       bool
	}{
		{"unsupported_model", "MiniMax-Hailuo-02", false},
		{"running_status", "MiniMax-H3", true},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			d := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: cachedTestMP4(t)}
			f := newTaskEngineFixtureBase(t, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", tc.modelID, d) })
			p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "禁取消", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
			task := submitVideoTask(t, f, p.ID, tc.modelID)
			waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
			if tc.running {
				d.setStatus(generation.RemoteStatusRunning)
				waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusRunning })
			}
			if _, err := f.catalog.CancelTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskCannotCancel) || d.cancelCount.Load() != 0 {
				t.Fatalf("cancel=%v count=%d", err, d.cancelCount.Load())
			}
		})
	}
}

func TestCancelStageBoundaries(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"cancelled", "completed", "queued_timeout"} {
		mode := mode
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			output := cachedTestMP4(t)
			var cancelIssued atomic.Bool
			var statusAfterCancel atomic.Int64
			d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/submit":
					_ = json.NewEncoder(w).Encode(map[string]string{"id": "cancel-loopback", "status": "queued"})
				case "/status":
					st := generation.RemoteStatusQueued
					if mode == "completed" && cancelIssued.Load() {
						st = generation.RemoteStatusCompleted
					} else if mode == "cancelled" && cancelIssued.Load() && statusAfterCancel.Add(1) >= 2 {
						st = generation.RemoteStatusCancelled
					}
					_ = json.NewEncoder(w).Encode(map[string]string{"id": "cancel-loopback", "status": string(st)})
				case "/download":
					w.Header().Set("Content-Type", "video/mp4")
					_, _ = w.Write(output)
				case "/cancel":
					cancelIssued.Store(true)
					_ = json.NewEncoder(w).Encode(map[string]any{"accepted": true, "status": "queued"})
				}
			})
			opts := generation.TaskEngineOptions{
				MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 20 * time.Millisecond,
				RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
			}
			if mode == "queued_timeout" {
				opts.CancelTimeout = 80 * time.Millisecond
			}
			f := newTaskEngineFixtureOptions(t, opts, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "MiniMax-H3", d) })
			p, input, _ := setupReferenceFixture(t, f)
			task := submitVideoTask(t, f, p.ID, "MiniMax-H3")
			waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
			if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
				SQL:  `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES(?,0,'reference','image','cancel-input.png',?,?)`,
				Args: []any{task.ID, input.ID, input.BlobID},
			}}); err != nil {
				t.Fatal(err)
			}
			summary, err := f.catalog.CancelTask(f.ctx, task.ID)
			switch mode {
			case "cancelled":
				if err != nil || summary.Status != generation.TaskStatusCancelled || d.cancelCount.Load() != 1 || countRows(t, f, "generation_task_inputs") != 0 {
					t.Fatalf("cancelled = %#v, err=%v", summary, err)
				}
			case "completed":
				if fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded }); fin.OutputAssetID == "" || d.cancelCount.Load() != 1 || d.downloadCount.Load() != 1 || countRows(t, f, "generation_versions") != 1 {
					t.Fatalf("completed boundary = %#v", fin)
				}
			case "queued_timeout":
				if err != nil && !errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("queued cancel err = %v", err)
				}
				u := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
				if u.RemoteTaskID != "cancel-loopback" || u.ErrorCode != "cancel_timeout" || d.cancelCount.Load() != 1 || countRows(t, f, "generation_task_inputs") != 1 {
					t.Fatalf("timeout state = %#v", u)
				}
				if _, err := f.nodes.SetNodeContent(f.ctx, task.NodeID, input.ID); err == nil {
					t.Fatal("timed-out cancel released node")
				}
				_, _ = f.catalog.AbandonTask(f.ctx, task.ID)
			}
		})
	}
}

func TestCancelCallerCancellationAndTimeoutKeepWorker(t *testing.T) {
	t.Parallel()
	t.Run("caller_cancel_keeps_confirming", func(t *testing.T) {
		t.Parallel()
		d := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: cachedTestMP4(t), cancelAccepted: true, cancelReady: make(chan struct{}, 1), cancelGate: make(chan struct{})}
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "MiniMax-H3", d) })
		rel := gateReleaser(t, d.cancelGate)
		p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "等待", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		task := submitVideoTask(t, f, p.ID, "MiniMax-H3")
		waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
		cCtx, cancelCaller := context.WithCancel(f.ctx)
		res := make(chan error, 1)
		go func() { _, err := f.catalog.CancelTask(cCtx, task.ID); res <- err }()
		<-d.cancelReady
		cancelCaller()
		if err := <-res; !errors.Is(err, context.Canceled) {
			t.Fatalf("caller cancel = %v", err)
		}
		rel()
		d.setStatus(generation.RemoteStatusCancelled)
		if fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusCancelled }); fin.FinishedAt == 0 || d.cancelCount.Load() != 1 {
			t.Fatalf("cancelled = %#v", fin)
		}
	})

	t.Run("caller_timeout_keeps_confirmation_worker", func(t *testing.T) {
		t.Parallel()
		d := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: cachedTestMP4(t), cancelAccepted: true}
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: 250 * time.Millisecond, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "MiniMax-H3", d) })
		p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "超时", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		task := submitVideoTask(t, f, p.ID, "MiniMax-H3")
		queued := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
		cCtx, cancel := context.WithTimeout(f.ctx, 30*time.Millisecond)
		defer cancel()
		if s, err := f.catalog.CancelTask(cCtx, task.ID); !errors.Is(err, context.DeadlineExceeded) || s.ID != "" {
			t.Fatalf("caller timeout = %#v, %v", s, err)
		}
		if u := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain }); u.RemoteTaskID != queued.RemoteTaskID || u.ErrorCode != "cancel_timeout" || d.cancelCount.Load() != 1 {
			t.Fatalf("uncertain = %#v", u)
		}
	})
}

func TestExpiredCancelDoesNotInterruptInFlightStatusQuery(t *testing.T) {
	t.Parallel()
	output := cachedTestMP4(t)
	firstEntered, firstGate := make(chan struct{}, 1), make(chan struct{})
	secondEntered, secondGate := make(chan struct{}, 1), make(chan struct{})
	var calls atomic.Int64
	d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/submit":
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "cross-deadline", "status": "queued"})
		case "/status":
			entered, gate, st := secondEntered, secondGate, "completed"
			if calls.Add(1) == 1 {
				entered, gate, st = firstEntered, firstGate, "queued"
			}
			select {
			case entered <- struct{}{}:
			default:
			}
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "cross-deadline", "status": st})
		case "/download":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(output)
		case "/cancel":
			http.Error(w, "expired cancel reached provider", http.StatusInternalServerError)
		}
	})
	f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: 80 * time.Millisecond, DownloadTimeout: time.Second,
	}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "MiniMax-H3", d) })
	rel1, rel2 := gateReleaser(t, firstGate), gateReleaser(t, secondGate)
	p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "过期取消", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
	task := submitVideoTask(t, f, p.ID, "MiniMax-H3")
	<-firstEntered
	if s, err := f.catalog.CancelTask(f.ctx, task.ID); !errors.Is(err, context.DeadlineExceeded) || s.ID != "" || d.cancelCount.Load() != 0 {
		t.Fatalf("cancel across query = %#v, %v", s, err)
	}
	rel1()
	<-secondEntered
	if cur, _ := f.catalog.GetTask(f.ctx, task.ID); cur.Status != generation.TaskStatusQueued || d.cancelCount.Load() != 0 {
		t.Fatalf("before second query = %#v", cur)
	}
	rel2()
	if fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded }); fin.OutputAssetID == "" || d.cancelCount.Load() != 0 || countRows(t, f, "generation_versions") != 1 {
		t.Fatalf("after expired cancel = %#v", fin)
	}
}

type partialSubmitLoopbackDriver struct {
	*httpMediaDriver
	attempts atomic.Int64
}

func (d *partialSubmitLoopbackDriver) Submit(ctx context.Context, _ generation.Connection, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
	d.attempts.Add(1)
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, d.server.URL+"/submit", nil)
	resp, err := d.client.Do(req)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	defer resp.Body.Close()
	line, err := bufio.NewReader(resp.Body).ReadString('\n')
	if err != nil {
		return generation.SubmitResult{}, err
	}
	var payload struct{ ID string }
	if err := json.Unmarshal([]byte(line), &payload); err != nil {
		return generation.SubmitResult{}, err
	}
	<-ctx.Done()
	return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: payload.ID}, ctx.Err()
}

func TestUncertainSubmitAndBodyTimeoutCases(t *testing.T) {
	t.Parallel()
	t.Run("submit_timeout_without_remote_id_abandons", func(t *testing.T) {
		t.Parallel()
		var once sync.Once
		reqCanceled := make(chan struct{})
		d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			once.Do(func() { close(reqCanceled) })
		})
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
			RequestTimeout: 60 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		p, in, model := setupReferenceFixture(t, f)
		task := submitReferenceTask(t, f, p.ID, model, in.ID, "无标识")
		u := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
		<-reqCanceled
		if u.RemoteTaskID != "" || u.FinishedAt != 0 || countRows(t, f, "generation_task_inputs") != 1 {
			t.Fatalf("uncertain = %#v", u)
		}
		if _, err := f.catalog.RefreshTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("refresh without id = %v", err)
		}
		ab, _ := f.catalog.AbandonTask(f.ctx, task.ID)
		config, _ := f.nodes.GetNodeConfig(f.ctx, task.NodeID)
		if ab.Status != generation.TaskStatusAbandoned || ab.FinishedAt == 0 || countRows(t, f, "generation_task_inputs") != 0 {
			t.Fatalf("abandon = %#v", ab)
		}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, task.NodeID, config); err != nil {
			t.Fatalf("abandon kept lock: %v", err)
		}
	})

	t.Run("submit_timeout_with_parsed_id_refreshes", func(t *testing.T) {
		t.Parallel()
		var once sync.Once
		reqCanceled := make(chan struct{})
		base := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/submit":
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, "{\"id\":\"partial-loopback\"}\n")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				once.Do(func() { close(reqCanceled) })
			case "/status":
				_ = json.NewEncoder(w).Encode(map[string]string{"id": "partial-loopback", "status": "completed"})
			case "/download":
				w.Header().Set("Content-Type", "image/png")
				_, _ = w.Write(testkit.PNG(8, 4))
			}
		})
		drv := &partialSubmitLoopbackDriver{httpMediaDriver: base}
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
			RequestTimeout: 60 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", drv) })
		p, in, model := setupReferenceFixture(t, f)
		task := submitReferenceTask(t, f, p.ID, model, in.ID, "部分标识")
		u := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
		<-reqCanceled
		if u.RemoteTaskID != "partial-loopback" || countRows(t, f, "generation_task_inputs") != 1 {
			t.Fatalf("partial = %#v", u)
		}
		refreshUncertainTask(t, f, task.ID)
		if fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded }); fin.OutputAssetID == "" || drv.attempts.Load() != 1 || drv.downloadCount.Load() != 1 {
			t.Fatalf("recovery = %#v", fin)
		}
	})

	t.Run("sync_media_body_timeout_fails", func(t *testing.T) {
		t.Parallel()
		rel := make(chan struct{})
		close(rel)
		d := &syncMediaDriver{release: rel, blockBody: true}
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 5 * time.Millisecond,
			RequestTimeout: 40 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		task := submitImageTask(t, f, "", "同步超时")
		if failed := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusFailed }); failed.RemoteTaskID != "" || failed.OutputAssetID != "" || countRows(t, f, "project_assets") != 0 {
			t.Fatalf("sync body timeout = %#v", failed)
		}
	})

	t.Run("download_body_timeout_keeps_id_and_recovers", func(t *testing.T) {
		t.Parallel()
		var block atomic.Bool
		block.Store(true)
		var once sync.Once
		reqCanceled := make(chan struct{})
		d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/submit":
				_ = json.NewEncoder(w).Encode(map[string]string{"id": "body-timeout", "status": "queued"})
			case "/status":
				_ = json.NewEncoder(w).Encode(map[string]string{"id": "body-timeout", "status": "completed"})
			case "/download":
				w.Header().Set("Content-Type", "image/png")
				w.WriteHeader(http.StatusOK)
				w.(http.Flusher).Flush()
				if block.Load() {
					<-r.Context().Done()
					once.Do(func() { close(reqCanceled) })
					return
				}
				_, _ = w.Write(testkit.PNG(6, 4))
			}
		})
		f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: 80 * time.Millisecond,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
		p, in, model := setupReferenceFixture(t, f)
		task := submitReferenceTask(t, f, p.ID, model, in.ID, "下载超时")
		u := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
		<-reqCanceled
		if u.RemoteTaskID != "body-timeout" || countRows(t, f, "generation_task_inputs") != 1 || countRows(t, f, "generation_versions") != 0 {
			t.Fatalf("body timeout = %#v", u)
		}
		if _, err := f.nodes.SetNodeContent(f.ctx, task.NodeID, in.ID); err == nil {
			t.Fatal("body timeout released node")
		}
		block.Store(false)
		refreshUncertainTask(t, f, task.ID)
		if fin := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded }); fin.OutputAssetID == "" || d.submitCount.Load() != 1 || d.downloadCount.Load() != 2 || countRows(t, f, "generation_versions") != 1 {
			t.Fatalf("recovery = %#v", fin)
		}
	})
}

func refreshUncertainTask(t *testing.T, f *taskEngineFixture, taskID string) {
	t.Helper()
	testkit.Eventually(t, 5*time.Second, "refresh uncertain task "+taskID, func() bool {
		_, err := f.catalog.RefreshTask(f.ctx, taskID)
		if err == nil {
			return true
		}
		if errors.Is(err, generation.ErrTaskBusy) {
			return false
		}
		if errors.Is(err, generation.ErrTaskStateConflict) {
			cur, getErr := f.catalog.GetTask(f.ctx, taskID)
			return getErr == nil && cur.Status == generation.TaskStatusSucceeded
		}
		t.Fatalf("RefreshTask(%s): %v", taskID, err)
		return false
	})
}

func TestAbandonCancelsInFlightAndSerializesSameNode(t *testing.T) {
	t.Parallel()
	for _, phase := range []string{"query", "download"} {
		phase := phase
		t.Run("cancel_"+phase, func(t *testing.T) {
			t.Parallel()
			var once sync.Once
			reqCanceled, ready := make(chan struct{}), make(chan struct{}, 1)
			d := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/submit":
					_ = json.NewEncoder(w).Encode(map[string]string{"id": "abandon-" + phase, "status": "queued"})
				case "/status":
					if phase == "download" {
						_ = json.NewEncoder(w).Encode(map[string]string{"id": "abandon-" + phase, "status": "completed"})
						return
					}
					select {
					case ready <- struct{}{}:
					default:
					}
					<-r.Context().Done()
					once.Do(func() { close(reqCanceled) })
				case "/download":
					select {
					case ready <- struct{}{}:
					default:
					}
					<-r.Context().Done()
					once.Do(func() { close(reqCanceled) })
				}
			})
			f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
				MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
				RequestTimeout: 3 * time.Second, CancelTimeout: time.Second, DownloadTimeout: 3 * time.Second,
			}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d) })
			p, in, model := setupReferenceFixture(t, f)
			task := submitReferenceTask(t, f, p.ID, model, in.ID, "放弃"+phase)
			<-ready
			_, _ = f.catalog.AbandonTask(f.ctx, task.ID)
			<-reqCanceled
			cur, _ := f.catalog.GetTask(f.ctx, task.ID)
			config, _ := f.nodes.GetNodeConfig(f.ctx, task.NodeID)
			if cur.Status != generation.TaskStatusAbandoned || countRows(t, f, "generation_task_inputs") != 0 {
				t.Fatalf("abandoned %s = %#v", phase, cur)
			}
			if _, err := f.nodes.SaveNodeConfig(f.ctx, task.NodeID, config); err != nil {
				t.Fatalf("abandon kept lock: %v", err)
			}
		})
	}

	t.Run("serializes_same_node_and_discards_late_file", func(t *testing.T) {
		t.Parallel()
		d1 := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testkit.PNG(3, 2), getTaskReady: make(chan struct{}, 2), getTaskGate: make(chan struct{}), getTaskIgnoreCancel: true}
		f1 := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 5 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d1) })
		rel1 := gateReleaser(t, d1.getTaskGate)
		t1 := submitImageTask(t, f1, "", "串行")
		<-d1.getTaskReady
		_, _ = f1.catalog.AbandonTask(f1.ctx, t1.ID)
		t2, _ := f1.nodes.SubmitNodeTask(f1.ctx, t1.NodeID)
		if t2.Status != generation.TaskStatusLocalQueued || d1.submitCount.Load() != 1 {
			t.Fatalf("second = %#v submit=%d", t2, d1.submitCount.Load())
		}
		d1.setStatus(generation.RemoteStatusCompleted)
		rel1()
		fin := waitForTask(t, f1.catalog, t2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		if old, _ := f1.catalog.GetTask(f1.ctx, t1.ID); old.Status != generation.TaskStatusAbandoned || fin.OutputAssetID == "" ||
			testkit.RowCount(t, f1.store, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", t1.ID) != 0 {
			t.Fatalf("old=%#v fin=%#v", old, fin)
		}

		d2 := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testkit.PNG(3, 3), downloadReady: make(chan struct{}, 1), downloadGate: make(chan struct{}), downloadIgnoreCancel: true}
		f2 := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 5 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", d2) })
		rel2 := gateReleaser(t, d2.downloadGate)
		t3 := submitImageTask(t, f2, "", "丢弃")
		waitForTask(t, f2.catalog, t3.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
		d2.setStatus(generation.RemoteStatusCompleted)
		<-d2.downloadReady
		_, _ = f2.catalog.AbandonTask(f2.ctx, t3.ID)
		rel2()
		testkit.Eventually(t, 3*time.Second, "media empty", func() bool {
			entries, err := os.ReadDir(f2.media.Root())
			return err == nil && len(entries) == 0
		})
		if old, _ := f2.catalog.GetTask(f2.ctx, t3.ID); old.Status != generation.TaskStatusAbandoned || countRows(t, f2, "generation_versions") != 0 || countRows(t, f2, "project_assets") != 0 {
			t.Fatalf("late download = %#v", old)
		}
	})
}
