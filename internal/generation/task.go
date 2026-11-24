package generation

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type taskRecord struct {
	TaskSummary
	InputMode  string
	Prompt     string
	ParamsJSON string
}

var errTaskStale = errors.New("generation: task no longer expects this result")

const taskColumns = `id,project_id,node_id,node_kind,status,provider_id,
	model_id,input_mode,prompt,params_json,remote_task_id,supports_cancel,
	progress,error_message,COALESCE(output_asset_id,''),created_at,updated_at,finished_at`

// SubmitTask persists a node-prepared request and returns a callback that
// publishes the committed task and node changes before enqueueing dispatch.
// The callback runs outside the write scope, exactly once, and only on success.
func (service *Service) SubmitTask(ctx context.Context, submission TaskSubmission) (TaskSummary, func(), error) {
	if err := service.ready(); err != nil {
		return TaskSummary{}, nil, err
	}
	if service.store == nil || service.tasks == nil {
		return TaskSummary{}, nil, fmt.Errorf("generation: task engine is unavailable")
	}
	if submission.ProjectID == "" || submission.NodeID == "" || !validNodeKind(submission.NodeKind) ||
		submission.ProviderID == "" || submission.ModelID == "" || submission.InputMode == "" {
		return TaskSummary{}, nil, fmt.Errorf("%w: incomplete task submission", ErrTaskStateConflict)
	}
	paramsJSON, err := json.Marshal(submission.Params)
	if err != nil {
		return TaskSummary{}, nil, err
	}
	taskID := rand.Text()
	now := time.Now().UnixMilli()
	summary := TaskSummary{
		ID: taskID, ProjectID: submission.ProjectID, NodeID: submission.NodeID,
		NodeKind: submission.NodeKind, ProviderID: submission.ProviderID,
		ModelID: submission.ModelID, Status: TaskStatusLocalQueued,
		SupportsCancel: submission.SupportsCancel, CreatedAt: now, UpdatedAt: now,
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

	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		engine.mu.Lock()
		if !engine.started || engine.closed {
			engine.mu.Unlock()
			return ErrTaskEngineNotStarted
		}
		if engine.paused {
			engine.mu.Unlock()
			return ErrTaskEnginePaused
		}
		engine.mu.Unlock()
		provider, ok := service.providerCopy(submission.ProviderID)
		if !ok {
			return fmt.Errorf("%w: %s", ErrProviderNotFound, submission.ProviderID)
		}
		if _, ok := engine.driverFor(provider, submission.NodeKind, submission.ModelID); !ok {
			return fmt.Errorf("%w: %s/%s", ErrDriverUnavailable, submission.ProviderID, submission.ModelID)
		}
		locked, err := hasNonTerminalNodeTask(ctx, service.store, submission.NodeID)
		if err != nil {
			return err
		}
		if locked {
			return fmt.Errorf("%w: %s", ErrNodeLocked, submission.NodeID)
		}
		statements := []sqlite.Statement{{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,
				input_mode,prompt,params_json,remote_task_id,supports_cancel,
				progress,error_message,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?,?,?,?,'',?,0,'',?,?)`,
			Args: []any{
				taskID, submission.ProjectID, submission.NodeID, submission.NodeKind,
				string(TaskStatusLocalQueued), submission.ProviderID, submission.ModelID,
				submission.InputMode, submission.Prompt, string(paramsJSON),
				submission.SupportsCancel, now, now,
			},
		}}
		slots := map[int]bool{}
		for _, input := range submission.Inputs {
			if input.AssetID == "" {
				continue
			}
			if input.SlotIndex < 0 || slots[input.SlotIndex] {
				return fmt.Errorf("generation: invalid or duplicate frozen input slot %d", input.SlotIndex)
			}
			slots[input.SlotIndex] = true
			if strings.TrimSpace(input.Role) == "" || !validNodeKind(input.Kind) {
				return fmt.Errorf("generation: invalid frozen input")
			}
			rows, err := service.store.Query(ctx, `SELECT project_id,kind,COALESCE(blob_id,'')
				FROM project_assets WHERE id=?`, input.AssetID)
			if err != nil {
				return err
			}
			if len(rows.Values) != 1 || len(rows.Values[0]) != 3 {
				return fmt.Errorf("generation: frozen input asset not found: %s", input.AssetID)
			}
			projectID, projectOK := rows.Values[0][0].(string)
			kind, kindOK := rows.Values[0][1].(string)
			blobID, blobOK := rows.Values[0][2].(string)
			if !projectOK || !kindOK || !blobOK {
				return fmt.Errorf("generation: stored input asset has unexpected types")
			}
			if projectID != submission.ProjectID || kind != input.Kind {
				return fmt.Errorf("generation: frozen input does not match project or kind")
			}
			if kind == NodeKindText {
				if blobID != "" || input.BlobID != "" {
					return fmt.Errorf("generation: text input cannot reference a blob")
				}
			} else if blobID == "" || input.BlobID != blobID {
				return fmt.Errorf("generation: media input blob does not match asset")
			}
			statements = append(statements, sqlite.Statement{
				SQL: `INSERT INTO generation_task_inputs(
					task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
				) VALUES(?,?,?,?,?,?,NULLIF(?,''))`,
				Args: []any{
					taskID, input.SlotIndex, input.Role, input.Kind, input.Name,
					input.AssetID, input.BlobID,
				},
			})
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return TaskSummary{}, nil, err
	}
	return summary, func() {
		service.publishTask(summary, "created", true)
		engine.enqueue(taskID, submission.NodeID, submission.ProviderID)
	}, nil
}

// GetTask returns one persisted task.
func (service *Service) GetTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	return record.TaskSummary, nil
}

// ListProjectTasks returns all tasks for one project in stable newest-first order.
func (service *Service) ListProjectTasks(ctx context.Context, projectID string) ([]TaskSummary, error) {
	if service == nil || service.store == nil {
		return []TaskSummary{}, nil
	}
	rows, err := service.store.Query(ctx, "SELECT "+taskColumns+`
		FROM generation_tasks WHERE project_id=?
		ORDER BY created_at DESC,id DESC`, projectID)
	if err != nil {
		return nil, err
	}
	tasks := make([]TaskSummary, 0, len(rows.Values))
	for _, row := range rows.Values {
		record, err := taskRecordFromRow(row)
		if err != nil {
			return nil, err
		}
		tasks = append(tasks, record.TaskSummary)
	}
	return tasks, nil
}

func (service *Service) loadTaskRecord(ctx context.Context, taskID string) (taskRecord, error) {
	rows, err := service.store.Query(ctx, "SELECT "+taskColumns+" FROM generation_tasks WHERE id=?", taskID)
	if err != nil {
		return taskRecord{}, err
	}
	if len(rows.Values) == 0 {
		return taskRecord{}, fmt.Errorf("%w: %s", ErrTaskNotFound, taskID)
	}
	return taskRecordFromRow(rows.Values[0])
}

func taskRecordFromRow(row []any) (taskRecord, error) {
	if len(row) != 18 {
		return taskRecord{}, fmt.Errorf("generation: task row has %d columns", len(row))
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
		return taskRecord{}, err
	}
	projectID, err := text(1)
	if err != nil {
		return taskRecord{}, err
	}
	nodeID, err := text(2)
	if err != nil {
		return taskRecord{}, err
	}
	nodeKind, err := text(3)
	if err != nil {
		return taskRecord{}, err
	}
	status, err := text(4)
	if err != nil {
		return taskRecord{}, err
	}
	providerID, err := text(5)
	if err != nil {
		return taskRecord{}, err
	}
	modelID, err := text(6)
	if err != nil {
		return taskRecord{}, err
	}
	inputMode, err := text(7)
	if err != nil {
		return taskRecord{}, err
	}
	prompt, err := text(8)
	if err != nil {
		return taskRecord{}, err
	}
	paramsJSON, err := text(9)
	if err != nil {
		return taskRecord{}, err
	}
	remoteTaskID, err := text(10)
	if err != nil {
		return taskRecord{}, err
	}
	supportsCancel, err := integer(11)
	if err != nil {
		return taskRecord{}, err
	}
	progress, err := real(12)
	if err != nil {
		return taskRecord{}, err
	}
	errorMessage, err := text(13)
	if err != nil {
		return taskRecord{}, err
	}
	outputAssetID, err := text(14)
	if err != nil {
		return taskRecord{}, err
	}
	createdAt, err := integer(15)
	if err != nil {
		return taskRecord{}, err
	}
	updatedAt, err := integer(16)
	if err != nil {
		return taskRecord{}, err
	}
	finishedAt, err := integer(17)
	if err != nil {
		return taskRecord{}, err
	}
	return taskRecord{
		TaskSummary: TaskSummary{
			ID: id, ProjectID: projectID, NodeID: nodeID, NodeKind: nodeKind,
			Status: TaskStatus(status), ProviderID: providerID, ModelID: modelID,
			RemoteTaskID: remoteTaskID, SupportsCancel: supportsCancel != 0,
			Progress: progress, ErrorMessage: errorMessage, OutputAssetID: outputAssetID,
			CreatedAt: createdAt, UpdatedAt: updatedAt, FinishedAt: finishedAt,
		},
		InputMode: inputMode, Prompt: prompt, ParamsJSON: paramsJSON,
	}, nil
}

func (service *Service) publishTask(task TaskSummary, kind string, nodeChanged bool) {
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.TaskResource, ID: task.ID, Kind: kind})
		if nodeChanged {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: task.NodeID, Kind: "updated"})
		}
	}
}

// taskStateUpdate names the task columns one state write assigns. Nil fields
// keep their stored values. A non-nil FinishedAt writes that value for a
// non-terminal target; terminal targets always overwrite it with updatedAt.
type taskStateUpdate struct {
	Status        *TaskStatus
	RemoteTaskID  *string
	Progress      *float64
	ErrorMessage  *string
	OutputAssetID *string
	FinishedAt    *int64
}

// buildTaskStateBatch builds the assigned task columns and, for a terminal
// target status, the frozen-input cleanup that must commit with them.
func buildTaskStateBatch(current TaskSummary, update taskStateUpdate, updatedAt int64) ([]sqlite.Statement, TaskSummary) {
	next := current
	if update.Status != nil {
		next.Status = *update.Status
	}
	if update.RemoteTaskID != nil {
		next.RemoteTaskID = *update.RemoteTaskID
	}
	if update.Progress != nil {
		next.Progress = *update.Progress
	}
	if update.ErrorMessage != nil {
		next.ErrorMessage = *update.ErrorMessage
	}
	if update.OutputAssetID != nil {
		next.OutputAssetID = *update.OutputAssetID
	}
	next.UpdatedAt = updatedAt
	terminal := update.Status != nil && isTerminalStatus(*update.Status)
	if terminal {
		next.FinishedAt = updatedAt
	} else if update.FinishedAt != nil {
		next.FinishedAt = *update.FinishedAt
	}

	sets := make([]string, 0, 7)
	args := make([]any, 0, 8)
	if update.Status != nil {
		sets = append(sets, "status=?")
		args = append(args, string(next.Status))
	}
	if update.RemoteTaskID != nil {
		sets = append(sets, "remote_task_id=?")
		args = append(args, next.RemoteTaskID)
	}
	if update.Progress != nil {
		sets = append(sets, "progress=?")
		args = append(args, next.Progress)
	}
	if update.ErrorMessage != nil {
		sets = append(sets, "error_message=?")
		args = append(args, next.ErrorMessage)
	}
	if update.OutputAssetID != nil {
		sets = append(sets, "output_asset_id=NULLIF(?,'')")
		args = append(args, next.OutputAssetID)
	}
	sets = append(sets, "updated_at=?")
	args = append(args, updatedAt)
	if terminal || update.FinishedAt != nil {
		sets = append(sets, "finished_at=?")
		args = append(args, next.FinishedAt)
	}
	args = append(args, next.ID)
	statements := []sqlite.Statement{{
		SQL:  "UPDATE generation_tasks SET " + strings.Join(sets, ",") + " WHERE id=?",
		Args: args,
	}}
	if terminal {
		statements = append(statements, sqlite.Statement{
			SQL: "DELETE FROM generation_task_inputs WHERE task_id=?", Args: []any{next.ID},
		})
	}
	return statements, next
}

func succeedTaskBatch(current TaskSummary, outputAssetID string, finishedAt int64) ([]sqlite.Statement, TaskSummary) {
	status := TaskStatusSucceeded
	remoteTaskID := current.RemoteTaskID
	progress := 1.0
	errorMessage := ""
	return buildTaskStateBatch(current, taskStateUpdate{
		Status: &status, RemoteTaskID: &remoteTaskID, Progress: &progress,
		ErrorMessage: &errorMessage, OutputAssetID: &outputAssetID,
	}, finishedAt)
}

func (service *Service) setTaskStatus(ctx context.Context, taskID string, expected []TaskStatus, next TaskStatus, remoteTaskID, errorMessage, outputAssetID string, progress float64) (TaskSummary, error) {
	var summary TaskSummary
	changed := false
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.loadTaskRecord(ctx, taskID)
		if err != nil {
			return err
		}
		if len(expected) > 0 {
			allowed := false
			for _, status := range expected {
				if current.Status == status {
					allowed = true
					break
				}
			}
			if !allowed {
				return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, current.Status)
			}
		}
		now := time.Now().UnixMilli()
		if remoteTaskID == "" {
			remoteTaskID = current.RemoteTaskID
		}
		if outputAssetID == "" {
			outputAssetID = current.OutputAssetID
		}
		if current.Status == next && current.RemoteTaskID == remoteTaskID &&
			current.Progress == progress && current.ErrorMessage == errorMessage &&
			current.OutputAssetID == outputAssetID {
			summary = current.TaskSummary
			return nil
		}
		finishedAt := int64(0)
		statements, committed := buildTaskStateBatch(current.TaskSummary, taskStateUpdate{
			Status: &next, RemoteTaskID: &remoteTaskID, Progress: &progress,
			ErrorMessage: &errorMessage, OutputAssetID: &outputAssetID,
			FinishedAt: &finishedAt,
		}, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		summary = committed
		changed = true
		return nil
	})
	if err != nil {
		return TaskSummary{}, err
	}
	if changed {
		service.publishTask(summary, "updated", isTerminalStatus(next))
	}
	return summary, nil
}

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
	if _, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusLocalQueued}, TaskStatusSubmitting, "", "", "", 0); err != nil {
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
				&TaskError{Code: "empty_output", Message: "服务商未返回媒体内容"})
			engine.finishSubmittingPhase(job)
			return
		}
		if _, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusSubmitting}, TaskStatusDownloadingArchiving, result.RemoteTaskID, "", "", 0); err != nil {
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
			&TaskError{Code: "submit_mode", Message: "服务商返回未知提交模式"})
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
	return Connection{
		ProviderID: provider.ID,
		PresetID:   provider.PresetID,
		SiteID:     provider.SiteID,
		Protocol:   providerProtocol(provider, task.NodeKind),
		BaseURL:    effectiveBaseURL(provider),
		APIKey:     provider.APIKey,
		ModelID:    task.ModelID,
		Client:     service.driverHTTPClient,
	}
}

func (service *Service) executionRequest(ctx context.Context, task taskRecord) (ExecutionRequest, error) {
	engine := service.tasks
	engine.mu.Lock()
	assets := service.assets
	engine.mu.Unlock()
	if assets == nil {
		return ExecutionRequest{}, fmt.Errorf("generation: asset service is unavailable")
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
	for _, input := range inputs {
		executionInput := ExecutionInput{
			SlotIndex: input.SlotIndex, Role: input.Role, Kind: input.Kind,
			Name: input.Name, AssetID: input.AssetID, BlobID: input.BlobID,
		}
		if input.Kind == NodeKindText {
			rows, err := service.store.Query(ctx, "SELECT text_body FROM project_assets WHERE id=?", input.AssetID)
			if err != nil {
				return ExecutionRequest{}, err
			}
			if len(rows.Values) == 0 {
				return ExecutionRequest{}, fmt.Errorf("generation: text input not found")
			}
			body, ok := rows.Values[0][0].(string)
			if !ok {
				return ExecutionRequest{}, fmt.Errorf("generation: stored text input has unexpected type")
			}
			executionInput.Text = body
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
		return &TaskError{Code: "empty_output", Message: "服务商未返回可读取的媒体内容"}
	}
	engine := service.tasks
	engine.mu.Lock()
	assets := service.assets
	engine.mu.Unlock()
	if assets == nil {
		return fmt.Errorf("generation: asset service is unavailable")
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
			InputMode: task.InputMode, Prompt: task.Prompt,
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
		summary = succeededSummary
		changes = plan.Changes
		return nil
	})
	if err != nil {
		return err
	}
	prepared.Commit()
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
	message := safeTaskMessage(err)
	_, _ = service.setTaskStatus(job.ctx, task.ID, []TaskStatus{
		TaskStatusLocalQueued, TaskStatusSubmitting, TaskStatusQueued,
		TaskStatusRunning, TaskStatusDownloadingArchiving, TaskStatusUncertain,
	}, status, remoteTaskID, message, task.OutputAssetID, progress)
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
	_, _ = service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusDownloadingArchiving}, status,
		remoteTaskID, safeTaskMessage(err), task.OutputAssetID, task.Progress)
}

func safeTaskMessage(err error) string {
	if err == nil {
		return ""
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) {
		if taskErr == nil {
			return ""
		}
		if strings.TrimSpace(taskErr.Message) != "" {
			return taskErr.Message
		}
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "远端请求超时"
	case errors.Is(err, context.Canceled):
		return "请求已取消"
	case errors.Is(err, ErrDriverUnavailable):
		return "执行驱动不可用"
	case errors.Is(err, ErrProviderNotFound):
		return "服务商已不可用"
	case errors.Is(err, asset.ErrInvalidMedia):
		return asset.ErrInvalidMedia.Error()
	default:
		return "生成服务请求失败"
	}
}

func hasNonTerminalNodeTask(ctx context.Context, store *platform.Store, nodeID string) (bool, error) {
	return countTasks(ctx, store, `SELECT COUNT(*) FROM generation_tasks
		WHERE node_id=? AND status IN (`+nonTerminalStatusList()+`)`, nodeID)
}

// EnsureNodeWritable rejects changes to a node with non-terminal tasks.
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

// EnsureNodesWritable rejects a batch when any node has a non-terminal task.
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

// EffectiveParams merges mode defaults with validated non-empty overrides.
func EffectiveParams(model ModelCapabilities, modeID string, overrides map[string]string) map[string]string {
	params := DefaultParams(model, modeID)
	mode, _ := findMode(model, modeID)
	keys := make([]string, 0, len(overrides))
	for key := range overrides {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		value := strings.TrimSpace(overrides[key])
		if value == "" {
			continue
		}
		if _, exists := parameterByKey(model, key); !exists {
			continue
		}
		if override, exists := mode.ParameterOverrides[key]; exists && override.Disabled {
			continue
		}
		params[key] = value
	}
	return params
}
