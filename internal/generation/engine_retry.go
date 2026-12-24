package generation

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) RetryFailedCandidates(ctx context.Context, taskID string) (TaskSummary, error) {
	return service.retryCandidates(ctx, taskID, nil)
}

func (service *Service) RetryCandidate(ctx context.Context, taskID string, candidateIndex int) (TaskSummary, error) {
	return service.retryCandidates(ctx, taskID, &candidateIndex)
}

func selectRetryExecutionMode(retriedCandidateCount int, resolved resolvedProviderModel) ExecutionMode {
	if retriedCandidateCount >= 2 && resolved.media != nil && resolved.media.Protocol != nil &&
		resolved.media.Protocol.Spec().MaxNativeBatch >= retriedCandidateCount {
		return ExecutionModeNativeBatch
	}
	return ExecutionModeFanout
}

func (service *Service) retryCandidates(ctx context.Context, taskID string, targetCandidateIndex *int) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	if service.isReadOnlyProtected() {
		return TaskSummary{}, ErrProviderStoreProtected
	}
	engine := service.tasks
	engine.mu.Lock()
	if !engine.started || engine.closed {
		engine.mu.Unlock()
		return TaskSummary{}, ErrTaskEngineNotStarted
	}
	if engine.paused {
		engine.mu.Unlock()
		return TaskSummary{}, ErrTaskEnginePaused
	}
	engine.mu.Unlock()

	unlock := engine.lockTask(taskID)
	var summary TaskSummary
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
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

		record, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if record.NodeKind == NodeKindText || record.RequestedCount <= 1 || len(record.Candidates) == 0 {
			return fmt.Errorf("%w: %s is not a retryable multi-candidate media task", ErrTaskStateConflict, taskID)
		}
		if record.Status != TaskStatusPartialSucceeded && record.Status != TaskStatusFailed {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		for _, c := range record.Candidates {
			if !isTerminalStatus(c.Status) {
				return fmt.Errorf("%w: %s still has non-terminal candidate %d", ErrTaskStateConflict, taskID, c.CandidateIndex)
			}
		}
		targetPositions, err := selectRetryTargetPositions(record, targetCandidateIndex)
		if err != nil {
			return err
		}

		verifier := service.retryNodeVerifierSnapshot()
		if verifier == nil {
			return ErrRetryNodeVerifierUnavailable
		}
		if err := verifier.VerifyRetryTargetNode(writeCtx, record.ProjectID, record.NodeID, record.NodeKind); err != nil {
			return err
		}
		locked, err := hasNonTerminalNodeTask(writeCtx, service.store, record.NodeID)
		if err != nil {
			return err
		}
		if locked {
			return fmt.Errorf("%w: %s", ErrNodeLocked, record.NodeID)
		}

		provider, ok := service.providerCopy(record.ProviderID)
		if !ok {
			return platform.WrapAppError("provider_unavailable_reselect", nil, ErrProviderNotFound)
		}
		resolved, ok := findResolvedTaskModel(service.resolvedModels(provider), record.ModelID)
		if !ok {
			return platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
		}
		if !resolved.view.Enabled {
			return ErrModelDisabled
		}
		if resolved.view.BindingStatus != BindingStatusResolved || resolved.media == nil || resolved.media.Protocol == nil {
			return platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
		}
		if resolved.view.NodeKind != record.NodeKind {
			return ErrModelNodeKind
		}
		liveBinding := resolved.view.Binding
		if liveBinding == "" {
			liveBinding = resolved.media.Binding.Raw
		}
		if record.Snapshot.Binding == "" || liveBinding != record.Snapshot.Binding {
			return platform.NewAppError("retry_model_binding_changed", nil)
		}

		if err := verifyFrozenInputsForRetry(writeCtx, record.ProjectID, assets, record.Snapshot.Inputs); err != nil {
			return err
		}

		nextExecutionMode := selectRetryExecutionMode(len(targetPositions), resolved)
		snapshot := refreshSnapshotForRetry(service, record.Snapshot, provider, resolved, record.NodeKind, nextExecutionMode)
		snapshotJSON, err := json.Marshal(snapshot)
		if err != nil {
			return err
		}

		now := engine.nowMs()
		candidates := cloneCandidateRecords(record.Candidates)
		for _, pos := range targetPositions {
			c := &candidates[pos]
			c.Status = TaskStatusPending
			c.SubmitEvidence = SubmitEvidenceNotSent
			c.RemoteTaskID = ""
			c.RemoteMeta = PersistedRemoteMeta{}
			c.NextPollAt = 0
			c.PollFailCount = 0
			c.Progress = 0
			c.ErrorCode = ""
			c.ErrorParams = map[string]string{}
			c.FinishedAt = 0
			c.UpdatedAt = now
		}

		// 重开前显式清零 FinishedAt，避免 aggregateTaskFromCandidates 沿用旧终态时间戳
		record.FinishedAt = 0
		record.ExecutionMode = nextExecutionMode
		record.CancelCapability = snapshot.CancelCapability
		record.Snapshot = snapshot

		statements := make([]sqlite.Statement, 0, len(snapshot.Inputs)+len(targetPositions)+3)
		statements = append(statements, sqlite.Statement{
			SQL:  `UPDATE generation_tasks SET execution_mode=?, cancel_capability=?, execution_snapshot_json=? WHERE id=?`,
			Args: []any{string(nextExecutionMode), string(snapshot.CancelCapability), string(snapshotJSON), record.ID},
		})
		for _, descriptor := range snapshot.Inputs {
			if descriptor.AssetID == "" {
				continue
			}
			statements = append(statements, sqlite.Statement{
				SQL: `INSERT INTO generation_task_inputs(
					task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
				) VALUES(?,?,?,?,?,?,NULLIF(?,''))`,
				Args: []any{
					record.ID, descriptor.SlotIndex, descriptor.Role, descriptor.Kind,
					descriptor.Name, descriptor.AssetID, descriptor.BlobID,
				},
			})
		}
		candStmts, agg, err := buildCandidateCommitStatements(record, candidates, targetPositions, now)
		if err != nil {
			return err
		}
		statements = append(statements, candStmts...)
		if _, err := service.store.Transaction(writeCtx, statements); err != nil {
			return err
		}
		applyAggregateToRecord(&record, agg, candidates)
		summary = service.presentTaskSummary(record)
		return nil
	})
	unlock()
	if err != nil {
		return TaskSummary{}, err
	}
	if service.changes != nil {
		service.changes.PublishBatch(
			platform.Change{Resource: platform.TaskResource, ID: summary.ID, Kind: "updated"},
			platform.Change{Resource: platform.ProviderResource, ID: summary.ProviderID, Kind: "tasks_changed"},
		)
	}
	engine.WakeDispatch()
	return summary, nil
}

func selectRetryTargetPositions(record TaskRecord, targetCandidateIndex *int) ([]int, error) {
	if targetCandidateIndex != nil {
		pos := candidateIndexIn(record.Candidates, *targetCandidateIndex)
		if pos < 0 {
			return nil, fmt.Errorf("%w: %s candidate %d not found", ErrTaskStateConflict, record.ID, *targetCandidateIndex)
		}
		if record.Candidates[pos].Status != TaskStatusFailed {
			return nil, fmt.Errorf("%w: %s candidate %d is %s", ErrTaskStateConflict, record.ID, *targetCandidateIndex, record.Candidates[pos].Status)
		}
		return []int{pos}, nil
	}
	positions := make([]int, 0, len(record.Candidates))
	for i := range record.Candidates {
		if record.Candidates[i].Status == TaskStatusFailed {
			positions = append(positions, i)
		}
	}
	if len(positions) == 0 {
		return nil, fmt.Errorf("%w: %s has no failed candidates", ErrTaskStateConflict, record.ID)
	}
	return positions, nil
}

func verifyFrozenInputsForRetry(
	ctx context.Context,
	projectID string,
	assets *asset.Service,
	inputs []FrozenInputDescriptor,
) error {
	assetIDs := make([]string, 0, len(inputs))
	for _, input := range inputs {
		if input.AssetID != "" {
			assetIDs = append(assetIDs, input.AssetID)
		}
	}
	if len(assetIDs) == 0 {
		return nil
	}
	if assets == nil {
		return platform.NewAppError("asset_service_unavailable", nil)
	}
	records, err := assets.GetAssetRecords(ctx, assetIDs)
	if err != nil {
		return err
	}
	blobIDs := make([]string, 0, len(assetIDs))
	seenBlobs := make(map[string]struct{}, len(assetIDs))
	for _, input := range inputs {
		if input.AssetID == "" {
			continue
		}
		record, ok := records[input.AssetID]
		if !ok || record.ProjectID != projectID || record.Kind != input.Kind {
			return platform.NewAppError("asset_not_found", nil)
		}
		if input.Kind == NodeKindText {
			if record.BlobID != "" || input.BlobID != "" {
				return platform.NewAppError("asset_not_found", nil)
			}
			continue
		}
		if input.BlobID == "" || record.BlobID == "" || record.BlobID != input.BlobID {
			return platform.NewAppError("blob_not_found", nil)
		}
		if _, exists := seenBlobs[input.BlobID]; !exists {
			seenBlobs[input.BlobID] = struct{}{}
			blobIDs = append(blobIDs, input.BlobID)
		}
	}
	if len(blobIDs) == 0 {
		return nil
	}
	blobs, err := assets.GetBlobs(ctx, blobIDs)
	if err != nil {
		return err
	}
	for _, blobID := range blobIDs {
		if _, ok := blobs[blobID]; !ok {
			return platform.NewAppError("blob_not_found", nil)
		}
		rc, err := assets.OpenBlob(ctx, blobID)
		if err != nil {
			return platform.NewAppError("blob_not_found", nil)
		}
		_ = rc.Close()
	}
	return nil
}

func refreshSnapshotForRetry(
	service *Service,
	frozen ExecutionSnapshot,
	provider Provider,
	resolved resolvedProviderModel,
	nodeKind string,
	executionMode ExecutionMode,
) ExecutionSnapshot {
	resolvedNode := service.resolvedNodeModel(provider, resolved, nodeKind)
	cancelCapability := resolvedNode.CancelCapability
	switch cancelCapability {
	case CancelCapabilityQueuedOnly, CancelCapabilityActive:
	default:
		cancelCapability = CancelCapabilityNone
	}
	providerKind := "preset"
	if provider.PresetID == "" {
		providerKind = "custom"
	}
	allowedAuthHosts := []string{}
	if resolved.media != nil && resolved.media.Protocol != nil {
		allowedAuthHosts = slices.Clone(resolved.media.Protocol.Spec().AllowedAuthHosts)
	}
	// 仅刷新连接/能力字段与执行模式，严守原冻结提示词、参数、输入模式、模型绑定与输入清单
	next := frozen
	next.ProviderKind = providerKind
	next.PresetID = provider.PresetID
	next.SiteID = provider.SiteID
	next.EffectiveBaseURL = effectiveBaseURL(service.registry, provider)
	next.CancelCapability = cancelCapability
	next.AllowedAuthHosts = allowedAuthHosts
	next.ExecutionMode = executionMode
	return next
}
