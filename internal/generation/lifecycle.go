package generation

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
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
	textIDs := make([]string, 0, len(engine.textStreams))
	for taskID := range engine.textStreams {
		textIDs = append(textIDs, taskID)
	}
	engine.mu.Unlock()
	sort.Strings(textIDs)
	engine.WakeDispatch()
	for _, taskID := range textIDs {
		engine.settleTextStreamForQuit(taskID)
	}
	return nil
}

// settleTextStreamForQuit 先取消流并由独立 dbCtx 同步落盘 failed，写库成功后才关闭会话
func (engine *taskEngine) settleTextStreamForQuit(taskID string) {
	service := engine.service
	if service == nil || service.store == nil {
		return
	}
	var (
		summary TaskSummary
		changed bool
	)
	func() {
		unlock := engine.lockTask(taskID)
		defer unlock()
		session := engine.textStreamFor(taskID)
		if session == nil {
			return
		}
		session.mu.Lock()
		if session.phase == TextStreamPhaseClosed {
			session.mu.Unlock()
			return
		}
		_, cancel := session.claimStopLocked()
		session.mu.Unlock()
		if cancel != nil {
			cancel()
		}
		dbCtx, dbCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer dbCancel()
		err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
			current, err := service.loadTaskRecord(writeCtx, taskID)
			if err != nil {
				return err
			}
			if current.NodeKind != NodeKindText || current.Status != TaskStatusRunning {
				return nil
			}
			now := time.Now().UnixMilli()
			results, err := service.store.Transaction(writeCtx, []sqlite.Statement{
				{
					SQL: `DELETE FROM generation_task_inputs
						WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND status='running')`,
					Args: []any{taskID, taskID},
				},
				{
					SQL: `UPDATE generation_tasks
						SET status=?, finish_reason='', error_code=?, error_params='{}',
							next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
						WHERE id=? AND status='running'`,
					Args: []any{string(TaskStatusFailed), "text_stream_interrupted", now, now, taskID},
				},
			})
			if err != nil {
				return err
			}
			if len(results) < 2 || results[1].Changes != 1 {
				return nil
			}
			current.Status = TaskStatusFailed
			current.FinishReason = ""
			current.ErrorCode = "text_stream_interrupted"
			current.ErrorParams = map[string]string{}
			current.NextPollAt = 0
			current.PollFailCount = 0
			current.FinishedAt = now
			current.UpdatedAt = now
			summary = service.presentTaskSummary(current)
			changed = true
			return nil
		})
		if err != nil || !changed {
			return
		}
		engine.closeAndDetachTextStream(session)
	}()
	if changed {
		service.publishTask(summary, "updated", false)
	}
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
