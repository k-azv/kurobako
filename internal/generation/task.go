package generation

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

// 文本 running 任务投影 stop 动作，由 StopTextTask 承接直接取消并保留原正文
const textStopActionEnabled = true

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

func (service *Service) providerExists(id string) bool {
	service.mu.RLock()
	defer service.mu.RUnlock()
	return service.findLocked(id) != nil
}

func (service *Service) maxNativeBatchForBinding(nodeKind, binding string) int {
	if service == nil || service.registry == nil || nodeKind == NodeKindText || strings.TrimSpace(binding) == "" {
		return 1
	}
	resolved, err := service.registry.ResolveMedia(binding)
	if err != nil || isNilValue(resolved.Protocol) {
		return 1
	}
	if max := resolved.Protocol.Spec().MaxNativeBatch; max > 1 {
		return max
	}
	return 1
}

func (service *Service) actionProjectionContext(record TaskRecord, nodeLocked, pendingBatchCoalesced bool) ActionProjectionContext {
	return ActionProjectionContext{
		ProtectedMode:         service.isReadOnlyProtected(),
		TextStopEnabled:       textStopActionEnabled,
		ProviderExists:        service.providerExists(record.ProviderID),
		NodeLocked:            nodeLocked,
		PendingBatchCoalesced: pendingBatchCoalesced,
		LocalRunnerAvailable:  record.DriverKind == TaskDriverLocal && service.hasLocalRunner(record.Operation),
	}
}

func (service *Service) presentTaskSummaryWithContext(record TaskRecord, pctx ActionProjectionContext) TaskSummary {
	summary := record.TaskSummary
	summary.ProtectedMode = pctx.ProtectedMode
	summary.AllowedActions = ProjectAllowedActions(record, pctx)
	if summary.ErrorParams == nil {
		summary.ErrorParams = map[string]string{}
	}
	if summary.TargetKind == "" {
		summary.TargetKind = TaskTargetNode
	}
	if summary.DriverKind == "" {
		summary.DriverKind = TaskDriverCloud
	}
	return summary
}

func (service *Service) presentTaskSummary(record TaskRecord) TaskSummary {
	return service.presentTaskSummaryWithContext(record, service.actionProjectionContext(record, false, false))
}

func attachBatchAllowedActions(records []TaskRecord, pctxs []ActionProjectionContext, out []TaskSummary) {
	indicesByBatch := map[string][]int{}
	for i, rec := range records {
		if rec.BatchID != "" {
			indicesByBatch[rec.BatchID] = append(indicesByBatch[rec.BatchID], i)
		}
	}
	for _, indices := range indicesByBatch {
		batchRecords := make([]TaskRecord, len(indices))
		batchPctxs := make([]ActionProjectionContext, len(indices))
		for j, idx := range indices {
			batchRecords[j] = records[idx]
			batchPctxs[j] = pctxs[idx]
		}
		actions := ProjectBatchAllowedActions(batchRecords, batchPctxs)
		if len(actions) == 0 {
			continue
		}
		for _, idx := range indices {
			out[idx].BatchAllowedActions = slices.Clone(actions)
		}
	}
}

func (service *Service) presentTaskSummaryCtx(ctx context.Context, record TaskRecord) TaskSummary {
	nodeLocked := false
	pendingBatchCoalesced := false
	var siblings []TaskRecord
	if service != nil && service.store != nil {
		if record.BatchID != "" {
			if loaded, err := service.queryTaskSummariesByIDsAndBatches(ctx, nil, []string{record.BatchID}); err == nil && len(loaded) > 0 {
				siblings = loaded
				found := false
				for i := range siblings {
					if siblings[i].ID == record.ID {
						siblings[i] = record
						found = true
						break
					}
				}
				if !found {
					siblings = append(siblings, record)
				}
			}
		}
		needsLockCheck := record.Status == TaskStatusFailed && record.TargetKind != TaskTargetDerived
		for _, sib := range siblings {
			if isNonTerminalTaskStatus(string(sib.Status)) && sib.TargetKind != TaskTargetDerived {
				nodeLocked = true
				break
			}
			if sib.Status == TaskStatusFailed && sib.TargetKind != TaskTargetDerived {
				needsLockCheck = true
			}
		}
		if !nodeLocked && needsLockCheck {
			locked, err := hasNonTerminalNodeTask(ctx, service.store, record.NodeID)
			nodeLocked = err != nil || locked
		}
		if record.BatchID != "" && record.DriverKind != TaskDriverLocal &&
			record.NodeKind != NodeKindText && service.maxNativeBatchForBinding(record.NodeKind, record.Snapshot.Binding) > 1 {
			pendingCount := 0
			for _, sib := range siblings {
				if sib.Status == TaskStatusPending {
					pendingCount++
				}
			}
			if pendingCount >= 2 {
				pendingBatchCoalesced = true
			}
		}
	}
	pctx := service.actionProjectionContext(record, nodeLocked, pendingBatchCoalesced)
	summary := service.presentTaskSummaryWithContext(record, pctx)
	if len(siblings) > 0 {
		sibPctxs := make([]ActionProjectionContext, len(siblings))
		for i, sib := range siblings {
			sibPctxs[i] = ActionProjectionContext{
				ProtectedMode:         pctx.ProtectedMode,
				TextStopEnabled:       textStopActionEnabled,
				ProviderExists:        service.providerExists(sib.ProviderID),
				NodeLocked:            nodeLocked,
				PendingBatchCoalesced: sib.Status == TaskStatusPending && pendingBatchCoalesced,
				LocalRunnerAvailable:  sib.DriverKind == TaskDriverLocal && service.hasLocalRunner(sib.Operation),
			}
		}
		if batchActions := ProjectBatchAllowedActions(siblings, sibPctxs); len(batchActions) > 0 {
			summary.BatchAllowedActions = batchActions
		}
	}
	return summary
}

func insertTaskStatement(record TaskRecord, promptJSON, snapshotJSON string) sqlite.Statement {
	derivedParamsJSON := record.DerivedParamsJSON
	if derivedParamsJSON == "" {
		derivedParamsJSON = "{}"
	}
	paramsJSON := record.ParamsJSON
	if paramsJSON == "" {
		paramsJSON = "{}"
	}
	if promptJSON == "" {
		promptJSON = "[]"
	}
	return sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,target_kind,driver_kind,operation,
			source_node_id,derived_params_json,output_node_id,batch_id,batch_index,
			status,provider_id,model_id,input_mode,prompt,params_json,
			execution_snapshot_json,submit_evidence,cancel_capability,
			remote_task_id,remote_meta_json,next_poll_at,poll_fail_count,
			progress,finish_reason,error_code,error_params,output_asset_id,
			created_at,updated_at,finished_at,hidden_at
		) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'','{}',0,0,0,'','','{}',NULL,?,?,0,0)`,
		Args: []any{
			record.ID, record.ProjectID, record.NodeID, record.NodeKind,
			string(record.TargetKind), string(record.DriverKind), record.Operation,
			record.SourceNodeID, derivedParamsJSON, record.OutputNodeID, record.BatchID, record.BatchIndex,
			string(record.Status), record.ProviderID, record.ModelID, record.InputMode,
			promptJSON, paramsJSON, snapshotJSON,
			string(record.SubmitEvidence), string(record.CancelCapability),
			record.CreatedAt, record.UpdatedAt,
		},
	}
}

func insertTaskInputStatement(taskID string, descriptor FrozenInputDescriptor) sqlite.Statement {
	return sqlite.Statement{
		SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES(?,?,?,?,?,?,NULLIF(?,''))`,
		Args: []any{
			taskID, descriptor.SlotIndex, descriptor.Role, descriptor.Kind,
			descriptor.Name, descriptor.AssetID, descriptor.BlobID,
		},
	}
}

// SubmitTask 提交单条或批量生成任务并返回主任务摘要；返回回调须在写作用域外调用一次
func (service *Service) SubmitTask(ctx context.Context, submission TaskSubmission) (TaskSummary, func(), error) {
	created, commit, err := service.SubmitTaskBatch(ctx, submission)
	if err != nil {
		return TaskSummary{}, nil, err
	}
	return created[0], commit, nil
}

// SubmitTaskBatch 提交本次新建的全部候选任务并返回完整列表；返回回调须在写作用域外调用一次
func (service *Service) SubmitTaskBatch(ctx context.Context, submission TaskSubmission) ([]TaskSummary, func(), error) {
	if service == nil {
		return nil, nil, fmt.Errorf("generation: task engine is unavailable")
	}
	if service.isReadOnlyProtected() {
		return nil, nil, ErrProviderStoreProtected
	}
	if service.store == nil || service.tasks == nil {
		return nil, nil, fmt.Errorf("generation: task engine is unavailable")
	}
	if submission.ProjectID == "" || submission.NodeID == "" || !validNodeKind(submission.NodeKind) ||
		submission.ProviderID == "" || submission.ModelID == "" || submission.InputMode == "" {
		return nil, nil, fmt.Errorf("%w: incomplete task submission", ErrTaskStateConflict)
	}
	requestedCount, err := normalizeSubmissionCandidateCount(submission.NodeKind, submission.CandidateCount)
	if err != nil {
		return nil, nil, err
	}
	engine := service.tasks
	engine.mu.Lock()
	if !engine.started || engine.closed {
		engine.mu.Unlock()
		return nil, nil, ErrTaskEngineNotStarted
	}
	if engine.paused {
		engine.mu.Unlock()
		return nil, nil, ErrTaskEnginePaused
	}
	engine.mu.Unlock()

	var (
		createdBatch []TaskSummary
		commit       func()
	)
	err = service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		if service.isReadOnlyProtected() {
			return ErrProviderStoreProtected
		}
		engine.mu.Lock()
		if !engine.started || engine.closed {
			engine.mu.Unlock()
			return ErrTaskEngineNotStarted
		}
		if engine.paused {
			engine.mu.Unlock()
			return ErrTaskEnginePaused
		}
		assets := service.assets
		engine.mu.Unlock()

		provider, ok := service.providerCopy(submission.ProviderID)
		if !ok {
			return platform.WrapAppError("provider_unavailable_reselect", nil, ErrProviderNotFound)
		}
		resolved, ok := findResolvedTaskModel(service.resolvedModels(provider), submission.ModelID)
		if !ok {
			return platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
		}
		if !resolved.view.Enabled {
			return ErrModelDisabled
		}
		if resolved.view.BindingStatus != BindingStatusResolved {
			return platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
		}
		if resolved.view.NodeKind != submission.NodeKind {
			return ErrModelNodeKind
		}
		locked, err := hasNonTerminalNodeTask(writeCtx, service.store, submission.NodeID)
		if err != nil {
			return err
		}
		if locked {
			return fmt.Errorf("%w: %s", ErrNodeLocked, submission.NodeID)
		}
		snapshot, descriptors, err := service.buildExecutionSnapshot(writeCtx, submission, provider, resolved, assets)
		if err != nil {
			return err
		}
		snapshotJSON, err := json.Marshal(snapshot)
		if err != nil {
			return err
		}
		paramsJSON, err := json.Marshal(snapshot.Params)
		if err != nil {
			return err
		}
		promptJSON, err := asset.EncodeArchivedPromptTokens(submission.Prompt)
		if err != nil {
			return err
		}
		batchID := ""
		if requestedCount > 1 {
			batchID = rand.Text()
		}
		now := engine.nowMs()
		pendingCoalesced := requestedCount >= 2 && submission.NodeKind != NodeKindText &&
			service.maxNativeBatchForBinding(submission.NodeKind, snapshot.Binding) > 1
		statements := make([]sqlite.Statement, 0, len(submission.PreStatements)+requestedCount*(1+len(descriptors)))
		statements = append(statements, submission.PreStatements...)
		createdBatch = make([]TaskSummary, 0, requestedCount)
		batchRecords := make([]TaskRecord, 0, requestedCount)
		batchPctxs := make([]ActionProjectionContext, 0, requestedCount)
		for idx := range requestedCount {
			taskID := rand.Text()
			record := TaskRecord{
				TaskSummary: TaskSummary{
					ID:                taskID,
					ProjectID:         submission.ProjectID,
					NodeID:            submission.NodeID,
					NodeKind:          submission.NodeKind,
					TargetKind:        TaskTargetNode,
					DriverKind:        TaskDriverCloud,
					DerivedParamsJSON: "{}",
					BatchID:           batchID,
					BatchIndex:        idx,
					ProviderID:        submission.ProviderID,
					ModelID:           submission.ModelID,
					Status:            TaskStatusPending,
					SubmitEvidence:    SubmitEvidenceNotSent,
					CancelCapability:  snapshot.CancelCapability,
					AllowedActions:    []TaskAllowedAction{},
					ErrorParams:       map[string]string{},
					CreatedAt:         now,
					UpdatedAt:         now,
				},
				InputMode:  submission.InputMode,
				ParamsJSON: string(paramsJSON),
				Snapshot:   snapshot,
			}
			statements = append(statements, insertTaskStatement(record, promptJSON, string(snapshotJSON)))
			for _, descriptor := range descriptors {
				statements = append(statements, insertTaskInputStatement(taskID, descriptor))
			}
			pctx := service.actionProjectionContext(record, false, pendingCoalesced)
			batchRecords = append(batchRecords, record)
			batchPctxs = append(batchPctxs, pctx)
			createdBatch = append(createdBatch, service.presentTaskSummaryWithContext(record, pctx))
		}
		if batchID != "" {
			attachBatchAllowedActions(batchRecords, batchPctxs, createdBatch)
		}
		if _, err := service.store.Transaction(writeCtx, statements); err != nil {
			return err
		}
		commit = func() {
			service.publishTasksCreated(createdBatch)
			engine.WakeDispatch()
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	return createdBatch, commit, nil
}

func findResolvedTaskModel(models []resolvedProviderModel, modelID string) (resolvedProviderModel, bool) {
	for _, resolved := range models {
		if resolved.view.ModelID == modelID {
			return resolved, true
		}
	}
	return resolvedProviderModel{}, false
}

func (service *Service) freezeTaskInputs(
	ctx context.Context,
	projectID string,
	inputs []FrozenInput,
	pendingAssets map[string]asset.AssetRecord,
	pendingBlobs map[string]asset.Blob,
	assets *asset.Service,
) ([]FrozenInputDescriptor, error) {
	slots := map[int]bool{}
	assetIDs := make([]string, 0, len(inputs))
	for _, input := range inputs {
		if input.AssetID == "" {
			continue
		}
		if input.SlotIndex < 0 || slots[input.SlotIndex] {
			return nil, fmt.Errorf("generation: invalid or duplicate frozen input slot %d", input.SlotIndex)
		}
		slots[input.SlotIndex] = true
		if strings.TrimSpace(input.Role) == "" || !validNodeKind(input.Kind) {
			return nil, fmt.Errorf("generation: invalid frozen input")
		}
		assetIDs = append(assetIDs, input.AssetID)
	}
	var assetRecords map[string]asset.AssetRecord
	var blobs map[string]asset.Blob
	if len(assetIDs) > 0 {
		if assets == nil {
			return nil, platform.NewAppError("asset_service_unavailable", nil)
		}
		assetRecords = make(map[string]asset.AssetRecord, len(assetIDs))
		lookupIDs := make([]string, 0, len(assetIDs))
		for _, assetID := range assetIDs {
			if pending, ok := pendingAssets[assetID]; ok {
				assetRecords[assetID] = pending
				continue
			}
			lookupIDs = append(lookupIDs, assetID)
		}
		if len(lookupIDs) > 0 {
			loaded, err := assets.GetAssetRecords(ctx, lookupIDs)
			if err != nil {
				return nil, err
			}
			maps.Copy(assetRecords, loaded)
		}
		blobIDs := make([]string, 0, len(assetIDs))
		for _, input := range inputs {
			if input.AssetID == "" {
				continue
			}
			record, ok := assetRecords[input.AssetID]
			if !ok {
				return nil, fmt.Errorf("generation: frozen input asset not found: %s", input.AssetID)
			}
			if record.ProjectID != projectID || record.Kind != input.Kind {
				return nil, fmt.Errorf("generation: frozen input does not match project or kind")
			}
			if record.Kind == NodeKindText {
				if record.BlobID != "" || input.BlobID != "" {
					return nil, fmt.Errorf("generation: text input cannot reference a blob")
				}
				continue
			}
			if record.BlobID == "" || input.BlobID != record.BlobID {
				return nil, fmt.Errorf("generation: media input blob does not match asset")
			}
			if _, ok := pendingBlobs[input.BlobID]; ok {
				continue
			}
			blobIDs = append(blobIDs, input.BlobID)
		}
		blobs = make(map[string]asset.Blob, len(blobIDs)+len(pendingBlobs))
		maps.Copy(blobs, pendingBlobs)
		if len(blobIDs) > 0 {
			loaded, err := assets.GetBlobs(ctx, blobIDs)
			if err != nil {
				return nil, err
			}
			maps.Copy(blobs, loaded)
		}
	}
	descriptors := make([]FrozenInputDescriptor, 0, len(inputs))
	for _, input := range inputs {
		if input.AssetID == "" {
			continue
		}
		descriptor := FrozenInputDescriptor{
			SlotIndex:    input.SlotIndex,
			Role:         input.Role,
			Kind:         input.Kind,
			Name:         input.Name,
			AssetID:      input.AssetID,
			BlobID:       input.BlobID,
			SourceNodeID: input.SourceNodeID,
		}
		record := assetRecords[input.AssetID]
		if input.Kind == NodeKindText {
			descriptor.TextBody = record.TextBody
		} else if input.BlobID != "" {
			descriptor.MIMEType = blobs[input.BlobID].MIMEType
		}
		descriptors = append(descriptors, descriptor)
	}
	return descriptors, nil
}

func (service *Service) buildExecutionSnapshot(
	ctx context.Context,
	submission TaskSubmission,
	provider Provider,
	resolved resolvedProviderModel,
	assets *asset.Service,
) (ExecutionSnapshot, []FrozenInputDescriptor, error) {
	descriptors, err := service.freezeTaskInputs(ctx, submission.ProjectID, submission.Inputs, submission.PendingAssets, submission.PendingBlobs, assets)
	if err != nil {
		return ExecutionSnapshot{}, nil, err
	}

	resolvedNode := service.resolvedNodeModel(provider, resolved, submission.NodeKind)
	cancelCapability := resolvedNode.CancelCapability
	switch cancelCapability {
	case CancelCapabilityQueuedOnly, CancelCapabilityActive:
	default:
		cancelCapability = CancelCapabilityNone
	}
	effectiveParams := EffectiveParamValues(resolvedNode.Capabilities, submission.InputMode, submission.Params)
	if effectiveParams == nil {
		effectiveParams = map[string]string{}
	}
	inputKinds := map[string]bool{}
	for _, descriptor := range descriptors {
		inputKinds[descriptor.Kind] = true
	}
	uploadPurposes := []string{}
	seenPurpose := map[string]bool{}
	for _, requirement := range resolvedNode.UploadSupport {
		if requirement.Purpose == "" || seenPurpose[requirement.Purpose] {
			continue
		}
		matched := false
		for _, kind := range requirement.InputKinds {
			if inputKinds[kind] {
				matched = true
				break
			}
		}
		if matched {
			seenPurpose[requirement.Purpose] = true
			uploadPurposes = append(uploadPurposes, requirement.Purpose)
		}
	}
	allowedAuthHosts := []string{}
	if resolved.media != nil && resolved.media.Protocol != nil {
		allowedAuthHosts = slices.Clone(resolved.media.Protocol.Spec().AllowedAuthHosts)
	}
	var llmCapabilities *FrozenLLMCapabilities
	if submission.NodeKind == NodeKindText && resolved.view.Text != nil {
		effective := resolved.view.Text.Effective
		reasoningModelID := strings.TrimSpace(resolved.view.Text.SameAs)
		if reasoningModelID == "" {
			reasoningModelID = submission.ModelID
		}
		llmCapabilities = &FrozenLLMCapabilities{
			SupportsReasoning: effective.Reasoning,
			SupportsImages:    effective.Vision,
			MaxOutputTokens:   effective.MaxOutputTokens,
			ReasoningModelID:  reasoningModelID,
		}
	}
	providerKind := "preset"
	if provider.PresetID == "" {
		providerKind = "custom"
	}
	binding := resolved.view.Binding
	if binding == "" && resolved.media != nil {
		binding = resolved.media.Binding.Raw
	}
	snapshot := ExecutionSnapshot{
		Version:          1,
		ProviderID:       provider.ID,
		ProviderKind:     providerKind,
		PresetID:         provider.PresetID,
		SiteID:           provider.SiteID,
		EffectiveBaseURL: effectiveBaseURL(service.registry, provider),
		ModelID:          submission.ModelID,
		Binding:          binding,
		NodeKind:         submission.NodeKind,
		InputMode:        submission.InputMode,
		Params:           effectiveParams,
		Prompt:           asset.CloneArchivedPromptTokens(submission.Prompt),
		Inputs:           descriptors,
		CancelCapability: cancelCapability,
		UploadPurposes:   uploadPurposes,
		AllowedAuthHosts: allowedAuthHosts,
		LLMCapabilities:  llmCapabilities,
		SkipUndo:         submission.SkipUndo,
	}
	return snapshot, descriptors, nil
}

const taskRecordColumns = `t.id,t.project_id,t.node_id,t.node_kind,t.target_kind,t.driver_kind,
	t.operation,t.source_node_id,t.derived_params_json,t.output_node_id,
	t.batch_id,t.batch_index,t.status,t.provider_id,t.model_id,t.input_mode,
	t.prompt,t.params_json,t.execution_snapshot_json,t.submit_evidence,t.cancel_capability,
	t.remote_task_id,t.remote_meta_json,t.next_poll_at,t.poll_fail_count,
	t.progress,t.finish_reason,t.error_code,t.error_params,
	COALESCE(t.output_asset_id,''),COALESCE(v.id,''),COALESCE(v.version_number,0),
	t.created_at,t.updated_at,t.finished_at,t.hidden_at`

const taskRecordFrom = ` FROM generation_tasks t
	LEFT JOIN generation_versions v ON v.task_id=t.id`

func (service *Service) queryTaskRecords(ctx context.Context, whereSQL, orderSQL string, args ...any) ([]TaskRecord, error) {
	query := "SELECT " + taskRecordColumns + taskRecordFrom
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
	records := make([]TaskRecord, 0, len(rows.Values))
	for _, row := range rows.Values {
		record, err := taskRecordFromRow(row)
		if err != nil {
			return nil, err
		}
		records = append(records, record)
	}
	return records, nil
}

func (service *Service) loadTaskRecord(ctx context.Context, taskID string) (TaskRecord, error) {
	records, err := service.queryTaskRecords(ctx, "t.id=?", "", taskID)
	if err != nil {
		return TaskRecord{}, err
	}
	if len(records) == 0 {
		return TaskRecord{}, fmt.Errorf("%w: %s", ErrTaskNotFound, taskID)
	}
	return records[0], nil
}

func (service *Service) loadBatchTaskRecords(ctx context.Context, batchID string) ([]TaskRecord, error) {
	if strings.TrimSpace(batchID) == "" {
		return []TaskRecord{}, nil
	}
	return service.queryTaskRecords(ctx, "t.batch_id != '' AND t.batch_id=?", "t.batch_index ASC,t.id ASC", batchID)
}

func (service *Service) GetTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	return service.presentTaskSummaryCtx(ctx, record), nil
}

func (service *Service) ListBatchTasks(ctx context.Context, batchID string) ([]TaskSummary, error) {
	if service == nil || service.store == nil || strings.TrimSpace(batchID) == "" {
		return []TaskSummary{}, nil
	}
	var summaries []TaskSummary
	err := service.store.WithRead(ctx, func(readCtx context.Context) error {
		records, err := service.loadBatchTaskRecords(readCtx, batchID)
		if err != nil {
			return err
		}
		summaries = service.presentTaskSliceCtx(readCtx, records)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return summaries, nil
}

func (service *Service) presentTaskSliceCtx(ctx context.Context, records []TaskRecord) []TaskSummary {
	if len(records) == 0 {
		return []TaskSummary{}
	}
	lockedNodes := map[string]bool{}
	checkedNodes := map[string]bool{}
	pendingCountByBatch := map[string]int{}
	coalescableBatch := map[string]bool{}
	for _, rec := range records {
		if isNonTerminalTaskStatus(string(rec.Status)) && rec.TargetKind != TaskTargetDerived {
			lockedNodes[rec.NodeID] = true
		}
		if rec.Status == TaskStatusPending && rec.BatchID != "" {
			pendingCountByBatch[rec.BatchID]++
		}
	}
	for _, rec := range records {
		if rec.Status == TaskStatusFailed && rec.TargetKind != TaskTargetDerived && !checkedNodes[rec.NodeID] {
			checkedNodes[rec.NodeID] = true
			if !lockedNodes[rec.NodeID] && service.store != nil {
				locked, err := hasNonTerminalNodeTask(ctx, service.store, rec.NodeID)
				if err != nil || locked {
					lockedNodes[rec.NodeID] = true
				}
			}
		}
		if rec.Status == TaskStatusPending && rec.BatchID != "" && pendingCountByBatch[rec.BatchID] >= 2 &&
			rec.DriverKind != TaskDriverLocal && rec.NodeKind != NodeKindText {
			if service.maxNativeBatchForBinding(rec.NodeKind, rec.Snapshot.Binding) > 1 {
				coalescableBatch[rec.BatchID] = true
			}
		}
	}
	protectedMode := service.isReadOnlyProtected()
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

func decodeTaskSnapshot(raw string) (ExecutionSnapshot, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "{}" || trimmed == "null" {
		return ExecutionSnapshot{}, nil
	}
	var snapshot ExecutionSnapshot
	if err := json.Unmarshal([]byte(trimmed), &snapshot); err != nil {
		return ExecutionSnapshot{}, fmt.Errorf("generation: stored task execution snapshot is invalid: %w", err)
	}
	return snapshot, nil
}

func decodeRemoteMeta(raw string) (PersistedRemoteMeta, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "{}" || trimmed == "null" {
		return PersistedRemoteMeta{}, nil
	}
	var meta PersistedRemoteMeta
	if err := json.Unmarshal([]byte(trimmed), &meta); err != nil {
		return PersistedRemoteMeta{}, fmt.Errorf("generation: stored remote meta is invalid: %w", err)
	}
	return meta, nil
}

func taskRecordFromRow(row []any) (TaskRecord, error) {
	if len(row) != 36 {
		return TaskRecord{}, fmt.Errorf("generation: task row has %d columns", len(row))
	}
	text := func(index int) (string, error) {
		value, ok := row[index].(string)
		if !ok {
			return "", fmt.Errorf("generation: task column %d has type %T", index, row[index])
		}
		return value, nil
	}
	integer := func(index int) (int64, error) {
		value, ok := row[index].(int64)
		if !ok {
			return 0, fmt.Errorf("generation: task column %d has type %T", index, row[index])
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
			return 0, fmt.Errorf("generation: task column %d has type %T", index, row[index])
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
	inputMode, err := text(15)
	if err != nil {
		return TaskRecord{}, err
	}
	rawPrompt, err := text(16)
	if err != nil {
		return TaskRecord{}, err
	}
	prompt, err := asset.DecodeArchivedPromptTokens(rawPrompt)
	if err != nil {
		return TaskRecord{}, fmt.Errorf("generation: stored task prompt is invalid: %w", err)
	}
	paramsJSON, err := text(17)
	if err != nil {
		return TaskRecord{}, err
	}
	rawSnapshot, err := text(18)
	if err != nil {
		return TaskRecord{}, err
	}
	snapshot, err := decodeTaskSnapshot(rawSnapshot)
	if err != nil {
		return TaskRecord{}, err
	}
	rawEvidence, err := text(19)
	if err != nil {
		return TaskRecord{}, err
	}
	evidence := SubmitEvidence(rawEvidence)
	if !validSubmitEvidence(evidence) {
		return TaskRecord{}, fmt.Errorf("generation: stored task submit evidence %q is invalid", rawEvidence)
	}
	rawCancelCapability, err := text(20)
	if err != nil {
		return TaskRecord{}, err
	}
	remoteTaskID, err := text(21)
	if err != nil {
		return TaskRecord{}, err
	}
	rawRemoteMeta, err := text(22)
	if err != nil {
		return TaskRecord{}, err
	}
	remoteMeta, err := decodeRemoteMeta(rawRemoteMeta)
	if err != nil {
		return TaskRecord{}, err
	}
	nextPollAt, err := integer(23)
	if err != nil {
		return TaskRecord{}, err
	}
	pollFailCount, err := integer(24)
	if err != nil {
		return TaskRecord{}, err
	}
	progress, err := real(25)
	if err != nil {
		return TaskRecord{}, err
	}
	finishReason, err := text(26)
	if err != nil {
		return TaskRecord{}, err
	}
	errorCode, err := text(27)
	if err != nil {
		return TaskRecord{}, err
	}
	rawErrorParams, err := text(28)
	if err != nil {
		return TaskRecord{}, err
	}
	errorParams, err := decodeTaskErrorParams(rawErrorParams)
	if err != nil {
		return TaskRecord{}, err
	}
	outputAssetID, err := text(29)
	if err != nil {
		return TaskRecord{}, err
	}
	versionID, err := text(30)
	if err != nil {
		return TaskRecord{}, err
	}
	versionNumber, err := integer(31)
	if err != nil {
		return TaskRecord{}, err
	}
	createdAt, err := integer(32)
	if err != nil {
		return TaskRecord{}, err
	}
	updatedAt, err := integer(33)
	if err != nil {
		return TaskRecord{}, err
	}
	finishedAt, err := integer(34)
	if err != nil {
		return TaskRecord{}, err
	}
	hiddenAt, err := integer(35)
	if err != nil {
		return TaskRecord{}, err
	}
	if errorParams == nil {
		errorParams = map[string]string{}
	}
	hasDirect := remoteMeta.DirectOutput != nil && strings.TrimSpace(remoteMeta.DirectOutput.URL) != ""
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
			CancelCapability:  CancelCapability(rawCancelCapability),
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
		InputMode:       inputMode,
		Prompt:          prompt,
		ParamsJSON:      paramsJSON,
		Snapshot:        snapshot,
		RemoteMeta:      remoteMeta,
		NextPollAt:      nextPollAt,
		PollFailCount:   int(pollFailCount),
		HasDirectOutput: hasDirect,
	}, nil
}

func decodeTaskErrorParams(raw string) (map[string]string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "{}" || trimmed == "null" {
		return map[string]string{}, nil
	}
	var params map[string]string
	if err := json.Unmarshal([]byte(trimmed), &params); err != nil {
		return nil, fmt.Errorf("generation: stored task error params are invalid: %w", err)
	}
	normalized := normalizeTaskErrorParams(params)
	if normalized == nil {
		return map[string]string{}, nil
	}
	return normalized, nil
}

func encodeTaskErrorParams(params map[string]string) string {
	normalized := normalizeTaskErrorParams(params)
	if len(normalized) == 0 {
		return "{}"
	}
	encoded, err := json.Marshal(normalized)
	if err != nil {
		return "{}"
	}
	return string(encoded)
}

func normalizeTaskErrorParams(params map[string]string) map[string]string {
	if len(params) == 0 {
		return nil
	}
	clone := make(map[string]string, len(params))
	maps.Copy(clone, params)
	return clone
}

func updateTaskStatement(record TaskRecord) (sqlite.Statement, error) {
	encodedMeta, err := json.Marshal(record.RemoteMeta)
	if err != nil {
		return sqlite.Statement{}, err
	}
	return sqlite.Statement{
		SQL: `UPDATE generation_tasks SET
			status=?, submit_evidence=?, remote_task_id=?, remote_meta_json=?,
			next_poll_at=?, poll_fail_count=?, progress=?, finish_reason=?,
			error_code=?, error_params=?, output_asset_id=NULLIF(?,''),
			output_node_id=?, updated_at=?, finished_at=?, hidden_at=?
			WHERE id=?`,
		Args: []any{
			string(record.Status), string(record.SubmitEvidence),
			record.RemoteTaskID, string(encodedMeta),
			record.NextPollAt, record.PollFailCount, clampProgress(record.Progress),
			record.FinishReason, record.ErrorCode, encodeTaskErrorParams(record.ErrorParams),
			record.OutputAssetID, record.OutputNodeID,
			record.UpdatedAt, record.FinishedAt, record.HiddenAt, record.ID,
		},
	}, nil
}

func deleteTaskInputsStatement(taskID string) sqlite.Statement {
	return sqlite.Statement{
		SQL:  `DELETE FROM generation_task_inputs WHERE task_id=?`,
		Args: []any{taskID},
	}
}

func (service *Service) loadTaskInputAssetIDs(ctx context.Context, taskIDs ...string) []string {
	if service == nil || service.store == nil || len(taskIDs) == 0 {
		return nil
	}
	unique := make([]string, 0, len(taskIDs))
	seen := make(map[string]bool, len(taskIDs))
	for _, id := range taskIDs {
		if id != "" && !seen[id] {
			seen[id] = true
			unique = append(unique, id)
		}
	}
	if len(unique) == 0 {
		return nil
	}
	var assetIDs []string
	_ = platform.EachIDBatch(unique, func(batch []string) error {
		args := make([]any, len(batch))
		for i, id := range batch {
			args[i] = id
		}
		rows, err := service.store.Query(ctx,
			`SELECT DISTINCT input_asset_id FROM generation_task_inputs WHERE task_id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
			args...,
		)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			if id, ok := row[0].(string); ok && id != "" {
				assetIDs = append(assetIDs, id)
			}
		}
		return nil
	})
	return assetIDs
}

// reclaimReleasedInternalAssets must run inside the caller's Store.WithWrite AFTER the
// transaction deleting generation_task_inputs has committed; ReclaimUnreferencedInternalAssets
// reuses the active write scope without reentering writeMu.
func (service *Service) reclaimReleasedInternalAssets(ctx context.Context, candidateAssetIDs []string) []string {
	if service == nil || len(candidateAssetIDs) == 0 {
		return nil
	}
	service.tasks.mu.Lock()
	assets := service.assets
	service.tasks.mu.Unlock()
	if assets == nil {
		return nil
	}
	reclaimed, err := assets.ReclaimUnreferencedInternalAssets(ctx, candidateAssetIDs)
	if err != nil {
		return nil
	}
	return reclaimed
}

func (service *Service) publishDeletedAssets(assetIDs []string) {
	if service == nil || service.changes == nil || len(assetIDs) == 0 {
		return
	}
	batch := make([]platform.Change, len(assetIDs))
	for i, id := range assetIDs {
		batch[i] = platform.Change{Resource: platform.AssetResource, ID: id, Kind: "deleted"}
	}
	service.changes.PublishBatch(batch...)
}

func (service *Service) publishTasksCreated(tasks []TaskSummary) {
	if service == nil || service.changes == nil || len(tasks) == 0 {
		return
	}
	batch := make([]platform.Change, 0, len(tasks)+1)
	for _, task := range tasks {
		batch = append(batch, platform.Change{Resource: platform.TaskResource, ID: task.ID, Kind: "created"})
	}
	if tasks[0].ProviderID != "" {
		batch = append(batch, platform.Change{
			Resource: platform.ProviderResource, ID: tasks[0].ProviderID, Kind: "tasks_changed",
		})
	}
	service.changes.PublishBatch(batch...)
}

func (service *Service) publishTask(task TaskSummary, kind string, nodeChanged bool) {
	if service == nil {
		return
	}
	if isTerminalStatus(task.Status) && service.tasks != nil {
		service.tasks.maybeReleasePreUploadState(task.ID, task.BatchID)
	}
	if service.changes == nil {
		return
	}
	batch := []platform.Change{{Resource: platform.TaskResource, ID: task.ID, Kind: kind}}
	if nodeChanged && task.NodeID != "" {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: task.NodeID, Kind: "updated"})
	}
	if task.ProviderID != "" && (kind == "created" || isTerminalStatus(task.Status)) {
		batch = append(batch, platform.Change{
			Resource: platform.ProviderResource, ID: task.ProviderID, Kind: "tasks_changed",
		})
	}
	service.changes.PublishBatch(batch...)
}

func (service *Service) publishTasksUpdated(tasks []TaskSummary, emitTasksChanged bool) {
	if service == nil || len(tasks) == 0 {
		return
	}
	if service.tasks != nil {
		seenBatch := map[string]bool{}
		for _, task := range tasks {
			if !isTerminalStatus(task.Status) {
				continue
			}
			key := task.BatchID
			if key == "" {
				key = task.ID
			}
			if seenBatch[key] {
				continue
			}
			seenBatch[key] = true
			service.tasks.maybeReleasePreUploadState(task.ID, task.BatchID)
		}
	}
	if service.changes == nil {
		return
	}
	batch := make([]platform.Change, 0, len(tasks)+1)
	seenProvider := map[string]bool{}
	for _, task := range tasks {
		batch = append(batch, platform.Change{Resource: platform.TaskResource, ID: task.ID, Kind: "updated"})
		if emitTasksChanged && isTerminalStatus(task.Status) && task.ProviderID != "" && !seenProvider[task.ProviderID] {
			seenProvider[task.ProviderID] = true
			batch = append(batch, platform.Change{
				Resource: platform.ProviderResource, ID: task.ProviderID, Kind: "tasks_changed",
			})
		}
	}
	service.changes.PublishBatch(batch...)
}

func hasNonTerminalNodeTask(ctx context.Context, store *platform.Store, nodeID string) (bool, error) {
	return countTasks(ctx, store, `SELECT COUNT(*) FROM generation_tasks
		WHERE node_id=? AND target_kind='node' AND status IN (`+nonTerminalStatusList()+`)`, nodeID)
}

func EnsureNodeWritable(ctx context.Context, store *platform.Store, nodeID string) error {
	if store == nil {
		return nil
	}
	locked, err := hasNonTerminalNodeTask(ctx, store, nodeID)
	if err != nil {
		return err
	}
	if locked {
		return fmt.Errorf("%w: %s", ErrNodeLocked, nodeID)
	}
	return nil
}

func EnsureNodesWritable(ctx context.Context, store *platform.Store, nodeIDs []string) error {
	unique := make([]string, 0, len(nodeIDs))
	seen := map[string]bool{}
	for _, nodeID := range nodeIDs {
		if nodeID != "" && !seen[nodeID] {
			seen[nodeID] = true
			unique = append(unique, nodeID)
		}
	}
	if len(unique) == 0 || store == nil {
		return nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(unique)), ",")
	args := make([]any, len(unique))
	for index, nodeID := range unique {
		args[index] = nodeID
	}
	locked, err := countTasks(ctx, store, `SELECT COUNT(*) FROM generation_tasks
		WHERE node_id IN (`+placeholders+`) AND target_kind='node' AND status IN (`+nonTerminalStatusList()+`)`, args...)
	if err != nil {
		return err
	}
	if locked {
		return ErrNodeLocked
	}
	return nil
}
