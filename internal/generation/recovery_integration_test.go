package generation_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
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
)

type recoveryTestDriver struct {
	mu sync.Mutex

	submitRemote string
	getStatus    generation.RemoteStatus
	getOutput    *generation.RemoteOutput
	getErr       error
	downloadBody []byte

	getCalls      atomic.Int64
	downloadCalls atomic.Int64
	downloadedID  string
	downloadedOut *generation.RemoteOutput
}

func (driver *recoveryTestDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	return generation.SubmitResult{
		Mode:         generation.SubmitModeAsyncMedia,
		RemoteTaskID: driver.submitRemote,
		Status:       generation.RemoteStatusQueued,
	}, nil
}

func (driver *recoveryTestDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	driver.getCalls.Add(1)
	driver.mu.Lock()
	defer driver.mu.Unlock()
	if driver.getErr != nil {
		return generation.RemoteTask{}, driver.getErr
	}
	return generation.RemoteTask{
		RemoteTaskID: driver.submitRemote,
		Status:       driver.getStatus,
		Output:       driver.getOutput,
	}, nil
}

func (driver *recoveryTestDriver) Download(_ context.Context, _ generation.Connection, remoteID string, output *generation.RemoteOutput) (*generation.MediaOutput, error) {
	driver.downloadCalls.Add(1)
	driver.mu.Lock()
	driver.downloadedID = remoteID
	driver.downloadedOut = output
	body := append([]byte(nil), driver.downloadBody...)
	driver.mu.Unlock()
	return &generation.MediaOutput{
		Body:     io.NopCloser(bytes.NewReader(body)),
		Name:     "recovered.png",
		MIMEType: "image/png",
	}, nil
}

func (driver *recoveryTestDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *recoveryTestDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

type recoveryStack struct {
	ctx      context.Context
	dataDir  string
	store    *platform.Store
	media    *platform.MediaServer
	changes  *platform.Changes
	assets   *asset.Service
	catalog  *generation.Service
	nodes    *node.Service
	projects *project.Service

	closeOnce sync.Once
	closeErr  error
}

func openRecoveryStack(
	test *testing.T,
	dataDir string,
	start bool,
	configure func(*generation.Service) error,
	engineOptions ...generation.TaskEngineOptions,
) *recoveryStack {
	test.Helper()
	ctx := context.Background()
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		test.Fatal(err)
	}
	store, err := platform.OpenStore(ctx, filepath.Join(dataDir, "kurobako.db"))
	if err != nil {
		test.Fatal(err)
	}
	media, err := platform.NewMediaServer(filepath.Join(dataDir, "media"))
	if err != nil {
		_ = store.Close()
		test.Fatal(err)
	}
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		_ = media.Close()
		_ = store.Close()
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, media)
	catalog := generation.New(store, changes, dataDir)
	nodes := node.New(store, assets, changes, catalog)
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	catalog.AttachAssets(assets)
	catalog.AttachOutcomeStatementBuilder(node.NewOutcomeStatementBuilder(nodes))
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	stack := &recoveryStack{
		ctx: ctx, dataDir: dataDir, store: store, media: media, changes: changes,
		assets: assets, catalog: catalog, nodes: nodes, projects: projects,
	}
	test.Cleanup(func() {
		if err := stack.close(); err != nil {
			test.Errorf("close recovery stack: %v", err)
		}
	})
	if configure != nil {
		if err := configure(catalog); err != nil {
			test.Fatal(err)
		}
	}
	if start {
		options := generation.TaskEngineOptions{
			MaxProviderTasks: 2,
			MaxGlobalTasks:   4,
			PollInterval:     10 * time.Millisecond,
			RequestTimeout:   time.Second,
			CancelTimeout:    time.Second,
			DownloadTimeout:  time.Second,
		}
		if len(engineOptions) > 0 {
			options = engineOptions[0]
		}
		if err := catalog.Start(ctx, options); err != nil {
			test.Fatal(err)
		}
	}
	return stack
}

func (stack *recoveryStack) close() error {
	if stack == nil {
		return nil
	}
	stack.closeOnce.Do(func() {
		stack.changes.Close()
		stack.closeErr = errors.Join(
			stack.catalog.Close(),
			stack.media.Close(),
			stack.store.Close(),
		)
	})
	return stack.closeErr
}

func insertRecoveryTask(
	test *testing.T,
	stack *recoveryStack,
	taskID, nodeID, status, remoteTaskID, message, inputAssetID, inputBlobID string,
) {
	test.Helper()
	now := time.Now().UnixMilli()
	statements := []sqlite.Statement{
		{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				remote_task_id,supports_cancel,progress,error_message,created_at,updated_at
			) VALUES(?,?,?,'image',?,'provider','image-01','reference',?,0,0,?,?,?)`,
			Args: []any{
				taskID, "project", nodeID, status, remoteTaskID, message, now, now,
			},
		},
	}
	if inputAssetID != "" {
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO generation_task_inputs(
				task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
			) VALUES(?,0,'reference','image','input.png',?,?)`,
			Args: []any{taskID, inputAssetID, inputBlobID},
		})
	}
	_, err := stack.store.Transaction(stack.ctx, statements)
	if err != nil {
		test.Fatal(err)
	}
}

func TestStartupRecoveryConvertsUnidentifiedInterruptedTasks(test *testing.T) {
	stack := openRecoveryStack(test, test.TempDir(), false, nil)
	projectRecord, err := stack.projects.CreateProject(stack.ctx, "恢复项目")
	if err != nil {
		test.Fatal(err)
	}
	imagePath := filepath.Join(test.TempDir(), "input.png")
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 4, 4))); err != nil {
		test.Fatal(err)
	}
	if err := os.WriteFile(imagePath, encoded.Bytes(), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := stack.assets.ImportImageFile(stack.ctx, projectRecord.ID, imagePath)
	if err != nil {
		test.Fatal(err)
	}
	for index, status := range []generation.TaskStatus{
		generation.TaskStatusLocalQueued,
		generation.TaskStatusRunning,
		generation.TaskStatusDownloadingArchiving,
		generation.TaskStatusSubmitting,
		generation.TaskStatusUncertain,
	} {
		insertRecoveryTask(
			test, stack,
			fmt.Sprintf("task-%d", index),
			fmt.Sprintf("node-%d", index),
			string(status), "", "", input.ID, input.BlobID,
		)
	}
	if err := stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{}); err != nil {
		test.Fatal(err)
	}

	expectations := []struct {
		id      string
		status  generation.TaskStatus
		message string
		inputs  int64
	}{
		{"task-0", generation.TaskStatusFailed, "应用退出或重启，本地排队任务已中断", 0},
		{"task-1", generation.TaskStatusFailed, "应用重启，文本生成流已中断", 0},
		{"task-2", generation.TaskStatusFailed, "应用重启，同步媒体归档未完成", 0},
		{"task-3", generation.TaskStatusUncertain, "提交期间应用中断，远端状态待确认", 1},
		{"task-4", generation.TaskStatusUncertain, "", 1},
	}
	for _, expectation := range expectations {
		task, err := stack.catalog.GetTask(stack.ctx, expectation.id)
		if err != nil {
			test.Fatal(err)
		}
		if task.Status != expectation.status || task.ErrorMessage != expectation.message {
			test.Fatalf("%s = %#v, want status %s message %q",
				expectation.id, task, expectation.status, expectation.message)
		}
		if task.Status == generation.TaskStatusFailed && task.FinishedAt == 0 {
			test.Fatalf("%s did not record finished_at: %#v", expectation.id, task)
		}
		rows, err := stack.store.Query(stack.ctx,
			"SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", expectation.id)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || rows.Values[0][0].(int64) != expectation.inputs {
			test.Fatalf("%s frozen inputs = %#v, want %d",
				expectation.id, rows.Values, expectation.inputs)
		}
	}
}

type seededRecoveryTask struct {
	task      generation.TaskSummary
	projectID string
	nodeID    string
	inputID   string
	prompt    string
}

func seedRemoteRecoveryTask(test *testing.T, stack *recoveryStack) seededRecoveryTask {
	test.Helper()
	projectRecord, err := stack.projects.CreateProject(stack.ctx, "远端恢复")
	if err != nil {
		test.Fatal(err)
	}
	canvasNode, err := stack.projects.CreateCanvasNode(stack.ctx, projectRecord.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	imagePath := filepath.Join(test.TempDir(), "reference.png")
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 6, 4))); err != nil {
		test.Fatal(err)
	}
	if err := os.WriteFile(imagePath, encoded.Bytes(), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := stack.assets.ImportImageFile(stack.ctx, projectRecord.ID, imagePath)
	if err != nil {
		test.Fatal(err)
	}
	provider, err := stack.catalog.CreateProvider(stack.ctx, generation.CreateProviderInput{
		Name: "恢复账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := stack.catalog.ResolveProviderModel(stack.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	prompt := "重启后接回原成果"
	if _, err := stack.nodes.SaveNodeDraft(stack.ctx, canvasNode.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: prompt, Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{
			Kind: "independent_asset", AssetID: input.ID, Role: "reference",
		}},
	}); err != nil {
		test.Fatal(err)
	}
	task, err := stack.nodes.SubmitNodeTask(stack.ctx, canvasNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	waitRecoveryTask(test, stack.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	return seededRecoveryTask{
		task: task, projectID: projectRecord.ID, nodeID: canvasNode.Node.ID,
		inputID: input.ID, prompt: prompt,
	}
}

func waitRecoveryTask(test *testing.T, catalog *generation.Service, taskID string, predicate func(generation.TaskSummary) bool) generation.TaskSummary {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		task, err := catalog.GetTask(context.Background(), taskID)
		if err != nil {
			test.Fatal(err)
		}
		if predicate(task) {
			return task
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for recovery task: %#v", task)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func updateTaskStatusDirect(test *testing.T, dataDir, taskID string, status generation.TaskStatus) {
	test.Helper()
	store, err := platform.OpenStore(context.Background(), filepath.Join(dataDir, "kurobako.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer func() {
		if err := store.Close(); err != nil {
			test.Errorf("close direct update store: %v", err)
		}
	}()
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{{
		SQL:  "UPDATE generation_tasks SET status=?,updated_at=? WHERE id=?",
		Args: []any{string(status), time.Now().UnixMilli(), taskID},
	}}); err != nil {
		test.Fatal(err)
	}
}

func countFrozenInputs(test *testing.T, stack *recoveryStack, taskID string) int64 {
	test.Helper()
	rows, err := stack.store.Query(stack.ctx,
		"SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", taskID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 {
		test.Fatalf("frozen input count rows = %#v", rows.Values)
	}
	return rows.Values[0][0].(int64)
}

func TestStartupRecoveryDownloadsCompletedRemoteTaskThroughOriginalNode(test *testing.T) {
	dataDir := test.TempDir()
	seedDriver := &recoveryTestDriver{
		submitRemote: "remote-restart", getStatus: generation.RemoteStatusQueued,
	}
	first := openRecoveryStack(test, dataDir, true, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", seedDriver)
	})
	seeded := seedRemoteRecoveryTask(test, first)
	if err := first.close(); err != nil {
		test.Fatal(err)
	}
	updateTaskStatusDirect(test, dataDir, seeded.task.ID, generation.TaskStatusDownloadingArchiving)

	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 8, 5))); err != nil {
		test.Fatal(err)
	}
	recoveryDriver := &recoveryTestDriver{
		submitRemote: "remote-restart",
		getStatus:    generation.RemoteStatusCompleted,
		getOutput:    &generation.RemoteOutput{ID: "fresh-locator", Name: "recovered.png", MIMEType: "image/png"},
		downloadBody: encoded.Bytes(),
	}
	second := openRecoveryStack(test, dataDir, true, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", recoveryDriver)
	})
	finished := waitRecoveryTask(test, second.catalog, seeded.task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if recoveryDriver.getCalls.Load() == 0 || recoveryDriver.downloadCalls.Load() != 1 {
		test.Fatalf("recovery calls = get %d download %d",
			recoveryDriver.getCalls.Load(), recoveryDriver.downloadCalls.Load())
	}
	recoveryDriver.mu.Lock()
	downloadedOut := recoveryDriver.downloadedOut
	downloadedID := recoveryDriver.downloadedID
	recoveryDriver.mu.Unlock()
	if downloadedID != "remote-restart" || downloadedOut == nil ||
		downloadedOut.ID != "fresh-locator" {
		test.Fatalf("download used id=%q output=%#v", downloadedID, downloadedOut)
	}
	if finished.RemoteTaskID != "remote-restart" || finished.OutputAssetID == "" {
		test.Fatalf("finished task = %#v", finished)
	}
	if countFrozenInputs(test, second, seeded.task.ID) != 0 {
		test.Fatal("recovered task retained frozen inputs")
	}
	nodeRecord, err := second.nodes.GetNode(second.ctx, seeded.nodeID)
	if err != nil {
		test.Fatal(err)
	}
	if nodeRecord.CurrentAssetID != finished.OutputAssetID {
		test.Fatalf("node content = %q, want %q", nodeRecord.CurrentAssetID, finished.OutputAssetID)
	}
	rows, err := second.store.Query(second.ctx,
		"SELECT COUNT(*) FROM generation_versions WHERE task_id=?", seeded.task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		test.Fatalf("recovered versions = %#v", rows.Values)
	}
}

func TestStartupRecoveryExpiredRemoteTaskFailsAndUnlocksDraft(test *testing.T) {
	dataDir := test.TempDir()
	first := openRecoveryStack(test, dataDir, true, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", &recoveryTestDriver{
			submitRemote: "remote-expired", getStatus: generation.RemoteStatusQueued,
		})
	})
	seeded := seedRemoteRecoveryTask(test, first)
	if countFrozenInputs(test, first, seeded.task.ID) != 1 {
		test.Fatal("seed task did not freeze its reference")
	}
	if err := first.close(); err != nil {
		test.Fatal(err)
	}

	second := openRecoveryStack(test, dataDir, true, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", &recoveryTestDriver{
			submitRemote: "remote-expired",
			getStatus:    generation.RemoteStatusNotFound,
		})
	})
	failed := waitRecoveryTask(test, second.catalog, seeded.task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusFailed
	})
	if failed.ErrorMessage != "远端任务已过期或不存在" ||
		failed.RemoteTaskID != "remote-expired" || failed.FinishedAt == 0 {
		test.Fatalf("expired task = %#v", failed)
	}
	if countFrozenInputs(test, second, seeded.task.ID) != 0 {
		test.Fatal("expired task retained frozen inputs")
	}
	draft, err := second.nodes.GetNodeDraft(second.ctx, seeded.nodeID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.Prompt != seeded.prompt || len(draft.References) != 1 ||
		draft.References[0].AssetID != seeded.inputID {
		test.Fatalf("draft after expiry = %#v", draft)
	}
	if _, err := second.nodes.SaveNodeDraft(second.ctx, seeded.nodeID, draft); err != nil {
		test.Fatalf("expired task kept node locked: %v", err)
	}
	nodeRecord, err := second.nodes.GetNode(second.ctx, seeded.nodeID)
	if err != nil {
		test.Fatal(err)
	}
	if nodeRecord.CurrentAssetID != "" {
		test.Fatalf("expired task changed node content: %#v", nodeRecord)
	}
}

func TestStartupRecoveryNetworkFailureKeepsRemoteTaskUncertain(test *testing.T) {
	dataDir := test.TempDir()
	first := openRecoveryStack(test, dataDir, true, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", &recoveryTestDriver{
			submitRemote: "remote-offline", getStatus: generation.RemoteStatusQueued,
		})
	})
	seeded := seedRemoteRecoveryTask(test, first)
	if err := first.close(); err != nil {
		test.Fatal(err)
	}

	second := openRecoveryStack(test, dataDir, true, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", &recoveryTestDriver{
			submitRemote: "remote-offline",
			getErr:       errors.New("network unavailable"),
		})
	})
	uncertain := waitRecoveryTask(test, second.catalog, seeded.task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "remote-offline" || countFrozenInputs(test, second, seeded.task.ID) != 1 {
		test.Fatalf("uncertain recovery = %#v inputs=%d",
			uncertain, countFrozenInputs(test, second, seeded.task.ID))
	}
	draft, err := second.nodes.GetNodeDraft(second.ctx, seeded.nodeID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := second.nodes.SaveNodeDraft(second.ctx, seeded.nodeID, draft); !errors.Is(err, generation.ErrNodeLocked) {
		test.Fatalf("uncertain task save = %v, want ErrNodeLocked", err)
	}
}

func TestStartupRecoveryStatusWriteFailureKeepsRemoteTaskUncertain(test *testing.T) {
	dataDir := test.TempDir()
	first := openRecoveryStack(test, dataDir, true, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", &recoveryTestDriver{
			submitRemote: "remote-write-failure", getStatus: generation.RemoteStatusQueued,
		})
	})
	seeded := seedRemoteRecoveryTask(test, first)
	if err := first.close(); err != nil {
		test.Fatal(err)
	}

	store, err := platform.OpenStore(context.Background(), filepath.Join(dataDir, "kurobako.db"))
	if err != nil {
		test.Fatal(err)
	}
	_, err = store.Transaction(context.Background(), []sqlite.Statement{{
		SQL: `CREATE TRIGGER recovery_apply_failure
			BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.status='running'
			BEGIN
				SELECT RAISE(ABORT, 'simulated remote status apply failure');
			END`,
	}})
	if err != nil {
		_ = store.Close()
		test.Fatal(err)
	}
	if err := store.Close(); err != nil {
		test.Fatal(err)
	}

	second := openRecoveryStack(test, dataDir, true, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", &recoveryTestDriver{
			submitRemote: "remote-write-failure",
			getStatus:    generation.RemoteStatusRunning,
		})
	})
	uncertain := waitRecoveryTask(test, second.catalog, seeded.task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "remote-write-failure" ||
		countFrozenInputs(test, second, seeded.task.ID) != 1 {
		test.Fatalf("uncertain task = %#v inputs=%d",
			uncertain, countFrozenInputs(test, second, seeded.task.ID))
	}
	draft, err := second.nodes.GetNodeDraft(second.ctx, seeded.nodeID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := second.nodes.SaveNodeDraft(second.ctx, seeded.nodeID, draft); !errors.Is(err, generation.ErrNodeLocked) {
		test.Fatalf("uncertain task save = %v, want ErrNodeLocked", err)
	}
}

func TestActiveLocalTaskCountExcludesUncertainAndTerminalTasks(test *testing.T) {
	stack := openRecoveryStack(test, test.TempDir(), false, nil)
	statuses := []generation.TaskStatus{
		generation.TaskStatusLocalQueued,
		generation.TaskStatusSubmitting,
		generation.TaskStatusQueued,
		generation.TaskStatusRunning,
		generation.TaskStatusDownloadingArchiving,
		generation.TaskStatusUncertain,
		generation.TaskStatusSucceeded,
		generation.TaskStatusFailed,
		generation.TaskStatusCancelled,
		generation.TaskStatusAbandoned,
	}
	for index, status := range statuses {
		insertRecoveryTask(
			test, stack,
			fmt.Sprintf("count-%d", index),
			fmt.Sprintf("count-node-%d", index),
			string(status), "", "", "", "",
		)
	}
	if len(generation.ActiveLocalTaskStatuses) != 5 {
		test.Fatalf("ActiveLocalTaskStatuses = %#v", generation.ActiveLocalTaskStatuses)
	}
	count, err := stack.catalog.ActiveLocalTaskCount(stack.ctx)
	if err != nil {
		test.Fatal(err)
	}
	if count != 5 {
		test.Fatalf("active local task count = %d, want 5", count)
	}
}

type pauseSubmitDriver struct {
	entered  chan struct{}
	release  chan struct{}
	calls    atomic.Int64
	terminal atomic.Bool
}

func newPauseSubmitDriver() *pauseSubmitDriver {
	return &pauseSubmitDriver{
		entered: make(chan struct{}, 1),
		release: make(chan struct{}),
	}
}

func (driver *pauseSubmitDriver) Submit(ctx context.Context, _ generation.Connection, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
	call := driver.calls.Add(1)
	if call == 1 {
		select {
		case driver.entered <- struct{}{}:
		default:
		}
		select {
		case <-driver.release:
		case <-ctx.Done():
			return generation.SubmitResult{}, ctx.Err()
		}
	}
	return generation.SubmitResult{
		Mode:         generation.SubmitModeAsyncMedia,
		RemoteTaskID: fmt.Sprintf("pause-remote-%d", call),
		Status:       generation.RemoteStatusQueued,
	}, nil
}

func (driver *pauseSubmitDriver) GetTask(_ context.Context, _ generation.Connection, remoteTaskID string) (generation.RemoteTask, error) {
	status := generation.RemoteStatusQueued
	if driver.terminal.Load() {
		status = generation.RemoteStatusCancelled
	}
	return generation.RemoteTask{
		RemoteTaskID: remoteTaskID, Status: status,
	}, nil
}

func (driver *pauseSubmitDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, errors.New("unexpected pause download")
}

func (driver *pauseSubmitDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *pauseSubmitDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func pauseTestSubmission(providerID, nodeID string) generation.TaskSubmission {
	return generation.TaskSubmission{
		ProjectID: "project", NodeID: nodeID, NodeKind: generation.NodeKindImage,
		ProviderID: providerID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "退出宽限", Params: map[string]string{},
	}
}

func submitWithCommit(test *testing.T, catalog *generation.Service, submission generation.TaskSubmission) generation.TaskSummary {
	test.Helper()
	task, commit, err := catalog.SubmitTask(context.Background(), submission)
	if err != nil {
		test.Fatal(err)
	}
	commit()
	return task
}

func TestPauseForQuitWaitsForSubmittingTaskAndResumeAcceptsWork(test *testing.T) {
	driver := newPauseSubmitDriver()
	stack := openRecoveryStack(test, test.TempDir(), true, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	}, generation.TaskEngineOptions{
		MaxProviderTasks: 1,
		MaxGlobalTasks:   1,
		PollInterval:     10 * time.Millisecond,
		RequestTimeout:   time.Second,
		CancelTimeout:    time.Second,
		DownloadTimeout:  time.Second,
	})
	provider, err := stack.catalog.CreateProvider(stack.ctx, generation.CreateProviderInput{
		Name: "暂停账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	first := submitWithCommit(test, stack.catalog, pauseTestSubmission(provider.ID, "pause-node-1"))
	select {
	case <-driver.entered:
	case <-time.After(2 * time.Second):
		test.Fatal("submission did not reach the driver")
	}
	paused := make(chan error, 1)
	go func() {
		paused <- stack.catalog.PauseForQuit(context.Background(), 500*time.Millisecond)
	}()
	time.Sleep(20 * time.Millisecond)
	select {
	case err := <-paused:
		test.Fatalf("pause returned before the in-flight submission completed: %v", err)
	default:
	}
	if _, _, err := stack.catalog.SubmitTask(stack.ctx,
		pauseTestSubmission(provider.ID, "pause-node-rejected")); !errors.Is(err, generation.ErrTaskEnginePaused) {
		test.Fatalf("submission while paused = %v, want ErrTaskEnginePaused", err)
	}
	if _, err := stack.catalog.RefreshTask(stack.ctx, first.ID); !errors.Is(err, generation.ErrTaskEnginePaused) {
		test.Fatalf("refresh while paused = %v, want ErrTaskEnginePaused", err)
	}
	if _, err := stack.catalog.CancelTask(stack.ctx, first.ID); !errors.Is(err, generation.ErrTaskEnginePaused) {
		test.Fatalf("cancel while paused = %v, want ErrTaskEnginePaused", err)
	}
	close(driver.release)
	select {
	case err := <-paused:
		if err != nil {
			test.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		test.Fatal("pause did not finish after the in-flight submission")
	}
	firstAfter, err := stack.catalog.GetTask(stack.ctx, first.ID)
	if err != nil {
		test.Fatal(err)
	}
	if firstAfter.Status != generation.TaskStatusQueued ||
		firstAfter.RemoteTaskID != "pause-remote-1" {
		test.Fatalf("in-flight submission after pause = %#v", firstAfter)
	}
	driver.terminal.Store(true)
	waitRecoveryTask(test, stack.catalog, first.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusCancelled
	})
	driver.terminal.Store(false)
	stack.catalog.ResumeFromQuit()
	second := submitWithCommit(test, stack.catalog, pauseTestSubmission(provider.ID, "pause-node-2"))
	waitRecoveryTask(test, stack.catalog, second.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued && current.RemoteTaskID != ""
	})
	if driver.calls.Load() != 2 {
		test.Fatalf("driver submit calls = %d, want 2", driver.calls.Load())
	}
}
