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

func (service *Service) CancelTask(ctx context.Context, taskID string) (CancelTaskResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return CancelTaskResult{}, ErrTaskNotFound
	}
	engine := service.tasks
	unlock := engine.lockTask(taskID)
	defer unlock()

	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return CancelTaskResult{}, err
	}
	actions := ProjectAllowedActions(record, service.isReadOnlyProtected(), textStopActionEnabled)
	if !slices.Contains(actions, TaskActionCancel) {
		return CancelTaskResult{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}
	remoteID := strings.TrimSpace(record.RemoteTaskID)
	if remoteID == "" {
		return CancelTaskResult{}, fmt.Errorf("%w: %s has no remote task id", ErrTaskStateConflict, taskID)
	}
	resolved, protocol, err := service.mediaProtocolForSnapshot(record.Snapshot)
	if err != nil {
		return CancelTaskResult{}, ErrExecutionDriverUnavailable
	}
	canceller, ok := protocol.(TaskCanceller)
	if !ok || isNilValue(canceller) {
		return CancelTaskResult{}, ErrExecutionDriverUnavailable
	}
	poller, _ := protocol.(AsyncPoller)
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		summary, changed := engine.settleUncertainTask(
			record, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, record.SubmitEvidence,
			CodeProviderMissing, nil, nil,
		)
		if !changed {
			return engine.cancelResultAfterCASMiss(ctx, taskID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	}
	conn := service.mediaConnectionForRecord(record, provider, resolved)
	handle := RemoteHandle{ID: remoteID, Meta: cloneStringMap(record.RemoteMeta.HandleMeta)}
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
		code, params := pollResultErrorCode(response.Error, "")
		summary, ok := engine.settleTerminalTask(
			record, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			TaskStatusCancelled, record.SubmitEvidence, code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, taskID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: summary}, nil
	case CancelOutcomeAlreadyCompleted:
		summary, ok := engine.completeArchivingTask(
			record, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			response.Progress, response.UpdatedMeta,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, taskID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeAlreadyCompleted, Task: summary}, nil
	case CancelOutcomeUnsupportedInState:
		return engine.finishCancelUnsupported(ctx, record, response)
	case CancelOutcomeAccepted:
		if isNilValue(poller) {
			summary, ok := engine.settleUncertainTask(
				record, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, record.SubmitEvidence,
				codeCancelTimeout, nil, nil,
			)
			if !ok {
				return engine.cancelResultAfterCASMiss(ctx, taskID)
			}
			return CancelTaskResult{Outcome: CancelOutcomeAccepted, Task: summary}, nil
		}
		return engine.verifyCancelledTask(ctx, record, resolved, poller)
	default:
		return CancelTaskResult{}, ErrExecutionDriverUnavailable
	}
}

func (engine *taskEngine) finishCancelUnsupported(
	ctx context.Context,
	record TaskRecord,
	response CancelResponse,
) (CancelTaskResult, error) {
	expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
	switch response.RemoteStatus {
	case RemoteStatusFailed:
		code, params := pollResultErrorCode(response.Error, codeRemoteTaskFailed)
		summary, ok := engine.settleTerminalTask(
			record, expected, TaskStatusFailed, record.SubmitEvidence, code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	case RemoteStatusNotFound:
		code, params := pollResultErrorCode(response.Error, codeRemoteTaskNotFound)
		summary, ok := engine.settleTerminalTask(
			record, expected, TaskStatusFailed, record.SubmitEvidence, code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	case RemoteStatusCancelled:
		code, params := pollResultErrorCode(response.Error, "")
		summary, ok := engine.settleTerminalTask(
			record, expected, TaskStatusCancelled, record.SubmitEvidence, code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: summary}, nil
	case RemoteStatusCompleted:
		summary, ok := engine.completeArchivingTask(
			record, expected, response.Progress, response.UpdatedMeta,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID)
		}
		return CancelTaskResult{Outcome: CancelOutcomeAlreadyCompleted, Task: summary}, nil
	}
	summary, ok := engine.persistCancelUnsupported(record, response)
	if !ok {
		return engine.cancelResultAfterCASMiss(ctx, record.ID)
	}
	return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
}

func (engine *taskEngine) persistCancelUnsupported(
	record TaskRecord,
	response CancelResponse,
) (TaskSummary, bool) {
	nextStatus := record.Status
	switch response.RemoteStatus {
	case RemoteStatusQueued:
		nextStatus = TaskStatusQueued
	case RemoteStatusRunning:
		nextStatus = TaskStatusRunning
	}
	progress := record.Progress
	if response.Progress > 0 {
		progress = clampProgress(response.Progress)
	}
	meta := mergeRemoteMeta(record.RemoteMeta, response.UpdatedMeta)
	encodedMeta, err := json.Marshal(meta)
	if err != nil {
		return TaskSummary{}, false
	}
	now := engine.nowMs()
	nextPollAt := record.NextPollAt
	if nextPollAt <= 0 {
		delay := pollDelayFor(now, record.CreatedAt, 0)
		nextPollAt = now + delay.Milliseconds()
		if nextPollAt <= now {
			nextPollAt = now + 1
		}
	}
	observable := nextStatus != record.Status || progress != record.Progress ||
		!maps.Equal(meta.HandleMeta, record.RemoteMeta.HandleMeta) ||
		(meta.DirectOutput == nil) != (record.RemoteMeta.DirectOutput == nil) ||
		record.PollFailCount != 0
	updatedAt := record.UpdatedAt
	if observable {
		updatedAt = now
	}
	stmt := sqlite.Statement{
		SQL: `UPDATE generation_tasks
			SET status=?, progress=?, remote_meta_json=?, next_poll_at=?, poll_fail_count=0, updated_at=?
			WHERE id=? AND status IN ('queued','running')`,
		Args: []any{
			string(nextStatus), progress, string(encodedMeta), nextPollAt, updatedAt, record.ID,
		},
	}
	return engine.runTaskMutation(record, []sqlite.Statement{stmt}, 0, observable, func(rec *TaskRecord) {
		rec.Status = nextStatus
		rec.Progress = progress
		rec.RemoteMeta = meta
		rec.NextPollAt = nextPollAt
		rec.PollFailCount = 0
		rec.UpdatedAt = updatedAt
	})
}

func (engine *taskEngine) verifyCancelledTask(
	ctx context.Context,
	record TaskRecord,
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
	for {
		current, err := service.loadTaskRecord(ctx, record.ID)
		if err != nil {
			return CancelTaskResult{}, err
		}
		if current.Status != TaskStatusQueued && current.Status != TaskStatusRunning {
			return service.cancelResultForRecord(current), nil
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
			summary, changed := engine.settleUncertainTask(
				current, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, current.SubmitEvidence,
				CodeProviderMissing, nil, nil,
			)
			if !changed {
				return engine.cancelResultAfterCASMiss(ctx, record.ID)
			}
			return CancelTaskResult{Outcome: CancelOutcomeAccepted, Task: summary}, nil
		}
		conn := service.mediaConnectionForRecord(current, provider, resolved)
		handle := RemoteHandle{
			ID:   strings.TrimSpace(current.RemoteTaskID),
			Meta: cloneStringMap(current.RemoteMeta.HandleMeta),
		}
		pollCtx, pollCancel := context.WithTimeout(ctx, pollTimeout)
		result, pollErr := poller.Poll(pollCtx, conn, handle)
		pollCancel()
		if err := ctx.Err(); err != nil {
			return CancelTaskResult{}, err
		}
		if pollErr == nil {
			expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
			switch result.Status {
			case RemoteStatusCancelled:
				code, params := pollResultErrorCode(result.Error, "")
				summary, applied := engine.settleTerminalTask(
					current, expected, TaskStatusCancelled, current.SubmitEvidence, code, params,
				)
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID)
				}
				return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: summary}, nil
			case RemoteStatusCompleted:
				summary, applied := engine.completeArchivingTask(
					current, expected, result.Progress, result.UpdatedMeta,
				)
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID)
				}
				return CancelTaskResult{Outcome: CancelOutcomeAlreadyCompleted, Task: summary}, nil
			case RemoteStatusFailed:
				code, params := pollResultErrorCode(result.Error, codeRemoteTaskFailed)
				summary, applied := engine.settleTerminalTask(
					current, expected, TaskStatusFailed, current.SubmitEvidence, code, params,
				)
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID)
				}
				return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
			case RemoteStatusNotFound:
				code, params := pollResultErrorCode(result.Error, codeRemoteTaskNotFound)
				summary, applied := engine.settleTerminalTask(
					current, expected, TaskStatusFailed, current.SubmitEvidence, code, params,
				)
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
		if latest.Status != TaskStatusQueued && latest.Status != TaskStatusRunning {
			return service.cancelResultForRecord(latest), nil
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
	if latest.Status != TaskStatusQueued && latest.Status != TaskStatusRunning {
		return service.cancelResultForRecord(latest), nil
	}
	if err := ctx.Err(); err != nil {
		return CancelTaskResult{}, err
	}
	summary, applied := engine.settleUncertainTask(
		latest, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, latest.SubmitEvidence,
		codeCancelTimeout, nil, nil,
	)
	if !applied {
		return engine.cancelResultAfterCASMiss(ctx, record.ID)
	}
	return CancelTaskResult{Outcome: CancelOutcomeAccepted, Task: summary}, nil
}

func (service *Service) cancelResultForRecord(record TaskRecord) CancelTaskResult {
	outcome := CancelOutcomeUnsupportedInState
	switch record.Status {
	case TaskStatusCancelled:
		outcome = CancelOutcomeCancelled
	case TaskStatusArchiving, TaskStatusSucceeded:
		outcome = CancelOutcomeAlreadyCompleted
	}
	return CancelTaskResult{Outcome: outcome, Task: service.presentTaskSummary(record)}
}

func (engine *taskEngine) cancelResultAfterCASMiss(ctx context.Context, taskID string) (CancelTaskResult, error) {
	current, err := engine.service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return CancelTaskResult{}, err
	}
	return engine.service.cancelResultForRecord(current), nil
}

func (service *Service) RefreshTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	engine := service.tasks
	unlock := engine.lockTask(taskID)
	defer unlock()
	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	actions := ProjectAllowedActions(record, service.isReadOnlyProtected(), textStopActionEnabled)
	if !slices.Contains(actions, TaskActionRefresh) {
		return TaskSummary{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}
	if strings.TrimSpace(record.RemoteTaskID) != "" {
		return engine.refreshRemoteTask(ctx, record)
	}
	if record.RemoteMeta.DirectOutput != nil && strings.TrimSpace(record.RemoteMeta.DirectOutput.URL) != "" {
		return engine.refreshDirectOutputArchive(ctx, record)
	}
	return TaskSummary{}, fmt.Errorf("%w: %s has no remote locator", ErrTaskStateConflict, taskID)
}

func (engine *taskEngine) refreshRemoteTask(ctx context.Context, record TaskRecord) (TaskSummary, error) {
	service := engine.service
	resolved, poller, err := service.asyncPollerForSnapshot(record.Snapshot)
	if err != nil {
		return TaskSummary{}, ErrExecutionDriverUnavailable
	}
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		summary, changed := engine.settleUncertainTask(
			record, []TaskStatus{TaskStatusQueued, TaskStatusRunning, TaskStatusUncertain},
			record.SubmitEvidence, CodeProviderMissing, nil, nil,
		)
		if changed {
			return summary, nil
		}
		current, loadErr := service.loadTaskRecord(ctx, record.ID)
		if loadErr != nil {
			return TaskSummary{}, loadErr
		}
		return service.presentTaskSummary(current), nil
	}
	conn := service.mediaConnectionForRecord(record, provider, resolved)
	handle := RemoteHandle{
		ID:   strings.TrimSpace(record.RemoteTaskID),
		Meta: cloneStringMap(record.RemoteMeta.HandleMeta),
	}
	pollCtx, cancel := context.WithTimeout(ctx, mediaPollTimeout)
	result, pollErr := poller.Poll(pollCtx, conn, handle)
	cancel()
	if err := ctx.Err(); err != nil {
		return TaskSummary{}, err
	}
	if pollErr != nil {
		if record.Status != TaskStatusUncertain {
			engine.handlePollError(record, pollErr)
		}
		return TaskSummary{}, pollErr
	}
	if record.Status == TaskStatusUncertain {
		summary, applied := engine.applyRefreshUncertainResult(record, result)
		if applied {
			engine.WakeDispatch()
			return summary, nil
		}
		current, loadErr := service.loadTaskRecord(ctx, record.ID)
		if loadErr != nil {
			return TaskSummary{}, loadErr
		}
		return service.presentTaskSummary(current), nil
	}
	engine.applyPollResult(record, result)
	engine.WakeDispatch()
	current, loadErr := service.loadTaskRecord(ctx, record.ID)
	if loadErr != nil {
		return TaskSummary{}, loadErr
	}
	return service.presentTaskSummary(current), nil
}

func (engine *taskEngine) applyRefreshUncertainResult(record TaskRecord, result PollResult) (TaskSummary, bool) {
	expected := []TaskStatus{TaskStatusUncertain}
	switch result.Status {
	case RemoteStatusCompleted:
		return engine.completeArchivingTask(record, expected, result.Progress, result.UpdatedMeta)
	case RemoteStatusCancelled:
		code, params := pollResultErrorCode(result.Error, "")
		return engine.settleTerminalTask(
			record, expected, TaskStatusCancelled, record.SubmitEvidence, code, params,
		)
	case RemoteStatusFailed:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskFailed)
		return engine.settleTerminalTask(
			record, expected, TaskStatusFailed, record.SubmitEvidence, code, params,
		)
	case RemoteStatusNotFound:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskNotFound)
		return engine.settleTerminalTask(
			record, expected, TaskStatusFailed, record.SubmitEvidence, code, params,
		)
	case RemoteStatusQueued, RemoteStatusRunning:
		nextStatus := TaskStatusQueued
		if result.Status == RemoteStatusRunning {
			nextStatus = TaskStatusRunning
		}
		meta := mergeRemoteMeta(record.RemoteMeta, result.UpdatedMeta)
		encodedMeta, err := json.Marshal(meta)
		if err != nil {
			return TaskSummary{}, false
		}
		progress := record.Progress
		if result.Progress > 0 {
			progress = clampProgress(result.Progress)
		}
		now := engine.nowMs()
		delay := pollDelayFor(now, record.CreatedAt, result.NextPollAfter)
		nextPollAt := now + delay.Milliseconds()
		if nextPollAt <= now {
			nextPollAt = now + 1
		}
		stmt := sqlite.Statement{
			SQL: `UPDATE generation_tasks
				SET status=?, submit_evidence=?, remote_meta_json=?, progress=?, next_poll_at=?,
					poll_fail_count=0, error_code='', error_params='{}', updated_at=?
				WHERE id=? AND status=?`,
			Args: []any{
				string(nextStatus), string(SubmitEvidenceAccepted), string(encodedMeta),
				progress, nextPollAt, now, record.ID, string(TaskStatusUncertain),
			},
		}
		return engine.runTaskMutation(record, []sqlite.Statement{stmt}, 0, true, func(rec *TaskRecord) {
			rec.Status = nextStatus
			rec.SubmitEvidence = SubmitEvidenceAccepted
			rec.RemoteMeta = meta
			rec.Progress = progress
			rec.NextPollAt = nextPollAt
			rec.PollFailCount = 0
			rec.ErrorCode = ""
			rec.ErrorParams = map[string]string{}
			rec.UpdatedAt = now
		})
	default:
		return engine.service.presentTaskSummary(record), true
	}
}

func (engine *taskEngine) refreshDirectOutputArchive(ctx context.Context, record TaskRecord) (TaskSummary, error) {
	now := engine.nowMs()
	stmt := sqlite.Statement{
		SQL: `UPDATE generation_tasks
			SET status=?, submit_evidence=?, next_poll_at=0, poll_fail_count=0,
				error_code='', error_params='{}', updated_at=?
			WHERE id=? AND status=?`,
		Args: []any{
			string(TaskStatusArchiving), string(SubmitEvidenceAccepted), now,
			record.ID, string(TaskStatusUncertain),
		},
	}
	summary, ok := engine.runTaskMutation(record, []sqlite.Statement{stmt}, 0, true, func(rec *TaskRecord) {
		rec.Status = TaskStatusArchiving
		rec.SubmitEvidence = SubmitEvidenceAccepted
		rec.NextPollAt = 0
		rec.PollFailCount = 0
		rec.ErrorCode = ""
		rec.ErrorParams = map[string]string{}
		rec.UpdatedAt = now
	})
	if !ok {
		current, err := engine.service.loadTaskRecord(ctx, record.ID)
		if err != nil {
			return TaskSummary{}, err
		}
		return engine.service.presentTaskSummary(current), nil
	}
	engine.enqueueArchive(record.ID, record.ProviderID)
	return summary, nil
}
