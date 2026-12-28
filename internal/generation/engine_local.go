package generation

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type LocalSourceBounds struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
	Valid  bool    `json:"valid"`
}

type FrozenLocalSnapshot struct {
	Operation      string            `json:"operation"`
	OutputKind     string            `json:"output_kind"`
	SourceNodeID   string            `json:"source_node_id,omitempty"`
	SourceNodeName string            `json:"source_node_name,omitempty"`
	SourceNodeKind string            `json:"source_node_kind,omitempty"`
	SourceBounds   LocalSourceBounds `json:"source_bounds"`
	ParamsJSON     string            `json:"params_json"`
	ArchiveSuffix  string            `json:"archive_suffix,omitempty"`
}

type LocalRunInput struct {
	SlotIndex int
	Role      string
	Kind      string
	Name      string
	AssetID   string
	BlobID    string
	MIMEType  string
	Path      string
}

type LocalRunRequest struct {
	TaskID         string
	ProjectID      string
	Operation      string
	OutputKind     string
	SourceNodeID   string
	SourceNodeName string
	SourceNodeKind string
	ParamsJSON     string
	ArchiveSuffix  string
	Inputs         []LocalRunInput
	WorkDir        string
	OnProgress     func(phase string, percent float64)
}

type LocalRunOutput struct {
	PreparedMedia *asset.PreparedMedia
	OutputKind    string
	ParamsJSON    string
	ArchiveSuffix string
}

// LocalRunner defines a pluggable non-cloud operation executed on the dedicated
// bounded local worker pool without touching provider state or cloud quotas.
type LocalRunner interface {
	Operation() string
	Run(ctx context.Context, req LocalRunRequest) (LocalRunOutput, error)
}

type DerivedOutputRequest struct {
	ProjectID      string
	SourceNodeID   string
	SourceNodeName string
	SourceBounds   LocalSourceBounds
	OutputKind     string
	Operation      string
	ParamsJSON     string
	ArchiveSuffix  string
	Inputs         []asset.AssetDerivationInput
	PreparedMedia  *asset.PreparedMedia
}

type DerivedOutputPlan struct {
	Statements    []sqlite.Statement
	OutputNodeID  string
	OutputAssetID string
	Changes       []platform.Change
}

// DerivedOutputCommitter builds derived-node, asset_derivations, and canvas-layout
// statements inside the caller's active Store.WithWrite scope. Implementations must
// not open transactions, call PreparedMedia.Commit/Release, or publish notifications.
type DerivedOutputCommitter interface {
	BuildDerivedOutputStatements(ctx context.Context, req DerivedOutputRequest) (DerivedOutputPlan, error)
}

type LocalTaskSubmission struct {
	ProjectID         string
	Operation         string
	OutputKind        string
	SourceNodeID      string
	SourceNodeName    string
	SourceNodeKind    string
	SourceBounds      LocalSourceBounds
	DerivedParamsJSON string
	ArchiveSuffix     string
	Inputs            []FrozenInput
	PreStatements     []sqlite.Statement
	PendingAssets     map[string]asset.AssetRecord
}

// TaskProgressEvent carries high-frequency in-memory execution progress without
// bumping platform.Changes revisions or invalidating SQLite read models.
type TaskProgressEvent struct {
	TaskID  string  `json:"task_id"`
	Seq     uint64  `json:"seq"`
	Phase   string  `json:"phase"`
	Percent float64 `json:"percent"`
}

type localExecution struct {
	taskID            string
	operation         string
	cancel            context.CancelFunc
	done              chan struct{}
	cancelRequested   bool
	quitInterrupted   bool
	committing        bool
	settled           bool
	lastProgressPhase string
	lastProgressAt    time.Time
}

var (
	errLocalTaskCancelled   = errors.New("generation: local task cancelled")
	errLocalQuitInterrupted = errors.New("generation: local task interrupted by quit")
)

func (service *Service) RegisterLocalRunner(runner LocalRunner) error {
	if service == nil {
		return fmt.Errorf("generation: service is unavailable")
	}
	if isNilValue(runner) {
		return fmt.Errorf("generation: local runner is required")
	}
	op := strings.TrimSpace(runner.Operation())
	if op == "" {
		return fmt.Errorf("generation: local runner operation is required")
	}
	service.localMu.Lock()
	defer service.localMu.Unlock()
	if service.localRunners == nil {
		service.localRunners = map[string]LocalRunner{}
	}
	if _, exists := service.localRunners[op]; exists {
		return fmt.Errorf("generation: duplicate local runner %q", op)
	}
	service.localRunners[op] = runner
	return nil
}

func (service *Service) localRunner(operation string) LocalRunner {
	if service == nil || operation == "" {
		return nil
	}
	service.localMu.RLock()
	defer service.localMu.RUnlock()
	return service.localRunners[operation]
}

func (service *Service) hasLocalRunner(operation string) bool {
	return service.localRunner(operation) != nil
}

func (service *Service) AttachDerivedOutputCommitter(committer DerivedOutputCommitter) {
	if service == nil {
		return
	}
	service.outcomeMu.Lock()
	service.derivedCommitter = committer
	service.outcomeMu.Unlock()
}

func (service *Service) derivedCommitterSnapshot() DerivedOutputCommitter {
	service.outcomeMu.RLock()
	defer service.outcomeMu.RUnlock()
	return service.derivedCommitter
}

func validLocalOutputKind(kind string) bool {
	return kind == NodeKindImage || kind == NodeKindVideo || kind == NodeKindAudio
}

func validLocalSourceBounds(bounds LocalSourceBounds) bool {
	if !bounds.Valid {
		return true
	}
	return !math.IsNaN(bounds.X) && !math.IsInf(bounds.X, 0) &&
		!math.IsNaN(bounds.Y) && !math.IsInf(bounds.Y, 0) &&
		!math.IsNaN(bounds.Width) && !math.IsInf(bounds.Width, 0) &&
		!math.IsNaN(bounds.Height) && !math.IsInf(bounds.Height, 0) &&
		bounds.Width > 0 && bounds.Height >= 0
}

func normalizeJSONObject(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "{}", nil
	}
	var obj map[string]json.RawMessage
	if !json.Valid([]byte(trimmed)) || json.Unmarshal([]byte(trimmed), &obj) != nil || obj == nil {
		return "", platform.NewAppError("invalid_params_json", nil)
	}
	return trimmed, nil
}

// SubmitLocalTask persists a derived local background task inside SQLite independent of
// provider-store protected mode and source-node write locks. The returned callback must be
// invoked once after the outer write scope commits to publish events and wake local workers.
func (service *Service) SubmitLocalTask(ctx context.Context, submission LocalTaskSubmission) (TaskSummary, func(), error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, nil, fmt.Errorf("generation: task engine is unavailable")
	}
	op := strings.TrimSpace(submission.Operation)
	if strings.TrimSpace(submission.ProjectID) == "" || op == "" || !validLocalOutputKind(submission.OutputKind) {
		return TaskSummary{}, nil, fmt.Errorf("%w: incomplete local task submission", ErrTaskStateConflict)
	}
	if !validLocalSourceBounds(submission.SourceBounds) {
		return TaskSummary{}, nil, platform.NewAppError("invalid_canvas_position", nil)
	}
	paramsJSON, err := normalizeJSONObject(submission.DerivedParamsJSON)
	if err != nil {
		return TaskSummary{}, nil, err
	}
	if !service.hasLocalRunner(op) {
		return TaskSummary{}, nil, ErrExecutionDriverUnavailable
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

	var (
		summary TaskSummary
		commit  func()
	)
	err = service.store.WithWrite(ctx, func(writeCtx context.Context) error {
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

		descriptors, err := service.freezeTaskInputs(writeCtx, submission.ProjectID, submission.Inputs, submission.PendingAssets, nil, assets)
		if err != nil {
			return err
		}
		snapshot := ExecutionSnapshot{
			Version:          1,
			NodeKind:         submission.OutputKind,
			Params:           map[string]string{},
			Inputs:           descriptors,
			CancelCapability: CancelCapabilityNone,
			Local: &FrozenLocalSnapshot{
				Operation:      op,
				OutputKind:     submission.OutputKind,
				SourceNodeID:   submission.SourceNodeID,
				SourceNodeName: submission.SourceNodeName,
				SourceNodeKind: submission.SourceNodeKind,
				SourceBounds:   submission.SourceBounds,
				ParamsJSON:     paramsJSON,
				ArchiveSuffix:  submission.ArchiveSuffix,
			},
		}
		snapshotJSON, err := json.Marshal(snapshot)
		if err != nil {
			return err
		}
		taskID := rand.Text()
		now := engine.nowMs()
		record := TaskRecord{
			TaskSummary: TaskSummary{
				ID:                taskID,
				ProjectID:         submission.ProjectID,
				NodeKind:          submission.OutputKind,
				TargetKind:        TaskTargetDerived,
				DriverKind:        TaskDriverLocal,
				Operation:         op,
				SourceNodeID:      submission.SourceNodeID,
				DerivedParamsJSON: paramsJSON,
				Status:            TaskStatusPending,
				SubmitEvidence:    SubmitEvidenceNotSent,
				CancelCapability:  CancelCapabilityNone,
				AllowedActions:    []TaskAllowedAction{},
				ErrorParams:       map[string]string{},
				CreatedAt:         now,
				UpdatedAt:         now,
			},
			Snapshot: snapshot,
		}
		statements := make([]sqlite.Statement, 0, len(submission.PreStatements)+1+len(descriptors))
		statements = append(statements, submission.PreStatements...)
		statements = append(statements, insertTaskStatement(record, "[]", string(snapshotJSON)))
		for _, descriptor := range descriptors {
			statements = append(statements, insertTaskInputStatement(taskID, descriptor))
		}
		if _, err := service.store.Transaction(writeCtx, statements); err != nil {
			return err
		}
		summary = service.presentTaskSummaryWithContext(record, service.actionProjectionContext(record, false, false))
		commit = func() {
			service.publishTasksCreated([]TaskSummary{summary})
			engine.wakeLocalDispatch()
		}
		return nil
	})
	if err != nil {
		return TaskSummary{}, nil, err
	}
	return summary, commit, nil
}

func (engine *taskEngine) wakeLocalDispatch() {
	if engine == nil {
		return
	}
	engine.mu.Lock()
	closed := engine.closed
	notify := engine.localDispatchNotify
	engine.mu.Unlock()
	if closed || notify == nil {
		return
	}
	select {
	case notify <- struct{}{}:
	default:
	}
}

func (engine *taskEngine) localTempRoot() string {
	engine.mu.Lock()
	root := strings.TrimSpace(engine.options.LocalTempRoot)
	engine.mu.Unlock()
	if root != "" {
		return root
	}
	if engine.service != nil && strings.TrimSpace(engine.service.dataDir) != "" {
		return filepath.Join(engine.service.dataDir, "tmp", "local-tasks")
	}
	return ""
}

func (engine *taskEngine) localDispatchLoop() {
	defer close(engine.localDispatcherDone)
	ctx := engine.ctx
	for {
		select {
		case <-ctx.Done():
			return
		case <-engine.localDispatchNotify:
		}
		for engine.localDispatchOnce(ctx) {
			if ctx.Err() != nil {
				return
			}
		}
	}
}

func (engine *taskEngine) localDispatchOnce(ctx context.Context) bool {
	engine.mu.Lock()
	if engine.closed || engine.paused || ctx.Err() != nil || engine.localActive >= engine.options.LocalSlotLimit {
		engine.mu.Unlock()
		return false
	}
	engine.mu.Unlock()

	rows, err := engine.service.store.Query(ctx, `SELECT id,operation FROM generation_tasks
		WHERE driver_kind='local' AND status=?
		ORDER BY created_at ASC,id ASC LIMIT 64`, string(TaskStatusPending))
	if err != nil || len(rows.Values) == 0 {
		return false
	}
	dispatched := false
	for _, row := range rows.Values {
		if len(row) != 2 {
			continue
		}
		id, idOK := row[0].(string)
		op, opOK := row[1].(string)
		if !idOK || !opOK || id == "" {
			continue
		}
		if !engine.service.hasLocalRunner(op) {
			engine.settleLocalFailure(id, []TaskStatus{TaskStatusPending}, CodeExecutionDriverUnavailable, nil)
			dispatched = true
			continue
		}
		execCtx, exec, releaseSlot, ok := engine.tryClaimLocalSlotAndRegister(id, op)
		if !ok {
			if engine.isLocalFullOrPaused() {
				return dispatched
			}
			continue
		}
		dispatched = true
		engine.wg.Add(1)
		go func(id, op string, execCtx context.Context, exec *localExecution, releaseSlot func()) {
			defer engine.wg.Done()
			engine.runClaimedLocalTask(execCtx, exec, releaseSlot, id, op)
		}(id, op, execCtx, exec, releaseSlot)
	}
	return dispatched
}

func (engine *taskEngine) isLocalFullOrPaused() bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.closed || engine.paused || engine.localActive >= engine.options.LocalSlotLimit
}

func (engine *taskEngine) tryClaimLocalSlotAndRegister(taskID, operation string) (context.Context, *localExecution, func(), bool) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.closed || engine.paused || engine.localActiveExec[taskID] != nil || engine.localActive >= engine.options.LocalSlotLimit {
		return nil, nil, nil, false
	}
	engine.localActive++
	ctx, cancel := context.WithCancel(engine.ctx)
	exec := &localExecution{
		taskID:    taskID,
		operation: operation,
		cancel:    cancel,
		done:      make(chan struct{}),
	}
	engine.localActiveExec[taskID] = exec
	var once sync.Once
	releaseSlot := func() {
		once.Do(func() {
			engine.mu.Lock()
			engine.localActive--
			engine.mu.Unlock()
			engine.wakeLocalDispatch()
		})
	}
	return ctx, exec, releaseSlot, true
}

func (engine *taskEngine) unregisterLocalExec(taskID string, exec *localExecution) {
	engine.mu.Lock()
	exec.settled = true
	if engine.localActiveExec[taskID] == exec {
		delete(engine.localActiveExec, taskID)
		if exec.cancel != nil {
			exec.cancel()
		}
		close(exec.done)
	}
	engine.mu.Unlock()
}

func (engine *taskEngine) isLocalExecActiveForTask(taskID string) bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.localActiveExec[taskID] != nil
}

func (engine *taskEngine) emitLocalProgress(exec *localExecution, phase string, percent float64, force bool) {
	if exec == nil || math.IsNaN(percent) || math.IsInf(percent, 0) {
		return
	}
	if percent < 0 {
		percent = 0
	} else if percent > 100 {
		percent = 100
	}
	now := time.Now()
	engine.mu.Lock()
	if exec.settled {
		engine.mu.Unlock()
		return
	}
	hook := engine.options.OnLocalTaskProgress
	if hook == nil {
		engine.mu.Unlock()
		return
	}
	throttle := engine.options.LocalProgressThrottle
	if !force && throttle > 0 && phase == exec.lastProgressPhase && percent < 100 &&
		!exec.lastProgressAt.IsZero() && now.Sub(exec.lastProgressAt) < throttle {
		engine.mu.Unlock()
		return
	}
	engine.localProgressSeq[exec.taskID]++
	event := TaskProgressEvent{
		TaskID:  exec.taskID,
		Seq:     engine.localProgressSeq[exec.taskID],
		Phase:   phase,
		Percent: percent,
	}
	exec.lastProgressPhase = phase
	exec.lastProgressAt = now
	engine.mu.Unlock()
	hook(event)
}

func (engine *taskEngine) localAbortReason(exec *localExecution) (TaskStatus, string, bool) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if exec.quitInterrupted {
		return TaskStatusFailed, CodeLocalQueuedInterrupted, true
	}
	if exec.cancelRequested {
		return TaskStatusCancelled, "", true
	}
	return "", "", false
}

func (engine *taskEngine) runClaimedLocalTask(
	execCtx context.Context,
	exec *localExecution,
	releaseSlot func(),
	taskID, operation string,
) {
	var (
		prepared *asset.PreparedMedia
		workDir  string
	)
	releaseScratch := func() {
		if prepared != nil {
			prepared.Release()
			prepared = nil
		}
		if workDir != "" {
			_ = os.RemoveAll(workDir)
			workDir = ""
		}
	}
	defer func() {
		releaseScratch()
		releaseSlot()
		engine.unregisterLocalExec(taskID, exec)
	}()

	var (
		record  TaskRecord
		claimed bool
		summary TaskSummary
	)
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		now := engine.nowMs()
		results, err := engine.service.store.Transaction(writeCtx, []sqlite.Statement{{
			SQL:  `UPDATE generation_tasks SET status=?, updated_at=? WHERE id=? AND driver_kind='local' AND status=?`,
			Args: []any{string(TaskStatusRunning), now, taskID, string(TaskStatusPending)},
		}})
		if err != nil {
			return err
		}
		if len(results) == 0 || results[0].Changes != 1 {
			return nil
		}
		record, err = engine.service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		summary = engine.service.presentTaskSummaryCtx(writeCtx, record)
		claimed = true
		return nil
	})
	if err != nil || !claimed {
		return
	}
	engine.service.publishTask(summary, "updated", false)
	engine.emitLocalProgress(exec, string(TaskStatusRunning), 0, true)

	if status, code, aborted := engine.localAbortReason(exec); aborted {
		engine.settleLocalTerminal(taskID, []TaskStatus{TaskStatusRunning}, status, code, nil)
		return
	}
	if execCtx.Err() != nil && engine.isClosed() {
		return
	}
	runner := engine.service.localRunner(operation)
	if runner == nil {
		engine.settleLocalFailure(taskID, []TaskStatus{TaskStatusRunning}, CodeExecutionDriverUnavailable, nil)
		return
	}
	localSnap := record.Snapshot.Local
	committer := engine.service.derivedCommitterSnapshot()
	if localSnap == nil || committer == nil {
		engine.settleLocalFailure(taskID, []TaskStatus{TaskStatusRunning}, CodeExecutionDriverUnavailable, nil)
		return
	}
	inputs, err := engine.resolveLocalRunInputs(execCtx, record.Snapshot.Inputs)
	if err != nil {
		engine.finishLocalRunError(exec, taskID, []TaskStatus{TaskStatusRunning}, err)
		return
	}

	tempRoot := engine.localTempRoot()
	if tempRoot != "" {
		workDir = filepath.Join(tempRoot, taskID)
		_ = os.RemoveAll(workDir)
		err = os.MkdirAll(workDir, 0o700)
	} else {
		workDir, err = os.MkdirTemp("", "kurobako-local-*")
	}
	if err != nil {
		engine.finishLocalRunError(exec, taskID, []TaskStatus{TaskStatusRunning}, err)
		return
	}

	output, runErr := runner.Run(execCtx, LocalRunRequest{
		TaskID:         taskID,
		ProjectID:      record.ProjectID,
		Operation:      localSnap.Operation,
		OutputKind:     localSnap.OutputKind,
		SourceNodeID:   localSnap.SourceNodeID,
		SourceNodeName: localSnap.SourceNodeName,
		SourceNodeKind: localSnap.SourceNodeKind,
		ParamsJSON:     localSnap.ParamsJSON,
		ArchiveSuffix:  localSnap.ArchiveSuffix,
		Inputs:         inputs,
		WorkDir:        workDir,
		OnProgress: func(phase string, percent float64) {
			if strings.TrimSpace(phase) == "" {
				phase = string(TaskStatusRunning)
			}
			engine.emitLocalProgress(exec, phase, percent, false)
		},
	})
	prepared = output.PreparedMedia
	if runErr != nil {
		releaseScratch()
		engine.finishLocalRunError(exec, taskID, []TaskStatus{TaskStatusRunning}, runErr)
		return
	}
	if status, code, aborted := engine.localAbortReason(exec); aborted {
		releaseScratch()
		engine.settleLocalTerminal(taskID, []TaskStatus{TaskStatusRunning}, status, code, nil)
		return
	}
	if prepared == nil {
		releaseScratch()
		engine.settleLocalFailure(taskID, []TaskStatus{TaskStatusRunning}, CodeInvalidOutputMedia, nil)
		return
	}

	archiving := false
	err = engine.withDBWrite(func(writeCtx context.Context) error {
		now := engine.nowMs()
		results, err := engine.service.store.Transaction(writeCtx, []sqlite.Statement{{
			SQL:  `UPDATE generation_tasks SET status=?, updated_at=? WHERE id=? AND driver_kind='local' AND status=?`,
			Args: []any{string(TaskStatusArchiving), now, taskID, string(TaskStatusRunning)},
		}})
		if err != nil {
			return err
		}
		if len(results) == 0 || results[0].Changes != 1 {
			return nil
		}
		record.Status = TaskStatusArchiving
		record.UpdatedAt = now
		summary = engine.service.presentTaskSummaryCtx(writeCtx, record)
		archiving = true
		return nil
	})
	if err != nil || !archiving {
		return
	}
	engine.service.publishTask(summary, "updated", false)
	engine.emitLocalProgress(exec, string(TaskStatusArchiving), 100, true)

	outputKind := output.OutputKind
	if outputKind == "" {
		outputKind = localSnap.OutputKind
	}
	paramsJSON := output.ParamsJSON
	if strings.TrimSpace(paramsJSON) == "" {
		paramsJSON = localSnap.ParamsJSON
	}
	archiveSuffix := output.ArchiveSuffix
	if archiveSuffix == "" {
		archiveSuffix = localSnap.ArchiveSuffix
	}
	derivationInputs := make([]asset.AssetDerivationInput, len(record.Snapshot.Inputs))
	for i, input := range record.Snapshot.Inputs {
		derivationInputs[i] = asset.AssetDerivationInput{
			SlotIndex:    input.SlotIndex,
			Role:         input.Role,
			Kind:         input.Kind,
			Name:         input.Name,
			InputAssetID: input.AssetID,
			InputBlobID:  input.BlobID,
		}
	}
	commitReq := DerivedOutputRequest{
		ProjectID:      record.ProjectID,
		SourceNodeID:   localSnap.SourceNodeID,
		SourceNodeName: localSnap.SourceNodeName,
		SourceBounds:   localSnap.SourceBounds,
		OutputKind:     outputKind,
		Operation:      localSnap.Operation,
		ParamsJSON:     paramsJSON,
		ArchiveSuffix:  archiveSuffix,
		Inputs:         derivationInputs,
		PreparedMedia:  prepared,
	}

	var (
		plan      DerivedOutputPlan
		committed TaskSummary
		reclaimed []string
	)
	err = engine.withDBWrite(func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if current.DriverKind != TaskDriverLocal || current.Status != TaskStatusArchiving {
			return ErrTaskStateConflict
		}
		plan, err = committer.BuildDerivedOutputStatements(writeCtx, commitReq)
		if err != nil {
			return err
		}
		engine.mu.Lock()
		if exec.quitInterrupted {
			engine.mu.Unlock()
			return errLocalQuitInterrupted
		}
		if exec.cancelRequested {
			engine.mu.Unlock()
			return errLocalTaskCancelled
		}
		exec.committing = true
		engine.mu.Unlock()

		now := engine.nowMs()
		stmts := make([]sqlite.Statement, 0, len(plan.Statements)+2)
		stmts = append(stmts, plan.Statements...)
		taskIdx := len(stmts)
		stmts = append(stmts,
			sqlite.Statement{
				SQL: `UPDATE generation_tasks
					SET status=?, output_asset_id=NULLIF(?,''), output_node_id=?,
						progress=1, error_code='', error_params='{}',
						next_poll_at=0, poll_fail_count=0,
						updated_at=?, finished_at=?
					WHERE id=? AND driver_kind='local' AND status='archiving'`,
				Args: []any{
					string(TaskStatusSucceeded), plan.OutputAssetID, plan.OutputNodeID,
					now, now, taskID,
				},
			},
			deleteTaskInputsStatement(taskID),
		)
		candidates := engine.service.loadTaskInputAssetIDs(writeCtx, taskID)
		results, err := engine.service.store.Transaction(writeCtx, stmts)
		if err != nil {
			return err
		}
		if len(results) <= taskIdx || results[taskIdx].Changes != 1 {
			return ErrTaskStateConflict
		}
		reclaimed = engine.service.reclaimReleasedInternalAssets(writeCtx, candidates)
		prepared.Commit()
		current.Status = TaskStatusSucceeded
		current.OutputAssetID = plan.OutputAssetID
		current.OutputNodeID = plan.OutputNodeID
		current.Progress = 1
		current.ErrorCode = ""
		current.ErrorParams = map[string]string{}
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.UpdatedAt = now
		current.FinishedAt = now
		committed = engine.service.presentTaskSummaryCtx(writeCtx, current)
		return nil
	})
	if err != nil {
		releaseScratch()
		if errors.Is(err, errLocalQuitInterrupted) {
			engine.settleLocalFailure(taskID, []TaskStatus{TaskStatusArchiving}, CodeLocalQueuedInterrupted, nil)
			return
		}
		if errors.Is(err, errLocalTaskCancelled) {
			engine.settleLocalTerminal(taskID, []TaskStatus{TaskStatusArchiving}, TaskStatusCancelled, "", nil)
			return
		}
		code, params := localErrorCodeParams(err)
		engine.settleLocalFailure(taskID, []TaskStatus{TaskStatusArchiving}, code, params)
		return
	}
	releaseScratch()
	engine.service.publishDeletedAssets(reclaimed)
	if engine.service.changes != nil {
		batch := make([]platform.Change, 0, len(plan.Changes)+1)
		batch = append(batch, plan.Changes...)
		batch = append(batch, platform.Change{Resource: platform.TaskResource, ID: committed.ID, Kind: "updated"})
		engine.service.changes.PublishBatch(batch...)
	}
}

func (engine *taskEngine) resolveLocalRunInputs(ctx context.Context, descriptors []FrozenInputDescriptor) ([]LocalRunInput, error) {
	inputs := make([]LocalRunInput, len(descriptors))
	engine.mu.Lock()
	assets := engine.service.assets
	engine.mu.Unlock()
	for i, desc := range descriptors {
		input := LocalRunInput{
			SlotIndex: desc.SlotIndex,
			Role:      desc.Role,
			Kind:      desc.Kind,
			Name:      desc.Name,
			AssetID:   desc.AssetID,
			BlobID:    desc.BlobID,
			MIMEType:  desc.MIMEType,
		}
		if desc.BlobID != "" {
			if assets == nil {
				return nil, platform.NewAppError("asset_service_unavailable", nil)
			}
			path, err := assets.ResolveBlobPath(ctx, desc.BlobID)
			if err != nil {
				return nil, err
			}
			input.Path = path
		}
		inputs[i] = input
	}
	return inputs, nil
}

func (engine *taskEngine) finishLocalRunError(exec *localExecution, taskID string, allowed []TaskStatus, err error) {
	if status, code, aborted := engine.localAbortReason(exec); aborted {
		engine.settleLocalTerminal(taskID, allowed, status, code, nil)
		return
	}
	if errors.Is(err, context.Canceled) && engine.isClosed() {
		return
	}
	code, params := localErrorCodeParams(err)
	engine.settleLocalFailure(taskID, allowed, code, params)
}

func localErrorCodeParams(err error) (string, map[string]string) {
	if appErr, ok := platform.AsAppError(err); ok && strings.TrimSpace(appErr.Code) != "" {
		return appErr.Code, appErr.Params
	}
	return CodeLocalTranscodeFailed, nil
}

func (engine *taskEngine) settleLocalFailure(taskID string, allowed []TaskStatus, code string, params map[string]string) {
	engine.settleLocalTerminal(taskID, allowed, TaskStatusFailed, code, params)
}

func (engine *taskEngine) settleLocalTerminal(
	taskID string,
	allowed []TaskStatus,
	finalStatus TaskStatus,
	errorCode string,
	errorParams map[string]string,
) {
	if len(allowed) == 0 {
		return
	}
	var (
		summary   TaskSummary
		reclaimed []string
		applied   bool
	)
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if current.DriverKind != TaskDriverLocal || !slices.Contains(allowed, current.Status) {
			return nil
		}
		now := engine.nowMs()
		if errorParams == nil {
			errorParams = map[string]string{}
		}
		candidates := engine.service.loadTaskInputAssetIDs(writeCtx, taskID)
		results, err := engine.service.store.Transaction(writeCtx, []sqlite.Statement{
			deleteTaskInputsStatement(taskID),
			{
				SQL: `UPDATE generation_tasks
					SET status=?, error_code=?, error_params=?,
						next_poll_at=0, poll_fail_count=0,
						finished_at=?, updated_at=?
					WHERE id=? AND driver_kind='local' AND status=?`,
				Args: []any{
					string(finalStatus), errorCode, encodeTaskErrorParams(errorParams),
					now, now, taskID, string(current.Status),
				},
			},
		})
		if err != nil {
			return err
		}
		if len(results) < 2 || results[1].Changes != 1 {
			return nil
		}
		reclaimed = engine.service.reclaimReleasedInternalAssets(writeCtx, candidates)
		current.Status = finalStatus
		current.ErrorCode = errorCode
		current.ErrorParams = errorParams
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.FinishedAt = now
		current.UpdatedAt = now
		summary = engine.service.presentTaskSummaryCtx(writeCtx, current)
		applied = true
		return nil
	})
	if err != nil || !applied {
		return
	}
	engine.service.publishDeletedAssets(reclaimed)
	engine.service.publishTask(summary, "updated", false)
}

func cleanupLocalTempRoot(root string) error {
	if strings.TrimSpace(root) == "" {
		return nil
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		if err := os.RemoveAll(filepath.Join(root, entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

func (engine *taskEngine) cancelLocalTask(ctx context.Context, taskID string) (CancelTaskResult, error) {
	service := engine.service
	unlock := engine.lockTask(taskID)
	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		unlock()
		return CancelTaskResult{}, err
	}
	actions := ProjectAllowedActions(record, service.actionProjectionContext(record, false, false))
	if !slices.Contains(actions, TaskActionCancel) {
		unlock()
		return CancelTaskResult{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}
	var (
		exec     *localExecution
		cancelFn context.CancelFunc
		done     <-chan struct{}
	)
	engine.mu.Lock()
	exec = engine.localActiveExec[taskID]
	if exec != nil {
		if !exec.committing {
			exec.cancelRequested = true
			cancelFn = exec.cancel
		}
		done = exec.done
	}
	engine.mu.Unlock()
	unlock()

	if exec == nil {
		engine.settleLocalTerminal(taskID, []TaskStatus{TaskStatusQueued, TaskStatusRunning}, TaskStatusCancelled, "", nil)
		current, loadErr := service.loadTaskRecord(ctx, taskID)
		if loadErr != nil {
			return CancelTaskResult{}, loadErr
		}
		return service.cancelResultForRecord(ctx, current), nil
	}
	if cancelFn != nil {
		cancelFn()
	}
	select {
	case <-done:
	case <-ctx.Done():
		return CancelTaskResult{}, ctx.Err()
	}
	current, loadErr := service.loadTaskRecord(ctx, taskID)
	if loadErr != nil {
		return CancelTaskResult{}, loadErr
	}
	return service.cancelResultForRecord(ctx, current), nil
}
