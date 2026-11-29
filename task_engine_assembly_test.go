package main

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestQuitConfirmationTextStatesActiveCountAndConsequence(test *testing.T) {
	title, message := quitConfirmationText(3)
	if title != "确认退出 Kurobako" {
		test.Fatalf("title = %q", title)
	}
	want := "当前仍有 3 个进行中的任务，退出后将中断本地未发出的排队任务，已发往远端的任务会在下次启动时继续接回"
	if message != want {
		test.Fatalf("message = %q, want %q", message, want)
	}
}

type quitBlockingDriver struct {
	started   chan string
	release   chan struct{}
	submitCnt atomic.Int64
}

func (driver *quitBlockingDriver) Submit(ctx context.Context, _ generation.Connection, request generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.submitCnt.Add(1)
	select {
	case driver.started <- request.TaskID:
	default:
	}
	select {
	case <-driver.release:
	case <-ctx.Done():
		return generation.SubmitResult{}, ctx.Err()
	}
	return generation.SubmitResult{
		Mode:         generation.SubmitModeAsyncMedia,
		RemoteTaskID: "remote-" + request.TaskID,
		Status:       generation.RemoteStatusQueued,
	}, nil
}

func (driver *quitBlockingDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, nil
}

func (driver *quitBlockingDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, nil
}

func (driver *quitBlockingDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *quitBlockingDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func TestQuitCancelDoesNotPauseScheduler(test *testing.T) {
	if runAssemblyChild(test, "TestQuitCancelDoesNotPauseScheduler") {
		return
	}
	dataDir := test.TempDir()
	driver := &quitBlockingDriver{started: make(chan string, 4), release: make(chan struct{})}
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir, DBPath: filepath.Join(dataDir, "kurobako.db"),
		Engine: generation.TaskEngineOptions{MaxProviderTasks: 4, MaxGlobalTasks: 4, PollInterval: 20 * time.Millisecond},
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", driver)
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	app := &desktop{}
	app.configure(services)
	test.Cleanup(func() { _ = app.shutdown(context.Background()) })
	projectRecord, err := services.projects.CreateProject(context.Background(), "退出取消")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "退出取消账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	firstNode := createAssemblyImageNode(test, services, projectRecord.ID)
	firstTask := submitAssemblyImageTask(test, services, firstNode, provider.ID, "取消确认期间的任务")
	waitAssemblyDriverStart(test, driver.started, firstTask.ID)

	confirmedCount := -1
	app.confirmQuit = func(activeCount int) (bool, error) {
		confirmedCount = activeCount
		return false, nil
	}
	quitting, err := app.attemptQuit(context.Background(), false)
	if quitting || err != nil {
		test.Fatalf("canceled quit = %v, %v", quitting, err)
	}
	if confirmedCount != 1 {
		test.Fatalf("confirmation active count = %d, want 1", confirmedCount)
	}
	if app.quitPending || app.allowQuit {
		test.Fatalf("quit state after cancel = pending %v, allowed %v", app.quitPending, app.allowQuit)
	}

	secondNode := createAssemblyImageNode(test, services, projectRecord.ID)
	secondTask := submitAssemblyImageTask(test, services, secondNode, provider.ID, "取消确认后仍需派发")
	waitAssemblyDriverStart(test, driver.started, secondTask.ID)
}

func TestQuitConfirmationDelayDoesNotConsumeFinalizeBudget(test *testing.T) {
	if runAssemblyChild(test, "TestQuitConfirmationDelayDoesNotConsumeFinalizeBudget") {
		return
	}
	dataDir := test.TempDir()
	release := make(chan struct{})
	driver := &quitSaveFailureDriver{
		started: make(chan string, 4),
		release: release,
	}
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir, DBPath: filepath.Join(dataDir, "kurobako.db"),
		Engine: generation.TaskEngineOptions{
			MaxProviderTasks: 4, MaxGlobalTasks: 4, PollInterval: 20 * time.Millisecond,
		},
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", driver)
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	app := &desktop{quitFinalizeTimeout: 2 * time.Second}
	app.configure(services)
	closed := false
	test.Cleanup(func() {
		if !closed {
			_ = app.shutdown(context.Background())
		}
	})
	projectRecord, err := services.projects.CreateProject(context.Background(), "确认耗时")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "确认耗时账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	nodeID := createAssemblyImageNode(test, services, projectRecord.ID)
	task := submitAssemblyImageTask(test, services, nodeID, provider.ID, "确认耗时任务")
	waitAssemblyDriverStart(test, driver.started, task.ID)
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
		test.Fatal("quit did not finish after confirmation exceeded the finalize budget")
	}
	closed = true
}

func TestQuitDoesNotConfirmForOnlyUncertainTasks(test *testing.T) {
	if runAssemblyChild(test, "TestQuitDoesNotConfirmForOnlyUncertainTasks") {
		return
	}
	dataDir := test.TempDir()
	driver := &assemblyUncertainDriver{}
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir, DBPath: filepath.Join(dataDir, "kurobako.db"),
		Engine: generation.TaskEngineOptions{PollInterval: 20 * time.Millisecond},
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", driver)
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	app := &desktop{}
	app.configure(services)
	closed := false
	test.Cleanup(func() {
		if !closed {
			_ = services.catalog.Close()
			_ = services.media.Close()
			_ = services.store.Close()
		}
	})
	projectRecord, err := services.projects.CreateProject(context.Background(), "待确认退出")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "待确认账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	canvasNode := createAssemblyImageNode(test, services, projectRecord.ID)
	task := submitAssemblyImageTask(test, services, canvasNode, provider.ID, "待确认任务")
	finished := waitAssemblyTask(test, generationAPI{service: services.catalog}, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if finished.RemoteTaskID != "" {
		test.Fatalf("uncertain task has remote id %q", finished.RemoteTaskID)
	}
	count, err := services.catalog.ActiveLocalTaskCount(context.Background())
	if err != nil {
		test.Fatal(err)
	}
	if count != 0 {
		test.Fatalf("active local task count = %d, want 0", count)
	}
	confirmCalls := 0
	app.confirmQuit = func(int) (bool, error) {
		confirmCalls++
		return false, nil
	}
	quitting, err := app.attemptQuit(context.Background(), false)
	if err != nil || !quitting {
		test.Fatalf("quit with only uncertain tasks = %v, %v", quitting, err)
	}
	closed = true
	if confirmCalls != 0 {
		test.Fatalf("confirmation called %d times for uncertain-only tasks", confirmCalls)
	}
	if app.quitPending || !app.allowQuit {
		test.Fatalf("quit state after success = pending %v, allowed %v", app.quitPending, app.allowQuit)
	}
}

type quitSaveFailureDriver struct {
	started chan string
	release chan struct{}
}

func (driver *quitSaveFailureDriver) Submit(ctx context.Context, _ generation.Connection, request generation.ExecutionRequest) (generation.SubmitResult, error) {
	select {
	case driver.started <- request.TaskID:
	default:
	}
	select {
	case <-driver.release:
	case <-ctx.Done():
		return generation.SubmitResult{}, ctx.Err()
	}
	return generation.SubmitResult{
		Mode:         generation.SubmitModeAsyncMedia,
		RemoteTaskID: "remote-" + request.TaskID,
		Status:       generation.RemoteStatusQueued,
	}, nil
}

func (driver *quitSaveFailureDriver) GetTask(_ context.Context, _ generation.Connection, remoteID string) (generation.RemoteTask, error) {
	return generation.RemoteTask{RemoteTaskID: remoteID, Status: generation.RemoteStatusRunning}, nil
}

func (driver *quitSaveFailureDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, errors.New("unexpected download")
}

func (driver *quitSaveFailureDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, errors.New("unexpected cancel")
}

func (driver *quitSaveFailureDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return errors.New("unexpected text stream")
}

type restartRecoveryDriver struct {
	png         []byte
	mu          sync.Mutex
	getIDs      []string
	getCall     int
	submitCalls int
}

func (driver *restartRecoveryDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.mu.Lock()
	driver.submitCalls++
	driver.mu.Unlock()
	return generation.SubmitResult{}, errors.New("unexpected submit after restart")
}

func (driver *restartRecoveryDriver) GetTask(_ context.Context, _ generation.Connection, remoteID string) (generation.RemoteTask, error) {
	driver.mu.Lock()
	driver.getIDs = append(driver.getIDs, remoteID)
	driver.getCall++
	driver.mu.Unlock()
	return generation.RemoteTask{
		RemoteTaskID: remoteID,
		Status:       generation.RemoteStatusCompleted,
		Output: &generation.RemoteOutput{
			ID: "out-" + remoteID, Name: "recovered.png", MIMEType: "image/png",
		},
	}, nil
}

func (driver *restartRecoveryDriver) Download(_ context.Context, _ generation.Connection, _ string, output *generation.RemoteOutput) (*generation.MediaOutput, error) {
	name := "recovered.png"
	if output != nil && output.Name != "" {
		name = output.Name
	}
	return &generation.MediaOutput{
		Body: io.NopCloser(bytes.NewReader(driver.png)), Name: name, MIMEType: "image/png",
	}, nil
}

func (driver *restartRecoveryDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, errors.New("unexpected cancel after restart")
}

func (driver *restartRecoveryDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return errors.New("unexpected text stream after restart")
}

func TestQuitSaveFailureResumesSchedulerAndRestartRecoversRemoteTask(test *testing.T) {
	if runAssemblyChild(test, "TestQuitSaveFailureResumesSchedulerAndRestartRecoversRemoteTask") {
		return
	}
	dataDir := test.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	release := make(chan struct{})
	driver := &quitSaveFailureDriver{started: make(chan string, 8), release: release}
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir, DBPath: dbPath,
		Engine: generation.TaskEngineOptions{
			MaxProviderTasks: 4, MaxGlobalTasks: 4, PollInterval: 20 * time.Millisecond,
		},
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", driver)
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	app := &desktop{}
	app.configure(services)
	closed := false
	test.Cleanup(func() {
		if !closed {
			_ = services.catalog.Close()
			_ = services.media.Close()
			_ = services.store.Close()
		}
	})
	projectRecord, err := services.projects.CreateProject(context.Background(), "保存失败恢复")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "保存失败账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	firstNode := createAssemblyImageNode(test, services, projectRecord.ID)
	firstTask := submitAssemblyImageTask(test, services, firstNode, provider.ID, "退出恢复任务")
	waitAssemblyDriverStart(test, driver.started, firstTask.ID)

	confirmCalls := 0
	app.confirmQuit = func(activeCount int) (bool, error) {
		confirmCalls++
		return true, nil
	}
	saveErr := errors.New("flush pending failed")
	var saveState struct {
		paused   bool
		remoteID string
		status   generation.TaskStatus
	}
	app.coordinator = platform.NewQuitCoordinator(
		services.store,
		services.changes,
		func(ctx context.Context) error {
			_, refreshErr := services.catalog.RefreshTask(ctx, firstTask.ID)
			saveState.paused = errors.Is(refreshErr, generation.ErrTaskEnginePaused)
			summary, summaryErr := services.catalog.GetTask(context.Background(), firstTask.ID)
			if summaryErr == nil {
				saveState.remoteID = summary.RemoteTaskID
				saveState.status = summary.Status
			}
			return saveErr
		},
		services.catalog,
		services.media,
	)
	quitCtx, cancelQuit := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelQuit()
	type quitResult struct {
		quitting bool
		err      error
	}
	resultCh := make(chan quitResult, 1)
	go func() {
		quitting, quitErr := app.attemptQuit(quitCtx, false)
		resultCh <- quitResult{quitting: quitting, err: quitErr}
	}()
	waitGenerationPaused(test, services, firstTask.ID)
	close(release)
	result := <-resultCh
	if result.quitting || !errors.Is(result.err, platform.ErrQuitSaveFailed) {
		test.Fatalf("quit after save failure = %v, %v", result.quitting, result.err)
	}
	if !saveState.paused {
		test.Fatal("save ran before the task engine paused")
	}
	if saveState.remoteID != "remote-"+firstTask.ID || saveState.status != generation.TaskStatusQueued {
		test.Fatalf("persisted task before save = %q %s", saveState.remoteID, saveState.status)
	}
	if confirmCalls != 1 {
		test.Fatalf("confirmation calls = %d, want 1", confirmCalls)
	}
	if app.quitPending || app.allowQuit {
		test.Fatalf("quit state after save failure = pending %v, allowed %v", app.quitPending, app.allowQuit)
	}
	if _, err := services.projects.CreateProject(context.Background(), "恢复后写入"); err != nil {
		test.Fatalf("database is not writable after save failure: %v", err)
	}
	secondNode := createAssemblyImageNode(test, services, projectRecord.ID)
	secondTask := submitAssemblyImageTask(test, services, secondNode, provider.ID, "恢复后继续派发")
	waitAssemblyDriverStart(test, driver.started, secondTask.ID)

	app.coordinator = platform.NewQuitCoordinator(
		services.store, services.changes, nil, services.catalog, services.media,
	)
	quitting, err := app.attemptQuit(quitCtx, false)
	if err != nil || !quitting {
		test.Fatalf("second quit = %v, %v", quitting, err)
	}
	closed = true
	if err := services.store.WithWrite(context.Background(), func(context.Context) error { return nil }); !errors.Is(err, platform.ErrWritesStopped) {
		test.Fatalf("writes after successful quit = %v, want ErrWritesStopped", err)
	}

	recoveryDriver := &restartRecoveryDriver{png: assemblyPNG(test)}
	restarted, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir, DBPath: dbPath,
		Engine: generation.TaskEngineOptions{
			MaxProviderTasks: 4, MaxGlobalTasks: 4, PollInterval: 20 * time.Millisecond,
		},
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", recoveryDriver)
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	defer func() {
		_ = restarted.catalog.Close()
		_ = restarted.media.Close()
		_ = restarted.store.Close()
	}()
	api := generationAPI{service: restarted.catalog}
	recoveredFirst := waitAssemblyTask(test, api, firstTask.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	recoveredSecond := waitAssemblyTask(test, api, secondTask.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if recoveredFirst.RemoteTaskID != "remote-"+firstTask.ID || recoveredFirst.OutputAssetID == "" {
		test.Fatalf("recovered first task = %#v", recoveredFirst)
	}
	if recoveredSecond.RemoteTaskID != "remote-"+secondTask.ID || recoveredSecond.OutputAssetID == "" {
		test.Fatalf("recovered second task = %#v", recoveredSecond)
	}
	nodeRecord, err := restarted.nodes.GetNode(context.Background(), firstNode)
	if err != nil {
		test.Fatal(err)
	}
	if nodeRecord.CurrentAssetID != recoveredFirst.OutputAssetID {
		test.Fatalf("node content after recovery = %q, want %q", nodeRecord.CurrentAssetID, recoveredFirst.OutputAssetID)
	}
	recoveryDriver.mu.Lock()
	seenIDs := append([]string(nil), recoveryDriver.getIDs...)
	recoveryDriver.mu.Unlock()
	if !slices.Contains(seenIDs, "remote-"+firstTask.ID) || !slices.Contains(seenIDs, "remote-"+secondTask.ID) {
		test.Fatalf("recovered remote ids = %v", seenIDs)
	}
	model, err := restarted.catalog.ResolveProviderModel(context.Background(), provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	currentDraft, err := restarted.nodes.GetNodeDraft(context.Background(), firstNode)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := restarted.nodes.SaveNodeDraft(context.Background(), firstNode, node.NodeDraft{
		ExpectedRevision: currentDraft.Revision,
		ProviderID:       provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "恢复后已解锁", Params: generation.DefaultParams(model, "text-to-image"),
	}); err != nil {
		test.Fatalf("node remained locked after recovery: %v", err)
	}
}

func TestAssembledStartupFailureKeepsTextPhaseAndRollsBackGeneralPhase(test *testing.T) {
	ctx := context.Background()
	dataDir := test.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	engine := generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}
	driver := &restartRecoveryDriver{png: assemblyPNG(test)}
	registerDriver := func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	}

	initial, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir, DBPath: dbPath, Engine: engine, RegisterDrivers: registerDriver,
	})
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = closeAssembledServices(initial) })
	projectRecord, err := initial.projects.CreateProject(ctx, "两阶段启动恢复")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := initial.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "两阶段恢复账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	phase1Node, err := initial.nodes.CreateNode(ctx, projectRecord.ID, "text")
	if err != nil {
		test.Fatal(err)
	}
	phase2LocalNode, err := initial.nodes.CreateNode(ctx, projectRecord.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	phase2RemoteNode, err := initial.nodes.CreateNode(ctx, projectRecord.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	if err := closeAssembledServices(initial); err != nil {
		test.Fatal(err)
	}
	initial = nil

	const (
		phase1TaskID       = "phase1-text"
		phase2LocalTaskID  = "phase2-local"
		phase2RemoteTaskID = "phase2-remote"
		phase1BodyID       = "phase1-body"
		phase1InputID      = "phase1-input"
		phase2BlobID       = "phase2-input-blob"
		phase2InputID      = "phase2-input"
		phase2OutputID     = "phase2-output"
		phase1Body         = "第一阶段原正文"
	)
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at)
			VALUES(?,?,'text',?,?,1)`,
			Args: []any{phase1BodyID, projectRecord.ID, phase1Body, phase1BodyID}},
		{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at)
			VALUES(?,?,'text',?,?,1)`,
			Args: []any{phase1InputID, projectRecord.ID, "第一阶段冻结输入", phase1InputID}},
		{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at)
			VALUES(?,'image','image/png','phase2-input.png',1,1)`, Args: []any{phase2BlobID}},
		{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,name,created_at)
			VALUES(?,?,'image',?,?,1)`,
			Args: []any{phase2InputID, projectRecord.ID, phase2BlobID, phase2InputID}},
		{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,name,created_at)
			VALUES(?,?,'image',?,?,1)`,
			Args: []any{phase2OutputID, projectRecord.ID, phase2BlobID, phase2OutputID}},
		{SQL: "UPDATE nodes SET current_asset_id=? WHERE id=?",
			Args: []any{phase1BodyID, phase1Node.ID}},
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			progress,error_message,output_asset_id,created_at,updated_at,finished_at
		) VALUES(?,?,?,'text','running','text-provider','text-model','script',0.4,'',?,100,100,0)`,
			Args: []any{phase1TaskID, projectRecord.ID, phase1Node.ID, phase1BodyID}},
		{SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES(?,0,'reference','text','冻结输入',?,NULL)`,
			Args: []any{phase1TaskID, phase1InputID}},
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			progress,error_message,output_asset_id,created_at,updated_at,finished_at
		) VALUES(?,?,?,'image','local_queued',?,'image-01','reference',0.3,'',?,200,200,0)`,
			Args: []any{phase2LocalTaskID, projectRecord.ID, phase2LocalNode.ID, provider.ID, phase2OutputID}},
		{SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES(?,0,'reference','image','冻结输入',?,?)`,
			Args: []any{phase2LocalTaskID, phase2InputID, phase2BlobID}},
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			remote_task_id,progress,error_message,output_asset_id,created_at,updated_at,finished_at
		) VALUES(?,?,?,'image','submitting',?,'image-01','reference','remote-phase2',0.7,'',?,210,210,0)`,
			Args: []any{phase2RemoteTaskID, projectRecord.ID, phase2RemoteNode.ID, provider.ID, phase2OutputID}},
		{SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES(?,0,'reference','image','冻结输入',?,?)`,
			Args: []any{phase2RemoteTaskID, phase2InputID, phase2BlobID}},
		{SQL: `CREATE TRIGGER reject_phase2_general_recovery
			BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.id='phase2-remote'
			BEGIN SELECT RAISE(ABORT,'reject phase two recovery'); END`},
	}); err != nil {
		test.Fatal(err)
	}
	if err := store.Close(); err != nil {
		test.Fatal(err)
	}

	failed, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir, DBPath: dbPath, Engine: engine, RegisterDrivers: registerDriver,
	})
	if err == nil {
		_ = closeAssembledServices(failed)
		test.Fatal("startup succeeded despite the phase two rollback trigger")
	}

	checkStore, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		test.Fatal(err)
	}
	readTask := func(store *platform.Store, taskID string) generation.TaskSummary {
		task, err := generation.New(store, nil, dataDir).GetTask(ctx, taskID)
		if err != nil {
			test.Fatal(err)
		}
		return task
	}
	frozenInputs := func(store *platform.Store, taskID string) int64 {
		rows, err := store.Query(ctx,
			"SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", taskID)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
			test.Fatalf("%s frozen input count = %#v", taskID, rows.Values)
		}
		count, ok := rows.Values[0][0].(int64)
		if !ok {
			test.Fatalf("%s frozen input count has type %T", taskID, rows.Values[0][0])
		}
		return count
	}

	phase1 := readTask(checkStore, phase1TaskID)
	if phase1.Status != generation.TaskStatusFailed ||
		phase1.ErrorMessage != "文本生成因应用重启中断，已保留原正文" ||
		phase1.OutputAssetID != phase1BodyID || phase1.FinishedAt == 0 ||
		phase1.UpdatedAt != phase1.FinishedAt {
		test.Fatalf("phase one task after failed startup = %#v", phase1)
	}
	if frozenInputs(checkStore, phase1TaskID) != 0 {
		test.Fatal("phase one task retained frozen inputs")
	}
	rows, err := checkStore.Query(ctx,
		"SELECT COALESCE(current_asset_id,'') FROM nodes WHERE id=?", phase1Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("phase one node = %#v", rows.Values)
	}
	phase1AssetID, ok := rows.Values[0][0].(string)
	if !ok || phase1AssetID == "" {
		test.Fatalf("phase one asset id = %#v", rows.Values)
	}
	rows, err = checkStore.Query(ctx,
		"SELECT text_body FROM project_assets WHERE id=?", phase1AssetID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0] != phase1Body {
		test.Fatalf("phase one original body = %#v", rows.Values)
	}

	local := readTask(checkStore, phase2LocalTaskID)
	if local.Status != generation.TaskStatusLocalQueued || local.RemoteTaskID != "" ||
		local.ErrorMessage != "" || local.OutputAssetID != phase2OutputID ||
		local.Progress != 0.3 || local.CreatedAt != 200 || local.UpdatedAt != 200 ||
		local.FinishedAt != 0 {
		test.Fatalf("phase two local task was not rolled back: %#v", local)
	}
	remote := readTask(checkStore, phase2RemoteTaskID)
	if remote.Status != generation.TaskStatusSubmitting || remote.RemoteTaskID != "remote-phase2" ||
		remote.OutputAssetID != phase2OutputID || remote.Progress != 0.7 ||
		remote.CreatedAt != 210 || remote.UpdatedAt != 210 || remote.FinishedAt != 0 {
		test.Fatalf("phase two remote task was not rolled back: %#v", remote)
	}
	if frozenInputs(checkStore, phase2LocalTaskID) != 1 ||
		frozenInputs(checkStore, phase2RemoteTaskID) != 1 {
		test.Fatal("phase two frozen inputs were not rolled back")
	}
	driver.mu.Lock()
	startupGetIDs := append([]string(nil), driver.getIDs...)
	startupSubmits := driver.submitCalls
	driver.mu.Unlock()
	if len(startupGetIDs) != 0 || startupSubmits != 0 {
		test.Fatalf("failed startup queried remote tasks = %v, submitted %d",
			startupGetIDs, startupSubmits)
	}
	if _, err := checkStore.Transaction(ctx, []sqlite.Statement{{
		SQL: "DROP TRIGGER reject_phase2_general_recovery",
	}}); err != nil {
		test.Fatal(err)
	}
	if err := checkStore.Close(); err != nil {
		test.Fatal(err)
	}

	restarted, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir, DBPath: dbPath, Engine: engine, RegisterDrivers: registerDriver,
	})
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = closeAssembledServices(restarted) })
	recovered := waitAssemblyTask(test, generationAPI{service: restarted.catalog},
		phase2RemoteTaskID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded
		})
	if recovered.RemoteTaskID != "remote-phase2" || recovered.OutputAssetID == "" {
		test.Fatalf("recovered remote task = %#v", recovered)
	}
	local = readTask(restarted.store, phase2LocalTaskID)
	if local.Status != generation.TaskStatusFailed ||
		local.ErrorMessage != "应用退出或重启，本地排队任务已中断" ||
		local.OutputAssetID != phase2OutputID || local.Progress != 0.3 {
		test.Fatalf("phase two local task after recovery = %#v", local)
	}
	if frozenInputs(restarted.store, phase2LocalTaskID) != 0 ||
		frozenInputs(restarted.store, phase2RemoteTaskID) != 0 {
		test.Fatal("recovered phase two tasks retained frozen inputs")
	}
	nodeRecord, err := restarted.nodes.GetNode(ctx, phase2RemoteNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	if nodeRecord.CurrentAssetID != recovered.OutputAssetID {
		test.Fatalf("recovered node content = %q, want %q",
			nodeRecord.CurrentAssetID, recovered.OutputAssetID)
	}
	driver.mu.Lock()
	recoveryGetIDs := append([]string(nil), driver.getIDs...)
	recoverySubmits := driver.submitCalls
	driver.mu.Unlock()
	if !slices.Contains(recoveryGetIDs, "remote-phase2") {
		test.Fatalf("recovery queried remote ids = %v", recoveryGetIDs)
	}
	if recoverySubmits != 0 {
		test.Fatalf("startup recovery submitted remote work %d times", recoverySubmits)
	}
}

func waitGenerationPaused(test *testing.T, services *appServices, taskID string) {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		_, err := services.catalog.RefreshTask(context.Background(), taskID)
		if errors.Is(err, generation.ErrTaskEnginePaused) {
			return
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for task engine pause, last error = %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

type assemblyUncertainDriver struct{}

func (driver *assemblyUncertainDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	return generation.SubmitResult{}, &generation.TaskError{
		Code: "timeout", Message: "远端提交结果未确认", Retryable: true,
	}
}

func (driver *assemblyUncertainDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, errors.New("unexpected status query")
}

func (driver *assemblyUncertainDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, errors.New("unexpected download")
}

func (driver *assemblyUncertainDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, errors.New("unexpected cancel")
}

func (driver *assemblyUncertainDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return errors.New("unexpected text stream")
}

func createAssemblyImageNode(test *testing.T, services *appServices, projectID string) string {
	test.Helper()
	canvasNode, err := services.projects.CreateCanvasNode(context.Background(), projectID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	return canvasNode.Node.ID
}

func submitAssemblyImageTask(test *testing.T, services *appServices, nodeID, providerID, prompt string) generation.TaskSummary {
	test.Helper()
	model, err := services.catalog.ResolveProviderModel(context.Background(), providerID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(context.Background(), nodeID, node.NodeDraft{
		ProviderID: providerID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: prompt, Params: generation.DefaultParams(model, "text-to-image"),
	}); err != nil {
		test.Fatal(err)
	}
	task, err := services.nodes.SubmitNodeTask(context.Background(), nodeID)
	if err != nil {
		test.Fatal(err)
	}
	return task
}

func waitAssemblyDriverStart(test *testing.T, started <-chan string, taskID string) {
	test.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case id := <-started:
			if id == taskID {
				return
			}
		case <-deadline:
			test.Fatalf("timed out waiting for driver to start task %s", taskID)
		}
	}
}

type assemblyImageDriver struct {
	output []byte
}

const assemblyChildEnv = "KUROBAKO_ASSEMBLY_CHILD"

func runAssemblyChild(test *testing.T, name string) bool {
	test.Helper()
	if os.Getenv(assemblyChildEnv) == "1" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, os.Args[0], "-test.run=^"+name+"$")
	command.Env = append(os.Environ(), assemblyChildEnv+"=1")
	output, err := command.CombinedOutput()
	if ctx.Err() != nil {
		test.Fatalf("%s child hung: %v\n%s", name, ctx.Err(), output)
	}
	if err != nil {
		test.Fatalf("%s child: %v\n%s", name, err, output)
	}
	return true
}

func (driver *assemblyImageDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	return generation.SubmitResult{
		Mode: generation.SubmitModeSyncMedia,
		Output: &generation.MediaOutput{
			Body:     io.NopCloser(bytes.NewReader(driver.output)),
			Name:     "assembly.png",
			MIMEType: "image/png",
		},
	}, nil
}

func (driver *assemblyImageDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, nil
}

func (driver *assemblyImageDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, nil
}

func (driver *assemblyImageDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *assemblyImageDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func TestAssembledDesktopServicesSubmitAndReadTask(test *testing.T) {
	if runAssemblyChild(test, "TestAssembledDesktopServicesSubmitAndReadTask") {
		return
	}
	dataDir := test.TempDir()
	mediaRoot := filepath.Join(dataDir, "media")
	if err := os.MkdirAll(mediaRoot, 0o700); err != nil {
		test.Fatal(err)
	}
	orphan := filepath.Join(mediaRoot, "orphan.tmp")
	if err := os.WriteFile(orphan, []byte("orphan"), 0o600); err != nil {
		test.Fatal(err)
	}
	dbPath := filepath.Join(dataDir, "kurobako.db")
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir, DBPath: dbPath, MediaRoot: mediaRoot,
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", &assemblyImageDriver{output: assemblyPNG(test)})
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	app := &desktop{}
	app.configure(services)
	test.Cleanup(func() { _ = app.shutdown(context.Background()) })
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		test.Fatalf("startup cleanup left orphan: %v", err)
	}
	events := []platform.Change{}
	var eventsMu sync.Mutex
	unsubscribe := services.changes.Subscribe(func(change platform.Change) {
		eventsMu.Lock()
		events = append(events, change)
		eventsMu.Unlock()
	})
	defer unsubscribe()

	projectRecord, err := services.projects.CreateProject(context.Background(), "装配项目")
	if err != nil {
		test.Fatal(err)
	}
	canvasNode, err := services.projects.CreateCanvasNode(context.Background(), projectRecord.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "装配账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := services.catalog.ResolveProviderModel(context.Background(), provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(context.Background(), canvasNode.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "装配测试", Params: generation.DefaultParams(model, "text-to-image"),
	}); err != nil {
		test.Fatal(err)
	}
	task, err := services.nodes.SubmitNodeTask(context.Background(), canvasNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	api := generationAPI{service: services.catalog}
	finished := waitAssemblyTask(test, api, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" {
		test.Fatalf("assembled task = %#v", finished)
	}
	output, err := services.assets.GetAsset(context.Background(), finished.OutputAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if output.Kind != "image" || output.BlobID == "" {
		test.Fatalf("assembled output = %#v", output)
	}
	if _, err := os.Stat(filepath.Join(mediaRoot, filepath.FromSlash(output.RelativePath))); err != nil {
		test.Fatalf("assembled output file: %v", err)
	}
	rows, err := services.store.Query(context.Background(), "PRAGMA foreign_key_check")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 0 {
		test.Fatalf("foreign key violations = %#v", rows.Values)
	}
	eventsMu.Lock()
	defer eventsMu.Unlock()
	foundTaskCreated := false
	for _, event := range events {
		if event.Resource == platform.TaskResource && event.ID == task.ID &&
			(event.Kind == "created" || event.Kind == "updated") {
			foundTaskCreated = true
		}
	}
	if !foundTaskCreated {
		test.Fatalf("task resource notifications = %#v", events)
	}
}

func TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState(test *testing.T) {
	if runAssemblyChild(test, "TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState") {
		return
	}
	dataDir := test.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	emergency := make(chan struct{})
	var emergencyOnce sync.Once
	releaseEmergency := func() { emergencyOnce.Do(func() { close(emergency) }) }
	driver := &shutdownBlockedDriver{
		entered: make(chan struct{}, 1), canceled: make(chan struct{}),
	}
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		select {
		case driver.entered <- struct{}{}:
		default:
		}
		select {
		case <-request.Context().Done():
			driver.once.Do(func() { close(driver.canceled) })
		case <-emergency:
			driver.once.Do(func() { close(driver.canceled) })
		}
	}))
	driver.server = server
	driver.client = platform.NewLoopbackHTTPClient(30 * time.Second)
	test.Cleanup(func() {
		releaseEmergency()
		server.Close()
	})
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir, DBPath: dbPath,
		Engine: generation.TaskEngineOptions{RequestTimeout: 30 * time.Second},
		RegisterDrivers: func(catalog *generation.Service) error {
			if err := catalog.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
				return err
			}
			return nil
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	app := &desktop{}
	app.configure(services)
	test.Cleanup(func() { _ = app.shutdown(context.Background()) })
	projectRecord, err := services.projects.CreateProject(context.Background(), "关闭项目")
	if err != nil {
		test.Fatal(err)
	}
	canvasNode, err := services.projects.CreateCanvasNode(context.Background(), projectRecord.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "关闭账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := services.catalog.ResolveProviderModel(context.Background(), provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	inputPath := filepath.Join(dataDir, "shutdown-input.png")
	if err := os.WriteFile(inputPath, assemblyPNG(test), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := services.assets.ImportImageFile(context.Background(), projectRecord.ID, inputPath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(context.Background(), canvasNode.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: "关闭等待", Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
	}); err != nil {
		test.Fatal(err)
	}
	task, err := services.nodes.SubmitNodeTask(context.Background(), canvasNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	select {
	case <-driver.entered:
	case <-time.After(3 * time.Second):
		test.Fatal("timed out waiting for blocked worker")
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := app.shutdown(shutdownCtx); err != nil {
		test.Fatal(err)
	}
	select {
	case <-driver.canceled:
	case <-time.After(time.Second):
		test.Fatal("worker did not observe the shutdown context")
	}
	reopened, err := platform.OpenStore(context.Background(), dbPath)
	if err != nil {
		test.Fatal(err)
	}
	defer reopened.Close()
	rows, err := reopened.Query(context.Background(), "SELECT status,remote_task_id FROM generation_tasks WHERE id=?", task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(string) != "submitting" || rows.Values[0][1].(string) != "" {
		test.Fatalf("persisted intermediate task = %#v", rows.Values)
	}
	rows, err = reopened.Query(context.Background(),
		"SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		test.Fatalf("persisted frozen inputs = %#v", rows.Values)
	}
	rows, err = reopened.Query(context.Background(),
		"SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("shutdown created a version: %#v", rows.Values)
	}
	if _, err := os.Stat(filepath.Join(services.media.Root(), filepath.FromSlash(input.RelativePath))); err != nil {
		test.Fatalf("registered input file is unreadable after shutdown: %v", err)
	}
	rows, err = reopened.Query(context.Background(), "PRAGMA foreign_key_check")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 0 {
		test.Fatalf("foreign key violations = %#v", rows.Values)
	}
}

type shutdownBlockedDriver struct {
	entered  chan struct{}
	canceled chan struct{}
	once     sync.Once
	submits  atomic.Int64
	server   *httptest.Server
	client   *http.Client
}

func (driver *shutdownBlockedDriver) Submit(ctx context.Context, _ generation.Connection, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.submits.Add(1)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, driver.server.URL+"/submit", nil)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	response, err := driver.client.Do(request)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	defer response.Body.Close()
	return generation.SubmitResult{}, nil
}

func (driver *shutdownBlockedDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, nil
}

func (driver *shutdownBlockedDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, nil
}

func (driver *shutdownBlockedDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *shutdownBlockedDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func waitAssemblyTask(test *testing.T, api generationAPI, taskID string, predicate func(generation.TaskSummary) bool) generation.TaskSummary {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		task, err := api.GetTask(context.Background(), taskID)
		if err != nil {
			test.Fatal(err)
		}
		if predicate(task) {
			return task
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for assembled task: %#v", task)
		}
		<-ticker.C
	}
}

func assemblyPNG(test *testing.T) []byte {
	test.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, 6, 4))); err != nil {
		test.Fatal(err)
	}
	return buffer.Bytes()
}
