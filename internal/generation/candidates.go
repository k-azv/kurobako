package generation

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	MaxCandidateCount = 4
	minCandidateCount = 1
)

func taskExecKey(taskID string) string {
	return taskID
}

// candidateExecKey 使用空字节分隔 taskID 与候选索引，避免与 rand.Text() 生成的 taskExecKey 碰撞
func candidateExecKey(taskID string, candidateIndex int) string {
	return taskID + "\x00c" + strconv.Itoa(candidateIndex)
}

func isExecKeyForTask(key, taskID string) bool {
	return key == taskID || strings.HasPrefix(key, taskID+"\x00c")
}

func normalizeSubmissionCandidateCount(nodeKind string, count int) (int, error) {
	if nodeKind == NodeKindText {
		return 1, nil
	}
	if count == 0 {
		return 1, nil
	}
	if count < minCandidateCount || count > MaxCandidateCount {
		return 0, platform.NewAppError("invalid_candidate_count", nil)
	}
	return count, nil
}

func selectExecutionMode(nodeKind string, requestedCount int, resolved resolvedProviderModel) ExecutionMode {
	if nodeKind == NodeKindText || requestedCount <= 1 {
		return ExecutionModeSingle
	}
	if resolved.media != nil && resolved.media.Protocol != nil &&
		resolved.media.Protocol.Spec().MaxNativeBatch >= requestedCount {
		return ExecutionModeNativeBatch
	}
	return ExecutionModeFanout
}

type taskAggregate struct {
	Status         TaskStatus
	SubmitEvidence SubmitEvidence
	SucceededCount int
	FailedCount    int
	CancelledCount int
	UncertainCount int
	Progress       float64
	ErrorCode      string
	ErrorParams    map[string]string
	OutputAssetID  string
	RemoteTaskID   string
	RemoteMeta     PersistedRemoteMeta
	NextPollAt     int64
	PollFailCount  int
	UpdatedAt      int64
	FinishedAt     int64
}

func statusPriority(status TaskStatus) int {
	switch status {
	case TaskStatusSubmitting:
		return 5
	case TaskStatusRunning:
		return 4
	case TaskStatusQueued:
		return 3
	case TaskStatusArchiving:
		return 2
	case TaskStatusPending:
		return 1
	default:
		return 0
	}
}

func evidencePriority(evidence SubmitEvidence) int {
	switch evidence {
	case SubmitEvidenceAmbiguous:
		return 3
	case SubmitEvidenceAccepted:
		return 2
	case SubmitEvidenceRejected:
		return 1
	default:
		return 0
	}
}

// aggregateTaskFromCandidates 由有序候选切片纯函数派生父任务全部聚合列，杜绝增量加减漂移
func aggregateTaskFromCandidates(current TaskRecord, candidates []CandidateRecord, now int64) taskAggregate {
	agg := taskAggregate{
		Status:         current.Status,
		SubmitEvidence: SubmitEvidenceNotSent,
		ErrorParams:    map[string]string{},
		OutputAssetID:  current.OutputAssetID,
		UpdatedAt:      now,
	}
	if len(candidates) == 0 {
		agg.SubmitEvidence = current.SubmitEvidence
		agg.Progress = current.Progress
		agg.ErrorCode = current.ErrorCode
		agg.ErrorParams = cloneParamsOrEmpty(current.ErrorParams)
		if agg.ErrorParams == nil {
			agg.ErrorParams = map[string]string{}
		}
		agg.RemoteTaskID = current.RemoteTaskID
		agg.RemoteMeta = current.RemoteMeta
		agg.NextPollAt = current.NextPollAt
		agg.PollFailCount = current.PollFailCount
		agg.FinishedAt = current.FinishedAt
		return agg
	}

	var (
		bestActiveStatus TaskStatus
		bestActivePrio   int
		abandonedCount   int
		progressSum      float64
		maxFinishedAt    int64
		maxUpdatedAt     int64
		firstMissingErr  *CandidateRecord
		firstUncertErr   *CandidateRecord
		firstFailedErr   *CandidateRecord
		firstFallbackErr *CandidateRecord
		minActivePollAt  int64
		maxPollFailCount int
	)

	for i := range candidates {
		c := &candidates[i]
		if evidencePriority(c.SubmitEvidence) > evidencePriority(agg.SubmitEvidence) {
			agg.SubmitEvidence = c.SubmitEvidence
		}
		if c.FinishedAt > maxFinishedAt {
			maxFinishedAt = c.FinishedAt
		}
		if c.UpdatedAt > maxUpdatedAt {
			maxUpdatedAt = c.UpdatedAt
		}
		if c.Status == TaskStatusSucceeded {
			agg.SucceededCount++
			progressSum += 1
			if agg.OutputAssetID == "" && c.OutputAssetID != "" {
				agg.OutputAssetID = c.OutputAssetID
			}
			continue
		}
		if isTerminalStatus(c.Status) {
			progressSum += 1
			switch c.Status {
			case TaskStatusFailed:
				agg.FailedCount++
				if firstFailedErr == nil && c.ErrorCode != "" {
					firstFailedErr = c
				}
			case TaskStatusCancelled:
				agg.CancelledCount++
				if firstFallbackErr == nil && c.ErrorCode != "" {
					firstFallbackErr = c
				}
			case TaskStatusAbandoned:
				abandonedCount++
				if firstFallbackErr == nil && c.ErrorCode != "" {
					firstFallbackErr = c
				}
			}
			continue
		}

		progressSum += clampProgress(c.Progress)
		if c.ErrorCode == CodeProviderMissing && firstMissingErr == nil {
			firstMissingErr = c
		}
		if c.Status == TaskStatusUncertain {
			agg.UncertainCount++
			if firstUncertErr == nil && c.ErrorCode != "" {
				firstUncertErr = c
			}
			continue
		}
		if prio := statusPriority(c.Status); prio > bestActivePrio {
			bestActivePrio = prio
			bestActiveStatus = c.Status
		}
		if (c.Status == TaskStatusQueued || c.Status == TaskStatusRunning) && c.NextPollAt > 0 {
			if minActivePollAt == 0 || c.NextPollAt < minActivePollAt {
				minActivePollAt = c.NextPollAt
			}
		}
		if c.PollFailCount > maxPollFailCount {
			maxPollFailCount = c.PollFailCount
		}
	}

	total := len(candidates)
	agg.Progress = progressSum / float64(total)
	switch {
	case bestActivePrio > 0:
		agg.Status = bestActiveStatus
	case agg.UncertainCount > 0:
		agg.Status = TaskStatusUncertain
	case agg.SucceededCount == total:
		agg.Status = TaskStatusSucceeded
	case agg.SucceededCount > 0:
		agg.Status = TaskStatusPartialSucceeded
	case abandonedCount > 0:
		agg.Status = TaskStatusAbandoned
	case agg.CancelledCount == total:
		agg.Status = TaskStatusCancelled
	default:
		agg.Status = TaskStatusFailed
	}

	if agg.Status != TaskStatusSucceeded {
		chosen := firstMissingErr
		if chosen == nil {
			chosen = firstUncertErr
		}
		if chosen == nil {
			chosen = firstFailedErr
		}
		if chosen == nil {
			chosen = firstFallbackErr
		}
		if chosen != nil {
			agg.ErrorCode = chosen.ErrorCode
			agg.ErrorParams = cloneParamsOrEmpty(chosen.ErrorParams)
			if agg.ErrorParams == nil {
				agg.ErrorParams = map[string]string{}
			}
		}
	}

	if total == 1 {
		c := candidates[0]
		agg.RemoteTaskID = c.RemoteTaskID
		agg.RemoteMeta = c.RemoteMeta
		agg.NextPollAt = c.NextPollAt
		agg.PollFailCount = c.PollFailCount
	} else {
		agg.RemoteTaskID = ""
		agg.RemoteMeta = PersistedRemoteMeta{}
		agg.NextPollAt = minActivePollAt
		agg.PollFailCount = maxPollFailCount
	}

	if maxUpdatedAt > 0 {
		agg.UpdatedAt = maxUpdatedAt
	}
	if isTerminalStatus(agg.Status) {
		agg.Progress = 1
		agg.NextPollAt = 0
		if current.FinishedAt > 0 {
			agg.FinishedAt = current.FinishedAt
		} else if maxFinishedAt > 0 {
			agg.FinishedAt = maxFinishedAt
		} else {
			agg.FinishedAt = now
		}
	} else {
		agg.FinishedAt = 0
	}
	return agg
}

func applyAggregateToRecord(record *TaskRecord, agg taskAggregate, candidates []CandidateRecord) {
	record.Status = agg.Status
	record.SubmitEvidence = agg.SubmitEvidence
	record.SucceededCount = agg.SucceededCount
	record.FailedCount = agg.FailedCount
	record.CancelledCount = agg.CancelledCount
	record.UncertainCount = agg.UncertainCount
	record.Progress = agg.Progress
	record.ErrorCode = agg.ErrorCode
	record.ErrorParams = cloneParamsOrEmpty(agg.ErrorParams)
	if record.ErrorParams == nil {
		record.ErrorParams = map[string]string{}
	}
	record.OutputAssetID = agg.OutputAssetID
	record.RemoteTaskID = agg.RemoteTaskID
	record.RemoteMeta = agg.RemoteMeta
	record.NextPollAt = agg.NextPollAt
	record.PollFailCount = agg.PollFailCount
	record.UpdatedAt = agg.UpdatedAt
	record.FinishedAt = agg.FinishedAt
	record.Candidates = candidates
}

func updateTaskAggregateStatement(task TaskRecord, agg taskAggregate) sqlite.Statement {
	encodedMeta, err := json.Marshal(agg.RemoteMeta)
	if err != nil {
		encodedMeta = []byte("{}")
	}
	return sqlite.Statement{
		SQL: `UPDATE generation_tasks SET
			status=?, submit_evidence=?, succeeded_count=?, failed_count=?,
			cancelled_count=?, uncertain_count=?, adopted_version_id=?,
			remote_task_id=?, remote_meta_json=?, next_poll_at=?, poll_fail_count=?,
			progress=?, error_code=?, error_params=?, output_asset_id=NULLIF(?,''),
			updated_at=?, finished_at=?
			WHERE id=?`,
		Args: []any{
			string(agg.Status), string(agg.SubmitEvidence),
			agg.SucceededCount, agg.FailedCount, agg.CancelledCount, agg.UncertainCount,
			task.AdoptedVersionID, agg.RemoteTaskID, string(encodedMeta),
			agg.NextPollAt, agg.PollFailCount, agg.Progress,
			agg.ErrorCode, encodeTaskErrorParams(agg.ErrorParams),
			agg.OutputAssetID, agg.UpdatedAt, agg.FinishedAt, task.ID,
		},
	}
}

func updateCandidateStatement(candidate CandidateRecord) (sqlite.Statement, error) {
	encodedMeta, err := json.Marshal(candidate.RemoteMeta)
	if err != nil {
		return sqlite.Statement{}, err
	}
	return sqlite.Statement{
		SQL: `UPDATE generation_task_candidates SET
			status=?, submit_evidence=?, remote_task_id=?, remote_meta_json=?,
			next_poll_at=?, poll_fail_count=?, progress=?, error_code=?, error_params=?,
			output_asset_id=NULLIF(?,''), updated_at=?, finished_at=?
			WHERE task_id=? AND candidate_index=?`,
		Args: []any{
			string(candidate.Status), string(candidate.SubmitEvidence),
			candidate.RemoteTaskID, string(encodedMeta),
			candidate.NextPollAt, candidate.PollFailCount, clampProgress(candidate.Progress),
			candidate.ErrorCode, encodeTaskErrorParams(candidate.ErrorParams),
			candidate.OutputAssetID, candidate.UpdatedAt, candidate.FinishedAt,
			candidate.TaskID, candidate.CandidateIndex,
		},
	}, nil
}

func candidateIndexIn(candidates []CandidateRecord, index int) int {
	for i := range candidates {
		if candidates[i].CandidateIndex == index {
			return i
		}
	}
	return -1
}

func cloneCandidateRecords(candidates []CandidateRecord) []CandidateRecord {
	cloned := make([]CandidateRecord, len(candidates))
	for i, c := range candidates {
		c.ErrorParams = cloneParamsOrEmpty(c.ErrorParams)
		if c.ErrorParams == nil {
			c.ErrorParams = map[string]string{}
		}
		c.RemoteMeta = mergeRemoteMeta(c.RemoteMeta, nil)
		cloned[i] = c
	}
	return cloned
}

func candidateCancelable(candidate CandidateRecord, capability CancelCapability) bool {
	if strings.TrimSpace(candidate.RemoteTaskID) == "" {
		return false
	}
	switch candidate.Status {
	case TaskStatusQueued:
		return capability == CancelCapabilityQueuedOnly || capability == CancelCapabilityActive
	case TaskStatusRunning:
		return capability == CancelCapabilityActive
	default:
		return false
	}
}

func taskAllowsRetry(task TaskRecord, pctx ActionProjectionContext) bool {
	if task.NodeKind == NodeKindText || task.RequestedCount <= 1 {
		return false
	}
	if task.Status != TaskStatusPartialSucceeded && task.Status != TaskStatusFailed {
		return false
	}
	if pctx.ProtectedMode || !pctx.ProviderExists || pctx.NodeLocked {
		return false
	}
	for _, c := range task.Candidates {
		if !isTerminalStatus(c.Status) {
			return false
		}
	}
	return true
}

// ProjectCandidateAllowedActions 是全仓唯一的候选级 AllowedActions 权威投影入口
func ProjectCandidateAllowedActions(
	task TaskRecord,
	candidate CandidateRecord,
	pctx ActionProjectionContext,
) []TaskAllowedAction {
	if task.NodeKind == NodeKindText {
		return []TaskAllowedAction{}
	}
	if isTerminalStatus(candidate.Status) {
		if candidate.Status == TaskStatusFailed && taskAllowsRetry(task, pctx) {
			return []TaskAllowedAction{TaskActionRetry}
		}
		return []TaskAllowedAction{}
	}
	if candidate.Status == TaskStatusPending {
		pendingCount := 0
		for _, other := range task.Candidates {
			if other.Status == TaskStatusPending {
				pendingCount++
			}
		}
		actions := make([]TaskAllowedAction, 0, 2)
		if pctx.ProtectedMode {
			actions = append(actions, TaskActionOpenSettings)
		}
		// 多候选 native_batch 仍有 >=2 个 pending 候选时不可在提交前局部拆分，仅允许任务级撤回
		if !(task.ExecutionMode == ExecutionModeNativeBatch && pendingCount >= 2) {
			actions = append(actions, TaskActionWithdraw)
		}
		return actions
	}
	suspended := pctx.ProtectedMode || candidate.ErrorCode == CodeProviderMissing
	actions := make([]TaskAllowedAction, 0, 3)
	switch candidate.Status {
	case TaskStatusSubmitting:
		if suspended {
			return []TaskAllowedAction{TaskActionOpenSettings}
		}
		return []TaskAllowedAction{}
	case TaskStatusQueued, TaskStatusRunning:
		if suspended {
			return []TaskAllowedAction{TaskActionOpenSettings, TaskActionAbandon}
		}
		if candidateCancelable(candidate, task.CancelCapability) {
			actions = append(actions, TaskActionCancel)
		}
		if candidate.HasRemoteLocator() {
			actions = append(actions, TaskActionRefresh)
		}
		actions = append(actions, TaskActionAbandon)
		return actions
	case TaskStatusArchiving:
		if !candidate.HasRemoteLocator() {
			if suspended {
				return []TaskAllowedAction{TaskActionOpenSettings}
			}
			return []TaskAllowedAction{}
		}
		if suspended {
			return []TaskAllowedAction{TaskActionOpenSettings, TaskActionAbandon}
		}
		return []TaskAllowedAction{TaskActionAbandon}
	case TaskStatusUncertain:
		if suspended {
			return []TaskAllowedAction{TaskActionOpenSettings, TaskActionAbandon}
		}
		if candidate.HasRemoteLocator() {
			actions = append(actions, TaskActionRefresh)
		}
		actions = append(actions, TaskActionAbandon)
		return actions
	default:
		return []TaskAllowedAction{}
	}
}

// projectMediaTaskAllowedActions 从候选切片聚合父任务允许操作，严格守卫 ADR 0013 安全边界
func projectMediaTaskAllowedActions(task TaskRecord, pctx ActionProjectionContext) []TaskAllowedAction {
	allNonTerminalPending := true
	hasNonTerminal := false
	hasFailed := false
	hasProviderMissing := false
	hasCancelable := false
	hasRefreshable := false
	hasAbandonBlock := false
	hasAbandonTarget := false

	for _, c := range task.Candidates {
		if isTerminalStatus(c.Status) {
			if c.Status == TaskStatusFailed {
				hasFailed = true
			}
			continue
		}
		hasNonTerminal = true
		if c.Status != TaskStatusPending {
			allNonTerminalPending = false
		}
		if c.ErrorCode == CodeProviderMissing {
			hasProviderMissing = true
		}
		switch c.Status {
		case TaskStatusSubmitting:
			hasAbandonBlock = true
		case TaskStatusQueued:
			hasAbandonTarget = true
			if candidateCancelable(c, task.CancelCapability) {
				hasCancelable = true
			}
			if c.HasRemoteLocator() {
				hasRefreshable = true
			}
		case TaskStatusRunning:
			hasAbandonTarget = true
			if candidateCancelable(c, task.CancelCapability) {
				hasCancelable = true
			}
			if c.HasRemoteLocator() {
				hasRefreshable = true
			}
		case TaskStatusArchiving:
			if !c.HasRemoteLocator() {
				hasAbandonBlock = true
			} else {
				hasAbandonTarget = true
			}
		case TaskStatusUncertain:
			hasAbandonTarget = true
			if c.HasRemoteLocator() {
				hasRefreshable = true
			}
		}
	}
	if hasNonTerminal && allNonTerminalPending {
		if pctx.ProtectedMode {
			return []TaskAllowedAction{TaskActionOpenSettings, TaskActionWithdraw}
		}
		return []TaskAllowedAction{TaskActionWithdraw}
	}
	if !hasNonTerminal {
		if hasFailed && taskAllowsRetry(task, pctx) {
			return []TaskAllowedAction{TaskActionRetryFailed}
		}
		return []TaskAllowedAction{}
	}
	suspended := pctx.ProtectedMode || hasProviderMissing
	actions := make([]TaskAllowedAction, 0, 3)
	if suspended {
		actions = append(actions, TaskActionOpenSettings)
	} else {
		if hasCancelable {
			actions = append(actions, TaskActionCancel)
		}
		if hasRefreshable {
			actions = append(actions, TaskActionRefresh)
		}
	}
	if !hasAbandonBlock && hasAbandonTarget {
		actions = append(actions, TaskActionAbandon)
	}
	return actions
}

const taskSnapshotColumns = `t.id,t.project_id,t.node_id,t.node_kind,t.status,t.provider_id,
	t.model_id,t.input_mode,t.prompt,t.params_json,t.execution_snapshot_json,
	t.submit_evidence,t.cancel_capability,t.requested_count,t.execution_mode,
	t.succeeded_count,t.failed_count,t.cancelled_count,t.uncertain_count,
	t.adopted_version_id,t.remote_task_id,t.remote_meta_json,
	t.next_poll_at,t.poll_fail_count,t.progress,t.finish_reason,t.error_code,
	t.error_params,COALESCE(t.output_asset_id,''),t.created_at,t.updated_at,t.finished_at,
	c.id,c.candidate_index,c.status,c.submit_evidence,c.remote_task_id,c.remote_meta_json,
	c.next_poll_at,c.poll_fail_count,c.progress,c.error_code,c.error_params,
	COALESCE(c.output_asset_id,''),c.created_at,c.updated_at,c.finished_at,
	COALESCE(v.id,''),COALESCE(v.version_number,0)`

const taskSnapshotFrom = ` FROM generation_tasks t
	LEFT JOIN generation_task_candidates c ON c.task_id=t.id
	LEFT JOIN generation_versions v ON v.task_id=t.id AND v.candidate_index=c.candidate_index`

func (service *Service) queryTaskRecords(ctx context.Context, whereSQL, orderSQL string, args ...any) ([]TaskRecord, error) {
	query := "SELECT " + taskSnapshotColumns + taskSnapshotFrom
	if whereSQL != "" {
		query += " WHERE " + whereSQL
	}
	if orderSQL != "" {
		query += " ORDER BY " + orderSQL
	}
	rows, err := service.store.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	records := make([]TaskRecord, 0)
	indexByID := map[string]int{}
	for _, row := range rows.Values {
		if len(row) != 49 {
			return nil, fmt.Errorf("generation: task snapshot row has %d columns", len(row))
		}
		taskID, ok := row[0].(string)
		if !ok {
			return nil, fmt.Errorf("generation: task column 0 has type %T", row[0])
		}
		idx, seen := indexByID[taskID]
		if !seen {
			record, err := taskRecordFromRow(row[:32])
			if err != nil {
				return nil, err
			}
			record.Candidates = []CandidateRecord{}
			idx = len(records)
			indexByID[taskID] = idx
			records = append(records, record)
		}
		if row[32] != nil {
			cand, err := candidateRecordFromRow(taskID, row[32:49])
			if err != nil {
				return nil, err
			}
			records[idx].Candidates = append(records[idx].Candidates, cand)
		}
	}
	return records, nil
}

func candidateRecordFromRow(taskID string, row []any) (CandidateRecord, error) {
	if len(row) != 17 {
		return CandidateRecord{}, fmt.Errorf("generation: candidate row has %d columns", len(row))
	}
	text := func(index int) (string, error) {
		value, ok := row[index].(string)
		if !ok {
			return "", fmt.Errorf("generation: candidate column %d has type %T", index, row[index])
		}
		return value, nil
	}
	integer := func(index int) (int64, error) {
		value, ok := row[index].(int64)
		if !ok {
			return 0, fmt.Errorf("generation: candidate column %d has type %T", index, row[index])
		}
		return value, nil
	}
	real := func(index int) (float64, error) {
		switch value := row[index].(type) {
		case float64:
			return value, nil
		case int64:
			return float64(value), nil
		default:
			return 0, fmt.Errorf("generation: candidate column %d has type %T", index, row[index])
		}
	}
	id, err := text(0)
	if err != nil {
		return CandidateRecord{}, err
	}
	candidateIndex, err := integer(1)
	if err != nil {
		return CandidateRecord{}, err
	}
	status, err := text(2)
	if err != nil {
		return CandidateRecord{}, err
	}
	rawEvidence, err := text(3)
	if err != nil {
		return CandidateRecord{}, err
	}
	evidence := SubmitEvidence(rawEvidence)
	if !validSubmitEvidence(evidence) {
		return CandidateRecord{}, fmt.Errorf("generation: stored candidate submit evidence %q is invalid", rawEvidence)
	}
	remoteTaskID, err := text(4)
	if err != nil {
		return CandidateRecord{}, err
	}
	rawRemoteMeta, err := text(5)
	if err != nil {
		return CandidateRecord{}, err
	}
	remoteMeta, err := decodeRemoteMeta(rawRemoteMeta)
	if err != nil {
		return CandidateRecord{}, err
	}
	nextPollAt, err := integer(6)
	if err != nil {
		return CandidateRecord{}, err
	}
	pollFailCount, err := integer(7)
	if err != nil {
		return CandidateRecord{}, err
	}
	progress, err := real(8)
	if err != nil {
		return CandidateRecord{}, err
	}
	errorCode, err := text(9)
	if err != nil {
		return CandidateRecord{}, err
	}
	rawErrorParams, err := text(10)
	if err != nil {
		return CandidateRecord{}, err
	}
	errorParams, err := decodeTaskErrorParams(rawErrorParams)
	if err != nil {
		return CandidateRecord{}, err
	}
	outputAssetID, err := text(11)
	if err != nil {
		return CandidateRecord{}, err
	}
	createdAt, err := integer(12)
	if err != nil {
		return CandidateRecord{}, err
	}
	updatedAt, err := integer(13)
	if err != nil {
		return CandidateRecord{}, err
	}
	finishedAt, err := integer(14)
	if err != nil {
		return CandidateRecord{}, err
	}
	versionID, err := text(15)
	if err != nil {
		return CandidateRecord{}, err
	}
	versionNumber, err := integer(16)
	if err != nil {
		return CandidateRecord{}, err
	}
	return CandidateRecord{
		CandidateSummary: CandidateSummary{
			ID:             id,
			CandidateIndex: int(candidateIndex),
			Status:         TaskStatus(status),
			SubmitEvidence: evidence,
			AllowedActions: []TaskAllowedAction{},
			Progress:       progress,
			ErrorCode:      errorCode,
			ErrorParams:    errorParams,
			OutputAssetID:  outputAssetID,
			VersionID:      versionID,
			VersionNumber:  int(versionNumber),
			CreatedAt:      createdAt,
			UpdatedAt:      updatedAt,
			FinishedAt:     finishedAt,
		},
		TaskID:        taskID,
		RemoteTaskID:  remoteTaskID,
		RemoteMeta:    remoteMeta,
		NextPollAt:    nextPollAt,
		PollFailCount: int(pollFailCount),
	}, nil
}

// buildCandidateCommitStatements 在调用方已持有 store.WithWrite 时构造单次事务语句：
// 写入变更候选 + 重算并写父聚合列 + 当且仅当父任务进入终态时删除 generation_task_inputs
func buildCandidateCommitStatements(
	current TaskRecord,
	candidates []CandidateRecord,
	changedIndices []int,
	now int64,
) ([]sqlite.Statement, taskAggregate, error) {
	statements := make([]sqlite.Statement, 0, len(changedIndices)+2)
	for _, idx := range changedIndices {
		stmt, err := updateCandidateStatement(candidates[idx])
		if err != nil {
			return nil, taskAggregate{}, err
		}
		statements = append(statements, stmt)
	}
	agg := aggregateTaskFromCandidates(current, candidates, now)
	statements = append(statements, updateTaskAggregateStatement(current, agg))
	if isTerminalStatus(agg.Status) {
		statements = append(statements, sqlite.Statement{
			SQL:  `DELETE FROM generation_task_inputs WHERE task_id=?`,
			Args: []any{current.ID},
		})
	}
	return statements, agg, nil
}

func (engine *taskEngine) mutateCandidatesTx(
	taskID string,
	publish bool,
	mutate func(current *TaskRecord, candidates []CandidateRecord, now int64) (changed []int, extra []sqlite.Statement, err error),
) (TaskSummary, bool, error) {
	var (
		summary TaskSummary
		applied bool
	)
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if len(current.Candidates) == 0 {
			return nil
		}
		candidates := cloneCandidateRecords(current.Candidates)
		now := engine.nowMs()
		changed, extra, err := mutate(&current, candidates, now)
		if err != nil || len(changed) == 0 {
			return err
		}
		statements, agg, err := buildCandidateCommitStatements(current, candidates, changed, now)
		if err != nil {
			return err
		}
		if len(extra) > 0 {
			statements = append(extra, statements...)
		}
		if _, err := engine.service.store.Transaction(writeCtx, statements); err != nil {
			return err
		}
		applyAggregateToRecord(&current, agg, candidates)
		summary = engine.service.presentTaskSummaryCtx(writeCtx, current)
		applied = true
		return nil
	})
	if err != nil || !applied {
		return TaskSummary{}, false, err
	}
	if publish {
		engine.service.publishTask(summary, "updated", false)
	}
	return summary, true, nil
}
