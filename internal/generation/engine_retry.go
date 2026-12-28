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

// RetryTask reopens a single explicitly failed task in place, preserving task_id,
// batch_id, batch_index, original created_at, and frozen inputs/snapshot.
func (service *Service) RetryTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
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
	var (
		summary      TaskSummary
		reopenedRows []TaskSummary
		isLocal      bool
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		record, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if record.Status != TaskStatusFailed {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
		}
		isLocal = record.DriverKind == TaskDriverLocal
		if !isLocal && service.isReadOnlyProtected() {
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

		var (
			batchSiblings []TaskRecord
			snapshot      ExecutionSnapshot
		)
		if isLocal {
			if record.Snapshot.Local == nil || !service.hasLocalRunner(record.Snapshot.Local.Operation) {
				return ErrExecutionDriverUnavailable
			}
			if err := verifyFrozenInputsForRetry(writeCtx, record.ProjectID, assets, record.Snapshot.Inputs); err != nil {
				return err
			}
			snapshot = record.Snapshot
		} else {
			if record.BatchID != "" {
				batchSiblings, err = service.loadBatchTaskRecords(writeCtx, record.BatchID)
				if err != nil {
					return err
				}
			}
			snapshot, err = service.prepareCloudRetry(writeCtx, assets, record)
			if err != nil {
				return err
			}
		}
		now := engine.nowMs()
		stmts, err := buildRetryStatements(record, snapshot, now)
		if err != nil {
			return err
		}
		if record.BatchID != "" {
			stmts = append(stmts, sqlite.Statement{
				SQL:  `UPDATE generation_tasks SET hidden_at=0 WHERE batch_id != '' AND batch_id=? AND hidden_at!=0`,
				Args: []any{record.BatchID},
			})
		}
		if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
			return err
		}
		record.Status = TaskStatusPending
		record.SubmitEvidence = SubmitEvidenceNotSent
		record.RemoteTaskID = ""
		record.RemoteMeta = PersistedRemoteMeta{}
		record.HasDirectOutput = false
		record.NextPollAt = 0
		record.PollFailCount = 0
		record.Progress = 0
		record.FinishReason = ""
		record.ErrorCode = ""
		record.ErrorParams = map[string]string{}
		record.FinishedAt = 0
		record.HiddenAt = 0
		record.UpdatedAt = now
		record.CancelCapability = snapshot.CancelCapability
		record.Snapshot = snapshot
		if record.BatchID != "" {
			summary = service.presentTaskSummaryCtx(writeCtx, record)
		} else {
			summary = service.presentTaskSummaryWithContext(record, service.actionProjectionContext(record, false, false))
		}
		reopenedRows = append(reopenedRows, summary)
		for _, sibling := range batchSiblings {
			if sibling.ID != record.ID && sibling.HiddenAt != 0 {
				sibling.HiddenAt = 0
				reopenedRows = append(reopenedRows, service.presentTaskSummaryCtx(writeCtx, sibling))
			}
		}
		return nil
	})
	unlock()
	if err != nil {
		return TaskSummary{}, err
	}
	service.publishTasksReopened(reopenedRows)
	if isLocal {
		engine.wakeLocalDispatch()
	} else {
		engine.WakeDispatch()
	}
	return summary, nil
}

// RetryBatchFailed atomically reopens all explicitly failed members of a settled batch
// in place while leaving succeeded, cancelled, and abandoned siblings untouched.
func (service *Service) RetryBatchFailed(ctx context.Context, batchID string) (BatchControlResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return BatchControlResult{}, ErrTaskNotFound
	}
	if batchID == "" {
		return BatchControlResult{}, fmt.Errorf("%w: empty batch id", ErrTaskStateConflict)
	}
	engine := service.tasks
	engine.mu.Lock()
	if !engine.started || engine.closed {
		engine.mu.Unlock()
		return BatchControlResult{}, ErrTaskEngineNotStarted
	}
	if engine.paused {
		engine.mu.Unlock()
		return BatchControlResult{}, ErrTaskEnginePaused
	}
	engine.mu.Unlock()

	var (
		result       BatchControlResult
		reopenedRows []TaskSummary
	)
	err := service.store.WithWrite(ctx, func(writeCtx context.Context) error {
		records, err := service.loadBatchTaskRecords(writeCtx, batchID)
		if err != nil {
			return err
		}
		if len(records) == 0 {
			return fmt.Errorf("%w: batch %s not found", ErrTaskNotFound, batchID)
		}
		var failedTargets []TaskRecord
		for _, rec := range records {
			if !isTerminalStatus(rec.Status) {
				return fmt.Errorf("%w: batch %s still has non-terminal task %s", ErrTaskStateConflict, batchID, rec.ID)
			}
			if rec.Status == TaskStatusFailed {
				failedTargets = append(failedTargets, rec)
			}
		}
		if len(failedTargets) == 0 {
			return fmt.Errorf("%w: batch %s has no failed tasks", ErrTaskStateConflict, batchID)
		}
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

		// All siblings in a batch share node, provider, model binding, and frozen inputs.
		first := failedTargets[0]
		if first.DriverKind == TaskDriverLocal {
			return ErrExecutionDriverUnavailable
		}
		snapshot, err := service.prepareCloudRetry(writeCtx, assets, first)
		if err != nil {
			return err
		}
		now := engine.nowMs()
		stmts := make([]sqlite.Statement, 0, len(failedTargets)*(len(snapshot.Inputs)+2)+1)
		reopenedSet := make(map[string]bool, len(failedTargets))
		for _, target := range failedTargets {
			reopenedSet[target.ID] = true
			targetStmts, err := buildRetryStatements(target, snapshot, now)
			if err != nil {
				return err
			}
			stmts = append(stmts, targetStmts...)
		}
		stmts = append(stmts, sqlite.Statement{
			SQL:  `UPDATE generation_tasks SET hidden_at=0 WHERE batch_id != '' AND batch_id=? AND hidden_at!=0`,
			Args: []any{batchID},
		})
		if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
			return err
		}
		updatedRecords := make([]TaskRecord, len(records))
		for i, rec := range records {
			changed := false
			if reopenedSet[rec.ID] {
				rec.Status = TaskStatusPending
				rec.SubmitEvidence = SubmitEvidenceNotSent
				rec.RemoteTaskID = ""
				rec.RemoteMeta = PersistedRemoteMeta{}
				rec.HasDirectOutput = false
				rec.NextPollAt = 0
				rec.PollFailCount = 0
				rec.Progress = 0
				rec.FinishReason = ""
				rec.ErrorCode = ""
				rec.ErrorParams = map[string]string{}
				rec.FinishedAt = 0
				rec.HiddenAt = 0
				rec.UpdatedAt = now
				rec.CancelCapability = snapshot.CancelCapability
				rec.Snapshot = snapshot
				changed = true
			} else if rec.HiddenAt != 0 {
				rec.HiddenAt = 0
				changed = true
			}
			updatedRecords[i] = rec
			if changed {
				reopenedRows = append(reopenedRows, service.presentTaskSummaryWithContext(
					rec, service.actionProjectionContext(rec, true, false),
				))
			}
		}
		result = BatchControlResult{
			BatchID: batchID,
			Tasks:   service.presentTaskSliceCtx(writeCtx, updatedRecords),
		}
		return nil
	})
	if err != nil {
		return BatchControlResult{}, err
	}
	service.publishTasksReopened(reopenedRows)
	engine.WakeDispatch()
	return result, nil
}

func (service *Service) prepareCloudRetry(ctx context.Context, assets *asset.Service, record TaskRecord) (ExecutionSnapshot, error) {
	verifier := service.retryNodeVerifierSnapshot()
	if verifier == nil {
		return ExecutionSnapshot{}, ErrRetryNodeVerifierUnavailable
	}
	if err := verifier.VerifyRetryTargetNode(ctx, record.ProjectID, record.NodeID, record.NodeKind); err != nil {
		return ExecutionSnapshot{}, err
	}
	locked, err := hasNonTerminalNodeTask(ctx, service.store, record.NodeID)
	if err != nil {
		return ExecutionSnapshot{}, err
	}
	if locked {
		return ExecutionSnapshot{}, fmt.Errorf("%w: %s", ErrNodeLocked, record.NodeID)
	}
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		return ExecutionSnapshot{}, platform.WrapAppError("provider_unavailable_reselect", nil, ErrProviderNotFound)
	}
	resolved, ok := findResolvedTaskModel(service.resolvedModels(provider), record.ModelID)
	if !ok {
		return ExecutionSnapshot{}, platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
	}
	if !resolved.view.Enabled {
		return ExecutionSnapshot{}, ErrModelDisabled
	}
	if resolved.view.BindingStatus != BindingStatusResolved {
		return ExecutionSnapshot{}, platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
	}
	if resolved.view.NodeKind != record.NodeKind {
		return ExecutionSnapshot{}, ErrModelNodeKind
	}
	liveBinding := resolved.view.Binding
	if record.NodeKind == NodeKindText {
		if _, ok := service.registry.LLMProtocol(liveBinding); !ok {
			return ExecutionSnapshot{}, platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
		}
	} else {
		if resolved.media == nil || resolved.media.Protocol == nil {
			return ExecutionSnapshot{}, platform.WrapAppError("model_unavailable_reselect", nil, ErrModelNotFound)
		}
		if liveBinding == "" {
			liveBinding = resolved.media.Binding.Raw
		}
	}
	if record.Snapshot.Binding == "" || liveBinding != record.Snapshot.Binding {
		return ExecutionSnapshot{}, platform.NewAppError("retry_model_binding_changed", nil)
	}
	if err := verifyFrozenInputsForRetry(ctx, record.ProjectID, assets, record.Snapshot.Inputs); err != nil {
		return ExecutionSnapshot{}, err
	}
	return refreshSnapshotForRetry(service, record.Snapshot, provider, resolved, record.NodeKind), nil
}

func buildRetryStatements(record TaskRecord, snapshot ExecutionSnapshot, now int64) ([]sqlite.Statement, error) {
	snapshotJSON, err := json.Marshal(snapshot)
	if err != nil {
		return nil, err
	}
	stmts := make([]sqlite.Statement, 0, len(snapshot.Inputs)+1)
	// Preserve original created_at, batch_id, and batch_index so node latest-unit ordering never shifts.
	stmts = append(stmts, sqlite.Statement{
		SQL: `UPDATE generation_tasks SET
			status='pending', submit_evidence='not_sent', cancel_capability=?,
			execution_snapshot_json=?, remote_task_id='', remote_meta_json='{}',
			next_poll_at=0, poll_fail_count=0, progress=0, finish_reason='',
			error_code='', error_params='{}', finished_at=0, hidden_at=0, updated_at=?
			WHERE id=? AND status='failed'`,
		Args: []any{string(snapshot.CancelCapability), string(snapshotJSON), now, record.ID},
	})
	for _, descriptor := range snapshot.Inputs {
		if descriptor.AssetID == "" {
			continue
		}
		stmts = append(stmts, insertTaskInputStatement(record.ID, descriptor))
	}
	return stmts, nil
}

func (service *Service) publishTasksReopened(tasks []TaskSummary) {
	if service == nil || service.changes == nil || len(tasks) == 0 {
		return
	}
	changes := make([]platform.Change, 0, len(tasks)+1)
	for _, t := range tasks {
		changes = append(changes, platform.Change{Resource: platform.TaskResource, ID: t.ID, Kind: "updated"})
	}
	if tasks[0].ProviderID != "" {
		changes = append(changes, platform.Change{
			Resource: platform.ProviderResource, ID: tasks[0].ProviderID, Kind: "tasks_changed",
		})
	}
	service.changes.PublishBatch(changes...)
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
	// 仅刷新连接与能力字段，严守原冻结提示词、参数、输入模式、模型绑定与输入清单
	next := frozen
	next.ProviderKind = providerKind
	next.PresetID = provider.PresetID
	next.SiteID = provider.SiteID
	next.EffectiveBaseURL = effectiveBaseURL(service.registry, provider)
	next.CancelCapability = cancelCapability
	next.AllowedAuthHosts = allowedAuthHosts
	return next
}
