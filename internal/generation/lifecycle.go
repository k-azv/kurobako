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
		engine.settlePreUploadForQuit(item.taskID)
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

// settlePreUploadForQuit 不等待执行协程回包即当场结算尚未发包的预上传任务，避免阻塞应用退出
func (engine *taskEngine) settlePreUploadForQuit(taskID string) {
	readCtx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	record, err := engine.service.loadTaskRecord(readCtx, taskID)
	cancel()
	if err != nil || record.Status != TaskStatusSubmitting ||
		record.SubmitEvidence != SubmitEvidenceNotSent {
		return
	}
	if record.NodeKind == NodeKindText {
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: CodeTextStreamInterrupted}, "")
		return
	}
	engine.settleSubmitFailure(record, SubmitEvidenceNotSent, &TaskError{Code: CodeLocalQueuedInterrupted})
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
		rows, err := service.store.Query(writeCtx, `SELECT `+taskColumns+` FROM generation_tasks
			WHERE status IN ('submitting','running','archiving')
			ORDER BY created_at ASC,id ASC`)
		if err != nil {
			return err
		}
		now := engine.nowMs()
		var statements []sqlite.Statement
		for _, row := range rows.Values {
			record, err := taskRecordFromRow(row)
			if err != nil {
				return err
			}
			if record.NodeKind == NodeKindText && record.Status == TaskStatusRunning {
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
			if engine.isExecActive(record.ID) {
				continue
			}
			switch {
			case record.Status == TaskStatusSubmitting &&
				record.SubmitEvidence == SubmitEvidenceAmbiguous && !record.HasRemoteLocator():
				next := record
				next.Status = TaskStatusUncertain
				next.ErrorCode = CodeSubmitInterruptedUncertain
				next.ErrorParams = map[string]string{}
				next.NextPollAt = 0
				next.UpdatedAt = now
				statements = append(statements, sqlite.Statement{
					SQL: `UPDATE generation_tasks
						SET status=?, error_code=?, error_params='{}', next_poll_at=0, updated_at=?
						WHERE id=? AND status='submitting' AND submit_evidence='ambiguous'`,
					Args: []any{
						string(TaskStatusUncertain), CodeSubmitInterruptedUncertain, now, record.ID,
					},
				})
				changes = append(changes, next)
			case record.Status == TaskStatusSubmitting && record.SubmitEvidence == SubmitEvidenceNotSent:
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
							WHERE id=? AND status='submitting' AND submit_evidence='not_sent'`,
						Args: []any{
							string(TaskStatusFailed), CodeLocalQueuedInterrupted, now, now, record.ID,
						},
					},
				)
				changes = append(changes, next)
			case record.Status == TaskStatusArchiving && !record.HasRemoteLocator():
				next := record
				next.Status = TaskStatusFailed
				next.FinishReason = ""
				next.ErrorCode = CodeSyncArchiveInterrupted
				next.ErrorParams = map[string]string{}
				next.NextPollAt = 0
				next.PollFailCount = 0
				next.FinishedAt = now
				next.UpdatedAt = now
				statements = append(statements,
					sqlite.Statement{SQL: `DELETE FROM generation_task_inputs WHERE task_id=?`, Args: []any{record.ID}},
					sqlite.Statement{
						SQL: `UPDATE generation_tasks
							SET status=?, error_code=?, error_params='{}',
								next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
							WHERE id=? AND status='archiving'`,
						Args: []any{
							string(TaskStatusFailed), CodeSyncArchiveInterrupted, now, now, record.ID,
						},
					},
				)
				changes = append(changes, next)
			}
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
