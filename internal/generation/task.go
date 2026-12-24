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

// 文本 running 任务投影 stop 动作，由 StopTextTask 与 ResolveStoppedTextTask 承接裁决
const textStopActionEnabled = true

func (service *Service) providerExists(id string) bool {
	service.mu.RLock()
	defer service.mu.RUnlock()
	return service.findLocked(id) != nil
}

func (service *Service) actionProjectionContext(record TaskRecord, nodeLocked bool) ActionProjectionContext {
	return ActionProjectionContext{
		ProtectedMode:   service.isReadOnlyProtected(),
		TextStopEnabled: textStopActionEnabled,
		ProviderExists:  service.providerExists(record.ProviderID),
		NodeLocked:      nodeLocked,
	}
}

func (service *Service) presentTaskSummaryWithContext(record TaskRecord, pctx ActionProjectionContext) TaskSummary {
	summary := record.TaskSummary
	summary.ProtectedMode = pctx.ProtectedMode
	summary.AllowedActions = ProjectAllowedActions(record, pctx)
	if summary.ErrorParams == nil {
		summary.ErrorParams = map[string]string{}
	}
	if summary.RequestedCount <= 0 {
		summary.RequestedCount = 1
	}
	if summary.ExecutionMode == "" {
		summary.ExecutionMode = ExecutionModeSingle
	}
	candidates := make([]CandidateSummary, len(record.Candidates))
	for i, c := range record.Candidates {
		cs := c.CandidateSummary
		cs.AllowedActions = ProjectCandidateAllowedActions(record, c, pctx)
		cs.ErrorParams = cloneParamsOrEmpty(cs.ErrorParams)
		if cs.ErrorParams == nil {
			cs.ErrorParams = map[string]string{}
		}
		candidates[i] = cs
	}
	summary.Candidates = candidates
	return summary
}

func (service *Service) presentTaskSummary(record TaskRecord) TaskSummary {
	return service.presentTaskSummaryWithContext(record, service.actionProjectionContext(record, false))
}

func (service *Service) presentTaskSummaryCtx(ctx context.Context, record TaskRecord) TaskSummary {
	nodeLocked := false
	if service != nil && service.store != nil &&
		record.NodeKind != NodeKindText && record.RequestedCount > 1 &&
		isTerminalStatus(record.Status) && record.FailedCount > 0 {
		locked, err := hasNonTerminalNodeTask(ctx, service.store, record.NodeID)
		nodeLocked = err != nil || locked
	}
	return service.presentTaskSummaryWithContext(record, service.actionProjectionContext(record, nodeLocked))
}

// 返回的回调必须在写作用域外、提交成功后调用一次，用于发布通知并唤醒调度
func (service *Service) SubmitTask(ctx context.Context, submission TaskSubmission) (TaskSummary, func(), error) {
	if service == nil {
		return TaskSummary{}, nil, fmt.Errorf("generation: task engine is unavailable")
	}
	if service.isReadOnlyProtected() {
		return TaskSummary{}, nil, ErrProviderStoreProtected
	}
	if service.store == nil || service.tasks == nil {
		return TaskSummary{}, nil, fmt.Errorf("generation: task engine is unavailable")
	}
	if submission.ProjectID == "" || submission.NodeID == "" || !validNodeKind(submission.NodeKind) ||
		submission.ProviderID == "" || submission.ModelID == "" || submission.InputMode == "" {
		return TaskSummary{}, nil, fmt.Errorf("%w: incomplete task submission", ErrTaskStateConflict)
	}
	requestedCount, err := normalizeSubmissionCandidateCount(submission.NodeKind, submission.CandidateCount)
	if err != nil {
		return TaskSummary{}, nil, err
	}
	engine := service.tasks
	engine.mu.Lock()
	if !engine.started || engine.closed {
		engine.mu.Unlock()
		return TaskSummary{}, nil, ErrTaskEngineNotStarted
	}
	if engine.paused {
		engine.mu.Unlock()
		return TaskSummary{}, nil, ErrTaskEnginePaused
	}
	engine.mu.Unlock()

	var summary TaskSummary
	var commit func()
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
		executionMode := selectExecutionMode(submission.NodeKind, requestedCount, resolved)
		snapshot, descriptors, err := service.buildExecutionSnapshot(writeCtx, submission, provider, resolved, assets, requestedCount, executionMode)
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
		taskID := rand.Text()
		now := engine.nowMs()
		statements := make([]sqlite.Statement, 0, len(submission.PreStatements)+1+len(descriptors))
		statements = append(statements, submission.PreStatements...)
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				prompt,params_json,execution_snapshot_json,submit_evidence,cancel_capability,
				requested_count,execution_mode,succeeded_count,failed_count,cancelled_count,
				uncertain_count,adopted_version_id,remote_task_id,remote_meta_json,
				next_poll_at,poll_fail_count,progress,finish_reason,
				error_code,error_params,output_asset_id,created_at,updated_at,finished_at
			) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, '{}',0,0,0,'','','{}',NULL,?,?,0)`,
			Args: []any{
				taskID, submission.ProjectID, submission.NodeID, submission.NodeKind,
				string(TaskStatusPending), submission.ProviderID, submission.ModelID, submission.InputMode,
				promptJSON, string(paramsJSON), string(snapshotJSON),
				string(SubmitEvidenceNotSent), string(snapshot.CancelCapability),
				requestedCount, string(executionMode), 0, 0, 0, 0, "", "",
				now, now,
			},
		})
		for _, descriptor := range descriptors {
			statements = append(statements, sqlite.Statement{
				SQL: `INSERT INTO generation_task_inputs(
					task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
				) VALUES(?,?,?,?,?,?,NULLIF(?,''))`,
				Args: []any{
					taskID, descriptor.SlotIndex, descriptor.Role, descriptor.Kind,
					descriptor.Name, descriptor.AssetID, descriptor.BlobID,
				},
			})
		}
		candidateRecords := []CandidateRecord{}
		if submission.NodeKind != NodeKindText {
			candidateRecords = make([]CandidateRecord, requestedCount)
			for idx := range requestedCount {
				candID := rand.Text()
				statements = append(statements, sqlite.Statement{
					SQL: `INSERT INTO generation_task_candidates(
						id,task_id,candidate_index,status,submit_evidence,remote_task_id,
						remote_meta_json,next_poll_at,poll_fail_count,progress,error_code,
						error_params,output_asset_id,created_at,updated_at,finished_at
					) VALUES(?,?,?,'pending','not_sent','','{}',0,0,0,'','{}',NULL,?,?,0)`,
					Args: []any{candID, taskID, idx, now, now},
				})
				candidateRecords[idx] = CandidateRecord{
					CandidateSummary: CandidateSummary{
						ID:             candID,
						CandidateIndex: idx,
						Status:         TaskStatusPending,
						SubmitEvidence: SubmitEvidenceNotSent,
						ErrorParams:    map[string]string{},
						CreatedAt:      now,
						UpdatedAt:      now,
					},
					TaskID: taskID,
				}
			}
		}
		if _, err := service.store.Transaction(writeCtx, statements); err != nil {
			return err
		}
		record := TaskRecord{
			TaskSummary: TaskSummary{
				ID:               taskID,
				ProjectID:        submission.ProjectID,
				NodeID:           submission.NodeID,
				NodeKind:         submission.NodeKind,
				ProviderID:       submission.ProviderID,
				ModelID:          submission.ModelID,
				Status:           TaskStatusPending,
				SubmitEvidence:   SubmitEvidenceNotSent,
				CancelCapability: snapshot.CancelCapability,
				AllowedActions:   []TaskAllowedAction{TaskActionWithdraw},
				RequestedCount:   requestedCount,
				ExecutionMode:    executionMode,
				RemoteTaskID:     "",
				Progress:         0,
				FinishReason:     "",
				ErrorCode:        "",
				ErrorParams:      map[string]string{},
				OutputAssetID:    "",
				CreatedAt:        now,
				UpdatedAt:        now,
				FinishedAt:       0,
			},
			Candidates: candidateRecords,
		}
		summary = service.presentTaskSummary(record)
		commit = func() {
			service.publishTask(summary, "created", false)
			engine.WakeDispatch()
		}
		return nil
	})
	if err != nil {
		return TaskSummary{}, nil, err
	}
	return summary, commit, nil
}

func findResolvedTaskModel(models []resolvedProviderModel, modelID string) (resolvedProviderModel, bool) {
	for _, resolved := range models {
		if resolved.view.ModelID == modelID {
			return resolved, true
		}
	}
	return resolvedProviderModel{}, false
}

func (service *Service) buildExecutionSnapshot(
	ctx context.Context,
	submission TaskSubmission,
	provider Provider,
	resolved resolvedProviderModel,
	assets *asset.Service,
	requestedCount int,
	executionMode ExecutionMode,
) (ExecutionSnapshot, []FrozenInputDescriptor, error) {
	slots := map[int]bool{}
	assetIDs := make([]string, 0, len(submission.Inputs))
	for _, input := range submission.Inputs {
		if input.AssetID == "" {
			continue
		}
		if input.SlotIndex < 0 || slots[input.SlotIndex] {
			return ExecutionSnapshot{}, nil, fmt.Errorf("generation: invalid or duplicate frozen input slot %d", input.SlotIndex)
		}
		slots[input.SlotIndex] = true
		if strings.TrimSpace(input.Role) == "" || !validNodeKind(input.Kind) {
			return ExecutionSnapshot{}, nil, fmt.Errorf("generation: invalid frozen input")
		}
		assetIDs = append(assetIDs, input.AssetID)
	}
	var assetRecords map[string]asset.AssetRecord
	var blobs map[string]asset.Blob
	if len(assetIDs) > 0 {
		if assets == nil {
			return ExecutionSnapshot{}, nil, platform.NewAppError("asset_service_unavailable", nil)
		}
		assetRecords = make(map[string]asset.AssetRecord, len(assetIDs))
		lookupIDs := make([]string, 0, len(assetIDs))
		for _, assetID := range assetIDs {
			if pending, ok := submission.PendingAssets[assetID]; ok {
				assetRecords[assetID] = pending
				continue
			}
			lookupIDs = append(lookupIDs, assetID)
		}
		if len(lookupIDs) > 0 {
			loaded, err := assets.GetAssetRecords(ctx, lookupIDs)
			if err != nil {
				return ExecutionSnapshot{}, nil, err
			}
			maps.Copy(assetRecords, loaded)
		}
		blobIDs := make([]string, 0, len(assetIDs))
		for _, input := range submission.Inputs {
			if input.AssetID == "" {
				continue
			}
			record, ok := assetRecords[input.AssetID]
			if !ok {
				return ExecutionSnapshot{}, nil, fmt.Errorf("generation: frozen input asset not found: %s", input.AssetID)
			}
			if record.ProjectID != submission.ProjectID || record.Kind != input.Kind {
				return ExecutionSnapshot{}, nil, fmt.Errorf("generation: frozen input does not match project or kind")
			}
			if record.Kind == NodeKindText {
				if record.BlobID != "" || input.BlobID != "" {
					return ExecutionSnapshot{}, nil, fmt.Errorf("generation: text input cannot reference a blob")
				}
				continue
			}
			if record.BlobID == "" || input.BlobID != record.BlobID {
				return ExecutionSnapshot{}, nil, fmt.Errorf("generation: media input blob does not match asset")
			}
			blobIDs = append(blobIDs, input.BlobID)
		}
		if len(blobIDs) > 0 {
			var err error
			blobs, err = assets.GetBlobs(ctx, blobIDs)
			if err != nil {
				return ExecutionSnapshot{}, nil, err
			}
		}
	}
	descriptors := make([]FrozenInputDescriptor, 0, len(submission.Inputs))
	for _, input := range submission.Inputs {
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
		RequestedCount:   requestedCount,
		ExecutionMode:    executionMode,
		UploadPurposes:   uploadPurposes,
		AllowedAuthHosts: allowedAuthHosts,
		LLMCapabilities:  llmCapabilities,
	}
	return snapshot, descriptors, nil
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

func (service *Service) ListProjectTasks(ctx context.Context, projectID string) ([]TaskSummary, error) {
	if service == nil || service.store == nil {
		return []TaskSummary{}, nil
	}
	records, err := service.queryTaskRecords(ctx, "t.project_id=?", "t.created_at DESC,t.id DESC,c.candidate_index ASC", projectID)
	if err != nil {
		return nil, err
	}
	lockedNodes := map[string]bool{}
	for _, record := range records {
		if isNonTerminalTaskStatus(string(record.Status)) {
			lockedNodes[record.NodeID] = true
		}
	}
	protectedMode := service.isReadOnlyProtected()
	tasks := make([]TaskSummary, 0, len(records))
	for _, record := range records {
		pctx := ActionProjectionContext{
			ProtectedMode:   protectedMode,
			TextStopEnabled: textStopActionEnabled,
			ProviderExists:  service.providerExists(record.ProviderID),
			NodeLocked:      lockedNodes[record.NodeID],
		}
		tasks = append(tasks, service.presentTaskSummaryWithContext(record, pctx))
	}
	return tasks, nil
}

func (service *Service) loadTaskRecord(ctx context.Context, taskID string) (TaskRecord, error) {
	records, err := service.queryTaskRecords(ctx, "t.id=?", "c.candidate_index ASC", taskID)
	if err != nil {
		return TaskRecord{}, err
	}
	if len(records) == 0 {
		return TaskRecord{}, fmt.Errorf("%w: %s", ErrTaskNotFound, taskID)
	}
	return records[0], nil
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
	if len(row) != 32 {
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
	status, err := text(4)
	if err != nil {
		return TaskRecord{}, err
	}
	providerID, err := text(5)
	if err != nil {
		return TaskRecord{}, err
	}
	modelID, err := text(6)
	if err != nil {
		return TaskRecord{}, err
	}
	inputMode, err := text(7)
	if err != nil {
		return TaskRecord{}, err
	}
	rawPrompt, err := text(8)
	if err != nil {
		return TaskRecord{}, err
	}
	prompt, err := asset.DecodeArchivedPromptTokens(rawPrompt)
	if err != nil {
		return TaskRecord{}, fmt.Errorf("generation: stored task prompt is invalid: %w", err)
	}
	paramsJSON, err := text(9)
	if err != nil {
		return TaskRecord{}, err
	}
	rawSnapshot, err := text(10)
	if err != nil {
		return TaskRecord{}, err
	}
	snapshot, err := decodeTaskSnapshot(rawSnapshot)
	if err != nil {
		return TaskRecord{}, err
	}
	rawEvidence, err := text(11)
	if err != nil {
		return TaskRecord{}, err
	}
	evidence := SubmitEvidence(rawEvidence)
	if !validSubmitEvidence(evidence) {
		return TaskRecord{}, fmt.Errorf("generation: stored task submit evidence %q is invalid", rawEvidence)
	}
	rawCancelCapability, err := text(12)
	if err != nil {
		return TaskRecord{}, err
	}
	cancelCapability := CancelCapability(rawCancelCapability)
	requestedCount, err := integer(13)
	if err != nil {
		return TaskRecord{}, err
	}
	executionMode, err := text(14)
	if err != nil {
		return TaskRecord{}, err
	}
	succeededCount, err := integer(15)
	if err != nil {
		return TaskRecord{}, err
	}
	failedCount, err := integer(16)
	if err != nil {
		return TaskRecord{}, err
	}
	cancelledCount, err := integer(17)
	if err != nil {
		return TaskRecord{}, err
	}
	uncertainCount, err := integer(18)
	if err != nil {
		return TaskRecord{}, err
	}
	adoptedVersionID, err := text(19)
	if err != nil {
		return TaskRecord{}, err
	}
	remoteTaskID, err := text(20)
	if err != nil {
		return TaskRecord{}, err
	}
	rawRemoteMeta, err := text(21)
	if err != nil {
		return TaskRecord{}, err
	}
	remoteMeta, err := decodeRemoteMeta(rawRemoteMeta)
	if err != nil {
		return TaskRecord{}, err
	}
	nextPollAt, err := integer(22)
	if err != nil {
		return TaskRecord{}, err
	}
	pollFailCount, err := integer(23)
	if err != nil {
		return TaskRecord{}, err
	}
	progress, err := real(24)
	if err != nil {
		return TaskRecord{}, err
	}
	finishReason, err := text(25)
	if err != nil {
		return TaskRecord{}, err
	}
	errorCode, err := text(26)
	if err != nil {
		return TaskRecord{}, err
	}
	rawErrorParams, err := text(27)
	if err != nil {
		return TaskRecord{}, err
	}
	errorParams, err := decodeTaskErrorParams(rawErrorParams)
	if err != nil {
		return TaskRecord{}, err
	}
	outputAssetID, err := text(28)
	if err != nil {
		return TaskRecord{}, err
	}
	createdAt, err := integer(29)
	if err != nil {
		return TaskRecord{}, err
	}
	updatedAt, err := integer(30)
	if err != nil {
		return TaskRecord{}, err
	}
	finishedAt, err := integer(31)
	if err != nil {
		return TaskRecord{}, err
	}
	if errorParams == nil {
		errorParams = map[string]string{}
	}
	return TaskRecord{
		TaskSummary: TaskSummary{
			ID:               id,
			ProjectID:        projectID,
			NodeID:           nodeID,
			NodeKind:         nodeKind,
			ProviderID:       providerID,
			ModelID:          modelID,
			Status:           TaskStatus(status),
			SubmitEvidence:   evidence,
			CancelCapability: cancelCapability,
			AllowedActions:   []TaskAllowedAction{},
			RequestedCount:   int(requestedCount),
			ExecutionMode:    ExecutionMode(executionMode),
			SucceededCount:   int(succeededCount),
			FailedCount:      int(failedCount),
			CancelledCount:   int(cancelledCount),
			UncertainCount:   int(uncertainCount),
			AdoptedVersionID: adoptedVersionID,
			Candidates:       []CandidateSummary{},
			RemoteTaskID:     remoteTaskID,
			Progress:         progress,
			FinishReason:     finishReason,
			ErrorCode:        errorCode,
			ErrorParams:      errorParams,
			OutputAssetID:    outputAssetID,
			CreatedAt:        createdAt,
			UpdatedAt:        updatedAt,
			FinishedAt:       finishedAt,
		},
		InputMode:     inputMode,
		Prompt:        prompt,
		ParamsJSON:    paramsJSON,
		Snapshot:      snapshot,
		RemoteMeta:    remoteMeta,
		NextPollAt:    nextPollAt,
		PollFailCount: int(pollFailCount),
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

func (service *Service) publishTask(task TaskSummary, kind string, nodeChanged bool) {
	if service == nil {
		return
	}
	if isTerminalStatus(task.Status) && service.tasks != nil {
		service.tasks.deletePreUploadState(task.ID)
	}
	if service.changes == nil {
		return
	}
	batch := []platform.Change{{Resource: platform.TaskResource, ID: task.ID, Kind: kind}}
	if nodeChanged {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: task.NodeID, Kind: "updated"})
	}
	if kind == "created" || isTerminalStatus(task.Status) {
		batch = append(batch, platform.Change{
			Resource: platform.ProviderResource, ID: task.ProviderID, Kind: "tasks_changed",
		})
	}
	service.changes.PublishBatch(batch...)
}

func hasNonTerminalNodeTask(ctx context.Context, store *platform.Store, nodeID string) (bool, error) {
	return countTasks(ctx, store, `SELECT COUNT(*) FROM generation_tasks
		WHERE node_id=? AND status IN (`+nonTerminalStatusList()+`)`, nodeID)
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
		WHERE node_id IN (`+placeholders+`) AND status IN (`+nonTerminalStatusList()+`)`, args...)
	if err != nil {
		return err
	}
	if locked {
		return ErrNodeLocked
	}
	return nil
}
