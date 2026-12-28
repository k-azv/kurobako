package generation

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) HideTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	var (
		summary TaskSummary
		changed []TaskSummary
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		record, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if record.BatchID != "" {
			batchRes, updated, err := service.hideBatchInTx(writeCtx, record.BatchID)
			if err != nil {
				return err
			}
			changed = updated
			for _, item := range batchRes.Tasks {
				if item.ID == taskID {
					summary = item
					break
				}
			}
			return nil
		}
		if !isTerminalStatus(record.Status) {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		if record.HiddenAt == 0 {
			now := service.tasks.nowMs()
			results, err := service.store.Transaction(writeCtx, []sqlite.Statement{{
				SQL:  `UPDATE generation_tasks SET hidden_at=? WHERE id=? AND hidden_at=0 AND status IN (` + terminalStatusList() + `)`,
				Args: []any{now, taskID},
			}})
			if err != nil {
				return err
			}
			if len(results) == 1 && results[0].Changes == 1 {
				record.HiddenAt = now
				summary = service.presentTaskSummaryCtx(writeCtx, record)
				changed = []TaskSummary{summary}
				return nil
			}
		}
		summary = service.presentTaskSummaryCtx(writeCtx, record)
		return nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	if len(changed) > 0 {
		service.publishTasksUpdated(changed, false)
	}
	return summary, nil
}

func (service *Service) HideBatch(ctx context.Context, batchID string) (BatchControlResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return BatchControlResult{}, ErrTaskNotFound
	}
	if strings.TrimSpace(batchID) == "" {
		return BatchControlResult{}, fmt.Errorf("%w: empty batch id", ErrTaskStateConflict)
	}
	var (
		result  BatchControlResult
		changed []TaskSummary
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		var err error
		result, changed, err = service.hideBatchInTx(writeCtx, batchID)
		return err
	})
	if err != nil {
		return BatchControlResult{}, err
	}
	if len(changed) > 0 {
		service.publishTasksUpdated(changed, false)
	}
	return result, nil
}

func (service *Service) hideBatchInTx(writeCtx context.Context, batchID string) (BatchControlResult, []TaskSummary, error) {
	records, err := service.loadBatchTaskRecords(writeCtx, batchID)
	if err != nil {
		return BatchControlResult{}, nil, err
	}
	if len(records) == 0 {
		return BatchControlResult{}, nil, fmt.Errorf("%w: batch %s not found", ErrTaskNotFound, batchID)
	}
	if !unitAllTerminal(records) {
		return BatchControlResult{}, nil, fmt.Errorf("%w: batch %s has non-terminal tasks", ErrTaskStateConflict, batchID)
	}
	now := service.tasks.nowMs()
	hasUnhidden := false
	for _, rec := range records {
		if rec.HiddenAt == 0 {
			hasUnhidden = true
			break
		}
	}
	var changed []TaskSummary
	if hasUnhidden {
		if _, err := service.store.Transaction(writeCtx, []sqlite.Statement{{
			SQL:  `UPDATE generation_tasks SET hidden_at=? WHERE batch_id != '' AND batch_id=? AND hidden_at=0`,
			Args: []any{now, batchID},
		}}); err != nil {
			return BatchControlResult{}, nil, err
		}
		for i := range records {
			if records[i].HiddenAt == 0 {
				records[i].HiddenAt = now
				changed = append(changed, service.presentTaskSummaryCtx(writeCtx, records[i]))
			}
		}
	}
	return BatchControlResult{
		BatchID: batchID,
		Tasks:   service.presentTaskSliceCtx(writeCtx, records),
	}, changed, nil
}

// HideCompletedTasks hides every complete generation unit in the project whose aggregate state
// is succeeded, partially succeeded, cancelled, or abandoned while preserving all actionable
// failed units awaiting manual retry and any unit with non-terminal members.
func (service *Service) HideCompletedTasks(ctx context.Context, projectID string) (int, error) {
	if service == nil || service.store == nil || service.tasks == nil || strings.TrimSpace(projectID) == "" {
		return 0, nil
	}
	var (
		hiddenCount int
		changedIDs  []string
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		rows, err := service.store.Query(writeCtx,
			`SELECT id, batch_id, status FROM generation_tasks WHERE project_id=? AND hidden_at=0`,
			projectID,
		)
		if err != nil {
			return err
		}
		type miniTask struct {
			id      string
			batchID string
			status  TaskStatus
		}
		byUnit := map[string][]miniTask{}
		var unhiddenBatchIDs []string
		seenBatch := map[string]bool{}
		for _, row := range rows.Values {
			if len(row) != 3 {
				continue
			}
			id, idOK := row[0].(string)
			batchID, batchOK := row[1].(string)
			st, stOK := row[2].(string)
			if !idOK || !batchOK || !stOK || id == "" {
				continue
			}
			key := taskUnitKey(id, batchID)
			byUnit[key] = append(byUnit[key], miniTask{id: id, batchID: batchID, status: TaskStatus(st)})
			if batchID != "" && !seenBatch[batchID] {
				seenBatch[batchID] = true
				unhiddenBatchIDs = append(unhiddenBatchIDs, batchID)
			}
		}
		// Ensure a partially hidden batch cannot hide completed siblings while another member is still non-terminal.
		nonTerminalBatches := map[string]bool{}
		if len(unhiddenBatchIDs) > 0 {
			err := platform.EachIDBatch(unhiddenBatchIDs, func(batch []string) error {
				args := make([]any, len(batch))
				for i, id := range batch {
					args[i] = id
				}
				active, err := service.store.Query(writeCtx,
					`SELECT DISTINCT batch_id FROM generation_tasks WHERE batch_id != '' AND batch_id IN (`+platform.SQLPlaceholders(len(batch))+`) AND status IN (`+nonTerminalStatusList()+`)`,
					args...,
				)
				if err != nil {
					return err
				}
				for _, row := range active.Values {
					if len(row) == 1 {
						if bid, ok := row[0].(string); ok {
							nonTerminalBatches[bid] = true
						}
					}
				}
				return nil
			})
			if err != nil {
				return err
			}
		}
		var hideSingleIDs, hideBatchIDs []string
		for _, members := range byUnit {
			batchID := members[0].batchID
			if batchID != "" && nonTerminalBatches[batchID] {
				continue
			}
			hasNonTerminal := false
			hasSucceeded := false
			hasFailed := false
			for _, m := range members {
				if !isTerminalStatus(m.status) {
					hasNonTerminal = true
					break
				}
				if m.status == TaskStatusSucceeded {
					hasSucceeded = true
				} else if m.status == TaskStatusFailed {
					hasFailed = true
				}
			}
			if hasNonTerminal || (!hasSucceeded && hasFailed) {
				continue
			}
			if batchID != "" {
				hideBatchIDs = append(hideBatchIDs, batchID)
			} else {
				hideSingleIDs = append(hideSingleIDs, members[0].id)
			}
			for _, m := range members {
				changedIDs = append(changedIDs, m.id)
			}
		}
		if len(hideSingleIDs) == 0 && len(hideBatchIDs) == 0 {
			return nil
		}
		now := service.tasks.nowMs()
		var stmts []sqlite.Statement
		if len(hideSingleIDs) > 0 {
			_ = platform.EachIDBatch(hideSingleIDs, func(batch []string) error {
				args := make([]any, 0, len(batch)+1)
				args = append(args, now)
				for _, id := range batch {
					args = append(args, id)
				}
				stmts = append(stmts, sqlite.Statement{
					SQL:  `UPDATE generation_tasks SET hidden_at=? WHERE hidden_at=0 AND id IN (` + platform.SQLPlaceholders(len(batch)) + `)`,
					Args: args,
				})
				return nil
			})
		}
		if len(hideBatchIDs) > 0 {
			_ = platform.EachIDBatch(hideBatchIDs, func(batch []string) error {
				args := make([]any, 0, len(batch)+1)
				args = append(args, now)
				for _, id := range batch {
					args = append(args, id)
				}
				stmts = append(stmts, sqlite.Statement{
					SQL:  `UPDATE generation_tasks SET hidden_at=? WHERE hidden_at=0 AND batch_id != '' AND batch_id IN (` + platform.SQLPlaceholders(len(batch)) + `)`,
					Args: args,
				})
				return nil
			})
		}
		results, err := service.store.Transaction(writeCtx, stmts)
		if err != nil {
			return err
		}
		for _, res := range results {
			hiddenCount += int(res.Changes)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	if hiddenCount > 0 && service.changes != nil {
		changes := make([]platform.Change, 0, len(changedIDs))
		for _, id := range changedIDs {
			changes = append(changes, platform.Change{Resource: platform.TaskResource, ID: id, Kind: "updated"})
		}
		service.changes.PublishBatch(changes...)
	}
	return hiddenCount, nil
}

func (service *Service) WithdrawBatch(ctx context.Context, batchID string) (BatchControlResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return BatchControlResult{}, ErrTaskNotFound
	}
	if strings.TrimSpace(batchID) == "" {
		return BatchControlResult{}, fmt.Errorf("%w: empty batch id", ErrTaskStateConflict)
	}
	var (
		result    BatchControlResult
		updated   []TaskSummary
		reclaimed []string
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		records, err := service.loadBatchTaskRecords(writeCtx, batchID)
		if err != nil {
			return err
		}
		if len(records) == 0 {
			return fmt.Errorf("%w: batch %s not found", ErrTaskNotFound, batchID)
		}
		var pending []int
		var pendingIDs []string
		for i, rec := range records {
			if isTerminalStatus(rec.Status) {
				continue
			}
			if rec.Status != TaskStatusPending {
				return fmt.Errorf("%w: batch %s task %s is %s", ErrTaskStateConflict, batchID, rec.ID, rec.Status)
			}
			pending = append(pending, i)
			pendingIDs = append(pendingIDs, rec.ID)
		}
		if len(pending) == 0 {
			return fmt.Errorf("%w: batch %s has no pending tasks", ErrTaskStateConflict, batchID)
		}
		candidates := service.loadTaskInputAssetIDs(writeCtx, pendingIDs...)
		now := service.tasks.nowMs()
		stmts := make([]sqlite.Statement, 0, len(pending)*2)
		for _, idx := range pending {
			id := records[idx].ID
			stmts = append(stmts,
				sqlite.Statement{
					SQL: `DELETE FROM generation_task_inputs
						WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND status='pending')`,
					Args: []any{id, id},
				},
				sqlite.Statement{
					SQL:  `UPDATE generation_tasks SET status='cancelled', updated_at=?, finished_at=? WHERE id=? AND status='pending'`,
					Args: []any{now, now, id},
				},
			)
		}
		results, err := service.store.Transaction(writeCtx, stmts)
		if err != nil {
			return err
		}
		for i, idx := range pending {
			if results[i*2+1].Changes != 1 {
				return fmt.Errorf("%w: batch %s state changed", ErrTaskStateConflict, batchID)
			}
			records[idx].Status = TaskStatusCancelled
			records[idx].UpdatedAt = now
			records[idx].FinishedAt = now
		}
		reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		presented := service.presentTaskSliceCtx(writeCtx, records)
		for _, idx := range pending {
			updated = append(updated, presented[idx])
		}
		result = BatchControlResult{BatchID: batchID, Tasks: presented}
		return nil
	})
	if err != nil {
		return BatchControlResult{}, err
	}
	service.publishDeletedAssets(reclaimed)
	service.publishTasksUpdated(updated, true)
	return result, nil
}

func (service *Service) AbandonBatch(ctx context.Context, batchID string) (BatchControlResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return BatchControlResult{}, ErrTaskNotFound
	}
	if strings.TrimSpace(batchID) == "" {
		return BatchControlResult{}, fmt.Errorf("%w: empty batch id", ErrTaskStateConflict)
	}
	var (
		result       BatchControlResult
		updated      []TaskSummary
		abandonedIDs []string
		reclaimed    []string
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		records, err := service.loadBatchTaskRecords(writeCtx, batchID)
		if err != nil {
			return err
		}
		if len(records) == 0 {
			return fmt.Errorf("%w: batch %s not found", ErrTaskNotFound, batchID)
		}
		var targets []int
		for i, rec := range records {
			if isTerminalStatus(rec.Status) {
				continue
			}
			if rec.Status == TaskStatusSubmitting || (rec.Status == TaskStatusArchiving && !rec.HasRemoteLocator()) {
				return fmt.Errorf("%w: batch %s task %s is %s", ErrTaskStateConflict, batchID, rec.ID, rec.Status)
			}
			targets = append(targets, i)
		}
		if len(targets) == 0 {
			return fmt.Errorf("%w: batch %s has no abandonable tasks", ErrTaskStateConflict, batchID)
		}
		now := service.tasks.nowMs()
		stmts := make([]sqlite.Statement, 0, len(targets)*2)
		for _, idx := range targets {
			records[idx].Status = TaskStatusAbandoned
			records[idx].NextPollAt = 0
			records[idx].UpdatedAt = now
			records[idx].FinishedAt = now
			stmt, err := updateTaskStatement(records[idx])
			if err != nil {
				return err
			}
			stmts = append(stmts, deleteTaskInputsStatement(records[idx].ID), stmt)
			abandonedIDs = append(abandonedIDs, records[idx].ID)
		}
		candidates := service.loadTaskInputAssetIDs(writeCtx, abandonedIDs...)
		if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
			return err
		}
		reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		presented := service.presentTaskSliceCtx(writeCtx, records)
		for _, idx := range targets {
			updated = append(updated, presented[idx])
		}
		result = BatchControlResult{BatchID: batchID, Tasks: presented}
		return nil
	})
	if err != nil {
		return BatchControlResult{}, err
	}
	service.publishDeletedAssets(reclaimed)
	service.publishTasksUpdated(updated, true)
	for _, id := range abandonedIDs {
		service.tasks.cancelTaskDownload(id)
	}
	return result, nil
}

func (service *Service) CancelBatch(ctx context.Context, batchID string) (BatchCancelResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return BatchCancelResult{}, ErrTaskNotFound
	}
	if strings.TrimSpace(batchID) == "" {
		return BatchCancelResult{}, fmt.Errorf("%w: empty batch id", ErrTaskStateConflict)
	}
	engine := service.tasks
	var (
		localCancelIDs []string
		localUpdated   []TaskSummary
		remoteTargets  []TaskRecord
		reclaimed      []string
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		records, err := service.loadBatchTaskRecords(writeCtx, batchID)
		if err != nil {
			return err
		}
		if len(records) == 0 {
			return fmt.Errorf("%w: batch %s not found", ErrTaskNotFound, batchID)
		}
		protectedMode := service.isReadOnlyProtected()
		now := engine.nowMs()
		var stmts []sqlite.Statement
		for i := range records {
			rec := &records[i]
			if rec.Status == TaskStatusPending || (rec.Status == TaskStatusSubmitting && rec.SubmitEvidence == SubmitEvidenceNotSent) {
				rec.Status = TaskStatusCancelled
				rec.ErrorCode = ""
				rec.ErrorParams = map[string]string{}
				rec.NextPollAt = 0
				rec.PollFailCount = 0
				rec.UpdatedAt = now
				rec.FinishedAt = now
				stmt, err := updateTaskStatement(*rec)
				if err != nil {
					return err
				}
				stmts = append(stmts, deleteTaskInputsStatement(rec.ID), stmt)
				localCancelIDs = append(localCancelIDs, rec.ID)
				localUpdated = append(localUpdated, service.presentTaskSummaryCtx(writeCtx, *rec))
				continue
			}
			if !protectedMode && rec.ErrorCode != CodeProviderMissing && taskCancelable(*rec) {
				remoteTargets = append(remoteTargets, *rec)
			}
		}
		if len(localCancelIDs) == 0 && len(remoteTargets) == 0 {
			return fmt.Errorf("%w: batch %s has no cancelable tasks", ErrTaskStateConflict, batchID)
		}
		if len(stmts) > 0 {
			candidates := service.loadTaskInputAssetIDs(writeCtx, localCancelIDs...)
			if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
				return err
			}
			reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		}
		return nil
	})
	if err != nil {
		return BatchCancelResult{}, err
	}
	service.publishDeletedAssets(reclaimed)
	engine.cancelPreUploadExecs(localCancelIDs)
	if len(localUpdated) > 0 {
		service.publishTasksUpdated(localUpdated, true)
	}
	if len(remoteTargets) == 0 {
		tasks, loadErr := service.ListBatchTasks(ctx, batchID)
		if loadErr != nil {
			return BatchCancelResult{}, loadErr
		}
		return BatchCancelResult{BatchID: batchID, Outcome: CancelOutcomeCancelled, Tasks: tasks}, nil
	}
	outcomes := make([]CancelOutcome, len(remoteTargets))
	errs := make([]error, len(remoteTargets))
	var wg sync.WaitGroup
	for i, target := range remoteTargets {
		wg.Add(1)
		go func(i int, target TaskRecord) {
			defer wg.Done()
			res, cancelErr := service.CancelTask(ctx, target.ID)
			outcomes[i] = res.Outcome
			errs[i] = cancelErr
		}(i, target)
	}
	wg.Wait()

	var (
		memberErrors []BatchMemberError
		firstErr     error
	)
	for i, cancelErr := range errs {
		if cancelErr == nil {
			continue
		}
		if firstErr == nil {
			firstErr = cancelErr
		}
		outcomes[i] = CancelOutcomeUnsupportedInState
		code, params := taskErrorCodeParams(cancelErr)
		memberErrors = append(memberErrors, BatchMemberError{
			TaskID: remoteTargets[i].ID, Code: code, Params: params,
		})
	}
	if firstErr != nil && len(localCancelIDs) == 0 && len(memberErrors) == len(remoteTargets) {
		return BatchCancelResult{}, firstErr
	}
	tasks, loadErr := service.ListBatchTasks(ctx, batchID)
	if loadErr != nil {
		return BatchCancelResult{}, loadErr
	}
	return BatchCancelResult{
		BatchID: batchID,
		Outcome: aggregateCancelOutcome(outcomes),
		Tasks:   tasks,
		Errors:  memberErrors,
	}, nil
}

func (service *Service) RefreshBatch(ctx context.Context, batchID string) (BatchControlResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return BatchControlResult{}, ErrTaskNotFound
	}
	if strings.TrimSpace(batchID) == "" {
		return BatchControlResult{}, fmt.Errorf("%w: empty batch id", ErrTaskStateConflict)
	}
	records, err := service.loadBatchTaskRecords(ctx, batchID)
	if err != nil {
		return BatchControlResult{}, err
	}
	if len(records) == 0 {
		return BatchControlResult{}, fmt.Errorf("%w: batch %s not found", ErrTaskNotFound, batchID)
	}
	var targets []TaskRecord
	for _, rec := range records {
		actions := ProjectAllowedActions(rec, service.actionProjectionContext(rec, false, false))
		if slices.Contains(actions, TaskActionRefresh) && rec.HasRemoteLocator() {
			targets = append(targets, rec)
		}
	}
	if len(targets) == 0 {
		return BatchControlResult{}, fmt.Errorf("%w: batch %s has no refreshable tasks", ErrTaskStateConflict, batchID)
	}
	var (
		memberErrors []BatchMemberError
		firstErr     error
		refreshedAny bool
	)
	for _, target := range targets {
		if _, refreshErr := service.RefreshTask(ctx, target.ID); refreshErr != nil {
			if firstErr == nil {
				firstErr = refreshErr
			}
			code, params := taskErrorCodeParams(refreshErr)
			memberErrors = append(memberErrors, BatchMemberError{
				TaskID: target.ID, Code: code, Params: params,
			})
			continue
		}
		refreshedAny = true
	}
	if !refreshedAny && firstErr != nil {
		return BatchControlResult{}, firstErr
	}
	tasks, loadErr := service.ListBatchTasks(ctx, batchID)
	if loadErr != nil {
		return BatchControlResult{}, loadErr
	}
	return BatchControlResult{BatchID: batchID, Tasks: tasks, Errors: memberErrors}, nil
}
