package generation

import (
	"context"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
)

const startupRecoveryPollDelay = 2 * time.Second

type recoveryItem struct {
	record         TaskRecord
	statements     []sqlite.Statement
	publish        bool
	enqueueArchive bool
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
	dbCtx, cancel := context.WithTimeout(ctx, mediaDBTimeout)
	defer cancel()
	err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		rows, err := service.store.Query(writeCtx, `SELECT `+taskColumns+` FROM generation_tasks
			WHERE status IN (`+nonTerminalStatusList()+`)
			ORDER BY created_at ASC,id ASC`)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			record, err := taskRecordFromRow(row)
			if err != nil {
				return err
			}
			item, priority := engine.planRecovery(record, protectedMode, includeLocal, now)
			if priority == 0 {
				continue
			}
			buckets[priority-1] = append(buckets[priority-1], item)
		}
		var statements []sqlite.Statement
		for _, bucket := range buckets {
			for _, item := range bucket {
				statements = append(statements, item.statements...)
			}
		}
		if len(statements) == 0 {
			return nil
		}
		_, err = service.store.Transaction(writeCtx, statements)
		return err
	})
	if err != nil {
		return fmt.Errorf("generation: reconcile interrupted tasks: %w", err)
	}
	for _, bucket := range buckets {
		for _, item := range bucket {
			if item.publish {
				service.publishTask(service.presentTaskSummary(item.record), "updated", false)
			}
			if item.enqueueArchive {
				engine.enqueueArchive(item.record.ID, item.record.ProviderID)
			}
		}
	}
	return nil
}

func (engine *taskEngine) planRecovery(record TaskRecord, protectedMode bool, includeLocal bool, now int64) (recoveryItem, int) {
	if includeLocal {
		switch {
		case record.Status == TaskStatusPending:
			return recoveryFailedItem(record, CodeLocalQueuedInterrupted, now), 1
		case record.Status == TaskStatusSubmitting && record.SubmitEvidence == SubmitEvidenceNotSent:
			return recoveryFailedItem(record, CodeLocalQueuedInterrupted, now), 1
		case record.NodeKind == NodeKindText && record.Status == TaskStatusRunning:
			return recoveryFailedItem(record, CodeTextInterruptedOnRestart, now), 1
		case record.Status == TaskStatusArchiving && !record.HasRemoteLocator():
			return recoveryFailedItem(record, CodeSyncArchiveInterrupted, now), 1
		}
		if record.Status == TaskStatusSubmitting && record.SubmitEvidence == SubmitEvidenceAmbiguous && !record.HasRemoteLocator() {
			return recoverySubmitUncertainItem(record, CodeSubmitInterruptedUncertain, now), 2
		}
	}
	if !record.HasRemoteLocator() {
		return recoveryItem{}, 0
	}
	if protectedMode {
		if item, changed := recoverySuspendItem(record, now); changed {
			return item, 3
		}
		return recoveryItem{}, 0
	}
	if _, ok := engine.service.providerCopy(record.ProviderID); !ok {
		if item, changed := recoveryProviderMissingItem(record, now); changed {
			return item, 4
		}
		return recoveryItem{}, 0
	}
	switch record.Status {
	case TaskStatusQueued, TaskStatusRunning:
		return recoveryResumePollItem(record, now), 3
	case TaskStatusArchiving:
		return recoveryArchiveResumeItem(record, now), 3
	case TaskStatusUncertain:
		if record.ErrorCode == CodeProviderMissing {
			if item, changed := recoveryClearProviderMissingItem(record, now); changed {
				return item, 3
			}
			return recoveryItem{}, 0
		}
		if item, changed := recoveryQuietUncertainItem(record, now); changed {
			return item, 3
		}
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
			{
				SQL:  `DELETE FROM generation_task_inputs WHERE task_id=?`,
				Args: []any{record.ID},
			},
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

func recoverySubmitUncertainItem(record TaskRecord, code string, now int64) recoveryItem {
	next := record
	next.Status = TaskStatusUncertain
	next.ErrorCode = code
	next.ErrorParams = map[string]string{}
	next.NextPollAt = 0
	next.UpdatedAt = now
	return recoveryItem{
		record:  next,
		publish: true,
		statements: []sqlite.Statement{{
			SQL: `UPDATE generation_tasks
				SET status=?, error_code=?, error_params='{}', next_poll_at=0, updated_at=?
				WHERE id=? AND status=? AND submit_evidence=?`,
			Args: []any{
				string(TaskStatusUncertain), code, now, record.ID,
				string(record.Status), string(record.SubmitEvidence),
			},
		}},
	}
}

func recoverySuspendItem(record TaskRecord, now int64) (recoveryItem, bool) {
	if record.NextPollAt == 0 {
		return recoveryItem{}, false
	}
	next := record
	next.NextPollAt = 0
	next.UpdatedAt = now
	return recoveryItem{
		record:  next,
		publish: true,
		statements: []sqlite.Statement{{
			SQL:  `UPDATE generation_tasks SET next_poll_at=0, updated_at=? WHERE id=? AND status=?`,
			Args: []any{now, record.ID, string(record.Status)},
		}},
	}, true
}

func recoveryResumePollItem(record TaskRecord, now int64) recoveryItem {
	nextPollAt := now + startupRecoveryPollDelay.Milliseconds()
	if nextPollAt <= now {
		nextPollAt = now + 1
	}
	next := record
	next.NextPollAt = nextPollAt
	next.UpdatedAt = now
	return recoveryItem{
		record:  next,
		publish: true,
		statements: []sqlite.Statement{{
			SQL:  `UPDATE generation_tasks SET next_poll_at=?, updated_at=? WHERE id=? AND status=?`,
			Args: []any{nextPollAt, now, record.ID, string(record.Status)},
		}},
	}
}

func recoveryArchiveResumeItem(record TaskRecord, now int64) recoveryItem {
	item := recoveryItem{record: record, enqueueArchive: true}
	if record.NextPollAt != 0 {
		next := record
		next.NextPollAt = 0
		next.UpdatedAt = now
		item.record = next
		item.publish = true
		item.statements = []sqlite.Statement{{
			SQL:  `UPDATE generation_tasks SET next_poll_at=0, updated_at=? WHERE id=? AND status=?`,
			Args: []any{now, record.ID, string(record.Status)},
		}}
	}
	return item
}

func recoveryQuietUncertainItem(record TaskRecord, now int64) (recoveryItem, bool) {
	if record.NextPollAt == 0 {
		return recoveryItem{}, false
	}
	next := record
	next.NextPollAt = 0
	next.UpdatedAt = now
	return recoveryItem{
		record:  next,
		publish: true,
		statements: []sqlite.Statement{{
			SQL:  `UPDATE generation_tasks SET next_poll_at=0, updated_at=? WHERE id=? AND status=?`,
			Args: []any{now, record.ID, string(record.Status)},
		}},
	}, true
}

func recoveryClearProviderMissingItem(record TaskRecord, now int64) (recoveryItem, bool) {
	next := record
	next.ErrorCode = ""
	next.ErrorParams = map[string]string{}
	next.NextPollAt = 0
	next.UpdatedAt = now
	return recoveryItem{
		record:  next,
		publish: true,
		statements: []sqlite.Statement{{
			SQL: `UPDATE generation_tasks
				SET error_code='', error_params='{}', next_poll_at=0, updated_at=?
				WHERE id=? AND status='uncertain' AND error_code=?`,
			Args: []any{now, record.ID, CodeProviderMissing},
		}},
	}, true
}

func recoveryProviderMissingItem(record TaskRecord, now int64) (recoveryItem, bool) {
	if record.Status == TaskStatusUncertain && record.ErrorCode == CodeProviderMissing &&
		record.NextPollAt == 0 && len(record.ErrorParams) == 0 {
		return recoveryItem{}, false
	}
	next := record
	next.Status = TaskStatusUncertain
	next.ErrorCode = CodeProviderMissing
	next.ErrorParams = map[string]string{}
	next.NextPollAt = 0
	next.UpdatedAt = now
	return recoveryItem{
		record:  next,
		publish: true,
		statements: []sqlite.Statement{{
			SQL: `UPDATE generation_tasks
				SET status=?, error_code=?, error_params='{}', next_poll_at=0, updated_at=?
				WHERE id=? AND status IN (` + nonTerminalStatusList() + `)`,
			Args: []any{
				string(TaskStatusUncertain), CodeProviderMissing, now, record.ID,
			},
		}},
	}, true
}
