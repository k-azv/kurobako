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
	archiveIndices []int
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
		records, err := service.queryTaskRecords(
			writeCtx,
			`t.status IN (`+nonTerminalStatusList()+`)`,
			`t.created_at ASC,t.id ASC,c.candidate_index ASC`,
		)
		if err != nil {
			return err
		}
		for _, record := range records {
			var (
				item     recoveryItem
				priority int
			)
			if record.NodeKind == NodeKindText {
				item, priority = engine.planTextRecovery(record, includeLocal, now)
			} else {
				item, priority = engine.planCandidateRecovery(record, protectedMode, includeLocal, now)
			}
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
			for _, candIdx := range item.archiveIndices {
				engine.enqueueCandidateArchive(item.record.ID, candIdx, item.record.ProviderID)
			}
		}
	}
	return nil
}

func (engine *taskEngine) planCandidateRecovery(record TaskRecord, protectedMode bool, includeLocal bool, now int64) (recoveryItem, int) {
	candidates := cloneCandidateRecords(record.Candidates)
	changed := make([]int, 0, len(candidates))
	var archiveIndices []int
	bestPriority := 0
	bump := func(p int) {
		if bestPriority == 0 || p < bestPriority {
			bestPriority = p
		}
	}
	_, providerOK := engine.service.providerCopy(record.ProviderID)
	for i := range candidates {
		c := &candidates[i]
		if isTerminalStatus(c.Status) {
			continue
		}
		if includeLocal {
			switch {
			case c.Status == TaskStatusPending:
				c.Status = TaskStatusFailed
				c.ErrorCode = CodeLocalQueuedInterrupted
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.PollFailCount = 0
				c.FinishedAt = now
				c.UpdatedAt = now
				changed = append(changed, i)
				bump(1)
				continue
			case c.Status == TaskStatusSubmitting && c.SubmitEvidence == SubmitEvidenceNotSent:
				c.Status = TaskStatusFailed
				c.ErrorCode = CodeLocalQueuedInterrupted
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.PollFailCount = 0
				c.FinishedAt = now
				c.UpdatedAt = now
				changed = append(changed, i)
				bump(1)
				continue
			case c.Status == TaskStatusArchiving && !c.HasRemoteLocator():
				c.Status = TaskStatusFailed
				c.ErrorCode = CodeSyncArchiveInterrupted
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.PollFailCount = 0
				c.FinishedAt = now
				c.UpdatedAt = now
				changed = append(changed, i)
				bump(1)
				continue
			case c.Status == TaskStatusSubmitting && c.SubmitEvidence == SubmitEvidenceAmbiguous && !c.HasRemoteLocator():
				c.Status = TaskStatusUncertain
				c.ErrorCode = CodeSubmitInterruptedUncertain
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.UpdatedAt = now
				changed = append(changed, i)
				bump(2)
				continue
			}
		}
		if !c.HasRemoteLocator() {
			continue
		}
		if protectedMode {
			if c.NextPollAt != 0 {
				c.NextPollAt = 0
				c.UpdatedAt = now
				changed = append(changed, i)
				bump(3)
			}
			continue
		}
		if !providerOK {
			if !(c.Status == TaskStatusUncertain && c.ErrorCode == CodeProviderMissing &&
				c.NextPollAt == 0 && len(c.ErrorParams) == 0) {
				c.Status = TaskStatusUncertain
				c.ErrorCode = CodeProviderMissing
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.UpdatedAt = now
				changed = append(changed, i)
				bump(4)
			}
			continue
		}
		switch c.Status {
		case TaskStatusQueued, TaskStatusRunning:
			nextPollAt := now + startupRecoveryPollDelay.Milliseconds()
			if nextPollAt <= now {
				nextPollAt = now + 1
			}
			c.NextPollAt = nextPollAt
			c.UpdatedAt = now
			changed = append(changed, i)
			bump(3)
		case TaskStatusArchiving:
			archiveIndices = append(archiveIndices, c.CandidateIndex)
			if c.NextPollAt != 0 {
				c.NextPollAt = 0
				c.UpdatedAt = now
				changed = append(changed, i)
			}
			bump(3)
		case TaskStatusUncertain:
			if c.ErrorCode == CodeProviderMissing {
				c.ErrorCode = ""
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.UpdatedAt = now
				changed = append(changed, i)
				bump(3)
			} else if c.NextPollAt != 0 {
				c.NextPollAt = 0
				c.UpdatedAt = now
				changed = append(changed, i)
				bump(3)
			}
		}
	}
	if bestPriority == 0 {
		return recoveryItem{}, 0
	}
	item := recoveryItem{
		record:         record,
		archiveIndices: archiveIndices,
	}
	if len(changed) > 0 {
		stmts, agg, err := buildCandidateCommitStatements(record, candidates, changed, now)
		if err != nil {
			return recoveryItem{}, 0
		}
		applyAggregateToRecord(&item.record, agg, candidates)
		item.statements = stmts
		item.publish = true
	}
	return item, bestPriority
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
