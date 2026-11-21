package node_test

import (
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestRefreshAwakensRunningPollingTask(test *testing.T) {
	driver := &asyncMediaDriver{
		status:        generation.RemoteStatusRunning,
		output:        testPNG(test, 5, 5),
		downloadReady: make(chan struct{}, 1),
	}
	const pollInterval = 5 * time.Second
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: pollInterval,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	task := submitImageTaskWithNode(test, fixture, "project")
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusRunning
	})
	if queries := driver.getTaskCount.Load(); queries != 1 {
		test.Fatalf("initial status queries = %d, want 1", queries)
	}

	driver.setStatus(generation.RemoteStatusCompleted)
	started := time.Now()
	refreshed, err := fixture.catalog.RefreshTask(fixture.ctx, task.ID)
	elapsed := time.Since(started)
	if err != nil {
		test.Fatal(err)
	}
	if elapsed >= pollInterval/2 {
		test.Fatalf("refresh took %s with PollInterval %s", elapsed, pollInterval)
	}
	if refreshed.Status != generation.TaskStatusDownloadingArchiving {
		test.Fatalf("refresh summary = %#v", refreshed)
	}
	if queries := driver.getTaskCount.Load(); queries != 2 {
		test.Fatalf("refresh status queries = %d, want 2", queries)
	}

	select {
	case <-driver.downloadReady:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for refresh download")
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || driver.downloadCount.Load() != 1 ||
		countRows(test, fixture, "generation_versions") != 1 {
		test.Fatalf("refreshed task = %#v", finished)
	}
}
