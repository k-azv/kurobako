package generation

import (
	"context"
	"fmt"
	"strings"

	"github.com/k-azv/kurobako/internal/platform"
)

const taskSummaryColumns = `t.id,t.project_id,t.node_id,t.node_kind,t.target_kind,t.driver_kind,
	t.operation,t.source_node_id,t.derived_params_json,t.output_node_id,
	t.batch_id,t.batch_index,t.status,t.provider_id,t.model_id,
	t.submit_evidence,t.cancel_capability,t.remote_task_id,
	CASE WHEN trim(COALESCE(json_extract(t.remote_meta_json, '$.direct_output.url'), '')) != '' THEN 1 ELSE 0 END,
	t.progress,t.finish_reason,t.error_code,t.error_params,
	COALESCE(t.output_asset_id,''),COALESCE(v.id,''),COALESCE(v.version_number,0),
	t.created_at,t.updated_at,t.finished_at,t.hidden_at`

func taskUnitKey(id, batchID string) string {
	if batchID != "" {
		return "b:" + batchID
	}
	return "t:" + id
}

func (service *Service) queryTaskSummariesByIDsAndBatches(ctx context.Context, ids, batchIDs []string) ([]TaskRecord, error) {
	byID := make(map[string]TaskRecord, len(ids)+len(batchIDs)*2)
	appendRows := func(whereSQL string, args []any) error {
		query := "SELECT " + taskSummaryColumns + taskRecordFrom + " WHERE " + whereSQL
		rows, err := service.store.Query(ctx, query, args...)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			rec, err := taskSummaryRecordFromRow(row)
			if err != nil {
				return err
			}
			byID[rec.ID] = rec
		}
		return nil
	}
	uniqueIDs := uniqueUsageIDs(ids)
	if len(uniqueIDs) > 0 {
		err := platform.EachIDBatch(uniqueIDs, func(batch []string) error {
			args := make([]any, len(batch))
			for i, id := range batch {
				args[i] = id
			}
			return appendRows("t.id IN ("+platform.SQLPlaceholders(len(batch))+")", args)
		})
		if err != nil {
			return nil, err
		}
	}
	uniqueBatches := uniqueUsageIDs(batchIDs)
	if len(uniqueBatches) > 0 {
		err := platform.EachIDBatch(uniqueBatches, func(batch []string) error {
			args := make([]any, len(batch))
			for i, id := range batch {
				args[i] = id
			}
			return appendRows("t.batch_id != '' AND t.batch_id IN ("+platform.SQLPlaceholders(len(batch))+")", args)
		})
		if err != nil {
			return nil, err
		}
	}
	out := make([]TaskRecord, 0, len(byID))
	for _, rec := range byID {
		out = append(out, rec)
	}
	return out, nil
}

func taskSummaryRecordFromRow(row []any) (TaskRecord, error) {
	if len(row) != 30 {
		return TaskRecord{}, fmt.Errorf("generation: task summary row has %d columns", len(row))
	}
	text := func(index int) (string, error) {
		value, ok := row[index].(string)
		if !ok {
			return "", fmt.Errorf("generation: task summary column %d has type %T", index, row[index])
		}
		return value, nil
	}
	integer := func(index int) (int64, error) {
		value, ok := row[index].(int64)
		if !ok {
			return 0, fmt.Errorf("generation: task summary column %d has type %T", index, row[index])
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
			return 0, fmt.Errorf("generation: task summary column %d has type %T", index, row[index])
		}
	}
	id, err := text(0)
	if err != nil {
		return TaskRecord{}, err
	}
	projectID, err := text(1)
	if err != nil {
		return TaskRecord{}, err
	}
	nodeID, err := text(2)
	if err != nil {
		return TaskRecord{}, err
	}
	nodeKind, err := text(3)
	if err != nil {
		return TaskRecord{}, err
	}
	targetKind, err := text(4)
	if err != nil {
		return TaskRecord{}, err
	}
	driverKind, err := text(5)
	if err != nil {
		return TaskRecord{}, err
	}
	operation, err := text(6)
	if err != nil {
		return TaskRecord{}, err
	}
	sourceNodeID, err := text(7)
	if err != nil {
		return TaskRecord{}, err
	}
	derivedParamsJSON, err := text(8)
	if err != nil {
		return TaskRecord{}, err
	}
	outputNodeID, err := text(9)
	if err != nil {
		return TaskRecord{}, err
	}
	batchID, err := text(10)
	if err != nil {
		return TaskRecord{}, err
	}
	batchIndex, err := integer(11)
	if err != nil {
		return TaskRecord{}, err
	}
	status, err := text(12)
	if err != nil {
		return TaskRecord{}, err
	}
	providerID, err := text(13)
	if err != nil {
		return TaskRecord{}, err
	}
	modelID, err := text(14)
	if err != nil {
		return TaskRecord{}, err
	}
	rawEvidence, err := text(15)
	if err != nil {
		return TaskRecord{}, err
	}
	evidence := SubmitEvidence(rawEvidence)
	if !validSubmitEvidence(evidence) {
		return TaskRecord{}, fmt.Errorf("generation: stored task submit evidence %q is invalid", rawEvidence)
	}
	cancelCapability, err := text(16)
	if err != nil {
		return TaskRecord{}, err
	}
	remoteTaskID, err := text(17)
	if err != nil {
		return TaskRecord{}, err
	}
	hasDirect, err := integer(18)
	if err != nil {
		return TaskRecord{}, err
	}
	progress, err := real(19)
	if err != nil {
		return TaskRecord{}, err
	}
	finishReason, err := text(20)
	if err != nil {
		return TaskRecord{}, err
	}
	errorCode, err := text(21)
	if err != nil {
		return TaskRecord{}, err
	}
	rawErrorParams, err := text(22)
	if err != nil {
		return TaskRecord{}, err
	}
	errorParams, err := decodeTaskErrorParams(rawErrorParams)
	if err != nil {
		return TaskRecord{}, err
	}
	outputAssetID, err := text(23)
	if err != nil {
		return TaskRecord{}, err
	}
	versionID, err := text(24)
	if err != nil {
		return TaskRecord{}, err
	}
	versionNumber, err := integer(25)
	if err != nil {
		return TaskRecord{}, err
	}
	createdAt, err := integer(26)
	if err != nil {
		return TaskRecord{}, err
	}
	updatedAt, err := integer(27)
	if err != nil {
		return TaskRecord{}, err
	}
	finishedAt, err := integer(28)
	if err != nil {
		return TaskRecord{}, err
	}
	hiddenAt, err := integer(29)
	if err != nil {
		return TaskRecord{}, err
	}
	return TaskRecord{
		TaskSummary: TaskSummary{
			ID:                id,
			ProjectID:         projectID,
			NodeID:            nodeID,
			NodeKind:          nodeKind,
			TargetKind:        TaskTargetKind(targetKind),
			DriverKind:        TaskDriverKind(driverKind),
			Operation:         operation,
			SourceNodeID:      sourceNodeID,
			DerivedParamsJSON: derivedParamsJSON,
			OutputNodeID:      outputNodeID,
			BatchID:           batchID,
			BatchIndex:        int(batchIndex),
			ProviderID:        providerID,
			ModelID:           modelID,
			Status:            TaskStatus(status),
			SubmitEvidence:    evidence,
			CancelCapability:  CancelCapability(cancelCapability),
			AllowedActions:    []TaskAllowedAction{},
			RemoteTaskID:      remoteTaskID,
			Progress:          progress,
			FinishReason:      finishReason,
			ErrorCode:         errorCode,
			ErrorParams:       errorParams,
			OutputAssetID:     outputAssetID,
			VersionID:         versionID,
			VersionNumber:     int(versionNumber),
			CreatedAt:         createdAt,
			UpdatedAt:         updatedAt,
			FinishedAt:        finishedAt,
			HiddenAt:          hiddenAt,
		},
		HasDirectOutput: hasDirect != 0,
	}, nil
}

func buildProjectTasksSnapshotQuery(liveNodeIDsSubquery string) string {
	nonTerminal := nonTerminalStatusList()
	terminal := terminalStatusList()
	distinctNodesCTE := `distinct_nodes(node_id) AS (
		SELECT node_id FROM (
			SELECT node_id FROM generation_tasks
			WHERE project_id = ? AND target_kind = 'node'
			ORDER BY node_id ASC
			LIMIT 1
		)
		UNION ALL
		SELECT (
			SELECT node_id FROM generation_tasks
			WHERE project_id = ? AND target_kind = 'node' AND node_id > distinct_nodes.node_id
			ORDER BY node_id ASC
			LIMIT 1
		)
		FROM distinct_nodes
		WHERE node_id IS NOT NULL
	)`
	if strings.TrimSpace(liveNodeIDsSubquery) != "" {
		distinctNodesCTE = `distinct_nodes(node_id) AS (
		` + liveNodeIDsSubquery + `
	)`
	}
	isCompletedBatchPick := `NOT EXISTS (
			SELECT 1 FROM generation_tasks newer
			WHERE newer.batch_id != '' AND newer.batch_id = cur.batch_id
				AND newer.hidden_at = 0
				AND (newer.finished_at, newer.id) > (cur.finished_at, cur.id)
		)
		AND NOT EXISTS (
			SELECT 1 FROM generation_tasks m
			WHERE m.batch_id != '' AND m.batch_id = cur.batch_id
				AND m.status IN (` + nonTerminal + `)
		)
		AND (
			EXISTS (
				SELECT 1 FROM generation_tasks m
				WHERE m.batch_id != '' AND m.batch_id = cur.batch_id
					AND m.status = 'succeeded'
			)
			OR NOT EXISTS (
				SELECT 1 FROM generation_tasks m
				WHERE m.batch_id != '' AND m.batch_id = cur.batch_id
					AND m.status = 'failed'
			)
		)`
	pendingBindingExpr := `CASE WHEN t.status = 'pending' AND t.batch_id != '' AND t.driver_kind != 'local' AND t.node_kind != 'text'
		THEN COALESCE(json_extract(t.execution_snapshot_json, '$.binding'), '') ELSE '' END`
	return `WITH RECURSIVE
	` + distinctNodesCTE + `,
	latest_ids(latest_id) AS (
		SELECT (
			SELECT id FROM generation_tasks
			WHERE project_id = ? AND target_kind = 'node' AND node_id = dn.node_id
			ORDER BY created_at DESC, id DESC, batch_index ASC
			LIMIT 1
		)
		FROM distinct_nodes dn
		WHERE dn.node_id IS NOT NULL
	),
	latest_roots(id, batch_id) AS (
		SELECT t.id, t.batch_id
		FROM latest_ids li
		JOIN generation_tasks t ON t.id = li.latest_id
	),
	completed_cursor(next_id, picked, emitted_id) AS (
		SELECT (
			SELECT id FROM generation_tasks INDEXED BY generation_tasks_project_finished
			WHERE project_id = ? AND hidden_at = 0 AND status IN (` + terminal + `)
				AND (batch_id != '' OR status != 'failed')
			ORDER BY finished_at DESC, id DESC
			LIMIT 1
		), 0, ''
		UNION ALL
		SELECT
			(
				SELECT n.id FROM generation_tasks n INDEXED BY generation_tasks_project_finished
				WHERE n.project_id = ? AND n.hidden_at = 0 AND n.status IN (` + terminal + `)
					AND (n.batch_id != '' OR n.status != 'failed')
					AND (n.finished_at, n.id) < (cur.finished_at, cur.id)
				ORDER BY n.finished_at DESC, n.id DESC
				LIMIT 1
			),
			c.picked + CASE
				WHEN cur.batch_id = '' THEN 1
				WHEN ` + isCompletedBatchPick + ` THEN 1
				ELSE 0
			END,
			CASE
				WHEN cur.batch_id = '' THEN cur.id
				WHEN ` + isCompletedBatchPick + ` THEN cur.id
				ELSE ''
			END
		FROM completed_cursor c
		JOIN generation_tasks cur ON cur.id = c.next_id
		WHERE c.next_id IS NOT NULL AND c.picked < ?
	),
	list_roots(id, batch_id) AS (
		SELECT id, batch_id FROM generation_tasks INDEXED BY generation_tasks_project_active
		WHERE project_id = ? AND status IN (` + nonTerminal + `)
		UNION
		SELECT id, batch_id FROM generation_tasks INDEXED BY generation_tasks_project_derived_failed
		WHERE project_id = ? AND target_kind = 'derived' AND status = 'failed' AND hidden_at = 0
		UNION
		SELECT t.id, t.batch_id
		FROM completed_cursor cc
		JOIN generation_tasks t ON t.id = cc.emitted_id
		WHERE cc.emitted_id != ''
	),
	latest_expanded(id) AS (
		SELECT lr.id FROM latest_roots lr WHERE lr.batch_id = ''
		UNION
		SELECT t.id FROM generation_tasks t
		WHERE t.batch_id != '' AND t.batch_id IN (SELECT lr.batch_id FROM latest_roots lr WHERE lr.batch_id != '')
	),
	list_expanded(id) AS (
		SELECT lr.id FROM list_roots lr WHERE lr.batch_id = ''
		UNION
		SELECT t.id FROM generation_tasks t
		WHERE t.batch_id != '' AND t.batch_id IN (SELECT lr.batch_id FROM list_roots lr WHERE lr.batch_id != '')
	)
	SELECT 'latest', ` + taskSummaryColumns + `, ` + pendingBindingExpr + `
	FROM latest_expanded le
	JOIN generation_tasks t ON t.id = le.id
	LEFT JOIN generation_versions v ON v.task_id = t.id
	UNION ALL
	SELECT 'list', ` + taskSummaryColumns + `, ` + pendingBindingExpr + `
	FROM list_expanded le
	JOIN generation_tasks t ON t.id = le.id
	LEFT JOIN generation_versions v ON v.task_id = t.id`
}

// GetProjectTasksSnapshot returns a consistent bounded read model containing:
//  1. ListTasks: complete generation units (all active units including reopened batches,
//     all unhidden actionable failed units, and the most recent recentLimit unhidden
//     completed/partially-succeeded units ordered by last completion time finished_at DESC).
//  2. NodeLatestTasks: latest created node generation unit per canvas node ordered by
//     original created_at DESC, completely independent of hidden_at and history depth.
//
// All generation_tasks rows are loaded via a single CTE SELECT because mygo's sqlite plugin
// forbids BEGIN/ROLLBACK on read connections; this guarantees one atomic WAL snapshot without
// blocking concurrent writes.
func (service *Service) GetProjectTasksSnapshot(ctx context.Context, projectID string, recentLimit int) (ProjectTasksSnapshot, error) {
	empty := ProjectTasksSnapshot{
		ListTasks:       []TaskSummary{},
		NodeLatestTasks: []TaskSummary{},
	}
	if service == nil || service.store == nil || strings.TrimSpace(projectID) == "" {
		return empty, nil
	}
	if recentLimit <= 0 {
		recentLimit = DefaultRecentCompletedUnitLimit
	}
	var snapshot ProjectTasksSnapshot
	err := service.store.WithRead(ctx, func(readCtx context.Context) error {
		liveLister := service.liveNodeListerSnapshot()
		var liveNodeSubquery string
		if liveLister != nil {
			liveNodeSubquery = strings.TrimSpace(liveLister.LiveNodeIDsSubquery())
		}
		var (
			query string
			args  []any
		)
		if liveNodeSubquery != "" {
			query = buildProjectTasksSnapshotQuery(liveNodeSubquery)
			args = []any{
				projectID, projectID,
				projectID, projectID, recentLimit,
				projectID, projectID,
			}
		} else {
			query = buildProjectTasksSnapshotQuery("")
			args = []any{
				projectID, projectID, projectID,
				projectID, projectID, recentLimit,
				projectID, projectID,
			}
		}
		rows, err := service.store.Query(readCtx, query, args...)
		if err != nil {
			return err
		}
		type pendingBatchMeta struct {
			nodeKind string
			binding  string
		}
		var nodeLatestRecords, listRecords []TaskRecord
		pendingBindings := map[string]pendingBatchMeta{}
		for _, row := range rows.Values {
			if len(row) != 32 {
				return fmt.Errorf("generation: task snapshot row has %d columns", len(row))
			}
			rowKind, ok := row[0].(string)
			if !ok {
				return fmt.Errorf("generation: task snapshot row kind has type %T", row[0])
			}
			rec, err := taskSummaryRecordFromRow(row[1:31])
			if err != nil {
				return err
			}
			if binding, ok := row[31].(string); ok && binding != "" && rec.BatchID != "" {
				pendingBindings[rec.BatchID] = pendingBatchMeta{nodeKind: rec.NodeKind, binding: binding}
			}
			switch rowKind {
			case "latest":
				nodeLatestRecords = append(nodeLatestRecords, rec)
			case "list":
				listRecords = append(listRecords, rec)
			default:
				return fmt.Errorf("generation: unexpected task snapshot row kind %q", rowKind)
			}
		}

		// Step 3: actionable failed node units (must be node's latest created unit and completely unhidden).
		seenListIDs := make(map[string]bool, len(listRecords))
		for _, rec := range listRecords {
			seenListIDs[rec.ID] = true
		}
		latestUnits := map[string][]TaskRecord{}
		for _, rec := range nodeLatestRecords {
			k := taskUnitKey(rec.ID, rec.BatchID)
			latestUnits[k] = append(latestUnits[k], rec)
		}
		for _, members := range latestUnits {
			if isActionableFailedUnit(members) && unitAllUnhidden(members) {
				for _, m := range members {
					if !seenListIDs[m.ID] {
						seenListIDs[m.ID] = true
						listRecords = append(listRecords, m)
					}
				}
			}
		}

		lockedNodes := map[string]bool{}
		pendingCountByBatch := map[string]int{}
		markStats := func(rec TaskRecord) {
			if isNonTerminalTaskStatus(string(rec.Status)) && rec.TargetKind != TaskTargetDerived {
				lockedNodes[rec.NodeID] = true
			}
			if rec.Status == TaskStatusPending && rec.BatchID != "" {
				pendingCountByBatch[rec.BatchID]++
			}
		}
		seenStats := map[string]bool{}
		for _, rec := range listRecords {
			seenStats[rec.ID] = true
			markStats(rec)
		}
		for _, rec := range nodeLatestRecords {
			if !seenStats[rec.ID] {
				markStats(rec)
			}
		}
		coalescableBatch := map[string]bool{}
		for batchID, count := range pendingCountByBatch {
			if count < 2 {
				continue
			}
			if meta, ok := pendingBindings[batchID]; ok && meta.binding != "" {
				if service.maxNativeBatchForBinding(meta.nodeKind, meta.binding) > 1 {
					coalescableBatch[batchID] = true
				}
			}
		}
		protectedMode := service.isReadOnlyProtected()
		presentAll := func(records []TaskRecord) []TaskSummary {
			out := make([]TaskSummary, 0, len(records))
			pctxs := make([]ActionProjectionContext, 0, len(records))
			for _, rec := range records {
				pctx := ActionProjectionContext{
					ProtectedMode:         protectedMode,
					TextStopEnabled:       textStopActionEnabled,
					ProviderExists:        service.providerExists(rec.ProviderID),
					NodeLocked:            lockedNodes[rec.NodeID],
					PendingBatchCoalesced: rec.Status == TaskStatusPending && coalescableBatch[rec.BatchID],
					LocalRunnerAvailable:  rec.DriverKind == TaskDriverLocal && service.hasLocalRunner(rec.Operation),
				}
				pctxs = append(pctxs, pctx)
				out = append(out, service.presentTaskSummaryWithContext(rec, pctx))
			}
			attachBatchAllowedActions(records, pctxs, out)
			return out
		}
		snapshot = ProjectTasksSnapshot{
			ListTasks:       presentAll(listRecords),
			NodeLatestTasks: presentAll(nodeLatestRecords),
		}
		return nil
	})
	if err != nil {
		return empty, err
	}
	return snapshot, nil
}

func unitAllTerminal(members []TaskRecord) bool {
	if len(members) == 0 {
		return false
	}
	for _, m := range members {
		if !isTerminalStatus(m.Status) {
			return false
		}
	}
	return true
}

func unitAllUnhidden(members []TaskRecord) bool {
	if len(members) == 0 {
		return false
	}
	for _, m := range members {
		if m.HiddenAt != 0 {
			return false
		}
	}
	return true
}

func isActionableFailedUnit(members []TaskRecord) bool {
	if !unitAllTerminal(members) {
		return false
	}
	hasFailed := false
	for _, m := range members {
		if m.Status == TaskStatusSucceeded {
			return false
		}
		if m.Status == TaskStatusFailed {
			hasFailed = true
		}
	}
	return hasFailed
}

const (
	DefaultTaskListLimit = 20
	MaxTaskListLimit     = 100
)

type TaskListFilter struct {
	ProjectID string
	NodeID    string
	Status    string
	Limit     int
	Offset    int
}

type TaskListPage struct {
	Items   []TaskSummary
	Total   int
	Limit   int
	Offset  int
	HasMore bool
}

type TaskState struct {
	TaskSummary
	NextPollAt int64
}

func normalizeTaskListFilter(filter TaskListFilter) (TaskListFilter, error) {
	filter.ProjectID = strings.TrimSpace(filter.ProjectID)
	filter.NodeID = strings.TrimSpace(filter.NodeID)
	filter.Status = strings.TrimSpace(filter.Status)
	if filter.Status != "" && classifyTaskStatus(TaskStatus(filter.Status)) == 0 {
		return TaskListFilter{}, platform.NewAppError("invalid_args", map[string]string{"status": filter.Status})
	}
	if filter.Limit == 0 {
		filter.Limit = DefaultTaskListLimit
	}
	if filter.Limit < 1 || filter.Limit > MaxTaskListLimit {
		return TaskListFilter{}, platform.NewAppError("invalid_args", map[string]string{"limit": fmt.Sprintf("%d", filter.Limit)})
	}
	if filter.Offset < 0 {
		return TaskListFilter{}, platform.NewAppError("invalid_args", map[string]string{"offset": fmt.Sprintf("%d", filter.Offset)})
	}
	return filter, nil
}

func buildListTasksWhere(filter TaskListFilter) (string, []any) {
	clauses := make([]string, 0, 3)
	args := make([]any, 0, 3)
	if filter.ProjectID != "" {
		clauses = append(clauses, "t.project_id = ?")
		args = append(args, filter.ProjectID)
	}
	if filter.NodeID != "" {
		clauses = append(clauses, "t.node_id = ?")
		args = append(args, filter.NodeID)
	}
	if filter.Status != "" {
		clauses = append(clauses, "t.status = ?")
		args = append(args, filter.Status)
	}
	if len(clauses) == 0 {
		return "", nil
	}
	return " WHERE " + strings.Join(clauses, " AND "), args
}

func buildListTasksCountQuery(filter TaskListFilter) (string, []any) {
	whereSQL, whereArgs := buildListTasksWhere(filter)
	return "SELECT COUNT(*) FROM generation_tasks t" + whereSQL, whereArgs
}

func buildListTasksQuery(filter TaskListFilter) (string, []any) {
	whereSQL, whereArgs := buildListTasksWhere(filter)
	args := make([]any, 0, len(whereArgs)+2)
	args = append(args, whereArgs...)
	args = append(args, filter.Limit, filter.Offset)
	query := "SELECT " + taskSummaryColumns + taskRecordFrom + whereSQL + " ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?"
	return query, args
}

// ListTasks 按单条 task_id 行、created_at DESC 有界分页，且不受 hidden_at 影响
func (service *Service) ListTasks(ctx context.Context, filter TaskListFilter) (TaskListPage, error) {
	normalized, err := normalizeTaskListFilter(filter)
	if err != nil {
		return TaskListPage{}, err
	}
	if service == nil || service.store == nil {
		return TaskListPage{Items: []TaskSummary{}, Limit: normalized.Limit, Offset: normalized.Offset}, nil
	}
	var page TaskListPage
	err = service.store.WithRead(ctx, func(readCtx context.Context) error {
		countQuery, countArgs := buildListTasksCountQuery(normalized)
		countRows, err := service.store.Query(readCtx, countQuery, countArgs...)
		if err != nil {
			return err
		}
		if len(countRows.Values) != 1 || len(countRows.Values[0]) != 1 {
			return fmt.Errorf("generation: expected one task count row")
		}
		total64, ok := countRows.Values[0][0].(int64)
		if !ok {
			return fmt.Errorf("generation: task count has type %T", countRows.Values[0][0])
		}
		total := int(total64)
		query, args := buildListTasksQuery(normalized)
		rows, err := service.store.Query(readCtx, query, args...)
		if err != nil {
			return err
		}
		records := make([]TaskRecord, 0, len(rows.Values))
		for _, row := range rows.Values {
			rec, err := taskSummaryRecordFromRow(row)
			if err != nil {
				return err
			}
			records = append(records, rec)
		}
		items := service.presentTaskSliceCtx(readCtx, records)
		page = TaskListPage{
			Items:   items,
			Total:   total,
			Limit:   normalized.Limit,
			Offset:  normalized.Offset,
			HasMore: normalized.Offset+len(items) < total,
		}
		return nil
	})
	if err != nil {
		return TaskListPage{}, err
	}
	return page, nil
}

// GetTaskStates 按传入顺序读取指定 task_id 的当前状态与 next_poll_at，供控制面等待与停摆判定复用
func (service *Service) GetTaskStates(ctx context.Context, taskIDs []string) ([]TaskState, error) {
	if service == nil || service.store == nil {
		return nil, ErrTaskNotFound
	}
	out := make([]TaskState, 0, len(taskIDs))
	err := service.store.WithRead(ctx, func(readCtx context.Context) error {
		recordsByID := make(map[string]TaskRecord, len(taskIDs))
		for _, id := range taskIDs {
			rec, err := service.loadTaskRecord(readCtx, id)
			if err != nil {
				return err
			}
			recordsByID[id] = rec
		}
		for _, id := range taskIDs {
			rec := recordsByID[id]
			out = append(out, TaskState{
				TaskSummary: service.presentTaskSummaryCtx(readCtx, rec),
				NextPollAt:  rec.NextPollAt,
			})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
