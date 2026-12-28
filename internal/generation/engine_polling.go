package generation

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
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
	batchID    string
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
			WHERE driver_kind='cloud' AND status IN ('queued','running') AND remote_task_id != '' AND next_poll_at > 0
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
			taskID, idOK := row[0].(string)
			nextPollAt, nextOK := row[1].(int64)
			if !idOK || !nextOK || taskID == "" {
				continue
			}
			if engine.pollInflightContains(taskID) {
				continue
			}
			if nextPollAt <= now {
				claimed, full := engine.claimPollWorker(taskID)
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
				}(taskID)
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
	service := engine.service
	var (
		record               TaskRecord
		expectedRemoteTaskID string
		poller               AsyncPoller
		conn                 Connection
		ready                bool
	)
	func() {
		unlock := engine.lockTask(taskID)
		defer unlock()
		if engine.ctx.Err() != nil || engine.isPaused() || engine.service.isReadOnlyProtected() {
			return
		}
		loaded, err := service.loadTaskRecord(engine.ctx, taskID)
		if err != nil {
			return
		}
		if loaded.Status != TaskStatusQueued && loaded.Status != TaskStatusRunning {
			return
		}
		expectedRemoteTaskID = strings.TrimSpace(loaded.RemoteTaskID)
		if expectedRemoteTaskID == "" {
			return
		}
		now := engine.nowMs()
		if loaded.NextPollAt == 0 || loaded.NextPollAt > now {
			return
		}
		resolved, resolvedPoller, err := service.asyncPollerForSnapshot(loaded.Snapshot)
		if err != nil {
			engine.settleTaskUncertain(
				taskID, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, expectedRemoteTaskID,
				"", CodeExecutionDriverUnavailable, nil, nil,
			)
			return
		}
		provider, ok := service.providerCopy(loaded.ProviderID)
		if !ok {
			engine.settleTaskUncertain(
				taskID, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, expectedRemoteTaskID,
				"", CodeProviderMissing, nil, nil,
			)
			return
		}
		if engine.service.isReadOnlyProtected() {
			return
		}
		record = loaded
		poller = resolvedPoller
		conn = service.mediaConnectionForRecord(loaded, provider, resolved)
		ready = true
	}()
	if !ready {
		return
	}
	// 严禁在持有 lockTask 期间执行远端网络 I/O
	pollCtx, cancel := context.WithTimeout(engine.ctx, mediaPollTimeout)
	result, pollErr := poller.Poll(pollCtx, conn, RemoteHandle{
		ID:   expectedRemoteTaskID,
		Meta: cloneStringMap(record.RemoteMeta.HandleMeta),
	})
	cancel()
	if engine.ctx.Err() != nil {
		return
	}
	unlock := engine.lockTask(taskID)
	defer unlock()
	if pollErr != nil {
		engine.handleTaskPollError(record.ID, expectedRemoteTaskID, pollErr)
		return
	}
	engine.applyTaskPollResult(record.ID, record.BatchID, record.ProviderID, expectedRemoteTaskID, result)
}

func (engine *taskEngine) handleTaskPollError(taskID, expectedRemoteTaskID string, pollErr error) {
	_, taskErr := classifyDownloadError(pollErr)
	code := taskErr.Code
	params := cloneParamsOrEmpty(taskErr.Params)
	expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
	if !taskErr.Retryable {
		engine.settleTaskUncertain(taskID, expected, expectedRemoteTaskID, "", code, params, nil)
		return
	}
	maxFails := engine.options.PollMaxFailCount
	if maxFails <= 0 {
		maxFails = 5
	}
	_, _, _ = engine.mutateTaskTx(taskID, true, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
		if (current.Status != TaskStatusQueued && current.Status != TaskStatusRunning) ||
			!remoteTaskIDMatches(*current, expectedRemoteTaskID) {
			return false, nil, nil
		}
		failCount := current.PollFailCount + 1
		if failCount >= maxFails {
			current.Status = TaskStatusUncertain
			current.ErrorCode = code
			current.ErrorParams = cloneParamsOrEmpty(params)
			if current.ErrorParams == nil {
				current.ErrorParams = map[string]string{}
			}
			current.NextPollAt = 0
			current.PollFailCount = failCount
			current.UpdatedAt = now
			return true, nil, nil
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
		nextPollAt := now + delay.Milliseconds()
		if nextPollAt <= now {
			nextPollAt = now + 1
		}
		current.PollFailCount = failCount
		current.NextPollAt = nextPollAt
		current.UpdatedAt = now
		return true, nil, nil
	})
}

func (engine *taskEngine) applyTaskPollResult(taskID, batchID, providerID, expectedRemoteTaskID string, result PollResult) {
	expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
	switch result.Status {
	case RemoteStatusCompleted:
		engine.completeArchivingTask(taskID, batchID, providerID, expected, expectedRemoteTaskID, result.Progress, result.UpdatedMeta)
	case RemoteStatusFailed:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskFailed)
		engine.settleTaskTerminal(taskID, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params)
	case RemoteStatusCancelled:
		code, params := pollResultErrorCode(result.Error, "")
		engine.settleTaskTerminal(taskID, expected, expectedRemoteTaskID, TaskStatusCancelled, "", code, params)
	case RemoteStatusNotFound:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskNotFound)
		engine.settleTaskTerminal(taskID, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params)
	default:
		engine.applyTaskPollProgress(taskID, expectedRemoteTaskID, result)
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

func (engine *taskEngine) completeArchivingTask(
	taskID, batchID, providerID string,
	expectedStatuses []TaskStatus,
	expectedRemoteTaskID string,
	progress float64,
	updatedMeta map[string]string,
) (TaskSummary, bool) {
	summary, ok, _ := engine.mutateTaskTx(taskID, true, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
		if !slices.Contains(expectedStatuses, current.Status) || !remoteTaskIDMatches(*current, expectedRemoteTaskID) {
			return false, nil, nil
		}
		meta := mergeRemoteMeta(current.RemoteMeta, updatedMeta)
		if _, err := json.Marshal(meta); err != nil {
			return false, nil, err
		}
		if progress > 0 {
			current.Progress = clampProgress(progress)
		}
		current.Status = TaskStatusArchiving
		current.SubmitEvidence = SubmitEvidenceAccepted
		current.RemoteMeta = meta
		current.HasDirectOutput = meta.DirectOutput != nil && strings.TrimSpace(meta.DirectOutput.URL) != ""
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.ErrorCode = ""
		current.ErrorParams = map[string]string{}
		current.UpdatedAt = now
		return true, nil, nil
	})
	if !ok {
		return TaskSummary{}, false
	}
	engine.enqueueTaskArchive(taskID, batchID, providerID)
	return summary, true
}

func (engine *taskEngine) applyTaskPollProgress(taskID, expectedRemoteTaskID string, result PollResult) {
	observable := false
	summary, applied, _ := engine.mutateTaskTx(taskID, false, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
		if (current.Status != TaskStatusQueued && current.Status != TaskStatusRunning) ||
			!remoteTaskIDMatches(*current, expectedRemoteTaskID) {
			return false, nil, nil
		}
		nextStatus := current.Status
		switch result.Status {
		case RemoteStatusQueued:
			nextStatus = TaskStatusQueued
		case RemoteStatusRunning:
			nextStatus = TaskStatusRunning
		}
		progress := current.Progress
		if result.Progress > 0 {
			progress = clampProgress(result.Progress)
		}
		meta := mergeRemoteMeta(current.RemoteMeta, result.UpdatedMeta)
		metaChanged := !maps.Equal(meta.HandleMeta, current.RemoteMeta.HandleMeta) ||
			(meta.DirectOutput == nil) != (current.RemoteMeta.DirectOutput == nil)
		if _, err := json.Marshal(meta); err != nil {
			return false, nil, err
		}
		delay := pollDelayFor(now, current.CreatedAt, result.NextPollAfter)
		nextPollAt := now + delay.Milliseconds()
		if nextPollAt <= now {
			nextPollAt = now + 1
		}
		observable = nextStatus != current.Status || progress != current.Progress || metaChanged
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

func (engine *taskEngine) enqueueTaskArchive(taskID, batchID, providerID string) {
	if taskID == "" || providerID == "" || engine.service.isReadOnlyProtected() {
		return
	}
	engine.mu.Lock()
	if engine.closed || engine.paused || engine.archiveQueued[taskID] {
		engine.mu.Unlock()
		return
	}
	entry := archiveEntry{taskID: taskID, batchID: batchID, providerID: providerID}
	if engine.activeExec[taskID] != nil {
		// Defer until the exiting execution finishes unregisterExec so immediate RefreshTask is never dropped.
		engine.pendingArchive[taskID] = entry
		engine.mu.Unlock()
		return
	}
	engine.archiveQueued[taskID] = true
	engine.archiveQueue = append(engine.archiveQueue, entry)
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
			defer engine.unregisterExec(exec)
			engine.runArchiveTask(execCtx, entry.taskID)
		}(entry, execCtx, exec, releaseSlot)
	}
}

func (engine *taskEngine) seedArchiveQueue() {
	if engine.ctx == nil || engine.ctx.Err() != nil || engine.isPaused() ||
		engine.service.isReadOnlyProtected() {
		return
	}
	rows, err := engine.service.store.Query(engine.ctx, `SELECT id,batch_id,provider_id
		FROM generation_tasks
		WHERE driver_kind='cloud' AND status='archiving' AND (remote_task_id != '' OR remote_meta_json LIKE '%"direct_output"%')
		ORDER BY created_at ASC,id ASC LIMIT 64`)
	if err != nil {
		return
	}
	for _, row := range rows.Values {
		if len(row) < 3 {
			continue
		}
		taskID, idOK := row[0].(string)
		batchID, batchOK := row[1].(string)
		providerID, providerOK := row[2].(string)
		if !idOK || !batchOK || !providerOK || taskID == "" || providerID == "" {
			continue
		}
		engine.enqueueTaskArchive(taskID, batchID, providerID)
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

func (engine *taskEngine) runArchiveTask(execCtx context.Context, taskID string) {
	service := engine.service
	if service.isReadOnlyProtected() {
		return
	}
	// 先登记取消句柄再载入状态，防止并发 Abandon 在载入与登记窗口间胜出后无法中断下载
	unregister := engine.bindActiveDownload(taskID)
	defer unregister()
	unlock := engine.lockTask(taskID)
	record, err := service.loadTaskRecord(execCtx, taskID)
	if err != nil {
		unlock()
		return
	}
	if record.Status != TaskStatusArchiving || !record.HasRemoteLocator() {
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
			engine.settleTaskTerminal(
				taskID, []TaskStatus{TaskStatusArchiving}, "", TaskStatusFailed,
				"", CodeExecutionDriverUnavailable, nil,
			)
			return
		}
		direct := *record.RemoteMeta.DirectOutput
		direct.AllowedAuthHosts = append([]string(nil), record.RemoteMeta.DirectOutput.AllowedAuthHosts...)
		engine.downloadTaskDirectURLAndArchive(execCtx, record, resolved, &direct)
		return
	}
	expectedRemoteTaskID := strings.TrimSpace(record.RemoteTaskID)
	resolved, poller, err := service.asyncPollerForSnapshot(record.Snapshot)
	if err != nil {
		engine.settleTaskTerminal(
			taskID, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, TaskStatusFailed,
			"", CodeExecutionDriverUnavailable, nil,
		)
		return
	}
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		engine.settleTaskUncertain(
			taskID, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, "",
			CodeProviderMissing, nil, nil,
		)
		return
	}
	conn := service.mediaConnectionForRecord(record, provider, resolved)
	handle := RemoteHandle{ID: expectedRemoteTaskID, Meta: cloneStringMap(record.RemoteMeta.HandleMeta)}
	engine.archiveTaskDownloadWithRetry(execCtx, record.ID, expectedRemoteTaskID, func(attemptCtx context.Context) (*ArtifactStream, error) {
		return poller.Download(attemptCtx, conn, handle)
	})
}
