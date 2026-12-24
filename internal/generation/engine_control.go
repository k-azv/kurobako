package generation

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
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
		actions := ProjectAllowedActions(record, service.actionProjectionContext(record, false))
		if !slices.Contains(actions, TaskActionWithdraw) {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		now := service.tasks.nowMs()
		if len(record.Candidates) > 0 {
			candidates := cloneCandidateRecords(record.Candidates)
			changed := make([]int, 0, len(candidates))
			for i := range candidates {
				if isTerminalStatus(candidates[i].Status) {
					continue
				}
				if candidates[i].Status != TaskStatusPending {
					return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
				}
				candidates[i].Status = TaskStatusCancelled
				candidates[i].UpdatedAt = now
				candidates[i].FinishedAt = now
				changed = append(changed, i)
			}
			if len(changed) == 0 {
				return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
			}
			stmts, agg, err := buildCandidateCommitStatements(record, candidates, changed, now)
			if err != nil {
				return err
			}
			if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
				return err
			}
			applyAggregateToRecord(&record, agg, candidates)
			summary = service.presentTaskSummaryCtx(writeCtx, record)
			return nil
		}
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
		actions := ProjectAllowedActions(record, service.actionProjectionContext(record, false))
		if !slices.Contains(actions, TaskActionAbandon) {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		now := service.tasks.nowMs()
		if len(record.Candidates) == 0 {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		candidates := cloneCandidateRecords(record.Candidates)
		changed := make([]int, 0, len(candidates))
		for i := range candidates {
			switch candidates[i].Status {
			case TaskStatusPending, TaskStatusQueued, TaskStatusRunning, TaskStatusArchiving, TaskStatusUncertain:
				candidates[i].Status = TaskStatusAbandoned
				candidates[i].NextPollAt = 0
				candidates[i].UpdatedAt = now
				candidates[i].FinishedAt = now
				changed = append(changed, i)
			}
		}
		if len(changed) == 0 {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		stmts, agg, err := buildCandidateCommitStatements(record, candidates, changed, now)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
			return err
		}
		applyAggregateToRecord(&record, agg, candidates)
		summary = service.presentTaskSummaryCtx(writeCtx, record)
		return nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	service.publishTask(summary, "updated", false)
	service.tasks.cancelTaskDownloads(taskID)
	return summary, nil
}

// WithdrawCandidate 仅撤回处于 pending 且后端投影允许 withdraw 的单个候选
func (service *Service) WithdrawCandidate(ctx context.Context, taskID string, candidateIndex int) (TaskSummary, error) {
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
		pos := candidateIndexIn(record.Candidates, candidateIndex)
		if pos < 0 {
			return fmt.Errorf("%w: %s candidate %d not found", ErrTaskStateConflict, taskID, candidateIndex)
		}
		actions := ProjectCandidateAllowedActions(record, record.Candidates[pos], service.actionProjectionContext(record, false))
		if !slices.Contains(actions, TaskActionWithdraw) || record.Candidates[pos].Status != TaskStatusPending {
			return fmt.Errorf("%w: %s candidate %d is %s", ErrTaskStateConflict, taskID, candidateIndex, record.Candidates[pos].Status)
		}
		now := service.tasks.nowMs()
		candidates := cloneCandidateRecords(record.Candidates)
		candidates[pos].Status = TaskStatusCancelled
		candidates[pos].UpdatedAt = now
		candidates[pos].FinishedAt = now
		stmts, agg, err := buildCandidateCommitStatements(record, candidates, []int{pos}, now)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
			return err
		}
		applyAggregateToRecord(&record, agg, candidates)
		summary = service.presentTaskSummaryCtx(writeCtx, record)
		return nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	service.publishTask(summary, "updated", false)
	return summary, nil
}

// AbandonCandidate 仅放弃单个允许 abandon 的非终态候选并精确取消该候选的活动下载
func (service *Service) AbandonCandidate(ctx context.Context, taskID string, candidateIndex int) (TaskSummary, error) {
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
		pos := candidateIndexIn(record.Candidates, candidateIndex)
		if pos < 0 {
			return fmt.Errorf("%w: %s candidate %d not found", ErrTaskStateConflict, taskID, candidateIndex)
		}
		cand := record.Candidates[pos]
		actions := ProjectCandidateAllowedActions(record, cand, service.actionProjectionContext(record, false))
		if !slices.Contains(actions, TaskActionAbandon) {
			return fmt.Errorf("%w: %s candidate %d is %s", ErrTaskStateConflict, taskID, candidateIndex, cand.Status)
		}
		switch cand.Status {
		case TaskStatusQueued, TaskStatusRunning, TaskStatusArchiving, TaskStatusUncertain:
		default:
			return fmt.Errorf("%w: %s candidate %d is %s", ErrTaskStateConflict, taskID, candidateIndex, cand.Status)
		}
		now := service.tasks.nowMs()
		candidates := cloneCandidateRecords(record.Candidates)
		candidates[pos].Status = TaskStatusAbandoned
		candidates[pos].NextPollAt = 0
		candidates[pos].UpdatedAt = now
		candidates[pos].FinishedAt = now
		stmts, agg, err := buildCandidateCommitStatements(record, candidates, []int{pos}, now)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
			return err
		}
		applyAggregateToRecord(&record, agg, candidates)
		summary = service.presentTaskSummaryCtx(writeCtx, record)
		return nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	service.publishTask(summary, "updated", false)
	service.tasks.cancelCandidateDownload(taskID, candidateIndex)
	return summary, nil
}

// CancelCandidate 仅取消单个允许 cancel 的远端候选并复用四态核验原语
func (service *Service) CancelCandidate(ctx context.Context, taskID string, candidateIndex int) (CancelTaskResult, error) {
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
	pos := candidateIndexIn(record.Candidates, candidateIndex)
	if pos < 0 {
		unlock()
		return CancelTaskResult{}, fmt.Errorf("%w: %s candidate %d not found", ErrTaskStateConflict, taskID, candidateIndex)
	}
	target := record.Candidates[pos]
	actions := ProjectCandidateAllowedActions(record, target, service.actionProjectionContext(record, false))
	if !slices.Contains(actions, TaskActionCancel) {
		unlock()
		return CancelTaskResult{}, fmt.Errorf("%w: %s candidate %d is %s", ErrTaskStateConflict, taskID, candidateIndex, target.Status)
	}
	expectedRemoteTaskID := strings.TrimSpace(target.RemoteTaskID)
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
		summary, changed := engine.settleCandidateUncertain(
			record.ID, candidateIndex, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			expectedRemoteTaskID, "", CodeProviderMissing, nil, nil,
		)
		unlock()
		if !changed {
			return engine.cancelResultAfterCASMiss(ctx, taskID, candidateIndex)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	}
	conn := service.mediaConnectionForRecord(record, provider, resolved)
	unlock()
	return engine.cancelSingleRemoteCandidate(ctx, record, target, resolved, canceller, poller, conn)
}

// RefreshCandidate 仅轮询单个远端候选或重入队其直出 URL 下载
func (service *Service) RefreshCandidate(ctx context.Context, taskID string, candidateIndex int) (TaskSummary, error) {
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
	pos := candidateIndexIn(record.Candidates, candidateIndex)
	if pos < 0 {
		unlock()
		return TaskSummary{}, fmt.Errorf("%w: %s candidate %d not found", ErrTaskStateConflict, taskID, candidateIndex)
	}
	cand := record.Candidates[pos]
	actions := ProjectCandidateAllowedActions(record, cand, service.actionProjectionContext(record, false))
	if !slices.Contains(actions, TaskActionRefresh) || !cand.HasRemoteLocator() {
		unlock()
		return TaskSummary{}, fmt.Errorf("%w: %s candidate %d is %s", ErrTaskStateConflict, taskID, candidateIndex, cand.Status)
	}
	unlock()
	if strings.TrimSpace(cand.RemoteTaskID) != "" {
		return engine.refreshRemoteCandidate(ctx, record, cand)
	}
	if cand.Status == TaskStatusUncertain && cand.RemoteMeta.DirectOutput != nil &&
		strings.TrimSpace(cand.RemoteMeta.DirectOutput.URL) != "" {
		return engine.refreshDirectOutputCandidate(ctx, record.ID, record.ProviderID, cand.CandidateIndex)
	}
	return TaskSummary{}, fmt.Errorf("%w: %s candidate %d has no remote locator", ErrTaskStateConflict, taskID, candidateIndex)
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

func (service *Service) CancelTask(ctx context.Context, taskID string) (CancelTaskResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return CancelTaskResult{}, ErrTaskNotFound
	}
	engine := service.tasks

	var (
		record         TaskRecord
		remoteTargets  []CandidateRecord
		localCancelIdx []int
		localSummary   TaskSummary
		localPublished bool
		resolved       ResolvedMediaBinding
		canceller      TaskCanceller
		poller         AsyncPoller
		conn           Connection
	)
	unlock := engine.lockTask(taskID)
	var preErr error
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		loaded, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		actions := ProjectAllowedActions(loaded, service.actionProjectionContext(loaded, false))
		if !slices.Contains(actions, TaskActionCancel) {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, loaded.Status)
		}
		record = loaded
		candidates := cloneCandidateRecords(loaded.Candidates)
		now := engine.nowMs()
		changed := make([]int, 0)
		for i := range candidates {
			c := &candidates[i]
			if c.Status == TaskStatusPending ||
				(c.Status == TaskStatusSubmitting && c.SubmitEvidence == SubmitEvidenceNotSent) {
				c.Status = TaskStatusCancelled
				c.ErrorCode = ""
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.PollFailCount = 0
				c.UpdatedAt = now
				c.FinishedAt = now
				changed = append(changed, i)
				localCancelIdx = append(localCancelIdx, c.CandidateIndex)
				continue
			}
			if candidateCancelable(*c, loaded.CancelCapability) {
				remoteTargets = append(remoteTargets, *c)
			}
		}
		if len(changed) > 0 {
			stmts, agg, err := buildCandidateCommitStatements(loaded, candidates, changed, now)
			if err != nil {
				return err
			}
			if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
				return err
			}
			applyAggregateToRecord(&loaded, agg, candidates)
			record = loaded
			localSummary = service.presentTaskSummaryCtx(writeCtx, loaded)
			localPublished = true
		}
		return nil
	})
	if err != nil {
		unlock()
		return CancelTaskResult{}, err
	}
	if len(remoteTargets) == 0 {
		unlock()
		engine.cancelPreUploadExecs(taskID, localCancelIdx)
		if localPublished {
			service.publishTask(localSummary, "updated", false)
			return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: localSummary}, nil
		}
		return CancelTaskResult{}, fmt.Errorf("%w: %s has no remote task id", ErrTaskStateConflict, taskID)
	}
	var protocol MediaProtocol
	resolved, protocol, preErr = service.mediaProtocolForSnapshot(record.Snapshot)
	if preErr != nil {
		unlock()
		engine.cancelPreUploadExecs(taskID, localCancelIdx)
		if localPublished {
			service.publishTask(localSummary, "updated", false)
		}
		return CancelTaskResult{}, ErrExecutionDriverUnavailable
	}
	var ok bool
	canceller, ok = protocol.(TaskCanceller)
	if !ok || isNilValue(canceller) {
		unlock()
		engine.cancelPreUploadExecs(taskID, localCancelIdx)
		if localPublished {
			service.publishTask(localSummary, "updated", false)
		}
		return CancelTaskResult{}, ErrExecutionDriverUnavailable
	}
	poller, _ = protocol.(AsyncPoller)
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		targetIndices := make([]int, len(remoteTargets))
		for i, target := range remoteTargets {
			targetIndices[i] = target.CandidateIndex
		}
		summary, changed, _ := engine.mutateCandidatesTx(record.ID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
			updatedIdx := make([]int, 0, len(targetIndices))
			for _, idx := range targetIndices {
				pos := candidateIndexIn(candidates, idx)
				if pos < 0 {
					continue
				}
				c := &candidates[pos]
				if c.Status != TaskStatusQueued && c.Status != TaskStatusRunning {
					continue
				}
				c.Status = TaskStatusUncertain
				c.ErrorCode = CodeProviderMissing
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.UpdatedAt = now
				updatedIdx = append(updatedIdx, pos)
			}
			return updatedIdx, nil, nil
		})
		unlock()
		engine.cancelPreUploadExecs(taskID, localCancelIdx)
		if !changed {
			if localPublished {
				service.publishTask(localSummary, "updated", false)
			}
			return engine.cancelResultAfterCASMiss(ctx, taskID, remoteTargets[0].CandidateIndex)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	}
	conn = service.mediaConnectionForRecord(record, provider, resolved)
	unlock()

	// 先取消本地已置 cancelled 的预上传上下文，再在无 lockTask 下并行执行远端 Cancel 与核验
	engine.cancelPreUploadExecs(taskID, localCancelIdx)
	if localPublished {
		service.publishTask(localSummary, "updated", false)
	}

	outcomes := make([]CancelOutcome, len(remoteTargets))
	errs := make([]error, len(remoteTargets))
	if len(remoteTargets) == 1 {
		res, cancelErr := engine.cancelSingleRemoteCandidate(ctx, record, remoteTargets[0], resolved, canceller, poller, conn)
		outcomes[0] = res.Outcome
		errs[0] = cancelErr
	} else {
		var wg sync.WaitGroup
		for i, target := range remoteTargets {
			wg.Add(1)
			go func(i int, target CandidateRecord) {
				defer wg.Done()
				res, cancelErr := engine.cancelSingleRemoteCandidate(ctx, record, target, resolved, canceller, poller, conn)
				outcomes[i] = res.Outcome
				errs[i] = cancelErr
			}(i, target)
		}
		wg.Wait()
	}

	var (
		firstErr   error
		errorCount int
	)
	for i, cancelErr := range errs {
		if cancelErr == nil {
			continue
		}
		if firstErr == nil {
			firstErr = cancelErr
		}
		errorCount++
		outcomes[i] = CancelOutcomeUnsupportedInState
	}
	if firstErr != nil {
		if ctx.Err() != nil && errorCount == len(remoteTargets) {
			return CancelTaskResult{}, ctx.Err()
		}
		if len(localCancelIdx) == 0 && errorCount == len(remoteTargets) {
			return CancelTaskResult{}, firstErr
		}
	}
	current, loadErr := service.loadTaskRecord(ctx, taskID)
	if loadErr != nil {
		return CancelTaskResult{}, loadErr
	}
	return CancelTaskResult{
		Outcome: aggregateCancelOutcome(outcomes),
		Task:    service.presentTaskSummaryCtx(ctx, current),
	}, nil
}

func (engine *taskEngine) cancelSingleRemoteCandidate(
	ctx context.Context,
	record TaskRecord,
	target CandidateRecord,
	resolved ResolvedMediaBinding,
	canceller TaskCanceller,
	poller AsyncPoller,
	conn Connection,
) (CancelTaskResult, error) {
	candIdx := target.CandidateIndex
	expectedRemoteTaskID := strings.TrimSpace(target.RemoteTaskID)
	handle := RemoteHandle{
		ID:   expectedRemoteTaskID,
		Meta: cloneStringMap(target.RemoteMeta.HandleMeta),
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
		summary, ok := engine.settleCandidateTerminal(
			record.ID, candIdx, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, expectedRemoteTaskID,
			TaskStatusCancelled, "", code, params,
		)
		unlock()
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID, candIdx)
		}
		return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: summary}, nil
	case CancelOutcomeAlreadyCompleted:
		unlock := engine.lockTask(record.ID)
		summary, ok := engine.completeArchivingCandidate(
			record.ID, record.ProviderID, candIdx, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, expectedRemoteTaskID,
			response.Progress, response.UpdatedMeta,
		)
		unlock()
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID, candIdx)
		}
		return CancelTaskResult{Outcome: CancelOutcomeAlreadyCompleted, Task: summary}, nil
	case CancelOutcomeUnsupportedInState:
		unlock := engine.lockTask(record.ID)
		res, err := engine.finishCancelUnsupported(ctx, record, candIdx, expectedRemoteTaskID, response)
		unlock()
		return res, err
	case CancelOutcomeAccepted:
		if isNilValue(poller) {
			unlock := engine.lockTask(record.ID)
			summary, ok := engine.settleCandidateUncertain(
				record.ID, candIdx, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, expectedRemoteTaskID, "",
				codeCancelTimeout, nil, nil,
			)
			unlock()
			if !ok {
				return engine.cancelResultAfterCASMiss(ctx, record.ID, candIdx)
			}
			return CancelTaskResult{Outcome: CancelOutcomeAccepted, Task: summary}, nil
		}
		// 核验轮询与定时器等待全程不持 lockTask，避免阻塞兄弟候选提交或归档
		return engine.verifyCancelledCandidate(ctx, record, candIdx, expectedRemoteTaskID, resolved, poller)
	default:
		return CancelTaskResult{}, ErrExecutionDriverUnavailable
	}
}

func (engine *taskEngine) finishCancelUnsupported(
	ctx context.Context,
	record TaskRecord,
	candidateIndex int,
	expectedRemoteTaskID string,
	response CancelResponse,
) (CancelTaskResult, error) {
	expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
	switch response.RemoteStatus {
	case RemoteStatusFailed:
		code, params := pollResultErrorCode(response.Error, codeRemoteTaskFailed)
		summary, ok := engine.settleCandidateTerminal(
			record.ID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	case RemoteStatusNotFound:
		code, params := pollResultErrorCode(response.Error, codeRemoteTaskNotFound)
		summary, ok := engine.settleCandidateTerminal(
			record.ID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
		}
		return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
	case RemoteStatusCancelled:
		code, params := pollResultErrorCode(response.Error, "")
		summary, ok := engine.settleCandidateTerminal(
			record.ID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusCancelled, "", code, params,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
		}
		return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: summary}, nil
	case RemoteStatusCompleted:
		summary, ok := engine.completeArchivingCandidate(
			record.ID, record.ProviderID, candidateIndex, expected, expectedRemoteTaskID, response.Progress, response.UpdatedMeta,
		)
		if !ok {
			return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
		}
		return CancelTaskResult{Outcome: CancelOutcomeAlreadyCompleted, Task: summary}, nil
	}
	summary, ok := engine.persistCancelUnsupported(record.ID, candidateIndex, expectedRemoteTaskID, response)
	if !ok {
		return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
	}
	return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
}

func (engine *taskEngine) persistCancelUnsupported(
	taskID string,
	candidateIndex int,
	expectedRemoteTaskID string,
	response CancelResponse,
) (TaskSummary, bool) {
	observable := false
	summary, applied, _ := engine.mutateCandidatesTx(taskID, false, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		pos := candidateIndexIn(candidates, candidateIndex)
		if pos < 0 {
			return nil, nil, nil
		}
		c := &candidates[pos]
		if (c.Status != TaskStatusQueued && c.Status != TaskStatusRunning) || !remoteTaskIDMatches(*c, expectedRemoteTaskID) {
			return nil, nil, nil
		}
		nextStatus := c.Status
		switch response.RemoteStatus {
		case RemoteStatusQueued:
			nextStatus = TaskStatusQueued
		case RemoteStatusRunning:
			nextStatus = TaskStatusRunning
		}
		progress := c.Progress
		if response.Progress > 0 {
			progress = clampProgress(response.Progress)
		}
		meta := mergeRemoteMeta(c.RemoteMeta, response.UpdatedMeta)
		if _, err := json.Marshal(meta); err != nil {
			return nil, nil, err
		}
		nextPollAt := c.NextPollAt
		if nextPollAt <= 0 {
			delay := pollDelayFor(now, c.CreatedAt, 0)
			nextPollAt = now + delay.Milliseconds()
			if nextPollAt <= now {
				nextPollAt = now + 1
			}
		}
		observable = nextStatus != c.Status || progress != c.Progress ||
			!maps.Equal(meta.HandleMeta, c.RemoteMeta.HandleMeta) ||
			(meta.DirectOutput == nil) != (c.RemoteMeta.DirectOutput == nil) ||
			c.PollFailCount != 0
		updatedAt := c.UpdatedAt
		if observable {
			updatedAt = now
		}
		c.Status = nextStatus
		c.Progress = progress
		c.RemoteMeta = meta
		c.NextPollAt = nextPollAt
		c.PollFailCount = 0
		c.UpdatedAt = updatedAt
		return []int{pos}, nil, nil
	})
	if applied && observable {
		engine.service.publishTask(summary, "updated", false)
	}
	return summary, applied
}

func (engine *taskEngine) verifyCancelledCandidate(
	ctx context.Context,
	record TaskRecord,
	candidateIndex int,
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
		pos := candidateIndexIn(current.Candidates, candidateIndex)
		if pos < 0 {
			return service.cancelResultForRecord(ctx, current), nil
		}
		cand := current.Candidates[pos]
		if (cand.Status != TaskStatusQueued && cand.Status != TaskStatusRunning) ||
			!remoteTaskIDMatches(cand, expectedRemoteTaskID) {
			return service.cancelResultForCandidate(ctx, current, candidateIndex), nil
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
			summary, changed := engine.settleCandidateUncertain(
				current.ID, candidateIndex, expected, expectedRemoteTaskID, "",
				CodeProviderMissing, nil, nil,
			)
			unlock()
			if !changed {
				return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
			}
			return CancelTaskResult{Outcome: CancelOutcomeAccepted, Task: summary}, nil
		}
		conn := service.mediaConnectionForRecord(current, provider, resolved)
		handle := RemoteHandle{
			ID:   expectedRemoteTaskID,
			Meta: cloneStringMap(cand.RemoteMeta.HandleMeta),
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
				summary, applied := engine.settleCandidateTerminal(
					current.ID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusCancelled, "", code, params,
				)
				unlock()
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
				}
				return CancelTaskResult{Outcome: CancelOutcomeCancelled, Task: summary}, nil
			case RemoteStatusCompleted:
				unlock := engine.lockTask(current.ID)
				summary, applied := engine.completeArchivingCandidate(
					current.ID, current.ProviderID, candidateIndex, expected, expectedRemoteTaskID, result.Progress, result.UpdatedMeta,
				)
				unlock()
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
				}
				return CancelTaskResult{Outcome: CancelOutcomeAlreadyCompleted, Task: summary}, nil
			case RemoteStatusFailed:
				unlock := engine.lockTask(current.ID)
				code, params := pollResultErrorCode(result.Error, codeRemoteTaskFailed)
				summary, applied := engine.settleCandidateTerminal(
					current.ID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params,
				)
				unlock()
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
				}
				return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
			case RemoteStatusNotFound:
				unlock := engine.lockTask(current.ID)
				code, params := pollResultErrorCode(result.Error, codeRemoteTaskNotFound)
				summary, applied := engine.settleCandidateTerminal(
					current.ID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params,
				)
				unlock()
				if !applied {
					return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
				}
				return CancelTaskResult{Outcome: CancelOutcomeUnsupportedInState, Task: summary}, nil
			}
		}
		latest, err := service.loadTaskRecord(ctx, record.ID)
		if err != nil {
			return CancelTaskResult{}, err
		}
		lpos := candidateIndexIn(latest.Candidates, candidateIndex)
		if lpos < 0 ||
			(latest.Candidates[lpos].Status != TaskStatusQueued && latest.Candidates[lpos].Status != TaskStatusRunning) ||
			!remoteTaskIDMatches(latest.Candidates[lpos], expectedRemoteTaskID) {
			return service.cancelResultForCandidate(ctx, latest, candidateIndex), nil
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
	lpos := candidateIndexIn(latest.Candidates, candidateIndex)
	if lpos < 0 ||
		(latest.Candidates[lpos].Status != TaskStatusQueued && latest.Candidates[lpos].Status != TaskStatusRunning) ||
		!remoteTaskIDMatches(latest.Candidates[lpos], expectedRemoteTaskID) {
		return service.cancelResultForCandidate(ctx, latest, candidateIndex), nil
	}
	if err := ctx.Err(); err != nil {
		return CancelTaskResult{}, err
	}
	unlock := engine.lockTask(latest.ID)
	summary, applied := engine.settleCandidateUncertain(
		latest.ID, candidateIndex, expected, expectedRemoteTaskID, "",
		codeCancelTimeout, nil, nil,
	)
	unlock()
	if !applied {
		return engine.cancelResultAfterCASMiss(ctx, record.ID, candidateIndex)
	}
	return CancelTaskResult{Outcome: CancelOutcomeAccepted, Task: summary}, nil
}

func (service *Service) cancelResultForRecord(ctx context.Context, record TaskRecord) CancelTaskResult {
	outcome := CancelOutcomeUnsupportedInState
	switch record.Status {
	case TaskStatusCancelled:
		outcome = CancelOutcomeCancelled
	case TaskStatusArchiving, TaskStatusSucceeded, TaskStatusPartialSucceeded:
		outcome = CancelOutcomeAlreadyCompleted
	}
	return CancelTaskResult{Outcome: outcome, Task: service.presentTaskSummaryCtx(ctx, record)}
}

func (service *Service) cancelResultForCandidate(ctx context.Context, record TaskRecord, candidateIndex int) CancelTaskResult {
	pos := candidateIndexIn(record.Candidates, candidateIndex)
	if pos < 0 {
		return service.cancelResultForRecord(ctx, record)
	}
	cand := record.Candidates[pos]
	outcome := CancelOutcomeUnsupportedInState
	switch cand.Status {
	case TaskStatusCancelled:
		outcome = CancelOutcomeCancelled
	case TaskStatusArchiving, TaskStatusSucceeded:
		outcome = CancelOutcomeAlreadyCompleted
	case TaskStatusUncertain:
		if cand.ErrorCode == codeCancelTimeout {
			outcome = CancelOutcomeAccepted
		}
	}
	return CancelTaskResult{Outcome: outcome, Task: service.presentTaskSummaryCtx(ctx, record)}
}

func (engine *taskEngine) cancelResultAfterCASMiss(ctx context.Context, taskID string, candidateIndex int) (CancelTaskResult, error) {
	current, err := engine.service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return CancelTaskResult{}, err
	}
	return engine.service.cancelResultForCandidate(ctx, current, candidateIndex), nil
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
	actions := ProjectAllowedActions(record, service.actionProjectionContext(record, false))
	if !slices.Contains(actions, TaskActionRefresh) {
		unlock()
		return TaskSummary{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}
	var targets []CandidateRecord
	for _, c := range record.Candidates {
		if (c.Status == TaskStatusQueued || c.Status == TaskStatusRunning || c.Status == TaskStatusUncertain) &&
			c.HasRemoteLocator() {
			targets = append(targets, c)
		}
	}
	unlock()
	if len(targets) == 0 {
		return TaskSummary{}, fmt.Errorf("%w: %s has no remote locator", ErrTaskStateConflict, taskID)
	}
	var lastErr error
	refreshedAny := false
	for _, cand := range targets {
		if strings.TrimSpace(cand.RemoteTaskID) != "" {
			if _, err := engine.refreshRemoteCandidate(ctx, record, cand); err != nil {
				lastErr = err
				continue
			}
			refreshedAny = true
			continue
		}
		if cand.Status == TaskStatusUncertain && cand.RemoteMeta.DirectOutput != nil &&
			strings.TrimSpace(cand.RemoteMeta.DirectOutput.URL) != "" {
			if _, err := engine.refreshDirectOutputCandidate(ctx, record.ID, record.ProviderID, cand.CandidateIndex); err != nil {
				lastErr = err
				continue
			}
			refreshedAny = true
		}
	}
	if !refreshedAny && lastErr != nil {
		return TaskSummary{}, lastErr
	}
	current, loadErr := service.loadTaskRecord(ctx, taskID)
	if loadErr != nil {
		return TaskSummary{}, loadErr
	}
	return service.presentTaskSummaryCtx(ctx, current), nil
}

func (engine *taskEngine) refreshRemoteCandidate(ctx context.Context, record TaskRecord, cand CandidateRecord) (TaskSummary, error) {
	service := engine.service
	resolved, poller, err := service.asyncPollerForSnapshot(record.Snapshot)
	if err != nil {
		return TaskSummary{}, ErrExecutionDriverUnavailable
	}
	expectedRemoteTaskID := strings.TrimSpace(cand.RemoteTaskID)
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		summary, changed := engine.settleCandidateUncertain(
			record.ID, cand.CandidateIndex, []TaskStatus{TaskStatusQueued, TaskStatusRunning, TaskStatusUncertain},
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
		Meta: cloneStringMap(cand.RemoteMeta.HandleMeta),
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
		if cand.Status != TaskStatusUncertain {
			engine.handleCandidatePollError(record.ID, cand.CandidateIndex, expectedRemoteTaskID, pollErr)
		}
		return TaskSummary{}, pollErr
	}
	if cand.Status == TaskStatusUncertain {
		summary, applied := engine.applyRefreshUncertainCandidate(record.ID, record.ProviderID, cand.CandidateIndex, expectedRemoteTaskID, result)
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
	engine.applyCandidatePollResult(record.ID, record.ProviderID, cand.CandidateIndex, expectedRemoteTaskID, result)
	engine.WakeDispatch()
	current, loadErr := service.loadTaskRecord(ctx, record.ID)
	if loadErr != nil {
		return TaskSummary{}, loadErr
	}
	return service.presentTaskSummaryCtx(ctx, current), nil
}

func (engine *taskEngine) applyRefreshUncertainCandidate(taskID, providerID string, candidateIndex int, expectedRemoteTaskID string, result PollResult) (TaskSummary, bool) {
	expected := []TaskStatus{TaskStatusUncertain}
	switch result.Status {
	case RemoteStatusCompleted:
		return engine.completeArchivingCandidate(taskID, providerID, candidateIndex, expected, expectedRemoteTaskID, result.Progress, result.UpdatedMeta)
	case RemoteStatusCancelled:
		code, params := pollResultErrorCode(result.Error, "")
		return engine.settleCandidateTerminal(taskID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusCancelled, "", code, params)
	case RemoteStatusFailed:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskFailed)
		return engine.settleCandidateTerminal(taskID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params)
	case RemoteStatusNotFound:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskNotFound)
		return engine.settleCandidateTerminal(taskID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params)
	case RemoteStatusQueued, RemoteStatusRunning:
		nextStatus := TaskStatusQueued
		if result.Status == RemoteStatusRunning {
			nextStatus = TaskStatusRunning
		}
		summary, ok, _ := engine.mutateCandidatesTx(taskID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
			pos := candidateIndexIn(candidates, candidateIndex)
			if pos < 0 || candidates[pos].Status != TaskStatusUncertain || !remoteTaskIDMatches(candidates[pos], expectedRemoteTaskID) {
				return nil, nil, nil
			}
			c := &candidates[pos]
			meta := mergeRemoteMeta(c.RemoteMeta, result.UpdatedMeta)
			if _, err := json.Marshal(meta); err != nil {
				return nil, nil, err
			}
			if result.Progress > 0 {
				c.Progress = clampProgress(result.Progress)
			}
			delay := pollDelayFor(now, c.CreatedAt, result.NextPollAfter)
			nextPollAt := now + delay.Milliseconds()
			if nextPollAt <= now {
				nextPollAt = now + 1
			}
			c.Status = nextStatus
			c.SubmitEvidence = SubmitEvidenceAccepted
			c.RemoteMeta = meta
			c.NextPollAt = nextPollAt
			c.PollFailCount = 0
			c.ErrorCode = ""
			c.ErrorParams = map[string]string{}
			c.UpdatedAt = now
			return []int{pos}, nil, nil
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

func (engine *taskEngine) refreshDirectOutputCandidate(ctx context.Context, taskID, providerID string, candidateIndex int) (TaskSummary, error) {
	summary, ok, err := engine.mutateCandidatesTx(taskID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		pos := candidateIndexIn(candidates, candidateIndex)
		if pos < 0 || candidates[pos].Status != TaskStatusUncertain {
			return nil, nil, nil
		}
		c := &candidates[pos]
		c.Status = TaskStatusArchiving
		c.SubmitEvidence = SubmitEvidenceAccepted
		c.NextPollAt = 0
		c.PollFailCount = 0
		c.ErrorCode = ""
		c.ErrorParams = map[string]string{}
		c.UpdatedAt = now
		return []int{pos}, nil, nil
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
	engine.enqueueCandidateArchive(taskID, candidateIndex, providerID)
	return summary, nil
}
