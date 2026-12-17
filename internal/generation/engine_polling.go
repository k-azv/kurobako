package generation

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
)

const (
	mediaPollTimeout     = 30 * time.Second
	pollErrorBackoffBase = 2 * time.Second
	maxPollErrorBackoff  = 30 * time.Second
)

type archiveEntry struct {
	taskID     string
	providerID string
}

func defaultPollDelay(elapsed time.Duration) time.Duration {
	switch {
	case elapsed < 10*time.Second:
		return 2 * time.Second
	case elapsed < 30*time.Second:
		return 3 * time.Second
	default:
		return 5 * time.Second
	}
}

func pollDelayFor(nowMs, createdAt int64, override time.Duration) time.Duration {
	if override > 0 {
		return override
	}
	elapsed := time.Duration(nowMs-createdAt) * time.Millisecond
	if elapsed < 0 {
		elapsed = 0
	}
	return defaultPollDelay(elapsed)
}

func (engine *taskEngine) controlLoop() {
	for {
		if engine.ctx.Err() != nil {
			return
		}
		if engine.isPaused() || engine.service.isReadOnlyProtected() {
			if !engine.waitControlSignal() {
				return
			}
			continue
		}
		rows, err := engine.service.store.Query(engine.ctx, `SELECT id,next_poll_at
			FROM generation_tasks
			WHERE status IN ('queued','running') AND remote_task_id != '' AND next_poll_at > 0
			ORDER BY next_poll_at ASC,id ASC LIMIT 64`)
		if err != nil {
			if engine.ctx.Err() != nil {
				return
			}
			if !engine.waitControlDuration(time.Second) {
				return
			}
			continue
		}
		now := engine.nowMs()
		var earliestFuture int64
		budgetFull := false
		scheduled := 0
		for _, row := range rows.Values {
			if len(row) < 2 {
				continue
			}
			id, idOK := row[0].(string)
			nextPollAt, nextOK := row[1].(int64)
			if !idOK || !nextOK || id == "" {
				continue
			}
			if engine.pollInflightContains(id) {
				continue
			}
			if nextPollAt <= now {
				claimed, full := engine.claimPollWorker(id)
				if full {
					budgetFull = true
					break
				}
				if !claimed {
					continue
				}
				scheduled++
				engine.wg.Add(1)
				go func(taskID string) {
					defer engine.wg.Done()
					engine.runPollWorker(taskID)
				}(id)
				continue
			}
			if earliestFuture == 0 || nextPollAt < earliestFuture {
				earliestFuture = nextPollAt
			}
		}
		if scheduled > 0 {
			continue
		}
		if earliestFuture > 0 {
			wait := time.Duration(earliestFuture-now) * time.Millisecond
			if wait < time.Millisecond {
				wait = time.Millisecond
			}
			if !engine.waitControlDuration(wait) {
				return
			}
			continue
		}
		if budgetFull || engine.hasPollInflight() {
			if !engine.waitPollSignal() {
				return
			}
			continue
		}
		if !engine.waitControlSignal() {
			return
		}
	}
}

func (engine *taskEngine) waitControlSignal() bool {
	select {
	case <-engine.controlWakeCh:
		return true
	case <-engine.pollDoneCh:
		return true
	case <-engine.ctx.Done():
		return false
	}
}

func (engine *taskEngine) waitPollSignal() bool {
	select {
	case <-engine.pollDoneCh:
		return true
	case <-engine.controlWakeCh:
		return true
	case <-engine.ctx.Done():
		return false
	}
}

func (engine *taskEngine) waitControlDuration(duration time.Duration) bool {
	timer := engine.after(duration)
	select {
	case <-timer:
		return true
	case <-engine.controlWakeCh:
		return true
	case <-engine.pollDoneCh:
		return true
	case <-engine.ctx.Done():
		return false
	}
}

func (engine *taskEngine) pollInflightContains(taskID string) bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.pollInflight[taskID]
}

func (engine *taskEngine) hasPollInflight() bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return len(engine.pollInflight) > 0
}

func (engine *taskEngine) claimPollWorker(taskID string) (bool, bool) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.closed || engine.paused {
		return false, false
	}
	if engine.pollInflight[taskID] {
		return false, false
	}
	if len(engine.pollInflight) >= engine.options.MaxPollWorkers {
		return false, true
	}
	engine.pollInflight[taskID] = true
	return true, false
}

func (engine *taskEngine) signalPollDone() {
	select {
	case engine.pollDoneCh <- struct{}{}:
	default:
	}
}

func (engine *taskEngine) runPollWorker(taskID string) {
	defer func() {
		engine.mu.Lock()
		delete(engine.pollInflight, taskID)
		engine.mu.Unlock()
		engine.signalPollDone()
	}()
	if engine.ctx.Err() != nil || engine.isPaused() || engine.service.isReadOnlyProtected() {
		return
	}
	unlock := engine.lockTask(taskID)
	defer unlock()
	if engine.ctx.Err() != nil || engine.isPaused() || engine.service.isReadOnlyProtected() {
		return
	}
	service := engine.service
	record, err := service.loadTaskRecord(engine.ctx, taskID)
	if err != nil {
		return
	}
	if record.Status != TaskStatusQueued && record.Status != TaskStatusRunning {
		return
	}
	if strings.TrimSpace(record.RemoteTaskID) == "" {
		return
	}
	now := engine.nowMs()
	if record.NextPollAt == 0 || record.NextPollAt > now {
		return
	}
	resolved, poller, err := service.asyncPollerForSnapshot(record.Snapshot)
	if err != nil {
		engine.settleUncertainTask(
			record, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			record.SubmitEvidence, CodeExecutionDriverUnavailable, nil, nil,
		)
		return
	}
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		engine.settleUncertainTask(
			record, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			record.SubmitEvidence, CodeProviderMissing, nil, nil,
		)
		return
	}
	conn := service.mediaConnectionForRecord(record, provider, resolved)
	if engine.service.isReadOnlyProtected() {
		return
	}
	pollCtx, cancel := context.WithTimeout(engine.ctx, mediaPollTimeout)
	result, pollErr := poller.Poll(pollCtx, conn, RemoteHandle{
		ID:   record.RemoteTaskID,
		Meta: cloneStringMap(record.RemoteMeta.HandleMeta),
	})
	cancel()
	if engine.ctx.Err() != nil {
		return
	}
	if pollErr != nil {
		engine.handlePollError(record, pollErr)
		return
	}
	engine.applyPollResult(record, result)
}

func (engine *taskEngine) handlePollError(record TaskRecord, pollErr error) {
	_, taskErr := classifyDownloadError(pollErr)
	code := taskErr.Code
	params := cloneParamsOrEmpty(taskErr.Params)
	expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
	if !taskErr.Retryable {
		engine.settleUncertainTask(record, expected, record.SubmitEvidence, code, params, nil)
		return
	}
	failCount := record.PollFailCount + 1
	maxFails := engine.options.PollMaxFailCount
	if maxFails <= 0 {
		maxFails = 5
	}
	if failCount >= maxFails {
		engine.settleUncertainTask(record, expected, record.SubmitEvidence, code, params, &failCount)
		return
	}
	delay := pollErrorBackoffBase
	for index := 1; index < failCount; index++ {
		if delay >= maxPollErrorBackoff/2 {
			delay = maxPollErrorBackoff
			break
		}
		delay *= 2
	}
	if delay > maxPollErrorBackoff {
		delay = maxPollErrorBackoff
	}
	if taskErr.RetryAfter > delay {
		delay = taskErr.RetryAfter
	}
	if delay > maxPollErrorBackoff {
		delay = maxPollErrorBackoff
	}
	now := engine.nowMs()
	nextPollAt := now + delay.Milliseconds()
	if nextPollAt <= now {
		nextPollAt = now + 1
	}
	stmt := sqlite.Statement{
		SQL: `UPDATE generation_tasks SET poll_fail_count=?, next_poll_at=?, updated_at=?
			WHERE id=? AND status IN ('queued','running')`,
		Args: []any{failCount, nextPollAt, now, record.ID},
	}
	engine.runTaskMutation(record, []sqlite.Statement{stmt}, 0, true, func(rec *TaskRecord) {
		rec.PollFailCount = failCount
		rec.NextPollAt = nextPollAt
		rec.UpdatedAt = now
	})
}

func (engine *taskEngine) applyPollResult(record TaskRecord, result PollResult) {
	switch result.Status {
	case RemoteStatusCompleted:
		engine.applyPollCompleted(record, result)
	case RemoteStatusFailed:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskFailed)
		engine.settleTerminalTask(
			record, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			TaskStatusFailed, record.SubmitEvidence, code, params,
		)
	case RemoteStatusCancelled:
		code, params := pollResultErrorCode(result.Error, "")
		engine.settleTerminalTask(
			record, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			TaskStatusCancelled, record.SubmitEvidence, code, params,
		)
	case RemoteStatusNotFound:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskNotFound)
		engine.settleTerminalTask(
			record, []TaskStatus{TaskStatusQueued, TaskStatusRunning},
			TaskStatusFailed, record.SubmitEvidence, code, params,
		)
	default:
		engine.applyPollProgress(record, result)
	}
}

func pollResultErrorCode(err error, fallback string) (string, map[string]string) {
	if err == nil {
		return fallback, nil
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr == nil {
		return fallback, nil
	}
	code, params := taskErrorCodeParams(err)
	if fallback != "" && (code == "" || code == "request_failed") {
		code = fallback
	}
	return code, params
}

func (engine *taskEngine) applyPollCompleted(record TaskRecord, result PollResult) {
	engine.completeArchivingTask(
		record,
		[]TaskStatus{TaskStatusQueued, TaskStatusRunning},
		result.Progress,
		result.UpdatedMeta,
	)
}

func (engine *taskEngine) completeArchivingTask(
	record TaskRecord,
	expectedStatuses []TaskStatus,
	progress float64,
	updatedMeta map[string]string,
) (TaskSummary, bool) {
	meta := mergeRemoteMeta(record.RemoteMeta, updatedMeta)
	encodedMeta, err := json.Marshal(meta)
	if err != nil {
		return TaskSummary{}, false
	}
	nextProgress := record.Progress
	if progress > 0 {
		nextProgress = clampProgress(progress)
	}
	now := engine.nowMs()
	where, whereArgs := statusInClause(expectedStatuses)
	args := []any{
		string(TaskStatusArchiving), string(SubmitEvidenceAccepted), string(encodedMeta),
		nextProgress, now, record.ID,
	}
	args = append(args, whereArgs...)
	stmt := sqlite.Statement{
		SQL: `UPDATE generation_tasks
			SET status=?, submit_evidence=?, remote_meta_json=?, progress=?, next_poll_at=0,
				poll_fail_count=0, error_code='', error_params='{}', updated_at=?
			WHERE id=? AND status IN (` + where + `)`,
		Args: args,
	}
	summary, ok := engine.runTaskMutation(record, []sqlite.Statement{stmt}, 0, true, func(rec *TaskRecord) {
		rec.Status = TaskStatusArchiving
		rec.SubmitEvidence = SubmitEvidenceAccepted
		rec.RemoteMeta = meta
		rec.Progress = nextProgress
		rec.NextPollAt = 0
		rec.PollFailCount = 0
		rec.ErrorCode = ""
		rec.ErrorParams = map[string]string{}
		rec.UpdatedAt = now
	})
	if !ok {
		return TaskSummary{}, false
	}
	engine.enqueueArchive(record.ID, record.ProviderID)
	return summary, true
}

func (engine *taskEngine) applyPollProgress(record TaskRecord, result PollResult) {
	nextStatus := record.Status
	switch result.Status {
	case RemoteStatusQueued:
		nextStatus = TaskStatusQueued
	case RemoteStatusRunning:
		nextStatus = TaskStatusRunning
	}
	progress := record.Progress
	if result.Progress > 0 {
		progress = clampProgress(result.Progress)
	}
	meta := mergeRemoteMeta(record.RemoteMeta, result.UpdatedMeta)
	metaChanged := !maps.Equal(meta.HandleMeta, record.RemoteMeta.HandleMeta) ||
		(meta.DirectOutput == nil) != (record.RemoteMeta.DirectOutput == nil)
	encodedMeta, err := json.Marshal(meta)
	if err != nil {
		return
	}
	now := engine.nowMs()
	delay := pollDelayFor(now, record.CreatedAt, result.NextPollAfter)
	nextPollAt := now + delay.Milliseconds()
	if nextPollAt <= now {
		nextPollAt = now + 1
	}
	observable := nextStatus != record.Status || progress != record.Progress || metaChanged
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
	engine.runTaskMutation(record, []sqlite.Statement{stmt}, 0, observable, func(rec *TaskRecord) {
		rec.Status = nextStatus
		rec.Progress = progress
		rec.RemoteMeta = meta
		rec.NextPollAt = nextPollAt
		rec.PollFailCount = 0
		rec.UpdatedAt = updatedAt
	})
}

func clampProgress(progress float64) float64 {
	if progress < 0 {
		return 0
	}
	if progress > 1 {
		return 1
	}
	return progress
}

func (engine *taskEngine) enqueueArchive(taskID, providerID string) {
	if taskID == "" || providerID == "" {
		return
	}
	if engine.service.isReadOnlyProtected() {
		return
	}
	engine.mu.Lock()
	if engine.closed || engine.paused || engine.archiveQueued[taskID] || engine.activeExec[taskID] != nil {
		engine.mu.Unlock()
		return
	}
	engine.archiveQueued[taskID] = true
	engine.archiveQueue = append(engine.archiveQueue, archiveEntry{taskID: taskID, providerID: providerID})
	engine.mu.Unlock()
	engine.signalArchive()
}

func (engine *taskEngine) signalArchive() {
	select {
	case engine.archiveNotify <- struct{}{}:
	default:
	}
}

func (engine *taskEngine) archiveLoop() {
	engine.seedArchiveQueue()
	for {
		if engine.ctx.Err() != nil {
			return
		}
		if engine.isPaused() || engine.service.isReadOnlyProtected() {
			if !engine.waitArchiveSignal() {
				return
			}
			continue
		}
		entry, execCtx, exec, releaseSlot, claimed := engine.claimArchiveEntry()
		if !claimed {
			if engine.isClosed() {
				return
			}
			if !engine.waitArchiveSignal() {
				return
			}
			continue
		}
		engine.wg.Add(1)
		go func(entry archiveEntry, execCtx context.Context, exec *activeExecution, releaseSlot func()) {
			defer engine.wg.Done()
			defer releaseSlot()
			defer engine.unregisterExec(entry.taskID, exec)
			engine.runArchiveTask(execCtx, exec, entry.taskID)
		}(entry, execCtx, exec, releaseSlot)
	}
}

func (engine *taskEngine) seedArchiveQueue() {
	if engine.ctx == nil || engine.ctx.Err() != nil || engine.isPaused() ||
		engine.service.isReadOnlyProtected() {
		return
	}
	rows, err := engine.service.store.Query(engine.ctx, `SELECT id,provider_id FROM generation_tasks
		WHERE status='archiving' AND (remote_task_id != '' OR remote_meta_json LIKE '%"direct_output"%')
		ORDER BY created_at ASC,id ASC LIMIT 64`)
	if err != nil {
		return
	}
	for _, row := range rows.Values {
		if len(row) < 2 {
			continue
		}
		id, idOK := row[0].(string)
		providerID, providerOK := row[1].(string)
		if !idOK || !providerOK || id == "" || providerID == "" {
			continue
		}
		engine.enqueueArchive(id, providerID)
	}
}

func (engine *taskEngine) waitArchiveSignal() bool {
	select {
	case <-engine.archiveNotify:
		return true
	case <-engine.ctx.Done():
		return false
	}
}

func (engine *taskEngine) runArchiveTask(execCtx context.Context, exec *activeExecution, taskID string) {
	service := engine.service
	if service.isReadOnlyProtected() {
		return
	}
	// 先登记取消句柄再载入状态，防止并发 Abandon 在载入与登记窗口间胜出后无法中断下载
	unregister := engine.bindActiveDownload(taskID)
	defer unregister()
	unlock := engine.lockTask(taskID)
	record, err := service.loadTaskRecord(execCtx, taskID)
	if err != nil || record.Status != TaskStatusArchiving || !record.HasRemoteLocator() {
		unlock()
		return
	}
	unlock()
	if execCtx.Err() != nil {
		return
	}
	if strings.TrimSpace(record.RemoteTaskID) == "" && record.RemoteMeta.DirectOutput != nil {
		resolved, _, resolveErr := service.mediaProtocolForSnapshot(record.Snapshot)
		if resolveErr != nil {
			engine.settleTerminalTask(
				record, []TaskStatus{TaskStatusArchiving}, TaskStatusFailed,
				record.SubmitEvidence, CodeExecutionDriverUnavailable, nil,
			)
			return
		}
		direct := *record.RemoteMeta.DirectOutput
		direct.AllowedAuthHosts = append([]string(nil), record.RemoteMeta.DirectOutput.AllowedAuthHosts...)
		engine.downloadDirectURLAndArchive(execCtx, record, resolved, &direct)
		return
	}
	resolved, poller, err := service.asyncPollerForSnapshot(record.Snapshot)
	if err != nil {
		engine.settleTerminalTask(
			record, []TaskStatus{TaskStatusArchiving}, TaskStatusFailed,
			record.SubmitEvidence, CodeExecutionDriverUnavailable, nil,
		)
		return
	}
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		engine.settleUncertainTask(
			record, []TaskStatus{TaskStatusArchiving}, record.SubmitEvidence,
			CodeProviderMissing, nil, nil,
		)
		return
	}
	conn := service.mediaConnectionForRecord(record, provider, resolved)
	handle := RemoteHandle{ID: record.RemoteTaskID, Meta: cloneStringMap(record.RemoteMeta.HandleMeta)}
	engine.downloadRemoteArtifactAndArchive(execCtx, record, poller, conn, handle)
}

func (engine *taskEngine) downloadRemoteArtifactAndArchive(
	execCtx context.Context,
	record TaskRecord,
	poller AsyncPoller,
	conn Connection,
	handle RemoteHandle,
) {
	for attempt := 0; ; attempt++ {
		stream, err := poller.Download(execCtx, conn, handle)
		if err == nil {
			if stream == nil || stream.Body == nil {
				engine.settleTerminalTask(
					record, []TaskStatus{TaskStatusArchiving}, TaskStatusFailed,
					record.SubmitEvidence, "download_empty", nil,
				)
				return
			}
			if archiveErr := engine.archiveStreamAndCommit(execCtx, record, stream); archiveErr != nil {
				engine.handleArchiveFailure(execCtx, record, []TaskStatus{TaskStatusArchiving}, archiveErr)
			}
			return
		}
		if execCtx.Err() != nil {
			return
		}
		disposition, taskErr := classifyDownloadError(err)
		if disposition == FailureDirectURLExpired || taskErr.Code == CodeDirectOutputURLExpired {
			engine.settleTerminalTask(
				record, []TaskStatus{TaskStatusArchiving}, TaskStatusFailed,
				record.SubmitEvidence, CodeDirectOutputURLExpired, taskErr.Params,
			)
			return
		}
		if !taskErr.Retryable {
			engine.settleTerminalTask(
				record, []TaskStatus{TaskStatusArchiving}, TaskStatusFailed,
				record.SubmitEvidence, taskErr.Code, taskErr.Params,
			)
			return
		}
		if attempt >= len(directDownloadBackoffs) {
			engine.settleUncertainTask(
				record, []TaskStatus{TaskStatusArchiving}, record.SubmitEvidence,
				taskErr.Code, taskErr.Params, nil,
			)
			return
		}
		delay := directDownloadBackoffs[attempt]
		if taskErr.RetryAfter > delay {
			delay = taskErr.RetryAfter
		}
		if waitErr := engine.waitCtx(execCtx, delay); waitErr != nil {
			return
		}
	}
}
