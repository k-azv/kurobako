package generation

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) WithdrawTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	unlock := service.tasks.lockTask(taskID)
	defer unlock()
	var (
		summary   TaskSummary
		reclaimed []string
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		record, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		actions := ProjectAllowedActions(record, service.projectionContextInTx(writeCtx, record))
		if !slices.Contains(actions, TaskActionWithdraw) || record.Status != TaskStatusPending {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		candidates := service.loadTaskInputAssetIDs(writeCtx, taskID)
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
		reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		record.Status = TaskStatusCancelled
		record.UpdatedAt = now
		record.FinishedAt = now
		summary = service.presentTaskSummaryCtx(writeCtx, record)
		return nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	service.publishDeletedAssets(reclaimed)
	service.publishTask(summary, "updated", false)
	return summary, nil
}

func (service *Service) AbandonTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	unlock := service.tasks.lockTask(taskID)
	defer unlock()
	var (
		summary   TaskSummary
		reclaimed []string
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		record, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		actions := ProjectAllowedActions(record, service.actionProjectionContext(record, false, false))
		if !slices.Contains(actions, TaskActionAbandon) {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		switch record.Status {
		case TaskStatusQueued, TaskStatusRunning, TaskStatusArchiving, TaskStatusUncertain:
		default:
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		candidates := service.loadTaskInputAssetIDs(writeCtx, taskID)
		now := service.tasks.nowMs()
		record.Status = TaskStatusAbandoned
		record.NextPollAt = 0
		record.UpdatedAt = now
		record.FinishedAt = now
		stmt, err := updateTaskStatement(record)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(writeCtx, []sqlite.Statement{
			deleteTaskInputsStatement(taskID),
			stmt,
		}); err != nil {
			return err
		}
		reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		summary = service.presentTaskSummaryCtx(writeCtx, record)
		return nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	service.publishDeletedAssets(reclaimed)
	service.publishTask(summary, "updated", false)
	service.tasks.cancelTaskDownload(taskID)
	return summary, nil
}

func (service *Service) CancelTask(ctx context.Context, taskID string) (CancelTaskResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return CancelTaskResult{}, ErrTaskNotFound
	}
	engine := service.tasks
	unlock := engine.lockTask(taskID)
	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		unlock()
		return CancelTaskResult{}, err
	}
	if record.DriverKind == TaskDriverLocal {
		unlock()
		return engine.cancelLocalTask(ctx, taskID)
	}
	actions := ProjectAllowedActions(record, service.actionProjectionContext(record, false, false))
	if !slices.Contains(actions, TaskActionCancel) {
		unlock()
		return CancelTaskResult{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}
	expectedRemoteTaskID := strings.TrimSpace(record.RemoteTaskID)
	resolved, protocol, preErr := service.mediaProtocolForSnapshot(record.Snapshot)
	if preErr != nil {
		unlock()
		return CancelTaskResult{}, ErrExecutionDriverUnavailable
	}
	canceller, ok := protocol.(TaskCanceller)
	if !ok || isNilValue(canceller) {
		unlock()
		return CancelTaskResult{}, ErrExecutionDriverUnavailable
	}
	poller, _ := protocol.(AsyncPoller)
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		summary, changed := engine.settleTaskUncertain(
			record.ID, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			expectedRemoteTaskID, "", CodeProviderMissing, nil, nil,
		)
		unlock()
		if !changed {
			return engine.cancelResultAfterCASMiss(ctx, taskID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	}
	conn := service.mediaConnectionForRecord(record, provider, resolved)
	unlock()
	return engine.cancelSingleRemoteTask(ctx, record, resolved, canceller, poller, conn)
}

func (service *Service) RefreshTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	engine := service.tasks
	unlock := engine.lockTask(taskID)
	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		unlock()
		return TaskSummary{}, err
	}
	actions := ProjectAllowedActions(record, service.actionProjectionContext(record, false, false))
	if !slices.Contains(actions, TaskActionRefresh) || !record.HasRemoteLocator() {
		unlock()
		return TaskSummary{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}
	unlock()
	if strings.TrimSpace(record.RemoteTaskID) != "" {
		return engine.refreshRemoteTask(ctx, record)
	}
	if record.Status == TaskStatusUncertain && record.RemoteMeta.DirectOutput != nil &&
		strings.TrimSpace(record.RemoteMeta.DirectOutput.URL) != "" {
		return engine.refreshDirectOutputTask(ctx, record.ID, record.BatchID, record.ProviderID)
	}
	return TaskSummary{}, fmt.Errorf("%w: %s has no remote locator", ErrTaskStateConflict, taskID)
}

func (service *Service) projectionContextInTx(ctx context.Context, record TaskRecord) ActionProjectionContext {
	pendingBatchCoalesced := false
	if record.Status == TaskStatusPending && record.BatchID != "" && record.DriverKind != TaskDriverLocal &&
		record.NodeKind != NodeKindText && service.maxNativeBatchForBinding(record.NodeKind, record.Snapshot.Binding) > 1 {
		rows, err := service.store.Query(ctx, `SELECT COUNT(*) FROM generation_tasks WHERE batch_id != '' AND batch_id=? AND status='pending'`, record.BatchID)
		if err == nil && len(rows.Values) == 1 && len(rows.Values[0]) == 1 {
			if cnt, ok := rows.Values[0][0].(int64); ok && cnt >= 2 {
				pendingBatchCoalesced = true
			}
		}
	}
	return service.actionProjectionContext(record, false, pendingBatchCoalesced)
}

func aggregateCancelOutcome(outcomes []CancelOutcome) CancelOutcome {
	if len(outcomes) == 0 {
		return CancelOutcomeCancelled
	}
	var hasCancelled, hasCompleted, hasAccepted, hasUnsupported bool
	for _, outcome := range outcomes {
		switch outcome {
		case CancelOutcomeAccepted:
			hasAccepted = true
		case CancelOutcomeAlreadyCompleted:
			hasCompleted = true
		case CancelOutcomeCancelled:
			hasCancelled = true
		default:
			hasUnsupported = true
		}
	}
	switch {
	case hasAccepted:
		return CancelOutcomeAccepted
	case hasUnsupported:
		return CancelOutcomeUnsupportedInState
	case hasCompleted && !hasCancelled:
		return CancelOutcomeAlreadyCompleted
	case hasCancelled && !hasCompleted:
		return CancelOutcomeCancelled
	default:
		return CancelOutcomeUnsupportedInState
	}
}

func (engine *taskEngine) cancelSingleRemoteTask(
	ctx context.Context,
	record TaskRecord,
	resolved ResolvedMediaBinding,
	canceller TaskCanceller,
	poller AsyncPoller,
	conn Connection,
) (CancelTaskResult, error) {
	expectedRemoteTaskID := strings.TrimSpace(record.RemoteTaskID)
	handle := RemoteHandle{
		ID:   expectedRemoteTaskID,
		Meta: cloneStringMap(record.RemoteMeta.HandleMeta),
	}
	// 严禁在持有 lockTask 期间执行远端 Cancel HTTP 请求
	cancelCtx, cancel := context.WithTimeout(ctx, mediaCancelTimeout)
	response, cancelErr := canceller.Cancel(cancelCtx, conn, handle)
	cancel()
	if cancelErr != nil {
		if ctx.Err() != nil {
			return CancelTaskResult{}, ctx.Err()
		}
		return CancelTaskResult{}, cancelErr
	}

	switch response.Outcome {
	case CancelOutcomeCancelled:
		unlock := engine.lockTask(record.ID)
		code, params := pollResultErrorCode(response.Error, "")
		summary, ok := engine.settleTaskTerminal(
			record.ID, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, expectedRemoteTaskID,
			TaskStatusCancelled, "", code, params,
		)
		unlock()
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: summary}, nil
	case CancelOutcomeAlreadyCompleted:
		unlock := engine.lockTask(record.ID)
		summary, ok := engine.completeArchivingTask(
			record.ID, record.BatchID, record.ProviderID, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			expectedRemoteTaskID, response.Progress, response.UpdatedMeta,
		)
		unlock()
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeAlreadyCompleted, Task: summary}, nil
	case CancelOutcomeUnsupportedInState:
		unlock := engine.lockTask(record.ID)
		res, err := engine.finishCancelUnsupported(ctx, record, expectedRemoteTaskID, response)
		unlock()
		return res, err
	case CancelOutcomeAccepted:
		if isNilValue(poller) {
			unlock := engine.lockTask(record.ID)
			summary, ok := engine.settleTaskUncertain(
				record.ID, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, expectedRemoteTaskID, "",
				codeCancelTimeout, nil, nil,
			)
			unlock()
			if !ok {
				return engine.cancelResultAfterCASMiss(ctx, record.ID)
			}
			return CancelTaskResult{Outcome: CancelOutcomeAccepted, Task: summary}, nil
		}
		return engine.verifyCancelledTask(ctx, record, expectedRemoteTaskID, resolved, poller)
	default:
		return CancelTaskResult{}, ErrExecutionDriverUnavailable
	}
}

func (engine *taskEngine) finishCancelUnsupported(
	ctx context.Context,
	record TaskRecord,
	expectedRemoteTaskID string,
	response CancelResponse,
) (CancelTaskResult, error) {
	expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
	switch response.RemoteStatus {
	case RemoteStatusFailed:
		code, params := pollResultErrorCode(response.Error, codeRemoteTaskFailed)
		summary, ok := engine.settleTaskTerminal(
			record.ID, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	case RemoteStatusNotFound:
		code, params := pollResultErrorCode(response.Error, codeRemoteTaskNotFound)
		summary, ok := engine.settleTaskTerminal(
			record.ID, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	case RemoteStatusCancelled:
		code, params := pollResultErrorCode(response.Error, "")
		summary, ok := engine.settleTaskTerminal(
			record.ID, expected, expectedRemoteTaskID, TaskStatusCancelled, "", code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: summary}, nil
	case RemoteStatusCompleted:
		summary, ok := engine.completeArchivingTask(
			record.ID, record.BatchID, record.ProviderID, expected, expectedRemoteTaskID,
			response.Progress, response.UpdatedMeta,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeAlreadyCompleted, Task: summary}, nil
	}
	summary, ok := engine.persistCancelUnsupported(record.ID, expectedRemoteTaskID, response)
	if !ok {
		return engine.cancelResultAfterCASMiss(ctx, record.ID)
	}
	return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
}

func (engine *taskEngine) persistCancelUnsupported(
	taskID, expectedRemoteTaskID string,
	response CancelResponse,
) (TaskSummary, bool) {
	observable := false
	summary, applied, _ := engine.mutateTaskTx(taskID, false, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
		if (current.Status != TaskStatusQueued && current.Status != TaskStatusRunning) ||
			!remoteTaskIDMatches(*current, expectedRemoteTaskID) {
			return false, nil, nil
		}
		nextStatus := current.Status
		switch response.RemoteStatus {
		case RemoteStatusQueued:
			nextStatus = TaskStatusQueued
		case RemoteStatusRunning:
			nextStatus = TaskStatusRunning
		}
		progress := current.Progress
		if response.Progress > 0 {
			progress = clampProgress(response.Progress)
		}
		meta := mergeRemoteMeta(current.RemoteMeta, response.UpdatedMeta)
		if _, err := json.Marshal(meta); err != nil {
			return false, nil, err
		}
		nextPollAt := current.NextPollAt
		if nextPollAt <= 0 {
			delay := pollDelayFor(now, current.CreatedAt, 0)
			nextPollAt = now + delay.Milliseconds()
			if nextPollAt <= now {
				nextPollAt = now + 1
			}
		}
		observable = nextStatus != current.Status || progress != current.Progress ||
			!maps.Equal(meta.HandleMeta, current.RemoteMeta.HandleMeta) ||
			(meta.DirectOutput == nil) != (current.RemoteMeta.DirectOutput == nil) ||
			current.PollFailCount != 0
		updatedAt := current.UpdatedAt
		if observable {
			updatedAt = now
		}
		current.Status = nextStatus
		current.Progress = progress
		current.RemoteMeta = meta
		current.HasDirectOutput = meta.DirectOutput != nil && strings.TrimSpace(meta.DirectOutput.URL) != ""
		current.NextPollAt = nextPollAt
		current.PollFailCount = 0
		current.UpdatedAt = updatedAt
		return true, nil, nil
	})
	if applied && observable {
		engine.service.publishTask(summary, "updated", false)
	}
	return summary, applied
}

func (engine *taskEngine) verifyCancelledTask(
	ctx context.Context,
	record TaskRecord,
	expectedRemoteTaskID string,
	resolved ResolvedMediaBinding,
	poller AsyncPoller,
) (CancelTaskResult, error) {
	service := engine.service
	window := engine.options.CancelVerifyWindow
	if window <= 0 {
		window = 15 * time.Second
	}
	deadlineMs := engine.nowMs() + window.Milliseconds()

	var stateChanged <-chan struct{}
	if service.changes != nil {
		ch := make(chan struct{}, 1)
		unsub := service.changes.Subscribe(func(change platform.Change) {
			if change.Resource == platform.TaskResource && change.ID == record.ID {
				select {
				case ch <- struct{}{}:
				default:
				}
			}
		})
		defer unsub()
		stateChanged = ch
	}

	interval := time.Second
	expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
	for {
		current, err := service.loadTaskRecord(ctx, record.ID)
		if err != nil {
			return CancelTaskResult{}, err
		}
		if (current.Status != TaskStatusQueued && current.Status != TaskStatusRunning) ||
			!remoteTaskIDMatches(current, expectedRemoteTaskID) {
			return service.cancelResultForRecord(ctx, current), nil
		}
		if err := ctx.Err(); err != nil {
			return CancelTaskResult{}, err
		}
		now := engine.nowMs()
		if now >= deadlineMs {
			break
		}
		remaining := time.Duration(deadlineMs-now) * time.Millisecond
		pollTimeout := remaining
		if pollTimeout > mediaPollTimeout {
			pollTimeout = mediaPollTimeout
		}
		if pollTimeout <= 0 {
			break
		}
		provider, ok := service.providerCopy(current.ProviderID)
		if !ok {
			unlock := engine.lockTask(current.ID)
			summary, changed := engine.settleTaskUncertain(
				current.ID, expected, expectedRemoteTaskID, "", CodeProviderMissing, nil, nil,
			)
			unlock()
			if !changed {
				return engine.cancelResultAfterCASMiss(ctx, record.ID)
			}
			return CancelTaskResult{Outcome: CancelOutcomeAccepted, Task: summary}, nil
		}
		conn := service.mediaConnectionForRecord(current, provider, resolved)
		handle := RemoteHandle{
			ID:   expectedRemoteTaskID,
			Meta: cloneStringMap(current.RemoteMeta.HandleMeta),
		}
		pollCtx, pollCancel := context.WithTimeout(ctx, pollTimeout)
		result, pollErr := poller.Poll(pollCtx, conn, handle)
		pollCancel()
		if err := ctx.Err(); err != nil {
			return CancelTaskResult{}, err
		}
		if pollErr == nil {
			switch result.Status {
			case RemoteStatusCancelled:
				unlock := engine.lockTask(current.ID)
				code, params := pollResultErrorCode(result.Error, "")
				summary, applied := engine.settleTaskTerminal(
					current.ID, expected, expectedRemoteTaskID, TaskStatusCancelled, "", code, params,
				)
				unlock()
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID)
				}
				return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: summary}, nil
			case RemoteStatusCompleted:
				unlock := engine.lockTask(current.ID)
				summary, applied := engine.completeArchivingTask(
					current.ID, current.BatchID, current.ProviderID, expected, expectedRemoteTaskID,
					result.Progress, result.UpdatedMeta,
				)
				unlock()
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID)
				}
				return CancelTaskResult{Outcome: CancelOutcomeAlreadyCompleted, Task: summary}, nil
			case RemoteStatusFailed:
				unlock := engine.lockTask(current.ID)
				code, params := pollResultErrorCode(result.Error, codeRemoteTaskFailed)
				summary, applied := engine.settleTaskTerminal(
					current.ID, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params,
				)
				unlock()
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID)
				}
				return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
			case RemoteStatusNotFound:
				unlock := engine.lockTask(current.ID)
				code, params := pollResultErrorCode(result.Error, codeRemoteTaskNotFound)
				summary, applied := engine.settleTaskTerminal(
					current.ID, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params,
				)
				unlock()
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID)
				}
				return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
			}
		}
		latest, err := service.loadTaskRecord(ctx, record.ID)
		if err != nil {
			return CancelTaskResult{}, err
		}
		if (latest.Status != TaskStatusQueued && latest.Status != TaskStatusRunning) ||
			!remoteTaskIDMatches(latest, expectedRemoteTaskID) {
			return service.cancelResultForRecord(ctx, latest), nil
		}
		now = engine.nowMs()
		if now >= deadlineMs {
			break
		}
		remaining = time.Duration(deadlineMs-now) * time.Millisecond
		wait := interval
		if wait > remaining {
			wait = remaining
		}
		if wait <= 0 {
			break
		}
		timer := engine.after(wait)
		select {
		case <-timer:
		case <-stateChanged:
		case <-ctx.Done():
			return CancelTaskResult{}, ctx.Err()
		}
		if interval < 2*time.Second {
			interval = 2 * time.Second
		}
	}

	latest, err := service.loadTaskRecord(ctx, record.ID)
	if err != nil {
		return CancelTaskResult{}, err
	}
	if (latest.Status != TaskStatusQueued && latest.Status != TaskStatusRunning) ||
		!remoteTaskIDMatches(latest, expectedRemoteTaskID) {
		return service.cancelResultForRecord(ctx, latest), nil
	}
	if err := ctx.Err(); err != nil {
		return CancelTaskResult{}, err
	}
	unlock := engine.lockTask(latest.ID)
	summary, applied := engine.settleTaskUncertain(
		latest.ID, expected, expectedRemoteTaskID, "", codeCancelTimeout, nil, nil,
	)
	unlock()
	if !applied {
		return engine.cancelResultAfterCASMiss(ctx, record.ID)
	}
	return CancelTaskResult{Outcome: CancelOutcomeAccepted, Task: summary}, nil
}

func (service *Service) cancelResultForRecord(ctx context.Context, record TaskRecord) CancelTaskResult {
	outcome := CancelOutcomeUnsupportedInState
	switch record.Status {
	case TaskStatusCancelled:
		outcome = CancelOutcomeCancelled
	case TaskStatusArchiving, TaskStatusSucceeded:
		outcome = CancelOutcomeAlreadyCompleted
	case TaskStatusUncertain:
		if record.ErrorCode == codeCancelTimeout {
			outcome = CancelOutcomeAccepted
		}
	}
	return CancelTaskResult{Outcome: outcome, Task: service.presentTaskSummaryCtx(ctx, record)}
}

func (engine *taskEngine) cancelResultAfterCASMiss(ctx context.Context, taskID string) (CancelTaskResult, error) {
	current, err := engine.service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return CancelTaskResult{}, err
	}
	return engine.service.cancelResultForRecord(ctx, current), nil
}

func (engine *taskEngine) refreshRemoteTask(ctx context.Context, record TaskRecord) (TaskSummary, error) {
	service := engine.service
	resolved, poller, err := service.asyncPollerForSnapshot(record.Snapshot)
	if err != nil {
		return TaskSummary{}, ErrExecutionDriverUnavailable
	}
	expectedRemoteTaskID := strings.TrimSpace(record.RemoteTaskID)
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		summary, changed := engine.settleTaskUncertain(
			record.ID, []TaskStatus{TaskStatusQueued, TaskStatusRunning, TaskStatusUncertain},
			expectedRemoteTaskID, "", CodeProviderMissing, nil, nil,
		)
		if changed {
			return summary, nil
		}
		current, loadErr := service.loadTaskRecord(ctx, record.ID)
		if loadErr != nil {
			return TaskSummary{}, loadErr
		}
		return service.presentTaskSummaryCtx(ctx, current), nil
	}
	conn := service.mediaConnectionForRecord(record, provider, resolved)
	handle := RemoteHandle{
		ID:   expectedRemoteTaskID,
		Meta: cloneStringMap(record.RemoteMeta.HandleMeta),
	}
	// 严禁在持有 lockTask 期间执行远端 Poll HTTP 请求
	pollCtx, cancel := context.WithTimeout(ctx, mediaPollTimeout)
	result, pollErr := poller.Poll(pollCtx, conn, handle)
	cancel()
	if err := ctx.Err(); err != nil {
		return TaskSummary{}, err
	}
	unlock := engine.lockTask(record.ID)
	defer unlock()
	if pollErr != nil {
		if record.Status != TaskStatusUncertain {
			engine.handleTaskPollError(record.ID, expectedRemoteTaskID, pollErr)
		}
		return TaskSummary{}, pollErr
	}
	if record.Status == TaskStatusUncertain {
		summary, applied := engine.applyRefreshUncertainTask(record.ID, record.BatchID, record.ProviderID, expectedRemoteTaskID, result)
		if applied {
			engine.WakeDispatch()
			return summary, nil
		}
		current, loadErr := service.loadTaskRecord(ctx, record.ID)
		if loadErr != nil {
			return TaskSummary{}, loadErr
		}
		return service.presentTaskSummaryCtx(ctx, current), nil
	}
	engine.applyTaskPollResult(record.ID, record.BatchID, record.ProviderID, expectedRemoteTaskID, result)
	engine.WakeDispatch()
	current, loadErr := service.loadTaskRecord(ctx, record.ID)
	if loadErr != nil {
		return TaskSummary{}, loadErr
	}
	return service.presentTaskSummaryCtx(ctx, current), nil
}

func (engine *taskEngine) applyRefreshUncertainTask(taskID, batchID, providerID, expectedRemoteTaskID string, result PollResult) (TaskSummary, bool) {
	expected := []TaskStatus{TaskStatusUncertain}
	switch result.Status {
	case RemoteStatusCompleted:
		return engine.completeArchivingTask(taskID, batchID, providerID, expected, expectedRemoteTaskID, result.Progress, result.UpdatedMeta)
	case RemoteStatusCancelled:
		code, params := pollResultErrorCode(result.Error, "")
		return engine.settleTaskTerminal(taskID, expected, expectedRemoteTaskID, TaskStatusCancelled, "", code, params)
	case RemoteStatusFailed:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskFailed)
		return engine.settleTaskTerminal(taskID, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params)
	case RemoteStatusNotFound:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskNotFound)
		return engine.settleTaskTerminal(taskID, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params)
	case RemoteStatusQueued, RemoteStatusRunning:
		nextStatus := TaskStatusQueued
		if result.Status == RemoteStatusRunning {
			nextStatus = TaskStatusRunning
		}
		summary, ok, _ := engine.mutateTaskTx(taskID, true, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
			if current.Status != TaskStatusUncertain || !remoteTaskIDMatches(*current, expectedRemoteTaskID) {
				return false, nil, nil
			}
			meta := mergeRemoteMeta(current.RemoteMeta, result.UpdatedMeta)
			if _, err := json.Marshal(meta); err != nil {
				return false, nil, err
			}
			if result.Progress > 0 {
				current.Progress = clampProgress(result.Progress)
			}
			delay := pollDelayFor(now, current.CreatedAt, result.NextPollAfter)
			nextPollAt := now + delay.Milliseconds()
			if nextPollAt <= now {
				nextPollAt = now + 1
			}
			current.Status = nextStatus
			current.SubmitEvidence = SubmitEvidenceAccepted
			current.RemoteMeta = meta
			current.HasDirectOutput = meta.DirectOutput != nil && strings.TrimSpace(meta.DirectOutput.URL) != ""
			current.NextPollAt = nextPollAt
			current.PollFailCount = 0
			current.ErrorCode = ""
			current.ErrorParams = map[string]string{}
			current.UpdatedAt = now
			return true, nil, nil
		})
		return summary, ok
	default:
		current, err := engine.service.loadTaskRecord(context.Background(), taskID)
		if err != nil {
			return TaskSummary{}, false
		}
		return engine.service.presentTaskSummaryCtx(context.Background(), current), true
	}
}

func (engine *taskEngine) refreshDirectOutputTask(ctx context.Context, taskID, batchID, providerID string) (TaskSummary, error) {
	summary, ok, err := engine.mutateTaskTx(taskID, true, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
		if current.Status != TaskStatusUncertain {
			return false, nil, nil
		}
		current.Status = TaskStatusArchiving
		current.SubmitEvidence = SubmitEvidenceAccepted
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.ErrorCode = ""
		current.ErrorParams = map[string]string{}
		current.UpdatedAt = now
		return true, nil, nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	if !ok {
		current, loadErr := engine.service.loadTaskRecord(ctx, taskID)
		if loadErr != nil {
			return TaskSummary{}, loadErr
		}
		return engine.service.presentTaskSummaryCtx(ctx, current), nil
	}
	engine.enqueueTaskArchive(taskID, batchID, providerID)
	return summary, nil
}
