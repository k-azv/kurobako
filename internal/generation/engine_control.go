package generation

import (
	"context"
	"fmt"
	"slices"

	"github.com/egoist/mygo/plugins/sqlite"
)

func (service *Service) WithdrawTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	unlock := service.tasks.lockTask(taskID)
	defer unlock()
	var summary TaskSummary
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		record, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		actions := ProjectAllowedActions(record, service.isReadOnlyProtected(), textStopActionEnabled)
		if !slices.Contains(actions, TaskActionWithdraw) {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		now := service.tasks.nowMs()
		results, err := service.store.Transaction(writeCtx, []sqlite.Statement{
			{
				SQL: `DELETE FROM generation_task_inputs
					WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND status='pending')`,
				Args: []any{taskID, taskID},
			},
			{
				SQL: `UPDATE generation_tasks
					SET status=?, updated_at=?, finished_at=?
					WHERE id=? AND status='pending'`,
				Args: []any{string(TaskStatusCancelled), now, now, taskID},
			},
		})
		if err != nil {
			return err
		}
		if len(results) < 2 || results[1].Changes != 1 {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		record.Status = TaskStatusCancelled
		record.UpdatedAt = now
		record.FinishedAt = now
		summary = service.presentTaskSummary(record)
		return nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	service.publishTask(summary, "updated", false)
	return summary, nil
}

func (service *Service) AbandonTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	unlock := service.tasks.lockTask(taskID)
	defer unlock()
	var summary TaskSummary
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		record, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		actions := ProjectAllowedActions(record, service.isReadOnlyProtected(), textStopActionEnabled)
		if !slices.Contains(actions, TaskActionAbandon) {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		now := service.tasks.nowMs()
		const match = `status IN ('queued','running','archiving','uncertain') AND node_kind != 'text'`
		results, err := service.store.Transaction(writeCtx, []sqlite.Statement{
			{
				SQL: `DELETE FROM generation_task_inputs
					WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND ` + match + `)`,
				Args: []any{taskID, taskID},
			},
			{
				SQL: `UPDATE generation_tasks
					SET status=?, next_poll_at=0, updated_at=?, finished_at=?
					WHERE id=? AND ` + match,
				Args: []any{string(TaskStatusAbandoned), now, now, taskID},
			},
		})
		if err != nil {
			return err
		}
		if len(results) < 2 || results[1].Changes != 1 {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		record.Status = TaskStatusAbandoned
		record.NextPollAt = 0
		record.UpdatedAt = now
		record.FinishedAt = now
		summary = service.presentTaskSummary(record)
		return nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	service.publishTask(summary, "updated", false)
	service.tasks.cancelActiveDownload(taskID)
	return summary, nil
}

// 工单 23 仅建立 AllowedActions 权威门禁；远端取消核验随工单 25 接入。
func (service *Service) CancelTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	unlock := service.tasks.lockTask(taskID)
	defer unlock()
	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	actions := ProjectAllowedActions(record, service.isReadOnlyProtected(), textStopActionEnabled)
	if !slices.Contains(actions, TaskActionCancel) {
		return TaskSummary{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}
	return TaskSummary{}, ErrExecutionDriverUnavailable
}

// 工单 23 仅建立 AllowedActions 权威门禁；立即远端回查随工单 25 接入。
func (service *Service) RefreshTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	unlock := service.tasks.lockTask(taskID)
	defer unlock()
	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	actions := ProjectAllowedActions(record, service.isReadOnlyProtected(), textStopActionEnabled)
	if !slices.Contains(actions, TaskActionRefresh) {
		return TaskSummary{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}
	return TaskSummary{}, ErrExecutionDriverUnavailable
}
