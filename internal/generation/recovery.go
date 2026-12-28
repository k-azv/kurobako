package generation

import (
	"context"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
)

const startupRecoveryPollDelay = 2 * time.Second

type recoveryItem struct {
	record      TaskRecord
	statements  []sqlite.Statement
	publish     bool
	enqueueArch bool
}

// reconcileOnStartup 严格按优先级 1 → 4 收敛启动遗留的非终态任务
func (engine *taskEngine) reconcileOnStartup(ctx context.Context, protectedMode bool) error {
	return engine.reconcileTasks(ctx, protectedMode, true)
}

// reconcileProvidersRecovered 在退出只读保护态后只重跑优先级 3/4，恢复远端任务调度或落入 provider_missing
func (engine *taskEngine) reconcileProvidersRecovered(ctx context.Context) error {
	if engine.service == nil || engine.service.isReadOnlyProtected() {
		return nil
	}
	engine.mu.Lock()
	running := engine.started && !engine.closed
	engine.mu.Unlock()
	if !running {
		return nil
	}
	return engine.reconcileTasks(ctx, false, false)
}

func (engine *taskEngine) reconcileTasks(ctx context.Context, protectedMode bool, includeLocal bool) error {
	service := engine.service
	if service == nil || service.store == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	now := engine.nowMs()
	buckets := [4][]recoveryItem{}
	var reclaimed []string
	dbCtx, cancel := context.WithTimeout(ctx, mediaDBTimeout)
	defer cancel()
	err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		records, err := service.queryTaskRecords(
			writeCtx,
			`t.status IN (`+nonTerminalStatusList()+`)`,
			`t.created_at ASC,t.batch_id ASC,t.batch_index ASC,t.id ASC`,
		)
		if err != nil {
			return err
		}
		for _, record := range records {
			var (
				item     recoveryItem
				priority int
			)
			switch {
			case record.DriverKind == TaskDriverLocal:
				if includeLocal {
					item, priority = recoveryFailedItem(record, CodeLocalQueuedInterrupted, now), 1
				}
			case record.NodeKind == NodeKindText:
				item, priority = engine.planTextRecovery(record, includeLocal, now)
			default:
				item, priority = engine.planMediaRecovery(record, protectedMode, includeLocal, now)
			}
			if priority == 0 {
				continue
			}
			buckets[priority-1] = append(buckets[priority-1], item)
		}
		var (
			statements      []sqlite.Statement
			releasedTaskIDs []string
		)
		for _, bucket := range buckets {
			for _, item := range bucket {
				statements = append(statements, item.statements...)
				if isTerminalStatus(item.record.Status) {
					releasedTaskIDs = append(releasedTaskIDs, item.record.ID)
				}
			}
		}
		if len(statements) == 0 {
			return nil
		}
		candidates := service.loadTaskInputAssetIDs(writeCtx, releasedTaskIDs...)
		if _, err = service.store.Transaction(writeCtx, statements); err != nil {
			return err
		}
		reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		return nil
	})
	if err != nil {
		return fmt.Errorf("generation: reconcile interrupted tasks: %w", err)
	}
	service.publishDeletedAssets(reclaimed)
	if includeLocal {
		if err := cleanupLocalTempRoot(engine.localTempRoot()); err != nil {
			return fmt.Errorf("generation: cleanup local temp root: %w", err)
		}
	}
	for _, bucket := range buckets {
		for _, item := range bucket {
			if item.publish {
				service.publishTask(service.presentTaskSummary(item.record), "updated", false)
			}
			if item.enqueueArch {
				engine.enqueueTaskArchive(item.record.ID, item.record.BatchID, item.record.ProviderID)
			}
		}
	}
	return nil
}

func (engine *taskEngine) planMediaRecovery(record TaskRecord, protectedMode bool, includeLocal bool, now int64) (recoveryItem, int) {
	if includeLocal {
		switch {
		case record.Status == TaskStatusPending:
			return recoveryFailedItem(record, CodeLocalQueuedInterrupted, now), 1
		case record.Status == TaskStatusSubmitting && record.SubmitEvidence == SubmitEvidenceNotSent:
			return recoveryFailedItem(record, CodeLocalQueuedInterrupted, now), 1
		case record.Status == TaskStatusArchiving && !record.HasRemoteLocator():
			return recoveryFailedItem(record, CodeSyncArchiveInterrupted, now), 1
		case record.Status == TaskStatusSubmitting && record.SubmitEvidence == SubmitEvidenceAmbiguous && !record.HasRemoteLocator():
			next := record
			next.Status = TaskStatusUncertain
			next.ErrorCode = CodeSubmitInterruptedUncertain
			next.ErrorParams = map[string]string{}
			next.NextPollAt = 0
			next.UpdatedAt = now
			stmt, err := updateTaskStatement(next)
			if err != nil {
				return recoveryItem{}, 0
			}
			return recoveryItem{record: next, statements: []sqlite.Statement{stmt}, publish: true}, 2
		}
	}
	if !record.HasRemoteLocator() {
		return recoveryItem{}, 0
	}
	if protectedMode {
		if record.NextPollAt != 0 {
			next := record
			next.NextPollAt = 0
			next.UpdatedAt = now
			stmt, err := updateTaskStatement(next)
			if err != nil {
				return recoveryItem{}, 0
			}
			return recoveryItem{record: next, statements: []sqlite.Statement{stmt}, publish: true}, 3
		}
		return recoveryItem{}, 0
	}
	_, providerOK := engine.service.providerCopy(record.ProviderID)
	if !providerOK {
		if record.Status == TaskStatusUncertain && record.ErrorCode == CodeProviderMissing &&
			record.NextPollAt == 0 && len(record.ErrorParams) == 0 {
			return recoveryItem{}, 0
		}
		next := record
		next.Status = TaskStatusUncertain
		next.ErrorCode = CodeProviderMissing
		next.ErrorParams = map[string]string{}
		next.NextPollAt = 0
		next.UpdatedAt = now
		stmt, err := updateTaskStatement(next)
		if err != nil {
			return recoveryItem{}, 0
		}
		return recoveryItem{record: next, statements: []sqlite.Statement{stmt}, publish: true}, 4
	}
	switch record.Status {
	case TaskStatusQueued, TaskStatusRunning:
		nextPollAt := now + startupRecoveryPollDelay.Milliseconds()
		if nextPollAt <= now {
			nextPollAt = now + 1
		}
		next := record
		next.NextPollAt = nextPollAt
		next.UpdatedAt = now
		stmt, err := updateTaskStatement(next)
		if err != nil {
			return recoveryItem{}, 0
		}
		return recoveryItem{record: next, statements: []sqlite.Statement{stmt}, publish: true}, 3
	case TaskStatusArchiving:
		item := recoveryItem{record: record, enqueueArch: true}
		if record.NextPollAt != 0 {
			next := record
			next.NextPollAt = 0
			next.UpdatedAt = now
			stmt, err := updateTaskStatement(next)
			if err != nil {
				return recoveryItem{}, 0
			}
			item.record = next
			item.statements = []sqlite.Statement{stmt}
			item.publish = true
		}
		return item, 3
	case TaskStatusUncertain:
		if record.ErrorCode == CodeProviderMissing || record.NextPollAt != 0 {
			next := record
			if next.ErrorCode == CodeProviderMissing {
				next.ErrorCode = ""
				next.ErrorParams = map[string]string{}
			}
			next.NextPollAt = 0
			next.UpdatedAt = now
			stmt, err := updateTaskStatement(next)
			if err != nil {
				return recoveryItem{}, 0
			}
			return recoveryItem{record: next, statements: []sqlite.Statement{stmt}, publish: true}, 3
		}
	}
	return recoveryItem{}, 0
}

func (engine *taskEngine) planTextRecovery(record TaskRecord, includeLocal bool, now int64) (recoveryItem, int) {
	if !includeLocal {
		return recoveryItem{}, 0
	}
	switch {
	case record.Status == TaskStatusPending:
		return recoveryFailedItem(record, CodeLocalQueuedInterrupted, now), 1
	case record.Status == TaskStatusSubmitting && record.SubmitEvidence == SubmitEvidenceNotSent:
		return recoveryFailedItem(record, CodeLocalQueuedInterrupted, now), 1
	case record.Status == TaskStatusRunning:
		return recoveryFailedItem(record, CodeTextInterruptedOnRestart, now), 1
	}
	return recoveryItem{}, 0
}

func recoveryFailedItem(record TaskRecord, code string, now int64) recoveryItem {
	next := record
	next.Status = TaskStatusFailed
	next.FinishReason = ""
	next.ErrorCode = code
	next.ErrorParams = map[string]string{}
	next.NextPollAt = 0
	next.PollFailCount = 0
	next.FinishedAt = now
	next.UpdatedAt = now
	return recoveryItem{
		record:  next,
		publish: true,
		statements: []sqlite.Statement{
			deleteTaskInputsStatement(record.ID),
			{
				SQL: `UPDATE generation_tasks
					SET status=?, finish_reason='', error_code=?, error_params='{}',
						next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
					WHERE id=? AND status=?`,
				Args: []any{
					string(TaskStatusFailed), code, now, now, record.ID, string(record.Status),
				},
			},
		},
	}
}
