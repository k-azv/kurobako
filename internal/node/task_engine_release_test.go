package node_test

import (
	"context"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type trackedBody struct {
	reads  atomic.Int64
	closes atomic.Int64
}

func (body *trackedBody) Read([]byte) (int, error) {
	body.reads.Add(1)
	return 0, io.EOF
}

func (body *trackedBody) Close() error {
	body.closes.Add(1)
	return nil
}

type lateSubmitDriver struct {
	entered    chan struct{}
	gate       chan struct{}
	ctxDone    chan struct{}
	body       *trackedBody
	releases   atomic.Int64
	submitOnce sync.Once
}

func (driver *lateSubmitDriver) Submit(ctx context.Context, _ generation.Connection, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.submitOnce.Do(func() { close(driver.entered) })
	select {
	case <-ctx.Done():
		if driver.ctxDone != nil {
			close(driver.ctxDone)
		}
		<-driver.gate
	case <-driver.gate:
	}
	return generation.SubmitResult{
		Mode: generation.SubmitModeSyncMedia,
		Output: &generation.MediaOutput{
			Body: driver.body, Name: "late.png", MIMEType: "image/png",
			Release: func() { driver.releases.Add(1) },
		},
	}, nil
}

func (driver *lateSubmitDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, nil
}

func (driver *lateSubmitDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, nil
}

func (driver *lateSubmitDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *lateSubmitDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func TestAbandonClosesLateSubmitMediaOnce(test *testing.T) {
	driver := &lateSubmitDriver{
		entered: make(chan struct{}), gate: make(chan struct{}), body: &trackedBody{},
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	release := gateReleaser(test, driver.gate)
	var successes atomic.Int64
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.TaskResource && change.Kind == "updated" {
			task, err := fixture.catalog.GetTask(context.Background(), change.ID)
			if err == nil && task.Status == generation.TaskStatusSucceeded {
				successes.Add(1)
			}
		}
	})
	defer unsubscribe()
	task := submitImageTaskWithNode(test, fixture, "project")
	select {
	case <-driver.entered:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for submit")
	}
	if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	release()
	deadline := time.Now().Add(3 * time.Second)
	for driver.body.closes.Load() != 1 || driver.releases.Load() != 1 {
		if time.Now().After(deadline) {
			test.Fatalf("body closes=%d releases=%d",
				driver.body.closes.Load(), driver.releases.Load())
		}
		time.Sleep(5 * time.Millisecond)
	}
	if driver.body.reads.Load() != 0 || successes.Load() != 0 ||
		countRows(test, fixture, "generation_versions") != 0 ||
		countRows(test, fixture, "project_assets") != 0 {
		test.Fatalf("late submit reads=%d successes=%d versions=%d assets=%d",
			driver.body.reads.Load(), successes.Load(),
			countRows(test, fixture, "generation_versions"),
			countRows(test, fixture, "project_assets"))
	}
}

func TestCloseClosesLateSubmitMediaOnce(test *testing.T) {
	driver := &lateSubmitDriver{
		entered: make(chan struct{}), gate: make(chan struct{}),
		ctxDone: make(chan struct{}), body: &trackedBody{},
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	release := gateReleaser(test, driver.gate)
	submitImageTaskWithNode(test, fixture, "project")
	select {
	case <-driver.entered:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for submit")
	}
	closeResult := make(chan error, 1)
	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		closeResult <- fixture.catalog.Close()
	}()
	test.Cleanup(func() {
		release()
		select {
		case <-closeDone:
		case <-time.After(3 * time.Second):
			test.Errorf("background task engine close did not finish")
		}
	})
	select {
	case <-driver.ctxDone:
	case <-waitDeadline(test):
		test.Fatal("task engine close did not cancel the submit request")
	}
	release()
	select {
	case <-closeDone:
		err := <-closeResult
		if err != nil {
			test.Fatal(err)
		}
	case <-waitDeadline(test):
		test.Fatal("task engine close did not wait for the late submit")
	}
	if driver.body.closes.Load() != 1 || driver.releases.Load() != 1 || driver.body.reads.Load() != 0 {
		test.Fatalf("body closes=%d releases=%d reads=%d",
			driver.body.closes.Load(), driver.releases.Load(), driver.body.reads.Load())
	}
}

type lateDownloadDriver struct {
	status         atomic.Value
	entered        chan struct{}
	gate           chan struct{}
	body           *trackedBody
	releases       atomic.Int64
	downloads      atomic.Int64
	downloadOnce   sync.Once
	statusReturned chan struct{}
}

func (driver *lateDownloadDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	return generation.SubmitResult{
		Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "late-download", Status: generation.RemoteStatusQueued,
	}, nil
}

func (driver *lateDownloadDriver) GetTask(ctx context.Context, _ generation.Connection, remoteID string) (generation.RemoteTask, error) {
	status := generation.RemoteStatusQueued
	if value := driver.status.Load(); value != nil {
		status = value.(generation.RemoteStatus)
	}
	select {
	case driver.statusReturned <- struct{}{}:
	default:
	}
	return generation.RemoteTask{RemoteTaskID: remoteID, Status: status}, nil
}

func (driver *lateDownloadDriver) Download(ctx context.Context, _ generation.Connection, _ string, _ *generation.RemoteOutput) (*generation.MediaOutput, error) {
	driver.downloads.Add(1)
	driver.downloadOnce.Do(func() { close(driver.entered) })
	<-driver.gate
	return &generation.MediaOutput{
		Body: driver.body, Name: "late.png", MIMEType: "image/png",
		Release: func() { driver.releases.Add(1) },
	}, nil
}

func (driver *lateDownloadDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *lateDownloadDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func TestAbandonClosesLateDownloadMediaOnce(test *testing.T) {
	driver := &lateDownloadDriver{
		entered: make(chan struct{}), gate: make(chan struct{}),
		body: &trackedBody{}, statusReturned: make(chan struct{}, 16),
	}
	driver.status.Store(generation.RemoteStatusQueued)
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	release := gateReleaser(test, driver.gate)
	task := submitImageTaskWithNode(test, fixture, "project")
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	driver.status.Store(generation.RemoteStatusCompleted)
	select {
	case <-driver.entered:
	case <-waitDeadline(test):
		test.Fatal("timed out waiting for download")
	}
	if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	release()
	deadline := time.Now().Add(3 * time.Second)
	for driver.body.closes.Load() != 1 || driver.releases.Load() != 1 {
		if time.Now().After(deadline) {
			test.Fatalf("body closes=%d releases=%d",
				driver.body.closes.Load(), driver.releases.Load())
		}
		time.Sleep(5 * time.Millisecond)
	}
	current, err := fixture.catalog.GetTask(fixture.ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.Status != generation.TaskStatusAbandoned || driver.body.reads.Load() != 0 ||
		driver.downloads.Load() != 1 || countRows(test, fixture, "generation_versions") != 0 ||
		countRows(test, fixture, "project_assets") != 0 {
		test.Fatalf("late download task=%#v reads=%d downloads=%d versions=%d assets=%d",
			current, driver.body.reads.Load(), driver.downloads.Load(),
			countRows(test, fixture, "generation_versions"),
			countRows(test, fixture, "project_assets"))
	}
}
