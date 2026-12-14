package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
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
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/locales"
)

type asmDriver struct {
	submitFn func(context.Context, generation.ExecutionRequest) (generation.SubmitResult, error)
	getFn    func(context.Context, string) (generation.RemoteTask, error)
	dlFn     func(context.Context, string, *generation.RemoteOutput) (*generation.MediaOutput, error)
}

func (d *asmDriver) Submit(ctx context.Context, _ generation.Connection, r generation.ExecutionRequest) (generation.SubmitResult, error) {
	if d.submitFn != nil {
		return d.submitFn(ctx, r)
	}
	return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "remote-" + r.TaskID, Status: generation.RemoteStatusQueued}, nil
}

func (d *asmDriver) GetTask(ctx context.Context, _ generation.Connection, id string) (generation.RemoteTask, error) {
	if d.getFn != nil {
		return d.getFn(ctx, id)
	}
	return generation.RemoteTask{RemoteTaskID: id, Status: generation.RemoteStatusQueued}, nil
}

func (d *asmDriver) Download(ctx context.Context, _ generation.Connection, id string, out *generation.RemoteOutput) (*generation.MediaOutput, error) {
	if d.dlFn != nil {
		return d.dlFn(ctx, id, out)
	}
	return nil, errors.New("unexpected download")
}

func (d *asmDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (d *asmDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return errors.New("unexpected text stream")
}

func waitDriverStart(t *testing.T, started <-chan string, taskID string) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case id := <-started:
			if id == taskID {
				return
			}
		case <-deadline:
			t.Fatalf("timed out waiting for driver to start task %s", taskID)
		}
	}
}

func submitAssemblyImageTask(t *testing.T, s *appServices, nodeID, providerID, prompt string) generation.TaskSummary {
	t.Helper()
	saveConfig(t, s, nodeID, providerID, "image-01", generation.NodeKindImage, "text-to-image", prompt, nil)
	task, err := s.nodes.SubmitNodeTask(context.Background(), nodeID)
	if err != nil {
		t.Fatal(err)
	}
	return task
}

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

func TestQuitCancelDoesNotPauseScheduler(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestQuitCancelDoesNotPauseScheduler") {
		return
	}
	started := make(chan string, 4)
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	driver := &asmDriver{submitFn: func(ctx context.Context, r generation.ExecutionRequest) (generation.SubmitResult, error) {
		started <- r.TaskID
		select {
		case <-release:
		case <-ctx.Done():
			return generation.SubmitResult{}, ctx.Err()
		}
		return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "remote-" + r.TaskID, Status: generation.RemoteStatusQueued}, nil
	}}
	s := openAppServices(t, withFastEngine, withMediaDriver("image-01", driver))
	app := &desktop{}
	app.configure(s)
	t.Cleanup(func() { _ = app.shutdown(context.Background()) })

	ctx := context.Background()
	proj, _ := s.projects.CreateProject(ctx, "退出取消")
	prov := createMediaProvider(t, s, "退出取消账号")
	n1, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	t1 := submitAssemblyImageTask(t, s, n1.Node.ID, prov.ID, "取消确认期间的任务")
	waitDriverStart(t, started, t1.ID)

	confirmedCount := -1
	app.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return false, nil
	}
	if quitting, err := app.attemptQuit(ctx, false); quitting || err != nil || confirmedCount != 1 || app.quitPending || app.allowQuit {
		t.Fatalf("canceled quit = (%v, %v), count=%d pending=%v allow=%v", quitting, err, confirmedCount, app.quitPending, app.allowQuit)
	}
	n2, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	t2 := submitAssemblyImageTask(t, s, n2.Node.ID, prov.ID, "取消确认后仍需派发")
	waitDriverStart(t, started, t2.ID)
}

func TestQuitConfirmationDelayDoesNotConsumeFinalizeBudget(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestQuitConfirmationDelayDoesNotConsumeFinalizeBudget") {
		return
	}
	started := make(chan string, 4)
	release := make(chan struct{})
	driver := &asmDriver{submitFn: func(ctx context.Context, r generation.ExecutionRequest) (generation.SubmitResult, error) {
		started <- r.TaskID
		select {
		case <-release:
		case <-ctx.Done():
			return generation.SubmitResult{}, ctx.Err()
		}
		return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "remote-" + r.TaskID, Status: generation.RemoteStatusQueued}, nil
	}}
	s := openAppServices(t, withFastEngine, withMediaDriver("image-01", driver))
	app := &desktop{quitFinalizeTimeout: 2 * time.Second}
	app.configure(s)
	t.Cleanup(func() { _ = app.shutdown(context.Background()) })

	ctx := context.Background()
	proj, _ := s.projects.CreateProject(ctx, "确认耗时")
	prov := createMediaProvider(t, s, "确认耗时账号")
	cn, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	task := submitAssemblyImageTask(t, s, cn.Node.ID, prov.ID, "确认耗时任务")
	waitDriverStart(t, started, task.ID)
	go func() {
		time.Sleep(2300 * time.Millisecond)
		close(release)
	}()
	app.confirmQuit = func(int) (bool, error) {
		time.Sleep(2200 * time.Millisecond)
		return true, nil
	}
	app.finishQuit()
	if !app.allowQuit {
		t.Fatal("quit did not finish after confirmation exceeded the finalize budget")
	}
}

func TestQuitDoesNotConfirmForOnlyUncertainTasks(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestQuitDoesNotConfirmForOnlyUncertainTasks") {
		return
	}
	driver := &asmDriver{submitFn: func(context.Context, generation.ExecutionRequest) (generation.SubmitResult, error) {
		return generation.SubmitResult{}, &generation.TaskError{Code: "timeout", Message: "远端提交结果未确认", Retryable: true}
	}}
	s := openAppServices(t, withFastEngine, withMediaDriver("image-01", driver))
	app := &desktop{}
	app.configure(s)

	ctx := context.Background()
	proj, _ := s.projects.CreateProject(ctx, "待确认退出")
	prov := createMediaProvider(t, s, "待确认账号")
	cn, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	task := submitAssemblyImageTask(t, s, cn.Node.ID, prov.ID, "待确认任务")
	fin := waitTask(t, s.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
	if fin.RemoteTaskID != "" {
		t.Fatalf("uncertain task has remote id %q", fin.RemoteTaskID)
	}
	if cnt, err := s.catalog.ActiveLocalTaskCount(ctx); err != nil || cnt != 0 {
		t.Fatalf("ActiveLocalTaskCount = %d, %v", cnt, err)
	}
	confirmCalls := 0
	app.confirmQuit = func(int) (bool, error) { confirmCalls++; return false, nil }
	if quitting, err := app.attemptQuit(ctx, false); err != nil || !quitting || confirmCalls != 0 || app.quitPending || !app.allowQuit {
		t.Fatalf("uncertain-only quit = (%v, %v), confirms=%d", quitting, err, confirmCalls)
	}
}

func TestQuitSaveFailureResumesSchedulerAndRestartRecoversRemoteTask(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestQuitSaveFailureResumesSchedulerAndRestartRecoversRemoteTask") {
		return
	}
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	started := make(chan string, 8)
	release := make(chan struct{})
	driver := &asmDriver{submitFn: func(ctx context.Context, r generation.ExecutionRequest) (generation.SubmitResult, error) {
		started <- r.TaskID
		select {
		case <-release:
		case <-ctx.Done():
			return generation.SubmitResult{}, ctx.Err()
		}
		return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "remote-" + r.TaskID, Status: generation.RemoteStatusQueued}, nil
	}}
	s := openAppServicesAt(t, dataDir, dbPath, withFastEngine, withMediaDriver("image-01", driver))
	app := &desktop{}
	app.configure(s)

	ctx := context.Background()
	proj, _ := s.projects.CreateProject(ctx, "保存失败恢复")
	prov := createMediaProvider(t, s, "保存失败账号")
	n1, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	t1 := submitAssemblyImageTask(t, s, n1.Node.ID, prov.ID, "退出恢复任务")
	waitDriverStart(t, started, t1.ID)

	confirmCalls := 0
	app.confirmQuit = func(int) (bool, error) { confirmCalls++; return true, nil }
	var pausedDuringSave bool
	app.coordinator = platform.NewQuitCoordinator(s.store, s.changes, func(saveCtx context.Context) error {
		_, rErr := s.catalog.RefreshTask(saveCtx, t1.ID)
		pausedDuringSave = errors.Is(rErr, generation.ErrTaskEnginePaused)
		return errors.New("flush pending failed")
	}, s.catalog, s.media)

	type qRes struct {
		ok  bool
		err error
	}
	resCh := make(chan qRes, 1)
	go func() {
		ok, err := app.attemptQuit(ctx, false)
		resCh <- qRes{ok, err}
	}()
	testkit.Eventually(t, 5*time.Second, "engine paused", func() bool {
		_, err := s.catalog.RefreshTask(ctx, t1.ID)
		return errors.Is(err, generation.ErrTaskEnginePaused)
	})
	close(release)
	qr := <-resCh
	if qr.ok || !errors.Is(qr.err, platform.ErrQuitSaveFailed) || !pausedDuringSave || confirmCalls != 1 || app.quitPending || app.allowQuit {
		t.Fatalf("save failure quit = %+v paused=%v confirms=%d", qr, pausedDuringSave, confirmCalls)
	}
	if _, err := s.projects.CreateProject(ctx, "恢复后写入"); err != nil {
		t.Fatalf("database not writable after save failure: %v", err)
	}
	n2, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	t2 := submitAssemblyImageTask(t, s, n2.Node.ID, prov.ID, "恢复后继续派发")
	waitDriverStart(t, started, t2.ID)

	app.coordinator = platform.NewQuitCoordinator(s.store, s.changes, nil, s.catalog, s.media)
	if ok, err := app.attemptQuit(ctx, false); err != nil || !ok {
		t.Fatalf("second quit = (%v, %v)", ok, err)
	}
	if err := s.store.WithWrite(ctx, func(context.Context) error { return nil }); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("writes after quit = %v, want ErrWritesStopped", err)
	}

	var mu sync.Mutex
	var getIDs []string
	var submitCalls int
	recDriver := &asmDriver{
		submitFn: func(context.Context, generation.ExecutionRequest) (generation.SubmitResult, error) {
			mu.Lock()
			submitCalls++
			mu.Unlock()
			return generation.SubmitResult{}, errors.New("unexpected submit")
		},
		getFn: func(_ context.Context, rid string) (generation.RemoteTask, error) {
			mu.Lock()
			getIDs = append(getIDs, rid)
			mu.Unlock()
			return generation.RemoteTask{RemoteTaskID: rid, Status: generation.RemoteStatusCompleted, Output: &generation.RemoteOutput{ID: "out-" + rid, Name: "rec.png", MIMEType: "image/png"}}, nil
		},
		dlFn: func(context.Context, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
			return &generation.MediaOutput{Body: io.NopCloser(bytes.NewReader(testkit.PNG(6, 4))), Name: "rec.png", MIMEType: "image/png"}, nil
		},
	}
	restarted := openAppServicesAt(t, dataDir, dbPath, withFastEngine, withMediaDriver("image-01", recDriver))
	r1 := waitTask(t, restarted.catalog, t1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	r2 := waitTask(t, restarted.catalog, t2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	if r1.RemoteTaskID != "remote-"+t1.ID || r1.OutputAssetID == "" || r2.OutputAssetID == "" {
		t.Fatalf("recovered = %#v / %#v", r1, r2)
	}
	if nr, err := restarted.nodes.GetNode(ctx, n1.Node.ID); err != nil || nr.CurrentAssetID != r1.OutputAssetID {
		t.Fatalf("recovered node = %#v, %v", nr, err)
	}
	mu.Lock()
	seen, subs := slices.Clone(getIDs), submitCalls
	mu.Unlock()
	if subs != 0 || !slices.Contains(seen, "remote-"+t1.ID) || !slices.Contains(seen, "remote-"+t2.ID) {
		t.Fatalf("recovery submits=%d gets=%v", subs, seen)
	}
	saveConfig(t, restarted, n1.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "text-to-image", "恢复后已解锁", nil)
}

func TestAssembledDesktopServicesSubmitAndReadTask(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestAssembledDesktopServicesSubmitAndReadTask") {
		return
	}
	dataDir := t.TempDir()
	mediaRoot := filepath.Join(dataDir, "media")
	_ = os.MkdirAll(mediaRoot, 0o700)
	orphan := filepath.Join(mediaRoot, "orphan.tmp")
	_ = os.WriteFile(orphan, []byte("orphan"), 0o600)
	syncDriver := &asmDriver{submitFn: func(context.Context, generation.ExecutionRequest) (generation.SubmitResult, error) {
		return generation.SubmitResult{
			Mode: generation.SubmitModeSyncMedia,
			Output: &generation.MediaOutput{
				Body: io.NopCloser(bytes.NewReader(testkit.PNG(6, 4))), Name: "assembly.png", MIMEType: "image/png",
			},
		}, nil
	}}
	s := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), withMediaDriver("image-01", syncDriver), func(o *appServiceOptions) { o.MediaRoot = mediaRoot })
	app := &desktop{}
	app.configure(s)
	t.Cleanup(func() { _ = app.shutdown(context.Background()) })

	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("startup left orphan: %v", err)
	}
	rec := testkit.NewChangeRecorder(t, s.changes)
	ctx := context.Background()
	proj, _ := s.projects.CreateProject(ctx, "装配项目")
	cn, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	prov := createMediaProvider(t, s, "装配账号")
	task := submitAssemblyImageTask(t, s, cn.Node.ID, prov.ID, "装配测试")
	fin := waitTask(t, s.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	if got, err := (generationAPI{service: s.catalog}).GetTask(ctx, task.ID); err != nil || got.OutputAssetID == "" {
		t.Fatalf("generationAPI.GetTask = %#v, %v", got, err)
	}
	out, err := s.assets.GetAsset(ctx, fin.OutputAssetID)
	if err != nil || out.Kind != "image" || out.BlobID == "" {
		t.Fatalf("assembled output = %#v, %v", out, err)
	}
	if _, err := os.Stat(filepath.Join(mediaRoot, filepath.FromSlash(out.RelativePath))); err != nil {
		t.Fatalf("output file missing: %v", err)
	}
	testkit.AssertForeignKeys(t, s.store)
	rec.WaitFor(t, 2*time.Second, "task notification", func(c platform.Change) bool {
		return c.Resource == platform.TaskResource && c.ID == task.ID
	})
}

func TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState(t *testing.T) {
	t.Parallel()
	if runAssemblyChild(t, "TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState") {
		return
	}
	entered, canceled := make(chan struct{}, 1), make(chan struct{})
	emergency := make(chan struct{})
	var cancelOnce, emergOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case entered <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
		case <-emergency:
		}
		cancelOnce.Do(func() { close(canceled) })
	}))
	t.Cleanup(func() {
		emergOnce.Do(func() { close(emergency) })
		srv.Close()
	})
	client := platform.NewLoopbackHTTPClient(30 * time.Second)
	driver := &asmDriver{submitFn: func(ctx context.Context, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/submit", nil)
		resp, err := client.Do(req)
		if err != nil {
			return generation.SubmitResult{}, err
		}
		resp.Body.Close()
		return generation.SubmitResult{}, nil
	}}
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath, withMediaDriver("image-01", driver), func(o *appServiceOptions) {
		o.Engine.RequestTimeout = 30 * time.Second
	})
	app := &desktop{}
	app.configure(s)

	ctx := context.Background()
	proj, _ := s.projects.CreateProject(ctx, "关闭项目")
	cn, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	prov := createMediaProvider(t, s, "关闭账号")
	input := mustImportPNG(t, s, proj.ID, "shutdown-in.png", 6, 4, 10)
	saveConfig(t, s, cn.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "reference", "关闭等待",
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}})
	task, err := s.nodes.SubmitNodeTask(ctx, cn.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	<-entered
	shutCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := app.shutdown(shutCtx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-canceled:
	case <-time.After(time.Second):
		t.Fatal("worker did not observe shutdown context")
	}

	reopened := testkit.OpenStoreAt(t, dbPath)
	rows, err := reopened.Query(ctx, "SELECT status,remote_task_id FROM generation_tasks WHERE id=?", task.ID)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "submitting" || rows.Values[0][1] != "" {
		t.Fatalf("persisted intermediate task = %#v, %v", rows.Values, err)
	}
	if testkit.RowCount(t, reopened, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 1 ||
		testkit.RowCount(t, reopened, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID) != 0 {
		t.Fatal("unexpected frozen inputs or versions after shutdown")
	}
	if _, err := os.Stat(filepath.Join(s.media.Root(), filepath.FromSlash(input.RelativePath))); err != nil {
		t.Fatalf("input file unreadable after shutdown: %v", err)
	}
	testkit.AssertForeignKeys(t, reopened)
}

func TestAssembledServicesEnforceTaskAndLockWiring(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	driver := &asmDriver{submitFn: func(context.Context, generation.ExecutionRequest) (generation.SubmitResult, error) {
		return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "assembled-lock", Status: generation.RemoteStatusQueued}, nil
	}}
	s := openAppServices(t, withMediaDriver("image-01", driver))
	proj, _ := s.projects.CreateProject(ctx, "装配锁项目")
	source, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	target, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0)
	in := mustImportPNG(t, s, proj.ID, "locked.png", 6, 4, 1)
	rep := mustImportPNG(t, s, proj.ID, "rep.png", 6, 4, 2)
	if _, err := s.nodes.SetNodeContent(ctx, source.Node.ID, in.ID); err != nil {
		t.Fatal(err)
	}

	prov, _ := s.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "装配锁账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "original-assembled-key",
	})
	saveConfig(t, s, target.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "reference", "装配锁",
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: in.ID, Role: "reference"}})
	task := must(s.nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
	waitTask(t, s.catalog, task.ID, func(st generation.TaskSummary) bool { return st.Status == generation.TaskStatusQueued })
	mustOK(t, s.nodes.AddNodeReference(ctx, source.Node.ID, target.Node.ID))

	if err := s.projects.DeleteProject(ctx, proj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("project deletion during task = %v", err)
	}
	if err := s.catalog.DeleteProvider(ctx, prov.ID); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("provider deletion during task = %v", err)
	}
	if _, err := s.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: prov.ID, Name: prov.Name, Track: generation.TrackMedia, PresetID: prov.PresetID, SiteID: prov.SiteID, APIKey: "rotated-key",
	}); !errors.Is(err, generation.ErrProviderKeyConfirmation) {
		t.Fatalf("rotation without confirmation = %v", err)
	}
	if _, err := s.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: prov.ID, Name: prov.Name, Track: generation.TrackMedia, PresetID: prov.PresetID, SiteID: prov.SiteID, APIKey: "rotated-key", ConfirmSameAccount: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: prov.ID, Name: prov.Name, Track: generation.TrackMedia, PresetID: prov.PresetID, SiteID: prov.SiteID, BaseURL: "http://127.0.0.1:9", KeepAPIKey: true,
	}); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("endpoint change during task = %v", err)
	}

	// 断开连线并替换源节点内容后，冻结任务输入仍阻止删除原素材直到 Abandon
	mustOK(t, s.nodes.RemoveNodeReference(ctx, source.Node.ID, target.Node.ID))
	must(s.nodes.SetNodeContent(ctx, source.Node.ID, rep.ID))(t)
	if del := must(s.assets.DeleteProjectAsset(ctx, in.ID, nil, false))(t); del.Deleted || del.BlockedTier != 1 || del.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("frozen asset delete = %#v", del)
	}
	var inUse *asset.InUseError
	if err := s.assets.DeleteAsset(ctx, in.ID); !errors.As(err, &inUse) || inUse.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("DeleteAsset detached wire = %v", err)
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 1 {
		t.Fatal("wire removal mutated frozen task inputs")
	}

	if ab := must(s.catalog.AbandonTask(ctx, task.ID))(t); ab.Status != generation.TaskStatusAbandoned {
		t.Fatalf("abandon = %#v", ab)
	}
	if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 {
		t.Fatal("abandon retained frozen inputs")
	}
	saveConfig(t, s, target.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "text-to-image", "解锁", []node.ReferenceSlot{})
	mustOK(t, s.assets.DeleteAsset(ctx, in.ID))

	// 验证纯连线引用冻结后即使断开连线并替换源内容，仍阻止删除原素材直至 Abandon
	wireAsset := mustImportPNG(t, s, proj.ID, "wire-orig.png", 6, 4, 3)
	must(s.nodes.SetNodeContent(ctx, source.Node.ID, wireAsset.ID))(t)
	saveConfig(t, s, target.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "reference", "断线冻结", []node.ReferenceSlot{})
	mustOK(t, s.nodes.AddNodeReference(ctx, source.Node.ID, target.Node.ID))
	wireTask := must(s.nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
	waitTask(t, s.catalog, wireTask.ID, func(st generation.TaskSummary) bool { return st.Status == generation.TaskStatusQueued })
	mustOK(t, s.nodes.RemoveNodeReference(ctx, source.Node.ID, target.Node.ID))
	must(s.nodes.SetNodeContent(ctx, source.Node.ID, rep.ID))(t)
	if err := s.assets.DeleteAsset(ctx, wireAsset.ID); !errors.As(err, &inUse) || inUse.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("DeleteAsset wire = %v", err)
	}
	must(s.catalog.AbandonTask(ctx, wireTask.ID))(t)
	mustOK(t, s.assets.DeleteAsset(ctx, wireAsset.ID))
	mustOK(t, s.catalog.DeleteProvider(ctx, prov.ID))
	mustOK(t, s.projects.DeleteProject(ctx, proj.ID))
	testkit.AssertForeignKeys(t, s.store)
}

// serial: 修改全局回环守卫状态，以下三个文本装配测试不启用 t.Parallel()
func TestAssembledTextStreamOutlastsMediaRequestTimeout(t *testing.T) {
	setLoopbackGuard(t, true)
	const mediaTimeout = 100 * time.Millisecond
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, ": keep-alive\n\n")
		w.(http.Flusher).Flush()
		timer := time.NewTimer(2 * mediaTimeout)
		defer timer.Stop()
		select {
		case <-r.Context().Done():
			return
		case <-timer.C:
		}
		writeSSEChatStream(w, "流式生成完成")
	}))
	t.Cleanup(srv.Close)

	ctx := context.Background()
	s := openAppServices(t, withTextDrivers, func(o *appServiceOptions) { o.Engine = generation.TaskEngineOptions{RequestTimeout: mediaTimeout} })
	proj, _ := s.projects.CreateProject(ctx, "文本流超时")
	cn, _ := s.projects.CreateCanvasNodeWithText(ctx, proj.ID, "原正文", 0, 0)
	prov, model := createTextProvider(t, s, "流式服务商", srv.URL)
	saveConfig(t, s, cn.Node.ID, prov.ID, model, generation.NodeKindText, "script", "生成正文", nil)
	task, _ := s.nodes.SubmitNodeTask(ctx, cn.Node.ID)
	fin := waitTask(t, s.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
	})
	if fin.Status != generation.TaskStatusSucceeded {
		t.Fatalf("text stream = %s: %s", fin.Status, fin.ErrorMessage)
	}
	if n, _ := s.nodes.GetNode(ctx, cn.Node.ID); n.TextBody != "流式生成完成" {
		t.Fatalf("node body = %q", n.TextBody)
	}
}

func TestAssembledTextRevisionPersistsAndDownstreamFollowsAcrossReopen(t *testing.T) {
	// serial: 修改全局回环守卫状态
	setLoopbackGuard(t, true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeSSEChatStream(w, "修订后正文")
	}))
	t.Cleanup(srv.Close)

	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath, withFastEngine, withTextDrivers)
	proj, _ := s.projects.CreateProject(ctx, "装配文本重开")
	txt, _ := s.projects.CreateCanvasNodeWithText(ctx, proj.ID, "修订前正文", 0, 0)
	down, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0)
	_ = s.nodes.AddNodeReference(ctx, txt.Node.ID, down.Node.ID)
	prov, model := createTextProvider(t, s, "文本重开账号", srv.URL)
	saveConfig(t, s, txt.Node.ID, prov.ID, model, generation.NodeKindText, "script", "生成", nil)

	oldAssetID := txt.Node.CurrentAssetID
	holder := must(s.assets.CreateText(ctx, proj.ID, "归档正文"))(t)
	mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: holder.ID, ProjectID: proj.ID, ProviderID: prov.ID, ModelID: model, InputMode: "script",
		Prompt: asset.ArchivedPromptTokensFromText("归档"), ParamsJSON: "{}",
		Inputs: []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "text", Name: "修订前正文", InputAssetID: oldAssetID}},
	}))
	task, _ := s.nodes.SubmitNodeTask(ctx, txt.Node.ID)
	fin := waitTask(t, s.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	_ = closeAssembledServices(s)

	if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()); err != nil {
		t.Fatal(err)
	}
	reopened := openAppServicesAt(t, dataDir, dbPath, withFastEngine, withTextDrivers)
	if n, _ := reopened.nodes.GetNode(ctx, txt.Node.ID); n.TextBody != "修订后正文" || n.CurrentAssetID != fin.OutputAssetID {
		t.Fatalf("reopened text = %#v", n)
	}
	if d, _ := reopened.nodes.GetNode(ctx, down.Node.ID); len(d.NodeReferences) != 1 || d.NodeReferences[0].CurrentAssetID != fin.OutputAssetID {
		t.Fatalf("reopened downstream = %#v", d.NodeReferences)
	}
	if old, _ := reopened.assets.GetAsset(ctx, oldAssetID); old.TextBody != "修订前正文" {
		t.Fatalf("COW polluted original body: %#v", old)
	}
	if testkit.RowCount(t, reopened.store, "SELECT COUNT(*) FROM generation_versions") != 0 {
		t.Fatal("text revision created generation version")
	}
	testkit.AssertForeignKeys(t, reopened.store)
}

func TestAssembledTextRestartConvergesUncommittedStreamToFailed(t *testing.T) {
	// serial: 修改全局回环守卫状态
	setLoopbackGuard(t, true)
	started, gate := make(chan struct{}), make(chan struct{})
	var startOnce, gateOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"半截正文\"}}]}\n\n")
		w.(http.Flusher).Flush()
		startOnce.Do(func() { close(started) })
		select {
		case <-r.Context().Done():
		case <-gate:
		}
	}))
	t.Cleanup(func() { gateOnce.Do(func() { close(gate) }); srv.Close() })

	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath, withFastEngine, withTextDrivers)
	proj, _ := s.projects.CreateProject(ctx, "装配文本收敛")
	txt, _ := s.projects.CreateCanvasNodeWithText(ctx, proj.ID, "重启前原正文", 0, 0)
	down, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0)
	_ = s.nodes.AddNodeReference(ctx, txt.Node.ID, down.Node.ID)
	prov, model := createTextProvider(t, s, "文本收敛账号", srv.URL)
	saveConfig(t, s, txt.Node.ID, prov.ID, model, generation.NodeKindText, "script", "生成", nil)
	oldAssetID := txt.Node.CurrentAssetID
	holder := must(s.assets.CreateText(ctx, proj.ID, "归档正文"))(t)
	mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: holder.ID, ProjectID: proj.ID, ProviderID: prov.ID, ModelID: model, InputMode: "script",
		Prompt: asset.ArchivedPromptTokensFromText("归档"), ParamsJSON: "{}",
		Inputs: []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "text", Name: "修订前正文", InputAssetID: oldAssetID}},
	}))
	task, _ := s.nodes.SubmitNodeTask(ctx, txt.Node.ID)
	<-started
	waitStoredTaskStatus(t, s.store, task.ID, generation.TaskStatusRunning)
	_ = closeAssembledServices(s)

	reopened := openAppServicesAt(t, dataDir, dbPath, withFastEngine, withTextDrivers)
	if got, _ := reopened.catalog.GetTask(ctx, task.ID); got.Status != generation.TaskStatusFailed {
		t.Fatalf("reconciled task = %#v", got)
	}
	if testkit.RowCount(t, reopened.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 0 {
		t.Fatal("reconciled task retained frozen inputs")
	}
	if n, _ := reopened.nodes.GetNode(ctx, txt.Node.ID); n.TextBody != "重启前原正文" || n.CurrentAssetID != oldAssetID {
		t.Fatalf("reopened text = %#v", n)
	}
	if d, _ := reopened.nodes.GetNode(ctx, down.Node.ID); len(d.NodeReferences) != 1 || d.NodeReferences[0].CurrentAssetID != oldAssetID {
		t.Fatalf("reopened downstream = %#v", d.NodeReferences)
	}
	if _, err := reopened.nodes.UpdateTextNodeBody(ctx, txt.Node.ID, "重启后解锁正文"); err != nil {
		t.Fatalf("reconciled node stayed locked: %v", err)
	}
}

func TestAssembledArchiveFailureRollsBackAndResumes(t *testing.T) {
	// serial: 子测试 2 修改全局回环守卫，整个父测试不并行
	ctx := context.Background()

	t.Run("media rollback to uncertain and refresh recovery", func(t *testing.T) {
		var submits atomic.Int64
		dlEntered, dlGate := make(chan struct{}), make(chan struct{})
		var dlOnce, enterOnce sync.Once
		t.Cleanup(func() { dlOnce.Do(func() { close(dlGate) }) })
		driver := &asmDriver{
			submitFn: func(context.Context, generation.ExecutionRequest) (generation.SubmitResult, error) {
				submits.Add(1)
				return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "remote-media-1", Status: generation.RemoteStatusQueued}, nil
			},
			getFn: func(_ context.Context, rid string) (generation.RemoteTask, error) {
				return generation.RemoteTask{RemoteTaskID: rid, Status: generation.RemoteStatusCompleted, Output: &generation.RemoteOutput{ID: "out", Name: "out.png", MIMEType: "image/png"}}, nil
			},
			dlFn: func(dlCtx context.Context, _ string, _ *generation.RemoteOutput) (*generation.MediaOutput, error) {
				enterOnce.Do(func() { close(dlEntered) })
				select {
				case <-dlCtx.Done():
					return nil, dlCtx.Err()
				case <-dlGate:
				}
				return &generation.MediaOutput{Body: io.NopCloser(bytes.NewReader(testkit.PNG(6, 4))), Name: "out.png", MIMEType: "image/png"}, nil
			},
		}
		s := openAppServices(t, withFastEngine, withMediaDriver("image-01", driver))
		proj, _ := s.projects.CreateProject(ctx, "媒体归档失败")
		cn, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
		prov := createMediaProvider(t, s, "媒体归档账号")
		saveConfig(t, s, cn.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "text-to-image", "归档", nil)
		rec := testkit.NewChangeRecorder(t, s.changes)
		mustExec(t, s.store, sqlite.Statement{
			SQL: `CREATE TEMP TRIGGER reject_media_archive BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject media archive'); END`,
		})
		task, _ := s.nodes.SubmitNodeTask(ctx, cn.Node.ID)
		<-dlEntered
		waitStoredTaskStatus(t, s.store, task.ID, generation.TaskStatusDownloadingArchiving)
		dlOnce.Do(func() { close(dlGate) })
		waitTask(t, s.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
		if testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions") != 0 || len(managedFiles(t, s.media.Root())) != 0 {
			t.Fatal("failed media archive persisted version or file")
		}
		for _, ch := range rec.Snapshot() {
			if ch.Resource == platform.AssetResource {
				t.Fatalf("failed media archive published asset change: %#v", ch)
			}
		}
		mustExec(t, s.store, sqlite.Statement{SQL: "DROP TRIGGER reject_media_archive"})
		testkit.Eventually(t, 5*time.Second, "refresh clears busy", func() bool {
			_, err := s.catalog.RefreshTask(ctx, task.ID)
			return err == nil
		})
		fin := waitTask(t, s.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		if submits.Load() != 1 || fin.OutputAssetID == "" || testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM generation_versions") != 1 {
			t.Fatalf("recovered media archive = %#v submits=%d", fin, submits.Load())
		}
	})

	t.Run("text rollback preserves old body and resubmit uses COW", func(t *testing.T) {
		setLoopbackGuard(t, true)
		var attempts atomic.Int64
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if attempts.Add(1) == 1 {
				writeSSEChatStream(w, "归档失败正文")
				return
			}
			writeSSEChatStream(w, "重提成功的新正文")
		}))
		t.Cleanup(srv.Close)
		s := openAppServices(t, withFastEngine, withTextDrivers)
		proj, _ := s.projects.CreateProject(ctx, "文本归档失败")
		txt, _ := s.projects.CreateCanvasNodeWithText(ctx, proj.ID, "基线旧正文", 0, 0)
		down, _ := s.projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0)
		_ = s.nodes.AddNodeReference(ctx, txt.Node.ID, down.Node.ID)
		prov, model := createTextProvider(t, s, "文本归档账号", srv.URL)
		saveConfig(t, s, txt.Node.ID, prov.ID, model, generation.NodeKindText, "script", "文本归档", nil)
		oldAssetID := txt.Node.CurrentAssetID
		holder := must(s.assets.CreateText(ctx, proj.ID, "归档正文"))(t)
		mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: holder.ID, ProjectID: proj.ID, ProviderID: prov.ID, ModelID: model, InputMode: "script",
			Prompt: asset.ArchivedPromptTokensFromText("归档"), ParamsJSON: "{}",
			Inputs: []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "text", Name: "基线旧正文", InputAssetID: oldAssetID}},
		}))
		mustExec(t, s.store, sqlite.Statement{
			SQL: `CREATE TEMP TRIGGER reject_text_archive BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject text archive'); END`,
		})
		t1, _ := s.nodes.SubmitNodeTask(ctx, txt.Node.ID)
		waitTask(t, s.catalog, t1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusFailed })
		if n, _ := s.nodes.GetNode(ctx, txt.Node.ID); n.CurrentAssetID != oldAssetID || n.TextBody != "基线旧正文" {
			t.Fatalf("failed text archive mutated node = %#v", n)
		}
		mustExec(t, s.store, sqlite.Statement{SQL: "DROP TRIGGER reject_text_archive"})
		t2, _ := s.nodes.SubmitNodeTask(ctx, txt.Node.ID)
		fin := waitTask(t, s.catalog, t2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		if old, _ := s.assets.GetAsset(ctx, oldAssetID); old.TextBody != "基线旧正文" {
			t.Fatalf("COW polluted old text = %#v", old)
		}
		if d, _ := s.nodes.GetNode(ctx, down.Node.ID); d.NodeReferences[0].CurrentAssetID != fin.OutputAssetID {
			t.Fatalf("downstream ref did not follow = %#v", d.NodeReferences)
		}
	})
}

func TestAssembledConfigValidateAndFreezeSmoke(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started, release := make(chan string, 1), make(chan struct{})
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	driver := &asmDriver{submitFn: func(ctx context.Context, r generation.ExecutionRequest) (generation.SubmitResult, error) {
		started <- r.TaskID
		select {
		case <-release:
			return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "r", Status: generation.RemoteStatusFailed, Error: &generation.TaskError{Code: "done", Message: "done"}}, nil
		case <-ctx.Done():
			return generation.SubmitResult{}, ctx.Err()
		}
	}}
	s := openAppServices(t, withFastEngine, withMediaDriver("MiniMax-H3", driver))
	proj, _ := s.projects.CreateProject(ctx, "草稿装配冒烟")
	prov := createMediaProvider(t, s, "草稿账号")
	txtSrc, _ := s.nodes.CreateNode(ctx, proj.ID, "text")
	imgSrc, _ := s.nodes.CreateNode(ctx, proj.ID, "image")
	target, _ := s.nodes.CreateNode(ctx, proj.ID, "video")
	saveConfig(t, s, target.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "", nil)
	_ = s.nodes.AddNodeReference(ctx, txtSrc.ID, target.ID)
	_, _ = s.nodes.UpdateTextNodeBody(ctx, txtSrc.ID, " \t\n ")

	nAPI, gAPI, pAPI := nodesAPI{service: s.nodes}, generationAPI{service: s.catalog}, projectsAPI{service: s.projects}
	_ = must(pAPI.CreateCanvasNode(ctx, proj.ID, "image", 10, 10))(t)
	val, err := nAPI.ValidateNodeConfig(ctx, target.ID, node.NodeConfigPatch{})
	if err != nil || val.Valid || val.Errors[0].Code != "prompt_required" {
		t.Fatalf("blank text validate = %#v, %v", val, err)
	}
	rec := testkit.NewChangeRecorder(t, s.changes)
	if _, err := nAPI.SubmitNodeTask(ctx, target.ID); err == nil {
		t.Fatalf("blank text submit = %v", err)
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "config_validation_failed" ||
		len(appErr.Issues) == 0 || appErr.Issues[0].Code != "prompt_required" {
		t.Fatalf("blank text submit = %v", err)
	}
	if tasks, _ := gAPI.ListProjectTasks(ctx, proj.ID); len(tasks) != 0 || len(rec.Snapshot()) != 0 {
		t.Fatal("rejected submit created task or notification")
	}

	_ = s.nodes.RemoveNodeReference(ctx, txtSrc.ID, target.ID)
	a1 := mustImportPNG(t, s, proj.ID, "a1.png", 5, 3, 40)
	a2 := mustImportPNG(t, s, proj.ID, "a2.png", 7, 2, 200)
	if _, err := nAPI.SetNodeContent(ctx, imgSrc.ID, a1.ID); err != nil {
		t.Fatal(err)
	}
	saveConfig(t, s, target.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "first-frame", "沿用最新首帧", nil)
	_ = nAPI.AddNodeReference(ctx, imgSrc.ID, target.ID)
	if _, err := nAPI.SetNodeContent(ctx, imgSrc.ID, a2.ID); err != nil {
		t.Fatal(err)
	}
	sub, err := nAPI.SubmitNodeTask(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitDriverStart(t, started, sub.ID)
	if cur := must(gAPI.GetTask(ctx, sub.ID))(t); cur.Status == generation.TaskStatusFailed {
		t.Fatalf("task ended early: %#v", cur)
	}
	rows, _ := s.store.Query(ctx, "SELECT input_asset_id,COALESCE(input_blob_id,'') FROM generation_task_inputs WHERE task_id=?", sub.ID)
	if len(rows.Values) != 1 || rows.Values[0][0] != a2.ID || rows.Values[0][1] != a2.BlobID {
		t.Fatalf("frozen input = %#v, want %s", rows.Values, a2.ID)
	}
	releaseOnce.Do(func() { close(release) })
	waitTask(t, s.catalog, sub.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusFailed })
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
		RegisterDrivers: func(*generation.Service) error { return wantErr },
	}); !errors.Is(err, wantErr) {
		t.Fatalf("RegisterDrivers error = %v, want %v", err, wantErr)
	}
}
