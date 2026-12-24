package generation

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
)

const (
	defaultQuitGraceWindow = 4 * time.Second
	quitDrainTimeout       = 300 * time.Millisecond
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
	if ctx == nil {
		ctx = context.Background()
	}
	engine := service.tasks
	engine.mu.Lock()
	if !engine.started || engine.closed {
		engine.mu.Unlock()
		return ErrTaskEngineNotStarted
	}
	engine.paused = true
	var preUploads, archivingBodies, archivingRemotes, ambiguous []*activeExecution
	for _, exec := range engine.activeExec {
		switch exec.stage {
		case execStageClaiming, execStagePreUpload:
			preUploads = append(preUploads, exec)
		case execStageArchivingBody:
			archivingBodies = append(archivingBodies, exec)
		case execStageArchivingRemote:
			archivingRemotes = append(archivingRemotes, exec)
		case execStageAmbiguous:
			ambiguous = append(ambiguous, exec)
		}
	}
	textIDs := make([]string, 0, len(engine.textStreams))
	for taskID := range engine.textStreams {
		textIDs = append(textIDs, taskID)
	}
	engine.mu.Unlock()
	sort.Strings(textIDs)
	engine.WakeDispatch()

	for _, item := range preUploads {
		engine.cancelExec(item)
	}
	for _, item := range preUploads {
		engine.settlePreUploadForQuit(item)
	}
	drainCtx, drainCancel := context.WithTimeout(ctx, quitDrainTimeout)
	waitExecsWithCtx(drainCtx, preUploads)
	drainCancel()

	for _, taskID := range textIDs {
		engine.settleTextStreamForQuit(taskID)
	}

	for _, item := range archivingBodies {
		engine.cancelExec(item)
	}
	waitExecsWithCtx(ctx, archivingBodies)

	for _, item := range archivingRemotes {
		engine.cancelExec(item)
	}
	waitExecsWithCtx(ctx, archivingRemotes)

	if len(ambiguous) > 0 {
		if graceTimeout <= 0 {
			graceTimeout = defaultQuitGraceWindow
		}
		graceCtx, graceCancel := context.WithTimeout(ctx, graceTimeout)
		waitExecsWithCtx(graceCtx, ambiguous)
		graceCancel()
		for _, item := range ambiguous {
			select {
			case <-item.done:
			default:
				item.graceExp.Store(true)
				engine.cancelExec(item)
			}
		}
		drainCtx, drainCancel := context.WithTimeout(ctx, quitDrainTimeout)
		waitExecsWithCtx(drainCtx, ambiguous)
		drainCancel()
	}
	return nil
}

func waitExecsWithCtx(ctx context.Context, list []*activeExecution) {
	for _, item := range list {
		select {
		case <-item.done:
		case <-ctx.Done():
			return
		}
	}
}

// settlePreUploadForQuit 不等待执行协程回包即当场结算尚未发包的预上传任务或 fan-out 候选，避免阻塞应用退出
func (engine *taskEngine) settlePreUploadForQuit(exec *activeExecution) {
	if exec == nil {
		return
	}
	readCtx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	record, err := engine.service.loadTaskRecord(readCtx, exec.taskID)
	cancel()
	if err != nil {
		return
	}
	if exec.candidateIndex >= 0 && len(record.Candidates) > 0 {
		pos := candidateIndexIn(record.Candidates, exec.candidateIndex)
		if pos < 0 || record.Candidates[pos].Status != TaskStatusSubmitting ||
			record.Candidates[pos].SubmitEvidence != SubmitEvidenceNotSent {
			return
		}
		engine.settleCandidateTerminal(
			record.ID, exec.candidateIndex, []TaskStatus{TaskStatusSubmitting}, "",
			TaskStatusFailed, SubmitEvidenceNotSent, CodeLocalQueuedInterrupted, nil,
		)
		return
	}
	if record.NodeKind == NodeKindText {
		if record.Status != TaskStatusSubmitting || record.SubmitEvidence != SubmitEvidenceNotSent {
			return
		}
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: CodeTextStreamInterrupted}, "")
		return
	}
	if len(record.Candidates) == 0 {
		return
	}
	// native_batch 原地重试时父聚合 submit_evidence 可能仍为 accepted，仅结算处于 submitting(not_sent) 的候选
	_, _, _ = engine.mutateCandidatesTx(record.ID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		changed := make([]int, 0, len(candidates))
		for i := range candidates {
			c := &candidates[i]
			if c.Status != TaskStatusSubmitting || c.SubmitEvidence != SubmitEvidenceNotSent {
				continue
			}
			c.Status = TaskStatusFailed
			c.SubmitEvidence = SubmitEvidenceNotSent
			c.ErrorCode = CodeLocalQueuedInterrupted
			c.ErrorParams = map[string]string{}
			c.NextPollAt = 0
			c.PollFailCount = 0
			c.FinishedAt = now
			c.UpdatedAt = now
			changed = append(changed, i)
		}
		return changed, nil, nil
	})
}

// settleTextStreamForQuit 先断流并由独立 dbCtx 同步落盘 failed，写库成功后才关闭会话
func (engine *taskEngine) settleTextStreamForQuit(taskID string) {
	service := engine.service
	if service == nil || service.store == nil {
		return
	}
	var (
		summary         TaskSummary
		changed         bool
		terminalAlready bool
		session         *textStreamSession
	)
	func() {
		unlock := engine.lockTask(taskID)
		defer unlock()
		session = engine.textStreamFor(taskID)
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
		dbCtx, dbCancel := context.WithTimeout(context.Background(), mediaDBTimeout)
		defer dbCancel()
		err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
			current, err := service.loadTaskRecord(writeCtx, taskID)
			if err != nil {
				return err
			}
			if current.NodeKind != NodeKindText ||
				(current.Status != TaskStatusRunning && current.Status != TaskStatusSubmitting) {
				terminalAlready = true
				return nil
			}
			const match = `node_kind='text' AND status IN ('running','submitting')`
			now := engine.nowMs()
			results, err := service.store.Transaction(writeCtx, []sqlite.Statement{
				{
					SQL: `DELETE FROM generation_task_inputs
						WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND ` + match + `)`,
					Args: []any{taskID, taskID},
				},
				{
					SQL: `UPDATE generation_tasks
						SET status=?, finish_reason='', error_code=?, error_params='{}',
							next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
						WHERE id=? AND ` + match,
					Args: []any{
						string(TaskStatusFailed), CodeTextStreamInterrupted, now, now, taskID,
					},
				},
			})
			if err != nil {
				return err
			}
			if len(results) < 2 || results[1].Changes != 1 {
				terminalAlready = true
				return nil
			}
			current.Status = TaskStatusFailed
			current.FinishReason = ""
			current.ErrorCode = CodeTextStreamInterrupted
			current.ErrorParams = map[string]string{}
			current.NextPollAt = 0
			current.PollFailCount = 0
			current.FinishedAt = now
			current.UpdatedAt = now
			summary = service.presentTaskSummary(current)
			changed = true
			return nil
		})
		if err != nil {
			return
		}
		if changed || terminalAlready {
			engine.closeAndDetachTextStream(session)
		}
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
	textIDs := make([]string, 0, len(engine.textStreams))
	for taskID := range engine.textStreams {
		textIDs = append(textIDs, taskID)
	}
	engine.mu.Unlock()
	sort.Strings(textIDs)

	for _, taskID := range textIDs {
		engine.settleTextStreamForQuit(taskID)
	}
	engine.reconcileQuitOrphans()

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

func (engine *taskEngine) reconcileQuitOrphans() {
	service := engine.service
	if service == nil || service.store == nil {
		return
	}
	var (
		changes        []TaskRecord
		textFailureIDs []string
	)
	dbCtx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	defer cancel()
	err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		records, err := service.queryTaskRecords(
			writeCtx,
			`t.status IN ('submitting','running','archiving')`,
			`t.created_at ASC,t.id ASC,c.candidate_index ASC`,
		)
		if err != nil {
			return err
		}
		now := engine.nowMs()
		var statements []sqlite.Statement
		for _, record := range records {
			if record.NodeKind == NodeKindText {
				if record.Status == TaskStatusRunning {
					next := record
					next.Status = TaskStatusFailed
					next.FinishReason = ""
					next.ErrorCode = CodeTextStreamInterrupted
					next.ErrorParams = map[string]string{}
					next.NextPollAt = 0
					next.PollFailCount = 0
					next.FinishedAt = now
					next.UpdatedAt = now
					statements = append(statements,
						sqlite.Statement{SQL: `DELETE FROM generation_task_inputs WHERE task_id=?`, Args: []any{record.ID}},
						sqlite.Statement{
							SQL: `UPDATE generation_tasks
								SET status=?, finish_reason='', error_code=?, error_params='{}',
									next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
								WHERE id=? AND node_kind='text' AND status='running'`,
							Args: []any{
								string(TaskStatusFailed), CodeTextStreamInterrupted, now, now, record.ID,
							},
						},
					)
					changes = append(changes, next)
					textFailureIDs = append(textFailureIDs, record.ID)
					continue
				}
				if !engine.isExecActiveForTask(record.ID) &&
					record.Status == TaskStatusSubmitting &&
					record.SubmitEvidence == SubmitEvidenceNotSent {
					next := record
					next.Status = TaskStatusFailed
					next.FinishReason = ""
					next.ErrorCode = CodeLocalQueuedInterrupted
					next.ErrorParams = map[string]string{}
					next.NextPollAt = 0
					next.PollFailCount = 0
					next.FinishedAt = now
					next.UpdatedAt = now
					statements = append(statements,
						sqlite.Statement{SQL: `DELETE FROM generation_task_inputs WHERE task_id=?`, Args: []any{record.ID}},
						sqlite.Statement{
							SQL: `UPDATE generation_tasks
								SET status=?, finish_reason='', error_code=?, error_params='{}',
									next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
								WHERE id=? AND node_kind='text' AND status='submitting' AND submit_evidence='not_sent'`,
							Args: []any{
								string(TaskStatusFailed), CodeLocalQueuedInterrupted, now, now, record.ID,
							},
						},
					)
					changes = append(changes, next)
				}
				continue
			}
			isFanout := record.ExecutionMode == ExecutionModeFanout && len(record.Candidates) > 0
			if !isFanout && engine.isExecActiveForTask(record.ID) {
				continue
			}
			if len(record.Candidates) == 0 {
				continue
			}
			candidates := cloneCandidateRecords(record.Candidates)
			changed := make([]int, 0, len(candidates))
			for i := range candidates {
				c := &candidates[i]
				if isFanout && engine.isExecActive(candidateExecKey(record.ID, c.CandidateIndex)) {
					continue
				}
				switch {
				case c.Status == TaskStatusSubmitting && c.SubmitEvidence == SubmitEvidenceAmbiguous && !c.HasRemoteLocator():
					c.Status = TaskStatusUncertain
					c.ErrorCode = CodeSubmitInterruptedUncertain
					c.ErrorParams = map[string]string{}
					c.NextPollAt = 0
					c.UpdatedAt = now
					changed = append(changed, i)
				case c.Status == TaskStatusSubmitting && c.SubmitEvidence == SubmitEvidenceNotSent:
					c.Status = TaskStatusFailed
					c.ErrorCode = CodeLocalQueuedInterrupted
					c.ErrorParams = map[string]string{}
					c.NextPollAt = 0
					c.PollFailCount = 0
					c.FinishedAt = now
					c.UpdatedAt = now
					changed = append(changed, i)
				case c.Status == TaskStatusArchiving && !c.HasRemoteLocator():
					c.Status = TaskStatusFailed
					c.ErrorCode = CodeSyncArchiveInterrupted
					c.ErrorParams = map[string]string{}
					c.NextPollAt = 0
					c.PollFailCount = 0
					c.FinishedAt = now
					c.UpdatedAt = now
					changed = append(changed, i)
				}
			}
			if len(changed) == 0 {
				continue
			}
			stmts, agg, err := buildCandidateCommitStatements(record, candidates, changed, now)
			if err != nil {
				return err
			}
			statements = append(statements, stmts...)
			next := record
			applyAggregateToRecord(&next, agg, candidates)
			changes = append(changes, next)
		}
		if len(statements) == 0 {
			return nil
		}
		_, err = service.store.Transaction(writeCtx, statements)
		return err
	})
	if err != nil {
		return
	}
	for _, record := range changes {
		service.publishTask(service.presentTaskSummary(record), "updated", false)
	}
	for _, taskID := range textFailureIDs {
		if session := engine.textStreamFor(taskID); session != nil {
			engine.closeAndDetachTextStream(session)
		}
	}
}
