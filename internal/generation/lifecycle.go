package generation

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// ActiveLocalTaskStatuses are the task states that represent work the local
// application currently owns. An uncertain task waits for an explicit user
// decision and does not block quitting.
var ActiveLocalTaskStatuses = []TaskStatus{
	TaskStatusLocalQueued,
	TaskStatusSubmitting,
	TaskStatusQueued,
	TaskStatusRunning,
	TaskStatusDownloadingArchiving,
}

func activeLocalStatusList() string {
	quoted := make([]string, len(ActiveLocalTaskStatuses))
	for index, status := range ActiveLocalTaskStatuses {
		quoted[index] = "'" + string(status) + "'"
	}
	return strings.Join(quoted, ",")
}

// ActiveLocalTaskCount counts tasks that still occupy the local scheduler or
// a remote execution slot. Uncertain and terminal tasks are excluded.
func (service *Service) ActiveLocalTaskCount(ctx context.Context) (int, error) {
	if service == nil || service.store == nil {
		return 0, fmt.Errorf("generation: task engine is unavailable")
	}
	rows, err := service.store.Query(ctx, `SELECT COUNT(*) FROM generation_tasks
		WHERE status IN (`+activeLocalStatusList()+`)`)
	if err != nil {
		return 0, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		return 0, fmt.Errorf("generation: expected one active task count row")
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		return 0, fmt.Errorf("generation: active task count has type %T", rows.Values[0][0])
	}
	return int(count), nil
}

// PauseForQuit rejects new submissions and dispatches, then waits briefly for
// submissions already reaching a provider to persist their remote task id.
func (service *Service) PauseForQuit(ctx context.Context, graceTimeout time.Duration) error {
	if service == nil || service.tasks == nil {
		return ErrTaskEngineNotStarted
	}
	if ctx == nil {
		ctx = context.Background()
	}
	engine := service.tasks
	engine.mu.Lock()
	if !engine.started || engine.closed {
		engine.mu.Unlock()
		return ErrTaskEngineNotStarted
	}
	engine.paused = true
	idle := engine.submittingIdle
	engine.mu.Unlock()
	if graceTimeout <= 0 || idle == nil {
		return nil
	}
	timer := time.NewTimer(graceTimeout)
	defer timer.Stop()
	select {
	case <-idle:
		return nil
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ResumeFromQuit re-enables submission and wakes the dispatcher after a failed
// quit-save phase.
func (service *Service) ResumeFromQuit() {
	if service == nil || service.tasks == nil {
		return
	}
	engine := service.tasks
	engine.mu.Lock()
	if engine.closed || !engine.paused {
		engine.mu.Unlock()
		return
	}
	engine.paused = false
	engine.mu.Unlock()
	select {
	case engine.notify <- struct{}{}:
	default:
	}
}
