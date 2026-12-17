package generation

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strconv"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

func (engine *taskEngine) executeJob(job *taskJob) {
	if job.refresh {
		engine.runRefreshJob(job)
		return
	}
	if job.cancelOnly {
		engine.runCancelOnlyJob(job)
		return
	}
	if job.recover {
		engine.runRecoveryJob(job)
		return
	}
	service := engine.service
	task, err := service.loadTaskRecord(job.ctx, job.id)
	if err != nil {
		return
	}
	if task.Status != TaskStatusLocalQueued {
		return
	}
	if _, _, err := service.driverConnection(task); err != nil {
		service.settleTaskFailure(job, task, TaskStatusFailed, task.RemoteTaskID, task.Progress, err)
		engine.finishSubmittingPhase(job)
		return
	}
	if _, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusLocalQueued}, TaskStatusSubmitting, "", "", nil, "", 0); err != nil {
		engine.finishSubmittingPhase(job)
		return
	}
	task.Status = TaskStatusSubmitting
	request, err := service.executionRequest(job.ctx, task)
	if err != nil {
		if job.ctx.Err() != nil {
			engine.finishSubmittingPhase(job)
			return
		}
		service.settleTaskFailure(job, task, TaskStatusFailed, task.RemoteTaskID, task.Progress, err)
		engine.finishSubmittingPhase(job)
		return
	}
	driver, connection, err := service.driverConnection(task)
	if err != nil {
		service.settleTaskFailure(job, task, TaskStatusFailed, task.RemoteTaskID, task.Progress, err)
		engine.finishSubmittingPhase(job)
		return
	}
	callCtx, cancel := context.WithTimeout(job.ctx, engine.options.RequestTimeout)
	defer cancel()
	result, err := driver.Submit(callCtx, connection, request)
	if job.ctx.Err() != nil {
		closeMediaOutput(result.Output)
		cancel()
		return
	}
	if err != nil {
		closeMediaOutput(result.Output)
		status := TaskStatusUncertain
		var taskErr *TaskError
		if errors.As(err, &taskErr) && taskErr != nil && !taskErr.Retryable {
			status = TaskStatusFailed
		}
		cancel()
		service.settleTaskFailure(job, task, status, result.RemoteTaskID, result.Progress, err)
		engine.finishSubmittingPhase(job)
		return
	}
	switch result.Mode {
	case SubmitModeSyncMedia:
		if result.Output == nil {
			cancel()
			service.settleTaskFailure(job, task, TaskStatusFailed, result.RemoteTaskID, result.Progress,
				&TaskError{Code: "empty_media_output", Retryable: false})
			engine.finishSubmittingPhase(job)
			return
		}
		if _, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusSubmitting}, TaskStatusDownloadingArchiving, result.RemoteTaskID, "", nil, "", 0); err != nil {
			closeMediaOutput(result.Output)
			cancel()
			engine.finishSubmittingPhase(job)
			return
		}
		engine.finishSubmittingPhase(job)
		downloadTask := task
		downloadTask.RemoteTaskID = result.RemoteTaskID
		err := service.archiveMedia(job, downloadTask, result.Output, result.RemoteTaskID, callCtx)
		cancel()
		if err != nil && !errors.Is(err, errTaskStale) && job.ctx.Err() == nil {
			service.settleArchiveFailure(job, downloadTask, result.RemoteTaskID, err)
		}
	case SubmitModeAsyncMedia:
		directOutput := result.Status == RemoteStatusCompleted && result.Output != nil
		if !directOutput {
			cancel()
		}
		service.handleAsyncSubmit(job, task, result, callCtx)
		if directOutput {
			cancel()
		}
	case SubmitModeText:
		closeMediaOutput(result.Output)
		cancel()
		service.runText(job, task, request)
	default:
		closeMediaOutput(result.Output)
		cancel()
		service.settleTaskFailure(job, task, TaskStatusFailed, result.RemoteTaskID, result.Progress,
			&TaskError{Code: "unknown_submit_mode", Retryable: false})
		engine.finishSubmittingPhase(job)
	}
}

func (service *Service) driverConnection(task taskRecord) (Driver, Connection, error) {
	provider, ok := service.providerCopy(task.ProviderID)
	if !ok {
		return nil, Connection{}, fmt.Errorf("%w: %s", ErrProviderNotFound, task.ProviderID)
	}
	driver, ok := service.tasks.driverFor(provider, task.NodeKind, task.ModelID)
	if !ok {
		return nil, Connection{}, fmt.Errorf("%w: %s/%s", ErrDriverUnavailable, task.ProviderID, task.ModelID)
	}
	return driver, service.connectionFor(provider, task), nil
}

func (service *Service) connectionFor(provider Provider, task taskRecord) Connection {
	client := service.driverHTTPClient
	protocol := ""
	if task.NodeKind == NodeKindText {
		client = service.textHTTPClient
		protocol = service.effectiveLLMProtocol(provider, task.ModelID)
	}
	return Connection{
		ProviderID: provider.ID,
		PresetID:   provider.PresetID,
		SiteID:     provider.SiteID,
		Protocol:   protocol,
		BaseURL:    effectiveBaseURL(service.registry, provider),
		APIKey:     provider.APIKey,
		ModelID:    task.ModelID,
		Client:     client,
	}
}

func (service *Service) executionRequest(ctx context.Context, task taskRecord) (ExecutionRequest, error) {
	engine := service.tasks
	engine.mu.Lock()
	assets := service.assets
	engine.mu.Unlock()
	if assets == nil {
		return ExecutionRequest{}, platform.NewAppError("asset_service_unavailable", nil)
	}
	inputs, err := service.loadFrozenInputs(ctx, task.ID)
	if err != nil {
		return ExecutionRequest{}, err
	}
	params := map[string]string{}
	if err := json.Unmarshal([]byte(task.ParamsJSON), &params); err != nil {
		return ExecutionRequest{}, fmt.Errorf("generation: invalid stored task parameters: %w", err)
	}
	request := ExecutionRequest{
		TaskID: task.ID, ProjectID: task.ProjectID, NodeID: task.NodeID,
		NodeKind: task.NodeKind, ProviderID: task.ProviderID, ModelID: task.ModelID,
		InputMode: task.InputMode, Prompt: task.Prompt, Params: params,
		Inputs: make([]ExecutionInput, 0, len(inputs)),
	}
	textAssetIDs := make([]string, 0, len(inputs))
	for _, input := range inputs {
		if input.Kind == NodeKindText {
			textAssetIDs = append(textAssetIDs, input.AssetID)
		}
	}
	var textAssets map[string]asset.AssetRecord
	if len(textAssetIDs) > 0 {
		textAssets, err = assets.GetAssetRecords(ctx, textAssetIDs)
		if err != nil {
			return ExecutionRequest{}, err
		}
	}
	for _, input := range inputs {
		executionInput := ExecutionInput{
			SlotIndex: input.SlotIndex, Role: input.Role, Kind: input.Kind,
			Name: input.Name, AssetID: input.AssetID, BlobID: input.BlobID,
		}
		if input.Kind == NodeKindText {
			record, ok := textAssets[input.AssetID]
			if !ok {
				return ExecutionRequest{}, fmt.Errorf("generation: text input not found")
			}
			if record.Kind != NodeKindText {
				return ExecutionRequest{}, fmt.Errorf("generation: text input has unexpected kind %q", record.Kind)
			}
			executionInput.Text = record.TextBody
		} else if input.BlobID != "" {
			blobID := input.BlobID
			executionInput.Open = func(ctx context.Context) (io.ReadCloser, error) {
				return assets.OpenBlob(ctx, blobID)
			}
		}
		request.Inputs = append(request.Inputs, executionInput)
	}
	return request, nil
}

func (service *Service) loadFrozenInputs(ctx context.Context, taskID string) ([]FrozenInput, error) {
	rows, err := service.store.Query(ctx, `SELECT
		slot_index,role,kind,name,input_asset_id,COALESCE(input_blob_id,'')
		FROM generation_task_inputs WHERE task_id=? ORDER BY slot_index ASC`, taskID)
	if err != nil {
		return nil, err
	}
	inputs := make([]FrozenInput, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 6 {
			return nil, fmt.Errorf("generation: frozen input row has %d columns", len(row))
		}
		slotIndex, slotOK := row[0].(int64)
		role, roleOK := row[1].(string)
		kind, kindOK := row[2].(string)
		name, nameOK := row[3].(string)
		assetID, assetOK := row[4].(string)
		blobID, blobOK := row[5].(string)
		if !slotOK || !roleOK || !kindOK || !nameOK || !assetOK || !blobOK {
			return nil, fmt.Errorf("generation: frozen input row has unexpected types")
		}
		inputs = append(inputs, FrozenInput{
			SlotIndex: int(slotIndex), Role: role, Kind: kind, Name: name,
			AssetID: assetID, BlobID: blobID,
		})
	}
	return inputs, nil
}

func (service *Service) archiveMedia(job *taskJob, task taskRecord, output *MediaOutput, remoteTaskID string, readCtx context.Context) error {
	defer closeMediaOutput(output)
	if output == nil || output.Body == nil {
		return &TaskError{Code: "empty_media_output", Retryable: false}
	}
	engine := service.tasks
	engine.mu.Lock()
	assets := service.assets
	engine.mu.Unlock()
	if assets == nil {
		return platform.NewAppError("asset_service_unavailable", nil)
	}
	if readCtx == nil {
		readCtx = job.ctx
	}
	prepared, err := assets.PrepareMedia(readCtx, task.ProjectID, output.Name, output.MIMEType, output.Body, task.NodeKind)
	if err != nil {
		return err
	}
	defer prepared.Release()
	if job.ctx.Err() != nil {
		return job.ctx.Err()
	}
	builder := service.outcomeBuilderSnapshot()
	if builder == nil {
		return ErrOutcomeBuilderUnavailable
	}
	var changes []platform.Change
	var summary TaskSummary
	err = service.store.WithWrite(job.ctx, func(ctx context.Context) error {
		current, err := service.loadTaskRecord(ctx, task.ID)
		if err != nil {
			return err
		}
		if current.Status != TaskStatusDownloadingArchiving {
			return errTaskStale
		}
		inputs, err := service.loadFrozenInputs(ctx, task.ID)
		if err != nil {
			return err
		}
		metadataInputs := make([]asset.AssetMetadataInput, 0, len(inputs))
		for _, input := range inputs {
			metadataInputs = append(metadataInputs, asset.AssetMetadataInput{
				SlotIndex: input.SlotIndex, Role: input.Role, Kind: input.Kind,
				Name: input.Name, InputAssetID: input.AssetID,
				InputBlobID: input.BlobID,
			})
		}
		metadata := asset.AssetMetadata{
			AssetID: prepared.Asset.ID, ProjectID: task.ProjectID,
			ProviderID: task.ProviderID, ModelID: task.ModelID,
			InputMode: task.InputMode, Prompt: asset.CloneArchivedPromptTokens(task.Prompt),
			ParamsJSON: current.ParamsJSON, Inputs: metadataInputs,
		}
		metadataStatements, err := assets.PreparedAssetMetadataStatements(ctx, prepared.Asset, metadata)
		if err != nil {
			return err
		}
		finishedAt := time.Now().UnixMilli()
		versionID := rand.Text()
		plan, err := builder.BuildMediaOutcomeStatements(ctx, MediaOutcome{
			ProjectID: current.ProjectID, NodeID: current.NodeID, NodeKind: current.NodeKind,
			VersionID: versionID, OutputAssetID: prepared.Asset.ID,
			OutputProjectID: prepared.Asset.ProjectID, OutputKind: prepared.Asset.Kind,
		})
		if err != nil {
			return err
		}
		prepared.SetAssetName(plan.ArchiveBaseName + "-V" + strconv.Itoa(plan.VersionNumber) +
			filepath.Ext(prepared.Blob.RelativePath))
		statements := append([]sqlite.Statement{}, prepared.Statements...)
		statements = append(statements, metadataStatements...)
		statements = append(statements, insertGenerationVersionStatement(
			versionID, current.ID, current.ProjectID, current.NodeID,
			prepared.Asset.ID, plan.VersionNumber, finishedAt,
		))
		statements = append(statements, plan.Statements...)
		succeededStatements, succeededSummary := succeedTaskBatch(
			current.TaskSummary, prepared.Asset.ID, finishedAt)
		statements = append(statements, succeededStatements...)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		prepared.Commit()
		summary = succeededSummary
		changes = plan.Changes
		return nil
	})
	if err != nil {
		return err
	}
	for _, change := range changes {
		if service.changes != nil {
			service.changes.Publish(change)
		}
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{
			Resource: platform.AssetResource, ID: prepared.Asset.ID, Kind: "created",
		})
	}
	service.publishTask(summary, "updated", false)
	return nil
}

func closeMediaOutput(output *MediaOutput) {
	if output == nil {
		return
	}
	if output.Body != nil {
		_ = output.Body.Close()
	}
	if output.Release != nil {
		output.Release()
	}
}

func (service *Service) settleTaskFailure(job *taskJob, task taskRecord, status TaskStatus, remoteTaskID string, progress float64, err error) {
	if job == nil || job.ctx.Err() != nil {
		return
	}
	if status == "" {
		status = TaskStatusUncertain
	}
	if remoteTaskID == "" {
		remoteTaskID = task.RemoteTaskID
	}
	errorCode, errorParams := taskErrorFrom(err)
	_, _ = service.setTaskStatus(job.ctx, task.ID, []TaskStatus{
		TaskStatusLocalQueued, TaskStatusSubmitting, TaskStatusQueued,
		TaskStatusRunning, TaskStatusDownloadingArchiving, TaskStatusUncertain,
	}, status, remoteTaskID, errorCode, errorParams, task.OutputAssetID, progress)
}

func (service *Service) settleArchiveFailure(job *taskJob, task taskRecord, remoteTaskID string, err error) {
	if remoteTaskID == "" {
		remoteTaskID = task.RemoteTaskID
	}
	status := TaskStatusFailed
	if remoteTaskID != "" {
		status = TaskStatusUncertain
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil && !taskErr.Retryable {
		status = TaskStatusFailed
	}
	if errors.Is(err, asset.ErrInvalidMedia) {
		status = TaskStatusFailed
	}
	if job == nil || job.ctx.Err() != nil {
		return
	}
	errorCode, errorParams := taskErrorFrom(err)
	_, _ = service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusDownloadingArchiving}, status,
		remoteTaskID, errorCode, errorParams, task.OutputAssetID, task.Progress)
}

func taskErrorFrom(err error) (string, map[string]string) {
	if err == nil {
		return "", nil
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) {
		if taskErr == nil {
			return "", nil
		}
		if taskErr.Code != "" {
			return taskErr.Code, normalizeTaskErrorParams(taskErr.Params)
		}
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "request_timeout", nil
	case errors.Is(err, context.Canceled):
		return "canceled", nil
	case errors.Is(err, ErrDriverUnavailable):
		return "driver_unavailable", nil
	case errors.Is(err, ErrProviderNotFound):
		return "provider_unavailable", nil
	case errors.Is(err, asset.ErrInvalidMedia):
		return "invalid_output_media", nil
	default:
		return "request_failed", nil
	}
}
