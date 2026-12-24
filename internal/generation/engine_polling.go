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
	taskID         string
	candidateIndex int
	providerID     string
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
		rows, err := engine.service.store.Query(engine.ctx, `SELECT task_id,candidate_index,next_poll_at
			FROM generation_task_candidates
			WHERE status IN ('queued','running') AND remote_task_id != '' AND next_poll_at > 0
			ORDER BY next_poll_at ASC,task_id ASC,candidate_index ASC LIMIT 64`)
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
			if len(row) < 3 {
				continue
			}
			taskID, idOK := row[0].(string)
			candidateIndex, indexOK := row[1].(int64)
			nextPollAt, nextOK := row[2].(int64)
			if !idOK || !indexOK || !nextOK || taskID == "" {
				continue
			}
			key := candidateExecKey(taskID, int(candidateIndex))
			if engine.pollInflightContains(key) {
				continue
			}
			if nextPollAt <= now {
				claimed, full := engine.claimPollWorker(key)
				if full {
					budgetFull = true
					break
				}
				if !claimed {
					continue
				}
				scheduled++
				engine.wg.Add(1)
				go func(key, taskID string, candidateIndex int) {
					defer engine.wg.Done()
					engine.runPollWorker(key, taskID, candidateIndex)
				}(key, taskID, int(candidateIndex))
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

func (engine *taskEngine) runPollWorker(execKey, taskID string, candidateIndex int) {
	defer func() {
		engine.mu.Lock()
		delete(engine.pollInflight, execKey)
		engine.mu.Unlock()
		engine.signalPollDone()
	}()
	if engine.ctx.Err() != nil || engine.isPaused() || engine.service.isReadOnlyProtected() {
		return
	}
	service := engine.service
	var (
		record               TaskRecord
		candidate            CandidateRecord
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
		pos := candidateIndexIn(loaded.Candidates, candidateIndex)
		if pos < 0 {
			return
		}
		cand := loaded.Candidates[pos]
		if cand.Status != TaskStatusQueued && cand.Status != TaskStatusRunning {
			return
		}
		expectedRemoteTaskID = strings.TrimSpace(cand.RemoteTaskID)
		if expectedRemoteTaskID == "" {
			return
		}
		now := engine.nowMs()
		if cand.NextPollAt == 0 || cand.NextPollAt > now {
			return
		}
		resolved, resolvedPoller, err := service.asyncPollerForSnapshot(loaded.Snapshot)
		if err != nil {
			engine.settleCandidateUncertain(
				taskID, candidateIndex, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, expectedRemoteTaskID,
				"", CodeExecutionDriverUnavailable, nil, nil,
			)
			return
		}
		provider, ok := service.providerCopy(loaded.ProviderID)
		if !ok {
			engine.settleCandidateUncertain(
				taskID, candidateIndex, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, expectedRemoteTaskID,
				"", CodeProviderMissing, nil, nil,
			)
			return
		}
		if engine.service.isReadOnlyProtected() {
			return
		}
		record = loaded
		candidate = cand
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
		Meta: cloneStringMap(candidate.RemoteMeta.HandleMeta),
	})
	cancel()
	if engine.ctx.Err() != nil {
		return
	}
	unlock := engine.lockTask(taskID)
	defer unlock()
	if pollErr != nil {
		engine.handleCandidatePollError(record.ID, candidateIndex, expectedRemoteTaskID, pollErr)
		return
	}
	engine.applyCandidatePollResult(record.ID, record.ProviderID, candidateIndex, expectedRemoteTaskID, result)
}

func (engine *taskEngine) handleCandidatePollError(taskID string, candidateIndex int, expectedRemoteTaskID string, pollErr error) {
	_, taskErr := classifyDownloadError(pollErr)
	code := taskErr.Code
	params := cloneParamsOrEmpty(taskErr.Params)
	expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
	if !taskErr.Retryable {
		engine.settleCandidateUncertain(taskID, candidateIndex, expected, expectedRemoteTaskID, "", code, params, nil)
		return
	}
	maxFails := engine.options.PollMaxFailCount
	if maxFails <= 0 {
		maxFails = 5
	}
	_, _, _ = engine.mutateCandidatesTx(taskID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		pos := candidateIndexIn(candidates, candidateIndex)
		if pos < 0 {
			return nil, nil, nil
		}
		c := &candidates[pos]
		if (c.Status != TaskStatusQueued && c.Status != TaskStatusRunning) || !remoteTaskIDMatches(*c, expectedRemoteTaskID) {
			return nil, nil, nil
		}
		failCount := c.PollFailCount + 1
		if failCount >= maxFails {
			c.Status = TaskStatusUncertain
			c.ErrorCode = code
			c.ErrorParams = cloneParamsOrEmpty(params)
			if c.ErrorParams == nil {
				c.ErrorParams = map[string]string{}
			}
			c.NextPollAt = 0
			c.PollFailCount = failCount
			c.UpdatedAt = now
			return []int{pos}, nil, nil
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
		c.PollFailCount = failCount
		c.NextPollAt = nextPollAt
		c.UpdatedAt = now
		return []int{pos}, nil, nil
	})
}

func (engine *taskEngine) applyCandidatePollResult(taskID, providerID string, candidateIndex int, expectedRemoteTaskID string, result PollResult) {
	expected := []TaskStatus{TaskStatusQueued, TaskStatusRunning}
	switch result.Status {
	case RemoteStatusCompleted:
		engine.completeArchivingCandidate(taskID, providerID, candidateIndex, expected, expectedRemoteTaskID, result.Progress, result.UpdatedMeta)
	case RemoteStatusFailed:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskFailed)
		engine.settleCandidateTerminal(taskID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params)
	case RemoteStatusCancelled:
		code, params := pollResultErrorCode(result.Error, "")
		engine.settleCandidateTerminal(taskID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusCancelled, "", code, params)
	case RemoteStatusNotFound:
		code, params := pollResultErrorCode(result.Error, codeRemoteTaskNotFound)
		engine.settleCandidateTerminal(taskID, candidateIndex, expected, expectedRemoteTaskID, TaskStatusFailed, "", code, params)
	default:
		engine.applyCandidatePollProgress(taskID, candidateIndex, expectedRemoteTaskID, result)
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

func (engine *taskEngine) completeArchivingCandidate(
	taskID, providerID string,
	candidateIndex int,
	expectedStatuses []TaskStatus,
	expectedRemoteTaskID string,
	progress float64,
	updatedMeta map[string]string,
) (TaskSummary, bool) {
	summary, ok, _ := engine.mutateCandidatesTx(taskID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		pos := candidateIndexIn(candidates, candidateIndex)
		if pos < 0 {
			return nil, nil, nil
		}
		c := &candidates[pos]
		if !slices.Contains(expectedStatuses, c.Status) || !remoteTaskIDMatches(*c, expectedRemoteTaskID) {
			return nil, nil, nil
		}
		meta := mergeRemoteMeta(c.RemoteMeta, updatedMeta)
		if _, err := json.Marshal(meta); err != nil {
			return nil, nil, err
		}
		if progress > 0 {
			c.Progress = clampProgress(progress)
		}
		c.Status = TaskStatusArchiving
		c.SubmitEvidence = SubmitEvidenceAccepted
		c.RemoteMeta = meta
		c.NextPollAt = 0
		c.PollFailCount = 0
		c.ErrorCode = ""
		c.ErrorParams = map[string]string{}
		c.UpdatedAt = now
		return []int{pos}, nil, nil
	})
	if !ok {
		return TaskSummary{}, false
	}
	engine.enqueueCandidateArchive(taskID, candidateIndex, providerID)
	return summary, true
}

func (engine *taskEngine) applyCandidatePollProgress(taskID string, candidateIndex int, expectedRemoteTaskID string, result PollResult) {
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
		switch result.Status {
		case RemoteStatusQueued:
			nextStatus = TaskStatusQueued
		case RemoteStatusRunning:
			nextStatus = TaskStatusRunning
		}
		progress := c.Progress
		if result.Progress > 0 {
			progress = clampProgress(result.Progress)
		}
		meta := mergeRemoteMeta(c.RemoteMeta, result.UpdatedMeta)
		metaChanged := !maps.Equal(meta.HandleMeta, c.RemoteMeta.HandleMeta) ||
			(meta.DirectOutput == nil) != (c.RemoteMeta.DirectOutput == nil)
		if _, err := json.Marshal(meta); err != nil {
			return nil, nil, err
		}
		delay := pollDelayFor(now, c.CreatedAt, result.NextPollAfter)
		nextPollAt := now + delay.Milliseconds()
		if nextPollAt <= now {
			nextPollAt = now + 1
		}
		observable = nextStatus != c.Status || progress != c.Progress || metaChanged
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

func (engine *taskEngine) enqueueCandidateArchive(taskID string, candidateIndex int, providerID string) {
	if taskID == "" || providerID == "" || candidateIndex < 0 {
		return
	}
	if engine.service.isReadOnlyProtected() {
		return
	}
	key := candidateExecKey(taskID, candidateIndex)
	engine.mu.Lock()
	if engine.closed || engine.paused || engine.archiveQueued[key] || engine.activeExec[key] != nil {
		engine.mu.Unlock()
		return
	}
	engine.archiveQueued[key] = true
	engine.archiveQueue = append(engine.archiveQueue, archiveEntry{
		taskID: taskID, candidateIndex: candidateIndex, providerID: providerID,
	})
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
			defer engine.unregisterExec(exec.execKey, exec)
			engine.runArchiveCandidate(execCtx, exec, entry.taskID, entry.candidateIndex)
		}(entry, execCtx, exec, releaseSlot)
	}
}

func (engine *taskEngine) seedArchiveQueue() {
	if engine.ctx == nil || engine.ctx.Err() != nil || engine.isPaused() ||
		engine.service.isReadOnlyProtected() {
		return
	}
	rows, err := engine.service.store.Query(engine.ctx, `SELECT c.task_id,c.candidate_index,t.provider_id
		FROM generation_task_candidates c
		JOIN generation_tasks t ON t.id=c.task_id
		WHERE c.status='archiving' AND (c.remote_task_id != '' OR c.remote_meta_json LIKE '%"direct_output"%')
		ORDER BY c.created_at ASC,c.task_id ASC,c.candidate_index ASC LIMIT 64`)
	if err != nil {
		return
	}
	for _, row := range rows.Values {
		if len(row) < 3 {
			continue
		}
		taskID, idOK := row[0].(string)
		candidateIndex, indexOK := row[1].(int64)
		providerID, providerOK := row[2].(string)
		if !idOK || !indexOK || !providerOK || taskID == "" || providerID == "" {
			continue
		}
		engine.enqueueCandidateArchive(taskID, int(candidateIndex), providerID)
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

func (engine *taskEngine) runArchiveCandidate(execCtx context.Context, exec *activeExecution, taskID string, candidateIndex int) {
	service := engine.service
	if service.isReadOnlyProtected() {
		return
	}
	// 先登记取消句柄再载入状态，防止并发 Abandon 在载入与登记窗口间胜出后无法中断下载
	unregister := engine.bindActiveDownload(exec.execKey, taskID)
	defer unregister()
	unlock := engine.lockTask(taskID)
	record, err := service.loadTaskRecord(execCtx, taskID)
	if err != nil {
		unlock()
		return
	}
	pos := candidateIndexIn(record.Candidates, candidateIndex)
	if pos < 0 {
		unlock()
		return
	}
	cand := record.Candidates[pos]
	if cand.Status != TaskStatusArchiving || !cand.HasRemoteLocator() {
		unlock()
		return
	}
	unlock()
	if execCtx.Err() != nil {
		return
	}
	if strings.TrimSpace(cand.RemoteTaskID) == "" && cand.RemoteMeta.DirectOutput != nil {
		resolved, _, resolveErr := service.mediaProtocolForSnapshot(record.Snapshot)
		if resolveErr != nil {
			engine.settleCandidateTerminal(
				taskID, candidateIndex, []TaskStatus{TaskStatusArchiving}, "", TaskStatusFailed,
				"", CodeExecutionDriverUnavailable, nil,
			)
			return
		}
		direct := *cand.RemoteMeta.DirectOutput
		direct.AllowedAuthHosts = append([]string(nil), cand.RemoteMeta.DirectOutput.AllowedAuthHosts...)
		engine.downloadCandidateDirectURLAndArchive(execCtx, record, candidateIndex, resolved, &direct)
		return
	}
	expectedRemoteTaskID := strings.TrimSpace(cand.RemoteTaskID)
	resolved, poller, err := service.asyncPollerForSnapshot(record.Snapshot)
	if err != nil {
		engine.settleCandidateTerminal(
			taskID, candidateIndex, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, TaskStatusFailed,
			"", CodeExecutionDriverUnavailable, nil,
		)
		return
	}
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		engine.settleCandidateUncertain(
			taskID, candidateIndex, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, "",
			CodeProviderMissing, nil, nil,
		)
		return
	}
	conn := service.mediaConnectionForRecord(record, provider, resolved)
	handle := RemoteHandle{ID: expectedRemoteTaskID, Meta: cloneStringMap(cand.RemoteMeta.HandleMeta)}
	engine.downloadCandidateRemoteArtifactAndArchive(execCtx, record.ID, candidateIndex, expectedRemoteTaskID, poller, conn, handle)
}

func (engine *taskEngine) downloadCandidateRemoteArtifactAndArchive(
	execCtx context.Context,
	taskID string,
	candidateIndex int,
	expectedRemoteTaskID string,
	poller AsyncPoller,
	conn Connection,
	handle RemoteHandle,
) {
	engine.archiveCandidateDownloadWithRetry(execCtx, taskID, candidateIndex, expectedRemoteTaskID, func(attemptCtx context.Context) (*ArtifactStream, error) {
		return poller.Download(attemptCtx, conn, handle)
	})
}
