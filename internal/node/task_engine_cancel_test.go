package node_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

func TestCancelRejectsUnsupportedAndRunningTasksWithoutRemoteCall(test *testing.T) {
	unsupportedDriver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued,
		output: testMP4(test),
	}
	unsupportedFixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		if err := catalog.RegisterMediaDriver("minimax", "MiniMax-Hailuo-02", unsupportedDriver); err != nil {
			return err
		}
		return nil
	})
	unsupportedProvider, err := unsupportedFixture.catalog.CreateProvider(unsupportedFixture.ctx, generation.CreateProviderInput{
		Name: "不支持取消账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	unsupported := submitVideoTask(test, unsupportedFixture, unsupportedProvider.ID, "MiniMax-Hailuo-02")
	waitForTask(test, unsupportedFixture.catalog, unsupported.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued
	})
	if _, err := unsupportedFixture.catalog.CancelTask(unsupportedFixture.ctx, unsupported.ID); !errors.Is(err, generation.ErrTaskCannotCancel) {
		test.Fatalf("unsupported cancel = %v", err)
	}
	if unsupportedDriver.cancelCount.Load() != 0 {
		test.Fatal("unsupported cancel reached the provider")
	}

	runningDriver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued,
		output: testMP4(test),
	}
	runningFixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", runningDriver)
	})
	runningProvider, err := runningFixture.catalog.CreateProvider(runningFixture.ctx, generation.CreateProviderInput{
		Name: "执行中账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	running := submitVideoTask(test, runningFixture, runningProvider.ID, "MiniMax-H3")
	waitForTask(test, runningFixture.catalog, running.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued
	})
	runningDriver.setStatus(generation.RemoteStatusRunning)
	waitForTask(test, runningFixture.catalog, running.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusRunning
	})
	if _, err := runningFixture.catalog.CancelTask(runningFixture.ctx, running.ID); !errors.Is(err, generation.ErrTaskCannotCancel) {
		test.Fatalf("running cancel = %v", err)
	}
	if runningDriver.cancelCount.Load() != 0 {
		test.Fatal("running cancel reached the provider")
	}
}

func TestCancelCallerCancellationKeepsWorkerConfirming(test *testing.T) {
	driver := &asyncMediaDriver{
		status:         generation.RemoteStatusQueued,
		output:         testMP4(test),
		cancelAccepted: true,
		cancelReady:    make(chan struct{}, 1),
		cancelGate:     make(chan struct{}),
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	releaseCancelGate := gateReleaser(test, driver.cancelGate)
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "取消等待账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	task := submitVideoTask(test, fixture, provider.ID, "MiniMax-H3")
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	callerCtx, cancelCaller := context.WithCancel(fixture.ctx)
	result := make(chan error, 1)
	go func() {
		_, err := fixture.catalog.CancelTask(callerCtx, task.ID)
		result <- err
	}()
	select {
	case <-driver.cancelReady:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for cancel request")
	}
	cancelCaller()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			test.Fatalf("caller cancellation result = %v", err)
		}
	case <-waitDeadline(test):
		test.Fatal("CancelTask did not stop waiting for the cancelled caller")
	}
	releaseCancelGate()
	driver.setStatus(generation.RemoteStatusCancelled)
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusCancelled
	})
	if finished.FinishedAt == 0 || driver.cancelCount.Load() != 1 {
		test.Fatalf("cancelled task = %#v cancel=%d", finished, driver.cancelCount.Load())
	}
}

func TestCancelQueuedUntilDeadlineBecomesUncertain(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued, output: testMP4(test), cancelAccepted: true,
		getTaskWaitShort: 500 * time.Millisecond,
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: 80 * time.Millisecond, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "取消超时账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	task := submitVideoTask(test, fixture, provider.ID, "MiniMax-H3")
	queued := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	result, err := fixture.catalog.CancelTask(fixture.ctx, task.ID)
	if err != nil && !errors.Is(err, context.DeadlineExceeded) {
		test.Fatalf("cancel = %#v, %v", result, err)
	}
	if err == nil && (result.Status != generation.TaskStatusUncertain || result.RemoteTaskID == "") {
		test.Fatalf("buffered timeout cancel result = %#v", result)
	}
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != queued.RemoteTaskID || uncertain.ErrorMessage != "等待远端取消确认超时" {
		test.Fatalf("persisted timeout cancel = %#v", uncertain)
	}
	if driver.cancelCount.Load() != 1 {
		test.Fatalf("remote cancel count = %d", driver.cancelCount.Load())
	}
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, task.NodeID, "missing"); err == nil {
		test.Fatal("uncertain task released the node")
	}
}

func TestCancelBoundaryCompletedArchivesExactlyOnce(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued, output: testMP4(test),
		outputName: "cancelled.mp4", outputMIME: "video/mp4", cancelAccepted: true,
		getTaskWaitShort: 1500 * time.Millisecond,
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 200 * time.Millisecond,
		RequestTimeout: 2 * time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "取消交界账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	task := submitVideoTask(test, fixture, provider.ID, "MiniMax-H3")
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	driver.setStatus(generation.RemoteStatusCompleted)
	if _, err := fixture.catalog.CancelTask(fixture.ctx, task.ID); err != nil &&
		!errors.Is(err, context.DeadlineExceeded) {
		test.Fatal(err)
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || countRows(test, fixture, "generation_versions") != 1 ||
		driver.downloadCount.Load() != 1 {
		test.Fatalf("completed boundary = %#v downloads=%d", finished, driver.downloadCount.Load())
	}
}

func TestExpiredCancelDoesNotInterruptInFlightStatusQuery(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued, output: testMP4(test),
		outputName: "cancel-timeout.mp4", outputMIME: "video/mp4",
		getTaskReady: make(chan struct{}, 2), getTaskGate: make(chan struct{}),
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: 50 * time.Millisecond, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	releaseGetTaskGate := gateReleaser(test, driver.getTaskGate)
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "过期取消账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	task := submitVideoTask(test, fixture, provider.ID, "MiniMax-H3")
	select {
	case <-driver.getTaskReady:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for the status query")
	}
	summary, err := fixture.catalog.CancelTask(fixture.ctx, task.ID)
	if !errors.Is(err, context.DeadlineExceeded) || summary.ID != "" {
		test.Fatalf("cancel timeout = %#v, %v", summary, err)
	}
	if driver.cancelCount.Load() != 0 {
		test.Fatal("expired cancel reached the provider")
	}
	driver.setStatus(generation.RemoteStatusCompleted)
	releaseGetTaskGate()
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.cancelCount.Load() != 0 ||
		driver.downloadCount.Load() != 1 || countRows(test, fixture, "generation_versions") != 1 {
		test.Fatalf("task after expired cancel = %#v cancel=%d downloads=%d",
			finished, driver.cancelCount.Load(), driver.downloadCount.Load())
	}
}

func TestCancelCallerTimeoutKeepsConfirmationWorker(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued, output: testMP4(test),
		outputName: "confirm-timeout.mp4", outputMIME: "video/mp4", cancelAccepted: true,
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: 250 * time.Millisecond, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "调用方取消账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	task := submitVideoTask(test, fixture, provider.ID, "MiniMax-H3")
	queued := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	callerCtx, cancel := context.WithTimeout(fixture.ctx, 30*time.Millisecond)
	defer cancel()
	summary, err := fixture.catalog.CancelTask(callerCtx, task.ID)
	if !errors.Is(err, context.DeadlineExceeded) || summary.ID != "" {
		test.Fatalf("caller timeout = %#v, %v", summary, err)
	}
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != queued.RemoteTaskID ||
		uncertain.ErrorMessage != "等待远端取消确认超时" || driver.cancelCount.Load() != 1 {
		test.Fatalf("confirmation result = %#v cancel=%d", uncertain, driver.cancelCount.Load())
	}
}

func submitVideoTask(test *testing.T, fixture *taskEngineFixture, providerID, modelID string) generation.TaskSummary {
	test.Helper()
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, providerID, modelID, generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	draft := node.NodeDraft{
		ProviderID: providerID, ModelID: modelID, InputMode: "text-to-video",
		Prompt: "取消测试", Params: generation.DefaultParams(model, "text-to-video"),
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
