package generation

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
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
