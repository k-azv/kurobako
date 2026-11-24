package node_test

import (
	"errors"
	"os"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

func TestSubmitTimeoutWithoutRemoteIDStaysUncertainUntilAbandon(test *testing.T) {
	driver := &asyncMediaDriver{submitBlock: true, output: testPNG(test, 2, 2)}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 5 * time.Millisecond,
		RequestTimeout: 40 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	task := submitImageTaskWithNode(test, fixture, "project")
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "" || uncertain.FinishedAt != 0 {
		test.Fatalf("timeout without an id persisted %q", uncertain.RemoteTaskID)
	}
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
		test.Fatalf("refresh without remote id = %v", err)
	}
	abandoned, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if abandoned.Status != generation.TaskStatusAbandoned || abandoned.FinishedAt == 0 ||
		abandoned.UpdatedAt != abandoned.FinishedAt {
		test.Fatalf("abandoned task = %#v", abandoned)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, task.NodeID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, task.NodeID, draft); err != nil {
		test.Fatalf("abandon did not release the node: %v", err)
	}
}

func TestAbandonClearsFrozenInputsAndStampsFinishedAt(test *testing.T) {
	driver := &asyncMediaDriver{submitBlock: true, output: testPNG(test, 2, 2)}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 5 * time.Millisecond,
		RequestTimeout: 40 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	task, _ := submitReferencedMediaTask(test, fixture, "image")
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if inputs := countRows(test, fixture, "generation_task_inputs"); inputs != 1 {
		test.Fatalf("frozen inputs before abandon = %d", inputs)
	}
	abandoned, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if abandoned.Status != generation.TaskStatusAbandoned || abandoned.FinishedAt == 0 ||
		abandoned.UpdatedAt != abandoned.FinishedAt {
		test.Fatalf("abandoned task = %#v", abandoned)
	}
	if inputs := countRows(test, fixture, "generation_task_inputs"); inputs != 0 {
		test.Fatalf("abandon retained %d frozen inputs", inputs)
	}
}

func TestSubmitTimeoutWithPartialRemoteIDRefreshesToSuccess(test *testing.T) {
	driver := &asyncMediaDriver{
		submitBlock: true, submitPartial: "partial-remote",
		status: generation.RemoteStatusCompleted, output: testPNG(test, 3, 3),
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 5 * time.Millisecond,
		RequestTimeout: 40 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	task := submitImageTaskWithNode(test, fixture, "project")
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "partial-remote" {
		test.Fatalf("partial remote id = %#v", uncertain)
	}
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.submitCount.Load() != 1 ||
		driver.downloadCount.Load() != 1 || countRows(test, fixture, "generation_versions") != 1 {
		test.Fatalf("recovered task = %#v", finished)
	}
}

func TestDownloadBodyTimeoutKeepsRemoteIdentifierAndRefreshRecovers(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued, bodyBlock: true, output: testPNG(test, 4, 3),
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 5 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: 50 * time.Millisecond,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	task := submitImageTaskWithNode(test, fixture, "project")
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	driver.setStatus(generation.RemoteStatusCompleted)
	uncertain := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID == "" || uncertain.OutputAssetID != "" ||
		countRows(test, fixture, "generation_versions") != 0 {
		test.Fatalf("body timeout archive = %#v", uncertain)
	}
	driver.mu.Lock()
	driver.bodyBlock = false
	driver.mu.Unlock()
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" {
		test.Fatalf("refresh after body timeout = %#v", finished)
	}
}

func TestSyncMediaBodyTimeoutFailsWithoutRemoteIdentifier(test *testing.T) {
	release := make(chan struct{})
	close(release)
	driver := &syncMediaDriver{
		release: release, blockBody: true,
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 5 * time.Millisecond,
		RequestTimeout: 40 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	task := submitImageTaskWithNode(test, fixture, "project")
	failed := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusFailed
	})
	if failed.RemoteTaskID != "" || failed.OutputAssetID != "" ||
		countRows(test, fixture, "project_assets") != 0 ||
		countRows(test, fixture, "generation_versions") != 0 {
		test.Fatalf("sync body timeout = %#v", failed)
	}
}

func TestRefreshIsNonBlockingAndArchivesOnce(test *testing.T) {
	driver := &asyncMediaDriver{
		submitBlock: true, submitPartial: "refresh-remote",
		status: generation.RemoteStatusCompleted, output: testPNG(test, 4, 4),
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 5 * time.Millisecond,
		RequestTimeout: 40 * time.Millisecond, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	task := submitImageTaskWithNode(test, fixture, "project")
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusUncertain
	})
	driver.downloadReady = make(chan struct{}, 1)
	driver.downloadGate = make(chan struct{})
	releaseDownload := gateReleaser(test, driver.downloadGate)
	refreshed, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if refreshed.Status != generation.TaskStatusDownloadingArchiving {
		test.Fatalf("refresh summary = %#v", refreshed)
	}
	select {
	case <-driver.downloadReady:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for refresh download")
	}
	if _, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID); !errors.Is(err, generation.ErrTaskBusy) {
		test.Fatalf("overlapping refresh = %v", err)
	}
	releaseDownload()
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.downloadCount.Load() != 1 ||
		countRows(test, fixture, "generation_versions") != 1 {
		test.Fatalf("overlapping refresh result = %#v", finished)
	}
}

func TestAbandonKeepsLateCompletionOutAndSerializesSameNode(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued, output: testPNG(test, 3, 2),
		getTaskReady: make(chan struct{}, 2), getTaskGate: make(chan struct{}),
		getTaskIgnoreCancel: true,
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 5 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	releaseGetTask := gateReleaser(test, driver.getTaskGate)
	task := submitImageTaskWithNode(test, fixture, "project")
	select {
	case <-driver.getTaskReady:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for blocked status query")
	}
	if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	second, err := fixture.nodes.SubmitNodeTask(fixture.ctx, task.NodeID)
	if err != nil {
		test.Fatal(err)
	}
	if second.Status != generation.TaskStatusLocalQueued {
		test.Fatalf("same-node task bypassed the exiting worker: %#v", second)
	}
	if got := driver.submitCount.Load(); got != 1 {
		test.Fatalf("second task submitted before the old worker exited: %d", got)
	}
	driver.setStatus(generation.RemoteStatusCompleted)
	releaseGetTask()
	finished := waitForTask(test, fixture.catalog, second.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	old, err := fixture.catalog.GetTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if old.Status != generation.TaskStatusAbandoned || finished.OutputAssetID == "" {
		test.Fatalf("old/new tasks = %#v / %#v", old, finished)
	}
	rows, err := fixture.store.Query(fixture.ctx, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("abandoned task gained a version: %#v", rows.Values)
	}
}

func TestAbandonDuringDownloadDiscardsLateFile(test *testing.T) {
	driver := &asyncMediaDriver{
		status: generation.RemoteStatusQueued, output: testPNG(test, 3, 3),
		downloadReady: make(chan struct{}, 1), downloadGate: make(chan struct{}),
		downloadIgnoreCancel: true,
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 5 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	releaseDownloadGate := gateReleaser(test, driver.downloadGate)
	task := submitImageTaskWithNode(test, fixture, "project")
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	driver.setStatus(generation.RemoteStatusCompleted)
	select {
	case <-driver.downloadReady:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for blocked download")
	}
	if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	releaseDownloadGate()
	deadline := time.Now().Add(3 * time.Second)
	for {
		entries, err := os.ReadDir(fixture.media.Root())
		if err != nil {
			test.Fatal(err)
		}
		if len(entries) == 0 {
			break
		}
		if time.Now().After(deadline) {
			test.Fatalf("late download left files: %v", entries)
		}
		time.Sleep(5 * time.Millisecond)
	}
	old, err := fixture.catalog.GetTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if old.Status != generation.TaskStatusAbandoned || countRows(test, fixture, "generation_versions") != 0 ||
		countRows(test, fixture, "project_assets") != 0 {
		test.Fatalf("late download changed task or assets: %#v", old)
	}
}

func submitImageTaskWithNode(test *testing.T, fixture *taskEngineFixture, projectID string) generation.TaskSummary {
	test.Helper()
	created, err := fixture.nodes.CreateNode(fixture.ctx, projectID, "image")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "待确认账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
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
		Prompt: "待确认", Params: generation.DefaultParams(model, "text-to-image"),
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
