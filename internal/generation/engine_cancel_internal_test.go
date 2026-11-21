package generation

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type cancelDeadlineDriver struct {
	cancelCount atomic.Int64
}

func (driver *cancelDeadlineDriver) Submit(context.Context, Connection, ExecutionRequest) (SubmitResult, error) {
	return SubmitResult{}, errors.New("unexpected submit")
}

func (driver *cancelDeadlineDriver) GetTask(context.Context, Connection, string) (RemoteTask, error) {
	return RemoteTask{}, errors.New("unexpected status query")
}

func (driver *cancelDeadlineDriver) Download(context.Context, Connection, string, *RemoteOutput) (*MediaOutput, error) {
	return nil, errors.New("unexpected download")
}

func (driver *cancelDeadlineDriver) Cancel(context.Context, Connection, string) (CancelResult, error) {
	driver.cancelCount.Add(1)
	return CancelResult{Accepted: true}, nil
}

func (driver *cancelDeadlineDriver) StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error {
	return errors.New("unexpected text stream")
}

func TestExpiredCancelCommandAfterConnectionResolutionKeepsPolling(test *testing.T) {
	for _, scenario := range []struct {
		name       string
		resolveErr error
	}{
		{name: "resolution succeeds"},
		{name: "resolution fails", resolveErr: errors.New("late provider read")},
	} {
		scenario := scenario
		test.Run(scenario.name, func(test *testing.T) {
			ctx := context.Background()
			store, err := platform.OpenStore(ctx, ":memory:")
			if err != nil {
				test.Fatal(err)
			}
			test.Cleanup(func() { _ = store.Close() })
			migrations := append(asset.Migrations(), Migrations()...)
			if err := store.Migrate(ctx, migrations...); err != nil {
				test.Fatal(err)
			}
			changes := platform.NewChanges()
			test.Cleanup(changes.Close)
			service := New(store, changes, test.TempDir())
			now := time.Now().UnixMilli()
			if _, err := store.Transaction(ctx, []sqlite.Statement{{
				SQL: `INSERT INTO generation_tasks(
					id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
					remote_task_id,supports_cancel,created_at,updated_at
				) VALUES('boundary-task','project','node','image','queued','provider','image-01',
					'text-to-image','boundary-remote',1,?,?)`,
				Args: []any{now, now},
			}}); err != nil {
				test.Fatal(err)
			}
			job := &taskJob{id: "boundary-task", ctx: ctx}
			driver := &cancelDeadlineDriver{}
			entered := make(chan struct{})
			release := make(chan struct{})
			resolve := func(taskRecord) (Driver, Connection, error) {
				close(entered)
				<-release
				if scenario.resolveErr != nil {
					return nil, Connection{}, scenario.resolveErr
				}
				return driver, Connection{}, nil
			}
			deadline := time.Now().Add(40 * time.Millisecond)
			command := taskCommand{deadline: deadline, reply: make(chan taskCommandReply, 1)}
			result := make(chan bool, 1)
			go func() {
				result <- service.handleCancelCommandWith(job, command, resolve)
			}()
			select {
			case <-entered:
			case <-time.After(time.Second):
				test.Fatal("connection resolution did not start")
			}
			timer := time.NewTimer(time.Until(deadline) + 20*time.Millisecond)
			defer timer.Stop()
			<-timer.C
			close(release)
			select {
			case keepPolling := <-result:
				if !keepPolling {
					test.Fatal("expired command stopped ordinary polling")
				}
			case <-time.After(time.Second):
				test.Fatal("expired command did not return")
			}
			task, err := service.loadTaskRecord(ctx, job.id)
			if err != nil || task.Status != TaskStatusQueued {
				test.Fatalf("task after expired cancel = %#v, %v", task, err)
			}
			if driver.cancelCount.Load() != 0 {
				test.Fatalf("expired command issued %d remote cancels", driver.cancelCount.Load())
			}
			if len(command.reply) != 0 {
				test.Fatal("expired command replied to the caller")
			}
		})
	}
}
