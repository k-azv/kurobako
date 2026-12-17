package generation

import (
	"context"
	"fmt"
	"time"
)

func (service *Service) ActiveLocalTaskCount(ctx context.Context) (int, error) {
	if service == nil || service.store == nil {
		return 0, fmt.Errorf("generation: task engine is unavailable")
	}
	rows, err := service.store.Query(ctx, `SELECT COUNT(*) FROM generation_tasks
		WHERE status IN (`+taskStatusSQL(statusActive)+`)`)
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

func (service *Service) PauseForQuit(ctx context.Context, graceTimeout time.Duration) error {
	if service == nil || service.tasks == nil {
		return ErrTaskEngineNotStarted
	}
	engine := service.tasks
	engine.mu.Lock()
	if !engine.started || engine.closed {
		engine.mu.Unlock()
		return ErrTaskEngineNotStarted
	}
	engine.paused = true
	engine.mu.Unlock()
	engine.WakeDispatch()
	return nil
}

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
	engine.seedArchiveQueue()
	engine.WakeDispatch()
}
