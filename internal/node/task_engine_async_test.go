package node_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type asyncMediaDriver struct {
	mu                   sync.Mutex
	status               generation.RemoteStatus
	output               []byte
	outputName           string
	outputMIME           string
	submitResult         *generation.SubmitResult
	submitCount          atomic.Int64
	getTaskCount         atomic.Int64
	downloadCount        atomic.Int64
	cancelCount          atomic.Int64
	remoteSeq            atomic.Int64
	downloadReady        chan struct{}
	downloadGate         chan struct{}
	cancelReady          chan struct{}
	cancelGate           chan struct{}
	cancelAccepted       bool
	getTaskReady         chan struct{}
	getTaskGate          chan struct{}
	getTaskIgnoreCancel  bool
	getTaskWaitShort     time.Duration
	downloadIgnoreCancel bool
	submitBlock          bool
	submitPartial        string
	bodyBlock            bool
	request              generation.ExecutionRequest
	requests             []generation.ExecutionRequest
}

func (driver *asyncMediaDriver) Submit(ctx context.Context, _ generation.Connection, request generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.submitCount.Add(1)
	driver.mu.Lock()
	driver.request = request
	driver.requests = append(driver.requests, request)
	driver.mu.Unlock()
	if driver.submitBlock {
		<-ctx.Done()
		return generation.SubmitResult{RemoteTaskID: driver.submitPartial}, ctx.Err()
	}
	if driver.submitResult != nil {
		return *driver.submitResult, nil
	}
	return generation.SubmitResult{
		Mode:         generation.SubmitModeAsyncMedia,
		RemoteTaskID: fmt.Sprintf("remote-%d", driver.remoteSeq.Add(1)),
		Status:       generation.RemoteStatusQueued,
	}, nil
}

func TestAsyncTaskFreezesOrderedInputsIntoMetadata(test *testing.T) {
	driver := &asyncMediaDriver{
		status:        generation.RemoteStatusQueued,
		output:        testPNG(test, 7, 7),
		downloadReady: make(chan struct{}, 1),
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3-Image", driver)
	})
	firstPath := filepath.Join(test.TempDir(), "first.png")
	secondPath := filepath.Join(test.TempDir(), "second.png")
	if err := os.WriteFile(firstPath, testPNG(test, 3, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	if err := os.WriteFile(secondPath, testPNG(test, 2, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	firstInput, err := fixture.assets.ImportImageFile(fixture.ctx, "project", firstPath)
	if err != nil {
		test.Fatal(err)
	}
	secondInput, err := fixture.assets.ImportImageFile(fixture.ctx, "project", secondPath)
	if err != nil {
		test.Fatal(err)
	}
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "参考图账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3-Image", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	params := generation.DefaultParams(model, "reference")
	params["resolution"] = "2K"
	draft := node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", InputMode: "reference",
		Prompt: "两张参考图", Params: params,
		References: []node.ReferenceSlot{
			{Kind: "independent_asset", AssetID: firstInput.ID, Role: "reference"},
			{Kind: "independent_asset", AssetID: secondInput.ID, Role: "reference"},
		},
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, draft); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	driver.setStatus(generation.RemoteStatusCompleted)
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	driver.mu.Lock()
	request := driver.request
	driver.mu.Unlock()
	if len(request.Inputs) != 2 || request.Inputs[0].AssetID != firstInput.ID ||
		request.Inputs[1].AssetID != secondInput.ID || request.Params["resolution"] != "2K" {
		test.Fatalf("driver request = %#v", request)
	}
	metadata, err := fixture.assets.GetAssetMetadata(fixture.ctx, finished.OutputAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if metadata == nil || metadata.ProviderID != provider.ID ||
		metadata.ModelID != "MiniMax-H3-Image" || metadata.InputMode != "reference" ||
		metadata.Prompt != "两张参考图" || len(metadata.Inputs) != 2 {
		test.Fatalf("metadata = %#v", metadata)
	}
	for index, input := range metadata.Inputs {
		wantAsset := firstInput.ID
		wantBlob := firstInput.BlobID
		if index == 1 {
			wantAsset = secondInput.ID
			wantBlob = secondInput.BlobID
		}
		if input.SlotIndex != index || input.Role != "reference" || input.Kind != "image" ||
			input.InputAssetID != wantAsset || input.InputBlobID != wantBlob {
			test.Fatalf("metadata input %d = %#v", index, input)
		}
	}
	if countRows(test, fixture, "generation_task_inputs") != 0 {
		test.Fatal("frozen inputs remained after metadata archive")
	}
}

func TestAsyncSubmitFirstPacketTerminalAndCompletedPaths(test *testing.T) {
	scenarios := []struct {
		name            string
		result          generation.SubmitResult
		wantStatus      generation.TaskStatus
		wantGetTask     int64
		wantDownload    int64
		checkDownloaded bool
		wantRemoteID    string
	}{
		{
			name: "completed",
			result: generation.SubmitResult{
				Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "direct-complete",
				Status: generation.RemoteStatusCompleted,
			},
			wantStatus: generation.TaskStatusSucceeded, wantGetTask: 0, wantDownload: 1,
			checkDownloaded: true, wantRemoteID: "direct-complete",
		},
		{
			name: "failed",
			result: generation.SubmitResult{
				Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "direct-failed",
				Status: generation.RemoteStatusFailed,
				Error:  &generation.TaskError{Code: "rejected", Message: "请求不受支持"},
			},
			wantStatus: generation.TaskStatusFailed, wantRemoteID: "direct-failed",
		},
		{
			name: "cancelled",
			result: generation.SubmitResult{
				Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "direct-cancelled",
				Status: generation.RemoteStatusCancelled,
			},
			wantStatus: generation.TaskStatusCancelled, wantRemoteID: "direct-cancelled",
		},
		{
			name: "empty status permanent error",
			result: generation.SubmitResult{
				Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "empty-failed",
				Error: &generation.TaskError{Code: "rejected", Message: "提交被拒绝"},
			},
			wantStatus: generation.TaskStatusFailed, wantRemoteID: "empty-failed",
		},
		{
			name: "unknown status permanent error",
			result: generation.SubmitResult{
				Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "unknown-failed",
				Status: generation.RemoteStatusUnknown,
				Error:  &generation.TaskError{Code: "rejected", Message: "提交结果拒绝"},
			},
			wantStatus: generation.TaskStatusFailed, wantRemoteID: "unknown-failed",
		},
		{
			name: "arbitrary status permanent error",
			result: generation.SubmitResult{
				Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "invalid-status-failed",
				Status: generation.RemoteStatus("provider-specific-failure"),
				Error:  &generation.TaskError{Code: "rejected", Message: "未知状态拒绝"},
			},
			wantStatus: generation.TaskStatusFailed, wantRemoteID: "invalid-status-failed",
		},
	}
	for _, scenario := range scenarios {
		test.Run(scenario.name, func(test *testing.T) {
			driver := &asyncMediaDriver{
				status: generation.RemoteStatusQueued, output: testPNG(test, 5, 4),
			}
			if scenario.checkDownloaded {
				driver.downloadReady = make(chan struct{}, 1)
				driver.downloadGate = make(chan struct{})
			}
			driver.submitResult = &scenario.result
			fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
				return catalog.RegisterMediaDriver("minimax", "image-01", driver)
			})
			var releaseDownload func()
			if scenario.checkDownloaded {
				releaseDownload = gateReleaser(test, driver.downloadGate)
			}
			created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
			if err != nil {
				test.Fatal(err)
			}
			provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
				Name: "首包账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
			})
			if err != nil {
				test.Fatal(err)
			}
			model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
			if err != nil {
				test.Fatal(err)
			}
			draft := node.NodeDraft{
				ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
				Prompt: "首包直接完成", Params: generation.DefaultParams(model, "text-to-image"),
			}
			if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, draft); err != nil {
				test.Fatal(err)
			}
			task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
			if err != nil {
				test.Fatal(err)
			}
			if scenario.checkDownloaded {
				select {
				case <-driver.downloadReady:
				case <-waitDeadline(test):
					test.Fatal("timed out waiting for direct download")
				}
				downloading := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
					return current.Status == generation.TaskStatusDownloadingArchiving
				})
				if downloading.RemoteTaskID != "direct-complete" {
					test.Fatalf("downloading task = %#v", downloading)
				}
				releaseDownload()
			}
			finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
				return current.Status == scenario.wantStatus
			})
			if scenario.wantStatus == generation.TaskStatusFailed && finished.ErrorMessage != "请求不受支持" {
				if finished.ErrorMessage != "提交被拒绝" &&
					finished.ErrorMessage != "提交结果拒绝" &&
					finished.ErrorMessage != "未知状态拒绝" {
					test.Fatalf("failed task = %#v", finished)
				}
			}
			if scenario.wantRemoteID != "" && finished.RemoteTaskID != scenario.wantRemoteID {
				test.Fatalf("remote id = %q, want %q", finished.RemoteTaskID, scenario.wantRemoteID)
			}
			if driver.getTaskCount.Load() != scenario.wantGetTask ||
				driver.downloadCount.Load() != scenario.wantDownload {
				test.Fatalf("remote calls = get %d download %d", driver.getTaskCount.Load(), driver.downloadCount.Load())
			}
		})
	}
}

func TestAsyncSubmitEmptyStatusWithIDContinuesPolling(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusCompleted, output: testPNG(test, 4, 4),
	}
	driver.submitResult = &generation.SubmitResult{
		Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "empty-status-id",
		Error: &generation.TaskError{Code: "retry", Message: "可重试", Retryable: true},
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	task := submitImageTaskWithNode(test, fixture, "project")
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.RemoteTaskID != "empty-status-id" || driver.submitCount.Load() != 1 ||
		driver.getTaskCount.Load() == 0 || driver.downloadCount.Load() != 1 {
		test.Fatalf("empty status task = %#v counts submit=%d get=%d download=%d",
			finished, driver.submitCount.Load(), driver.getTaskCount.Load(), driver.downloadCount.Load())
	}
}

func TestAsyncSubmitUnknownFailureReleasesMediaAndFrozenInput(test *testing.T) {
	body := &trackedBody{}
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued,
		output: testPNG(test, 4, 4),
	}
	driver.submitResult = &generation.SubmitResult{
		Mode:         generation.SubmitModeAsyncMedia,
		RemoteTaskID: "unknown-rejected",
		Status:       generation.RemoteStatus("provider-specific-failure"),
		Output: &generation.MediaOutput{
			Body: body, Name: "unused.png", MIMEType: "image/png",
		},
		Error: &generation.TaskError{
			Code: "rejected", Message: "提交结果拒绝",
		},
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	inputPath := filepath.Join(test.TempDir(), "input.png")
	if err := os.WriteFile(inputPath, testPNG(test, 2, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, "project", inputPath)
	if err != nil {
		test.Fatal(err)
	}
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "未知状态账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: "未知状态", Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
	}); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	failed := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusFailed
	})
	if failed.RemoteTaskID != "unknown-rejected" || failed.ErrorMessage != "提交结果拒绝" {
		test.Fatalf("failed task = %#v", failed)
	}
	if body.reads.Load() != 0 || body.closes.Load() != 1 {
		test.Fatalf("unused media reads=%d closes=%d", body.reads.Load(), body.closes.Load())
	}
	if driver.getTaskCount.Load() != 0 || driver.downloadCount.Load() != 0 {
		test.Fatalf("failed submit reached remote state: get=%d download=%d",
			driver.getTaskCount.Load(), driver.downloadCount.Load())
	}
	if countRows(test, fixture, "generation_task_inputs") != 0 {
		test.Fatal("failed submit retained frozen inputs")
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, draft); err != nil {
		test.Fatalf("failed submit kept the node locked: %v", err)
	}
}

func TestRepeatedRemoteStatusDoesNotNotifyOrAdvanceUpdatedAt(test *testing.T) {
	getTaskGate := make(chan struct{}, 2)
	getTaskGate <- struct{}{}
	getTaskGate <- struct{}{}
	driver := &asyncMediaDriver{
		status:       generation.RemoteStatusQueued,
		output:       testPNG(test, 3, 3),
		getTaskReady: make(chan struct{}, 8),
		getTaskGate:  getTaskGate,
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 20 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	releaseGetTask := gateReleaser(test, getTaskGate)
	var eventsMu sync.Mutex
	events := []platform.Change{}
	observed := []generation.TaskSummary{}
	notification := make(chan struct{}, 16)
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.TaskResource || change.Kind != "updated" {
			return
		}
		task, err := fixture.catalog.GetTask(context.Background(), change.ID)
		if err != nil {
			return
		}
		eventsMu.Lock()
		events = append(events, change)
		observed = append(observed, task)
		eventsMu.Unlock()
		select {
		case notification <- struct{}{}:
		default:
		}
	})
	defer unsubscribe()
	task := submitImageTaskWithNode(test, fixture, "project")
	first := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued && current.RemoteTaskID != ""
	})
	for index := 0; index < 3; index++ {
		select {
		case <-driver.getTaskReady:
		case <-waitDeadline(test):
			test.Fatalf("status query count = %d, want at least 3", driver.getTaskCount.Load())
		}
	}
	eventsMu.Lock()
	baselineCount := len(events)
	recorded := append([]generation.TaskSummary(nil), observed...)
	eventsMu.Unlock()
	repeated, err := fixture.catalog.GetTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if baselineCount != 2 {
		test.Fatalf("duplicate status notifications = %d, observed = %#v", baselineCount, recorded)
	}
	if repeated.UpdatedAt != first.UpdatedAt || repeated.RemoteTaskID != first.RemoteTaskID ||
		repeated.Progress != first.Progress || repeated.ErrorMessage != first.ErrorMessage ||
		repeated.OutputAssetID != first.OutputAssetID || repeated.FinishedAt != 0 {
		test.Fatalf("duplicate status changed summary: before=%#v after=%#v", first, repeated)
	}

	driver.setStatus(generation.RemoteStatusRunning)
	releaseGetTask()
	for {
		eventsMu.Lock()
		count := len(events)
		var latest generation.TaskSummary
		if count > 0 {
			latest = observed[count-1]
		}
		eventsMu.Unlock()
		if count == baselineCount+1 {
			if latest.Status != generation.TaskStatusRunning || latest.ID != task.ID ||
				latest.UpdatedAt <= first.UpdatedAt || latest.FinishedAt != 0 {
				test.Fatalf("single-field update notification = %#v", latest)
			}
			break
		}
		select {
		case <-notification:
		case <-waitDeadline(test):
			test.Fatalf("single-field update notifications = %d", count)
		}
	}
	closeResult := make(chan error, 1)
	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		closeResult <- fixture.catalog.Close()
	}()
	test.Cleanup(func() {
		releaseGetTask()
		select {
		case <-closeDone:
		case <-time.After(3 * time.Second):
			test.Errorf("background task engine close did not finish")
		}
	})
	select {
	case <-closeDone:
		if err := <-closeResult; err != nil {
			test.Fatal(err)
		}
	case <-waitDeadline(test):
		test.Fatal("task engine close did not finish")
	}
	eventsMu.Lock()
	afterClose := len(events)
	eventsMu.Unlock()
	if afterClose != baselineCount+1 {
		test.Fatalf("status notifications after close = %d, want %d", afterClose, baselineCount+1)
	}
}

func TestArchiveFailureRollsBackAndRefreshReusesRemoteTask(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued,
		output: testPNG(test, 6, 4),
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3-Image", driver)
	})
	inputPath := filepath.Join(test.TempDir(), "reference.png")
	if err := os.WriteFile(inputPath, testPNG(test, 2, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, "project", inputPath)
	if err != nil {
		test.Fatal(err)
	}
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "回滚账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3-Image", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	draft := node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", InputMode: "reference",
		Prompt: "回滚测试", Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, draft); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: `CREATE TEMP TRIGGER reject_success BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject success'); END`,
	}}); err != nil {
		test.Fatal(err)
	}
	beforeNode, err := fixture.nodes.GetNode(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	beforeFiles, err := os.ReadDir(fixture.media.Root())
	if err != nil {
		test.Fatal(err)
	}
	var eventsMu sync.Mutex
	events := []platform.Change{}
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		eventsMu.Lock()
		events = append(events, change)
		eventsMu.Unlock()
	})
	defer unsubscribe()
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	driver.setStatus(generation.RemoteStatusCompleted)
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID == "" {
		test.Fatalf("uncertain task lost its remote id: %#v", uncertain)
	}
	if countRows(test, fixture, "generation_versions") != 0 ||
		countRows(test, fixture, "project_assets") != 1 {
		test.Fatal("failed archive left partial asset or version rows")
	}
	if countRows(test, fixture, "generation_task_inputs") != 1 {
		test.Fatal("uncertain task released frozen inputs")
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, created.ID, input.ID); err == nil {
		test.Fatal("node write succeeded while an uncertain task still owned it")
	}
	afterNode, err := fixture.nodes.GetNode(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	afterFiles, err := os.ReadDir(fixture.media.Root())
	if err != nil {
		test.Fatal(err)
	}
	if afterNode.CurrentAssetID != beforeNode.CurrentAssetID ||
		afterNode.SelectedVersionID != beforeNode.SelectedVersionID ||
		afterNode.TypeLocked != beforeNode.TypeLocked ||
		afterNode.NextVersionNumber != beforeNode.NextVersionNumber ||
		len(afterFiles) != len(beforeFiles) {
		test.Fatalf("failed archive changed node or files: before=%#v after=%#v files=%d/%d",
			beforeNode, afterNode, len(beforeFiles), len(afterFiles))
	}
	eventsMu.Lock()
	recordedEvents := append([]platform.Change(nil), events...)
	eventsMu.Unlock()
	for _, event := range recordedEvents {
		if event.Resource == platform.AssetResource && event.Kind == "created" {
			test.Fatalf("failed archive published an asset: %#v", recordedEvents)
		}
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: "DROP TRIGGER reject_success",
	}}); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.submitCount.Load() != 1 {
		test.Fatalf("refreshed task = %#v submit=%d", finished, driver.submitCount.Load())
	}
	if countRows(test, fixture, "generation_versions") != 1 ||
		countRows(test, fixture, "project_assets") != 2 {
		test.Fatal("refresh did not create exactly one archived version")
	}
}

func TestWithdrawRacesDispatchAndPrevailsOnlyBeforeSubmit(test *testing.T) {
	driver := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testPNG(test, 3, 3)}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 2, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "撤回账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	first := submitImageTask(test, fixture, provider.ID, "第一个任务")
	waitForTask(test, fixture.catalog, first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued
	})
	second := submitImageTask(test, fixture, provider.ID, "第二个任务")
	if second.Status != generation.TaskStatusLocalQueued {
		test.Fatalf("second submitted status = %s", second.Status)
	}
	if got := driver.submitCount.Load(); got != 1 {
		test.Fatalf("submit count before withdraw = %d", got)
	}
	withdrawn, err := fixture.catalog.WithdrawTask(fixture.ctx, second.ID)
	if err != nil {
		test.Fatal(err)
	}
	if withdrawn.Status != generation.TaskStatusCancelled || withdrawn.FinishedAt == 0 ||
		withdrawn.UpdatedAt != withdrawn.FinishedAt {
		test.Fatalf("withdrawn task = %#v", withdrawn)
	}
	if countRows(test, fixture, "generation_task_inputs") != 0 {
		test.Fatal("withdraw retained frozen inputs")
	}
	if _, err := fixture.catalog.WithdrawTask(fixture.ctx, first.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
		test.Fatalf("withdraw after dispatch = %v", err)
	}
	if got := driver.submitCount.Load(); got != 1 {
		test.Fatalf("withdrawn task reached the provider: %d", got)
	}
	driver.setStatus(generation.RemoteStatusCompleted)
	waitForTask(test, fixture.catalog, first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	third := submitImageTask(test, fixture, provider.ID, "撤回后的任务")
	waitForTask(test, fixture.catalog, third.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	driver.mu.Lock()
	requests := append([]generation.ExecutionRequest(nil), driver.requests...)
	driver.mu.Unlock()
	for _, request := range requests {
		if request.TaskID == second.ID {
			test.Fatal("withdrawn task was submitted after cancellation")
		}
	}
}

func TestProviderAndGlobalLimitsReleaseOnlyAfterTerminal(test *testing.T) {
	driver := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testPNG(test, 2, 2)}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 2, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	providers := []generation.ProviderSummary{}
	for _, name := range []string{"限额账号甲", "限额账号乙", "限额账号丙"} {
		provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
			Name: name, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		})
		if err != nil {
			test.Fatal(err)
		}
		providers = append(providers, provider)
	}
	first := submitImageTask(test, fixture, providers[0].ID, "甲")
	second := submitImageTask(test, fixture, providers[1].ID, "乙")
	third := submitImageTask(test, fixture, providers[2].ID, "丙")
	waitForTask(test, fixture.catalog, first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued
	})
	waitForTask(test, fixture.catalog, second.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued
	})
	if got := driver.submitCount.Load(); got != 2 {
		test.Fatalf("global limit allowed %d submits", got)
	}
	current, err := fixture.catalog.GetTask(fixture.ctx, third.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.Status != generation.TaskStatusLocalQueued {
		test.Fatalf("third task bypassed the global limit: %#v", current)
	}
	driver.setStatus(generation.RemoteStatusCompleted)
	waitForTask(test, fixture.catalog, first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	waitForTask(test, fixture.catalog, third.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
}

func TestSameProviderRunsWithinLimitAndQueuesBeyond(test *testing.T) {
	driver := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testPNG(test, 2, 2)}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 3, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "单提供者限额账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	tasks := []generation.TaskSummary{
		submitImageTask(test, fixture, provider.ID, "限额一"),
		submitImageTask(test, fixture, provider.ID, "限额二"),
		submitImageTask(test, fixture, provider.ID, "限额三"),
	}
	deadline := time.Now().Add(3 * time.Second)
	for driver.submitCount.Load() < 2 {
		if time.Now().After(deadline) {
			test.Fatalf("submit count = %d", driver.submitCount.Load())
		}
		time.Sleep(5 * time.Millisecond)
	}
	current, err := fixture.catalog.GetTask(fixture.ctx, tasks[2].ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.Status != generation.TaskStatusLocalQueued {
		test.Fatalf("third same-provider task bypassed the limit: %#v", current)
	}
	if driver.submitCount.Load() != 2 {
		test.Fatalf("submit count with provider limit = %d", driver.submitCount.Load())
	}
	driver.setStatus(generation.RemoteStatusCompleted)
	for _, task := range tasks {
		waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded
		})
	}
}

func submitImageTask(test *testing.T, fixture *taskEngineFixture, providerID, prompt string) generation.TaskSummary {
	test.Helper()
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, providerID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	draft := node.NodeDraft{
		ProviderID: providerID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: prompt, Params: generation.DefaultParams(model, "text-to-image"),
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, draft); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	return task
}

func (driver *asyncMediaDriver) GetTask(ctx context.Context, _ generation.Connection, _ string) (generation.RemoteTask, error) {
	driver.getTaskCount.Add(1)
	if driver.getTaskReady != nil {
		select {
		case driver.getTaskReady <- struct{}{}:
		default:
		}
	}
	if driver.getTaskWaitShort > 0 {
		if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) <= driver.getTaskWaitShort {
			<-ctx.Done()
		}
	}
	driver.mu.Lock()
	getTaskGate := driver.getTaskGate
	driver.mu.Unlock()
	if getTaskGate != nil {
		select {
		case <-getTaskGate:
		case <-ctx.Done():
			if driver.getTaskIgnoreCancel {
				<-getTaskGate
				break
			}
			return generation.RemoteTask{}, ctx.Err()
		}
	}
	driver.mu.Lock()
	status := driver.status
	driver.mu.Unlock()
	return generation.RemoteTask{
		Status: status,
		Output: &generation.RemoteOutput{ID: "artifact"},
	}, nil
}

func (driver *asyncMediaDriver) Download(ctx context.Context, _ generation.Connection, _ string, _ *generation.RemoteOutput) (*generation.MediaOutput, error) {
	driver.downloadCount.Add(1)
	if driver.downloadReady != nil {
		select {
		case driver.downloadReady <- struct{}{}:
		default:
		}
	}
	driver.mu.Lock()
	gate := driver.downloadGate
	driver.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			if driver.downloadIgnoreCancel {
				<-gate
				break
			}
			return nil, ctx.Err()
		}
	}
	if driver.bodyBlock {
		return &generation.MediaOutput{
			Body:     &contextBody{ctx: ctx},
			Name:     driver.outputName,
			MIMEType: driver.outputMIME,
		}, nil
	}
	return &generation.MediaOutput{
		Body:     io.NopCloser(bytes.NewReader(driver.output)),
		Name:     firstNonEmpty(driver.outputName, "async.png"),
		MIMEType: firstNonEmpty(driver.outputMIME, "image/png"),
	}, nil
}

type contextBody struct {
	ctx context.Context
}

func (body *contextBody) Read([]byte) (int, error) {
	<-body.ctx.Done()
	return 0, body.ctx.Err()
}

func (body *contextBody) Close() error {
	return nil
}

func firstNonEmpty(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func (driver *asyncMediaDriver) Cancel(ctx context.Context, _ generation.Connection, _ string) (generation.CancelResult, error) {
	driver.cancelCount.Add(1)
	if driver.cancelReady != nil {
		select {
		case driver.cancelReady <- struct{}{}:
		default:
		}
	}
	driver.mu.Lock()
	cancelGate := driver.cancelGate
	driver.mu.Unlock()
	if cancelGate != nil {
		select {
		case <-cancelGate:
		case <-ctx.Done():
			return generation.CancelResult{}, ctx.Err()
		}
	}
	return generation.CancelResult{Accepted: driver.cancelAccepted}, nil
}

func (driver *asyncMediaDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func (driver *asyncMediaDriver) setStatus(status generation.RemoteStatus) {
	driver.mu.Lock()
	driver.status = status
	driver.mu.Unlock()
}

func TestAsyncTaskPollsDownloadsAndProducesVersions(test *testing.T) {
	driver := &asyncMediaDriver{
		status:        generation.RemoteStatusQueued,
		output:        testPNG(test, 8, 5),
		downloadReady: make(chan struct{}, 2),
		downloadGate:  make(chan struct{}),
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	releaseFirstDownload := gateReleaser(test, driver.downloadGate)
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "异步图片账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	draft := node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "连续版本", Params: generation.DefaultParams(model, "text-to-image"),
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, draft); err != nil {
		test.Fatal(err)
	}

	first, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	waitForTask(test, fixture.catalog, first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID != ""
	})
	driver.setStatus(generation.RemoteStatusRunning)
	waitForTask(test, fixture.catalog, first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusRunning
	})
	beforeAssets := countRows(test, fixture, "project_assets")
	beforeVersions := countRows(test, fixture, "generation_versions")
	driver.setStatus(generation.RemoteStatusCompleted)
	select {
	case <-driver.downloadReady:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for download")
	}
	downloading := waitForTask(test, fixture.catalog, first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusDownloadingArchiving
	})
	if downloading.RemoteTaskID == "" {
		test.Fatalf("downloading task = %#v", downloading)
	}
	if countRows(test, fixture, "project_assets") != beforeAssets ||
		countRows(test, fixture, "generation_versions") != beforeVersions {
		test.Fatal("assets or versions became visible before the archive transaction")
	}
	releaseFirstDownload()
	firstDone := waitForTask(test, fixture.catalog, first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})

	secondGate := make(chan struct{})
	driver.mu.Lock()
	driver.downloadGate = secondGate
	driver.mu.Unlock()
	releaseSecondDownload := gateReleaser(test, secondGate)
	second, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	select {
	case <-driver.downloadReady:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for the second download")
	}
	releaseSecondDownload()
	secondDone := waitForTask(test, fixture.catalog, second.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	if secondDone.OutputAssetID == firstDone.OutputAssetID {
		test.Fatal("the second version reused the first output asset")
	}
	detail, err := fixture.nodes.GetNode(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.NextVersionNumber != 3 || detail.SelectedVersionID == "" ||
		detail.CurrentAssetID != secondDone.OutputAssetID {
		test.Fatalf("node after V2 = %#v", detail)
	}
	rows, err := fixture.store.Query(fixture.ctx, `SELECT version_number,output_asset_id
		FROM generation_versions WHERE node_id=? ORDER BY version_number`, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 2 || rows.Values[0][0].(int64) != 1 || rows.Values[1][0].(int64) != 2 {
		test.Fatalf("versions = %#v", rows.Values)
	}
	firstAsset, err := fixture.assets.GetAsset(fixture.ctx, firstDone.OutputAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(fixture.media.Root(), filepath.FromSlash(firstAsset.RelativePath))); err != nil {
		test.Fatalf("first version file is not readable: %v", err)
	}
	if got := driver.submitCount.Load(); got != 2 {
		test.Fatalf("submit count = %d", got)
	}
	replacementPath := filepath.Join(test.TempDir(), "replacement.png")
	if err := os.WriteFile(replacementPath, testPNG(test, 4, 4), 0o600); err != nil {
		test.Fatal(err)
	}
	replacement, err := fixture.assets.ImportImageFile(fixture.ctx, "project", replacementPath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, created.ID, replacement.ID); err != nil {
		test.Fatal(err)
	}
	detail, err = fixture.nodes.GetNode(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.SelectedVersionID != "" || detail.CurrentAssetID != replacement.ID {
		test.Fatalf("external replacement = %#v", detail)
	}
	if countRows(test, fixture, "generation_versions") != 2 {
		test.Fatal("external replacement removed historical versions")
	}
}

func TestInvalidMediaArchiveFailsAndReleasesTheNode(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusCompleted, output: []byte("not a png"),
		outputName: "broken.png", outputMIME: "image/png",
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	task := submitImageTaskWithNode(test, fixture, "project")
	failed := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusFailed
	})
	if failed.RemoteTaskID == "" || failed.OutputAssetID != "" ||
		!strings.Contains(failed.ErrorMessage, "invalid media") ||
		failed.FinishedAt == 0 || failed.UpdatedAt != failed.FinishedAt {
		test.Fatalf("invalid media task = %#v", failed)
	}
	if countRows(test, fixture, "generation_task_inputs") != 0 ||
		countRows(test, fixture, "project_assets") != 0 ||
		countRows(test, fixture, "generation_versions") != 0 {
		test.Fatalf("invalid media left rows: inputs=%d assets=%d versions=%d",
			countRows(test, fixture, "generation_task_inputs"),
			countRows(test, fixture, "project_assets"),
			countRows(test, fixture, "generation_versions"))
	}
	entries, err := os.ReadDir(fixture.media.Root())
	if err != nil {
		test.Fatal(err)
	}
	if len(entries) != 0 {
		test.Fatalf("invalid media left files: %v", entries)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, task.NodeID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, task.NodeID, draft); err != nil {
		test.Fatalf("failed invalid media task kept the node locked: %v", err)
	}
}

func TestArchiveFailureClassificationWithFrozenInput(test *testing.T) {
	test.Run("invalid media fails and releases", func(test *testing.T) {
		driver := &asyncMediaDriver{
			status:     generation.RemoteStatusQueued,
			output:     []byte("not a png"),
			outputName: "broken.png", outputMIME: "image/png",
		}
		fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
			if err := catalog.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
				return err
			}
			return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
		})
		task := submitReferencedImageTask(test, fixture)
		waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusQueued
		})
		driver.setStatus(generation.RemoteStatusCompleted)
		failed := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusFailed
		})
		if failed.RemoteTaskID == "" || failed.OutputAssetID != "" ||
			!strings.Contains(failed.ErrorMessage, "invalid media") ||
			countRows(test, fixture, "generation_task_inputs") != 0 ||
			countRows(test, fixture, "generation_versions") != 0 ||
			driver.submitCount.Load() != 1 {
			test.Fatalf("invalid archive = %#v inputs=%d submit=%d",
				failed, countRows(test, fixture, "generation_task_inputs"),
				driver.submitCount.Load())
		}
		draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, task.NodeID)
		if err != nil {
			test.Fatal(err)
		}
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, task.NodeID, draft); err != nil {
			test.Fatalf("invalid media kept the node locked: %v", err)
		}
	})

	test.Run("tool failure stays uncertain and refreshes", func(test *testing.T) {
		driver := &asyncMediaDriver{
			status:     generation.RemoteStatusQueued,
			output:     testMP4(test),
			outputName: "broken.mp4", outputMIME: "video/mp4",
		}
		fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
			if err := catalog.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
				return err
			}
			return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
		})
		task, inputID := submitReferencedVideoTask(test, fixture)
		waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusQueued
		})
		originalPath := os.Getenv("PATH")
		toolDir := test.TempDir()
		if err := os.WriteFile(filepath.Join(toolDir, "ffprobe"),
			[]byte("#!/bin/sh\necho 'permission denied' >&2\nexit 1\n"), 0o700); err != nil {
			test.Fatal(err)
		}
		test.Setenv("PATH", toolDir)
		driver.setStatus(generation.RemoteStatusCompleted)
		uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusUncertain
		})
		if uncertain.RemoteTaskID == "" || uncertain.OutputAssetID != "" ||
			countRows(test, fixture, "generation_task_inputs") != 1 ||
			driver.submitCount.Load() != 1 {
			test.Fatalf("tool failure archive = %#v inputs=%d submit=%d",
				uncertain, countRows(test, fixture, "generation_task_inputs"),
				driver.submitCount.Load())
		}
		if _, err := fixture.nodes.SetNodeContent(fixture.ctx, task.NodeID, inputID); err == nil {
			test.Fatal("tool failure released the node")
		}
		test.Setenv("PATH", originalPath)
		driver.setStatus(generation.RemoteStatusCompleted)
		refreshed, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID)
		if err != nil {
			test.Fatal(err)
		}
		if refreshed.RemoteTaskID != uncertain.RemoteTaskID {
			test.Fatalf("refresh remote id = %q, want %q",
				refreshed.RemoteTaskID, uncertain.RemoteTaskID)
		}
		finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded
		})
		if finished.OutputAssetID == "" || driver.submitCount.Load() != 1 ||
			countRows(test, fixture, "generation_versions") != 1 ||
			countRows(test, fixture, "generation_task_inputs") != 0 {
			test.Fatalf("tool recovery = %#v submit=%d versions=%d inputs=%d",
				finished, driver.submitCount.Load(),
				countRows(test, fixture, "generation_versions"),
				countRows(test, fixture, "generation_task_inputs"))
		}
	})
}

func submitReferencedImageTask(test *testing.T, fixture *taskEngineFixture) generation.TaskSummary {
	test.Helper()
	task, _ := submitReferencedMediaTask(test, fixture, "image")
	return task
}

func submitReferencedVideoTask(test *testing.T, fixture *taskEngineFixture) (generation.TaskSummary, string) {
	test.Helper()
	inputPath := filepath.Join(test.TempDir(), "archive-video-input.png")
	if err := os.WriteFile(inputPath, testPNG(test, 2, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, "project", inputPath)
	if err != nil {
		test.Fatal(err)
	}
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "视频归档分类账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: "归档分类", Params: generation.DefaultParams(model, "text-to-video"),
	}); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES(?,0,'reference','image','archive-video-input.png',?,?)`,
		Args: []any{task.ID, input.ID, input.BlobID},
	}}); err != nil {
		test.Fatal(err)
	}
	return task, input.ID
}

func submitReferencedMediaTask(test *testing.T, fixture *taskEngineFixture, kind string) (generation.TaskSummary, string) {
	test.Helper()
	inputPath := filepath.Join(test.TempDir(), "archive-input.png")
	if err := os.WriteFile(inputPath, testPNG(test, 2, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, "project", inputPath)
	if err != nil {
		test.Fatal(err)
	}
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", kind)
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "归档分类账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	modelID := "image-01"
	inputMode := "reference"
	if kind == "video" {
		modelID = "MiniMax-H3"
		inputMode = "text-to-video"
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, modelID, kind)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: modelID, InputMode: inputMode,
		Prompt: "归档分类", Params: generation.DefaultParams(model, inputMode),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
	}); err != nil {
		test.Fatal(err)
	}
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	return task, input.ID
}

func countRows(test *testing.T, fixture *taskEngineFixture, table string) int64 {
	test.Helper()
	rows, err := fixture.store.Query(fixture.ctx, "SELECT COUNT(*) FROM "+table)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("%s count = %#v", table, rows.Values)
	}
	return rows.Values[0][0].(int64)
}

func waitDeadline(test *testing.T) <-chan struct{} {
	test.Helper()
	channel := make(chan struct{})
	timer := time.AfterFunc(3*time.Second, func() { close(channel) })
	test.Cleanup(func() { timer.Stop() })
	return channel
}
