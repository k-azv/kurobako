package generation

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
)

type execStage uint8

const (
	execStageClaiming execStage = iota + 1
	execStagePreUpload
	execStageAmbiguous
	execStageTextStreaming
	execStageArchivingBody
	execStageArchivingRemote
)

type activeExecution struct {
	execKey        string
	taskID         string
	candidateIndex int
	providerID     string
	stage          execStage
	cancel         context.CancelFunc
	done           chan struct{}
	graceExp       atomic.Bool
}

type taskMutexEntry struct {
	mu   sync.Mutex
	refs int
}

type pendingCandidate struct {
	id             string
	candidateIndex int
	providerID     string
	nodeKind       string
}

type taskEngine struct {
	service *Service

	mu              sync.Mutex
	starting        bool
	started         bool
	closed          bool
	paused          bool
	ctx             context.Context
	cancel          context.CancelFunc
	options         EngineOptions
	globalActive    int
	providerActive  map[string]int
	activeExec      map[string]*activeExecution
	taskLocks       map[string]*taskMutexEntry
	preUploads      map[string]*taskPreUploadState
	textStreams     map[string]*textStreamSession
	textHub         *textStreamHub
	dispatchNotify  chan struct{}
	dispatcherDone  chan struct{}
	controlWakeCh   chan struct{}
	pollDoneCh      chan struct{}
	archiveNotify   chan struct{}
	pollInflight    map[string]bool
	archiveQueue    []archiveEntry
	archiveQueued   map[string]bool
	activeDownloads map[string]context.CancelFunc
	wg              sync.WaitGroup
}

func newTaskEngine(service *Service) *taskEngine {
	return &taskEngine{
		service:         service,
		providerActive:  map[string]int{},
		activeExec:      map[string]*activeExecution{},
		taskLocks:       map[string]*taskMutexEntry{},
		preUploads:      map[string]*taskPreUploadState{},
		textStreams:     map[string]*textStreamSession{},
		textHub:         newTextStreamHub(),
		dispatchNotify:  make(chan struct{}, 1),
		controlWakeCh:   make(chan struct{}, 1),
		pollDoneCh:      make(chan struct{}, 1),
		archiveNotify:   make(chan struct{}, 1),
		pollInflight:    map[string]bool{},
		archiveQueued:   map[string]bool{},
		activeDownloads: map[string]context.CancelFunc{},
	}
}

func (service *Service) AttachAssets(assetRecord *asset.Service) {
	if service == nil || service.tasks == nil {
		return
	}
	service.tasks.mu.Lock()
	defer service.tasks.mu.Unlock()
	service.assets = assetRecord
}

func (service *Service) AttachOutcomeStatementBuilder(builder OutcomeStatementBuilder) {
	if service == nil {
		return
	}
	service.outcomeMu.Lock()
	service.outcomeBuilder = builder
	service.outcomeMu.Unlock()
}

func (service *Service) outcomeBuilderSnapshot() OutcomeStatementBuilder {
	service.outcomeMu.RLock()
	defer service.outcomeMu.RUnlock()
	return service.outcomeBuilder
}

func (service *Service) AttachRetryNodeVerifier(verifier RetryNodeVerifier) {
	if service == nil {
		return
	}
	service.outcomeMu.Lock()
	service.retryNodeVerifier = verifier
	service.outcomeMu.Unlock()
}

func (service *Service) retryNodeVerifierSnapshot() RetryNodeVerifier {
	service.outcomeMu.RLock()
	defer service.outcomeMu.RUnlock()
	return service.retryNodeVerifier
}

func normalizeEngineOptions(options EngineOptions) EngineOptions {
	if options.GlobalSlotLimit <= 0 {
		options.GlobalSlotLimit = 4
	}
	if options.PerProviderSlotLimit <= 0 {
		options.PerProviderSlotLimit = 2
	}
	if options.MaxPollWorkers <= 0 {
		options.MaxPollWorkers = 8
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	if options.After == nil {
		options.After = time.After
	}
	if options.TextBatchInterval <= 0 {
		options.TextBatchInterval = 60 * time.Millisecond
	}
	if options.CancelVerifyWindow <= 0 {
		options.CancelVerifyWindow = 15 * time.Second
	}
	if options.PollMaxFailCount <= 0 {
		options.PollMaxFailCount = 5
	}
	if options.TextStreamTimeout <= 0 {
		options.TextStreamTimeout = 30 * time.Minute
	}
	if options.DownloadAttemptTimeout <= 0 {
		options.DownloadAttemptTimeout = 5 * time.Minute
	}
	return options
}

func (service *Service) Start(ctx context.Context, options EngineOptions) error {
	if service == nil || service.tasks == nil {
		return fmt.Errorf("generation: task engine is unavailable")
	}
	if service.store == nil {
		return fmt.Errorf("generation: task engine requires a store")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	engine := service.tasks
	engine.mu.Lock()
	if engine.started || engine.starting {
		engine.mu.Unlock()
		return fmt.Errorf("generation: task engine already started")
	}
	if engine.closed {
		engine.mu.Unlock()
		return fmt.Errorf("generation: task engine is closed")
	}
	engine.starting = true
	engine.options = normalizeEngineOptions(options)
	engine.ctx, engine.cancel = context.WithCancel(ctx)
	engine.mu.Unlock()

	if err := engine.reconcileOnStartup(ctx, service.isReadOnlyProtected()); err != nil {
		engine.mu.Lock()
		engine.starting = false
		if engine.cancel != nil {
			engine.cancel()
		}
		engine.ctx, engine.cancel = nil, nil
		engine.mu.Unlock()
		return err
	}

	engine.mu.Lock()
	if engine.closed {
		if engine.cancel != nil {
			engine.cancel()
		}
		engine.ctx, engine.cancel = nil, nil
		engine.starting = false
		engine.mu.Unlock()
		return fmt.Errorf("generation: task engine is closed")
	}
	engine.started = true
	engine.starting = false
	engine.dispatcherDone = make(chan struct{})
	engine.textHub.start(engine.options.Hooks)
	engine.wg.Add(3)
	go func() {
		defer engine.wg.Done()
		engine.dispatchLoop()
	}()
	go func() {
		defer engine.wg.Done()
		engine.controlLoop()
	}()
	go func() {
		defer engine.wg.Done()
		engine.archiveLoop()
	}()
	engine.mu.Unlock()
	engine.WakeDispatch()
	return nil
}

func (engine *taskEngine) WakeDispatch() {
	if engine == nil {
		return
	}
	engine.mu.Lock()
	closed := engine.closed
	dispatchNotify := engine.dispatchNotify
	controlWake := engine.controlWakeCh
	archiveNotify := engine.archiveNotify
	engine.mu.Unlock()
	if closed {
		return
	}
	for _, notify := range []chan struct{}{dispatchNotify, controlWake, archiveNotify} {
		if notify == nil {
			continue
		}
		select {
		case notify <- struct{}{}:
		default:
		}
	}
}

func (engine *taskEngine) nowMs() int64 {
	now := time.Now
	if engine.options.Now != nil {
		now = engine.options.Now
	}
	return now().UnixMilli()
}

func (engine *taskEngine) after(duration time.Duration) <-chan time.Time {
	after := engine.options.After
	if after == nil {
		after = time.After
	}
	return after(duration)
}

func (engine *taskEngine) textStreamTimeout() time.Duration {
	if engine.options.TextStreamTimeout > 0 {
		return engine.options.TextStreamTimeout
	}
	return 30 * time.Minute
}

func (engine *taskEngine) downloadAttemptTimeout() time.Duration {
	if engine.options.DownloadAttemptTimeout > 0 {
		return engine.options.DownloadAttemptTimeout
	}
	return 5 * time.Minute
}

func (engine *taskEngine) waitCtx(ctx context.Context, duration time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if duration <= 0 {
		return nil
	}
	select {
	case <-engine.after(duration):
		return ctx.Err()
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (engine *taskEngine) dispatchLoop() {
	defer close(engine.dispatcherDone)
	ctx := engine.ctx
	for {
		select {
		case <-ctx.Done():
			return
		case <-engine.dispatchNotify:
		}
		for engine.dispatchOnce(ctx) {
			if ctx.Err() != nil {
				return
			}
		}
	}
}

func (engine *taskEngine) dispatchOnce(ctx context.Context) bool {
	protected := engine.service.isReadOnlyProtected()
	engine.mu.Lock()
	if engine.closed || engine.paused || protected || ctx.Err() != nil ||
		engine.globalActive >= engine.options.GlobalSlotLimit {
		engine.mu.Unlock()
		return false
	}
	engine.mu.Unlock()

	rows, err := engine.service.store.Query(ctx, `SELECT id,-1 AS candidate_index,provider_id,node_kind,created_at
		FROM generation_tasks WHERE status=? AND execution_mode != ?
		UNION ALL
		SELECT c.task_id AS id,c.candidate_index,t.provider_id,t.node_kind,c.created_at
		FROM generation_task_candidates c
		JOIN generation_tasks t ON t.id=c.task_id
		WHERE t.execution_mode=? AND c.status=?
		ORDER BY created_at ASC,id ASC,candidate_index ASC LIMIT 64`,
		string(TaskStatusPending), string(ExecutionModeFanout),
		string(ExecutionModeFanout), string(TaskStatusPending),
	)
	if err != nil || len(rows.Values) == 0 {
		return false
	}
	candidates := make([]pendingCandidate, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 5 {
			continue
		}
		id, idOK := row[0].(string)
		candidateIndex, indexOK := row[1].(int64)
		providerID, providerOK := row[2].(string)
		nodeKind, kindOK := row[3].(string)
		if !idOK || !indexOK || !providerOK || !kindOK || id == "" {
			continue
		}
		candidates = append(candidates, pendingCandidate{
			id: id, candidateIndex: int(candidateIndex), providerID: providerID, nodeKind: nodeKind,
		})
	}
	dispatched := false
	for _, candidate := range candidates {
		execKey := taskExecKey(candidate.id)
		if candidate.candidateIndex >= 0 {
			execKey = candidateExecKey(candidate.id, candidate.candidateIndex)
		}
		execCtx, exec, releaseSlot, ok := engine.tryClaimSlotAndRegister(
			execKey, candidate.id, candidate.candidateIndex, candidate.providerID, execStageClaiming,
		)
		if !ok {
			if engine.isGlobalFullOrPaused() {
				return dispatched
			}
			continue
		}
		dispatched = true
		engine.wg.Add(1)
		go func(candidate pendingCandidate, execCtx context.Context, exec *activeExecution, releaseSlot func()) {
			defer engine.wg.Done()
			engine.runClaimedTask(execCtx, exec, releaseSlot, candidate)
		}(candidate, execCtx, exec, releaseSlot)
	}
	return dispatched
}

func (engine *taskEngine) isGlobalFullOrPaused() bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.closed || engine.paused || engine.globalActive >= engine.options.GlobalSlotLimit
}

func (engine *taskEngine) tryClaimSlotAndRegister(
	execKey, taskID string,
	candidateIndex int,
	providerID string,
	initialStage execStage,
) (context.Context, *activeExecution, func(), bool) {
	protected := engine.service.isReadOnlyProtected()
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.closed || engine.paused || protected || engine.activeExec[execKey] != nil ||
		engine.globalActive >= engine.options.GlobalSlotLimit ||
		engine.providerActive[providerID] >= engine.options.PerProviderSlotLimit {
		return nil, nil, nil, false
	}
	ctx, exec, releaseSlot := engine.registerExecLocked(execKey, taskID, candidateIndex, providerID, initialStage)
	return ctx, exec, releaseSlot, true
}

// registerExecLocked 要求调用方持有 engine.mu 且已校验暂停/关闭/槽位与 activeExec
func (engine *taskEngine) registerExecLocked(
	execKey, taskID string,
	candidateIndex int,
	providerID string,
	initialStage execStage,
) (context.Context, *activeExecution, func()) {
	engine.globalActive++
	engine.providerActive[providerID]++
	ctx, cancel := context.WithCancel(engine.ctx)
	exec := &activeExecution{
		execKey: execKey, taskID: taskID, candidateIndex: candidateIndex,
		providerID: providerID, stage: initialStage,
		cancel: cancel, done: make(chan struct{}),
	}
	engine.activeExec[execKey] = exec
	var once sync.Once
	releaseSlot := func() {
		once.Do(func() {
			engine.mu.Lock()
			engine.globalActive--
			engine.providerActive[providerID]--
			if engine.providerActive[providerID] <= 0 {
				delete(engine.providerActive, providerID)
			}
			engine.mu.Unlock()
			engine.WakeDispatch()
		})
	}
	return ctx, exec, releaseSlot
}

// claimArchiveEntry 原子扫描归档队列：跳过在途候选与满槽供应商，避免单个满槽供应商造成队头阻塞
func (engine *taskEngine) claimArchiveEntry() (archiveEntry, context.Context, *activeExecution, func(), bool) {
	protected := engine.service.isReadOnlyProtected()
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.closed || engine.paused || protected || engine.globalActive >= engine.options.GlobalSlotLimit {
		return archiveEntry{}, nil, nil, nil, false
	}
	if len(engine.archiveQueue) == 0 {
		return archiveEntry{}, nil, nil, nil, false
	}
	kept := engine.archiveQueue[:0]
	var claimedEntry archiveEntry
	var claimedCtx context.Context
	var claimedExec *activeExecution
	var claimedRelease func()
	for _, entry := range engine.archiveQueue {
		key := candidateExecKey(entry.taskID, entry.candidateIndex)
		if engine.activeExec[key] != nil {
			delete(engine.archiveQueued, key)
			continue
		}
		if claimedRelease == nil &&
			engine.providerActive[entry.providerID] < engine.options.PerProviderSlotLimit {
			engine.forgetArchiveQueuedLocked(key)
			claimedEntry = entry
			claimedCtx, claimedExec, claimedRelease = engine.registerExecLocked(
				key, entry.taskID, entry.candidateIndex, entry.providerID, execStageArchivingRemote,
			)
			continue
		}
		kept = append(kept, entry)
	}
	engine.archiveQueue = kept
	if claimedRelease == nil {
		return archiveEntry{}, nil, nil, nil, false
	}
	return claimedEntry, claimedCtx, claimedExec, claimedRelease, true
}

func (engine *taskEngine) forgetArchiveQueuedLocked(execKey string) {
	delete(engine.archiveQueued, execKey)
}

func (engine *taskEngine) transitionExecStage(
	execKey string,
	nextStage execStage,
	allowWhilePaused bool,
) (context.Context, error) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.closed || (!allowWhilePaused && engine.paused) {
		return nil, ErrTaskEnginePaused
	}
	exec := engine.activeExec[execKey]
	if exec == nil {
		return nil, ErrTaskEnginePaused
	}
	nextCtx, nextCancel := context.WithCancel(engine.ctx)
	oldCancel := exec.cancel
	exec.stage = nextStage
	exec.cancel = nextCancel
	if oldCancel != nil {
		oldCancel()
	}
	return nextCtx, nil
}

// beginTextStreaming 在同一把 engine.mu 内完成执行阶段切换与会话登记，杜绝 PauseForQuit 快照漏掉刚启动的文本流
func (engine *taskEngine) beginTextStreaming(
	taskID string,
	session *textStreamSession,
) (context.Context, context.CancelFunc, error) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.closed || engine.paused {
		return nil, nil, ErrTaskEnginePaused
	}
	exec := engine.activeExec[taskID]
	if exec == nil {
		return nil, nil, ErrTaskEnginePaused
	}
	nextCtx, nextCancel := context.WithCancel(engine.ctx)
	oldCancel := exec.cancel
	exec.stage = execStageTextStreaming
	exec.cancel = nextCancel
	if oldCancel != nil {
		oldCancel()
	}
	streamCtx, streamCancel := context.WithTimeout(nextCtx, engine.textStreamTimeout())
	session.streamCancel = streamCancel
	if engine.textStreams == nil {
		engine.textStreams = map[string]*textStreamSession{}
	}
	engine.textStreams[taskID] = session
	return streamCtx, streamCancel, nil
}

func (engine *taskEngine) unregisterExec(execKey string, exec *activeExecution) {
	engine.mu.Lock()
	if engine.activeExec[execKey] == exec {
		delete(engine.activeExec, execKey)
	}
	if exec.cancel != nil {
		exec.cancel()
	}
	close(exec.done)
	engine.mu.Unlock()
}

func (engine *taskEngine) cancelExec(exec *activeExecution) {
	if exec == nil {
		return
	}
	engine.mu.Lock()
	cancel := exec.cancel
	engine.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// cancelPreUploadExecs 仅取消仍处于 claiming/pre_upload 阶段的候选，绝不误取消已跨入 ambiguous 计费边界的候选
func (engine *taskEngine) cancelPreUploadExecs(taskID string, indices []int) {
	if len(indices) == 0 {
		return
	}
	engine.mu.Lock()
	var cancels []context.CancelFunc
	for _, idx := range indices {
		exec := engine.activeExec[candidateExecKey(taskID, idx)]
		if exec != nil && (exec.stage == execStageClaiming || exec.stage == execStagePreUpload) && exec.cancel != nil {
			cancels = append(cancels, exec.cancel)
		}
	}
	engine.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (engine *taskEngine) isExecActive(execKey string) bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.activeExec[execKey] != nil
}

func (engine *taskEngine) isExecActiveForTask(taskID string) bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	for key := range engine.activeExec {
		if isExecKeyForTask(key, taskID) {
			return true
		}
	}
	return false
}

func (engine *taskEngine) runClaimedTask(
	ctx context.Context,
	exec *activeExecution,
	releaseSlot func(),
	candidate pendingCandidate,
) {
	defer func() {
		releaseSlot()
		engine.unregisterExec(exec.execKey, exec)
	}()
	claimed := false
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		record, err := engine.service.loadTaskRecord(writeCtx, candidate.id)
		if err != nil {
			return err
		}
		now := engine.nowMs()
		if candidate.candidateIndex >= 0 {
			if record.ExecutionMode != ExecutionModeFanout {
				return nil
			}
			pos := candidateIndexIn(record.Candidates, candidate.candidateIndex)
			if pos < 0 || record.Candidates[pos].Status != TaskStatusPending {
				return nil
			}
			candidates := cloneCandidateRecords(record.Candidates)
			candidates[pos].Status = TaskStatusSubmitting
			candidates[pos].UpdatedAt = now
			stmts, _, err := buildCandidateCommitStatements(record, candidates, []int{pos}, now)
			if err != nil {
				return err
			}
			if _, err := engine.service.store.Transaction(writeCtx, stmts); err != nil {
				return err
			}
			claimed = true
			return nil
		}
		if record.Status != TaskStatusPending {
			return nil
		}
		if len(record.Candidates) == 0 {
			results, err := engine.service.store.Transaction(writeCtx, []sqlite.Statement{{
				SQL:  `UPDATE generation_tasks SET status=?, updated_at=? WHERE id=? AND status=?`,
				Args: []any{string(TaskStatusSubmitting), now, candidate.id, string(TaskStatusPending)},
			}})
			if err != nil {
				return err
			}
			claimed = len(results) > 0 && results[0].Changes == 1
			return nil
		}
		candidates := cloneCandidateRecords(record.Candidates)
		changed := make([]int, 0, len(candidates))
		for i := range candidates {
			if isTerminalStatus(candidates[i].Status) {
				continue
			}
			if candidates[i].Status != TaskStatusPending {
				return nil
			}
			candidates[i].Status = TaskStatusSubmitting
			candidates[i].UpdatedAt = now
			changed = append(changed, i)
		}
		if len(changed) == 0 {
			return nil
		}
		stmts, _, err := buildCandidateCommitStatements(record, candidates, changed, now)
		if err != nil {
			return err
		}
		if _, err := engine.service.store.Transaction(writeCtx, stmts); err != nil {
			return err
		}
		claimed = true
		return nil
	})
	if err != nil || !claimed {
		return
	}
	if hooks := engine.options.Hooks; hooks != nil && hooks.OnTaskClaimed != nil {
		hooks.OnTaskClaimed(ctx, candidate.id, candidate.providerID)
	}
	if ctx.Err() != nil || engine.isPaused() || engine.isClosed() {
		engine.settleClaimedBeforeStart(candidate.id, candidate.nodeKind, candidate.candidateIndex)
		return
	}
	if candidate.nodeKind == NodeKindText {
		engine.runTextTask(ctx, candidate)
		return
	}
	targetIndex := 0
	if candidate.candidateIndex >= 0 {
		targetIndex = candidate.candidateIndex
	}
	if engine.dispatchMediaCandidate(ctx, exec, releaseSlot, candidate.id, targetIndex) {
		return
	}
	engine.settleUnwiredFailure(candidate.id, candidate.candidateIndex)
}

func (engine *taskEngine) settleClaimedBeforeStart(taskID, nodeKind string, candidateIndex int) {
	readCtx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	defer cancel()
	record, err := engine.service.loadTaskRecord(readCtx, taskID)
	if err != nil {
		return
	}
	if nodeKind == NodeKindText {
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: CodeTextStreamInterrupted}, "")
		return
	}
	if candidateIndex >= 0 {
		engine.settleCandidateTerminal(
			record.ID, candidateIndex, []TaskStatus{TaskStatusSubmitting}, "",
			TaskStatusFailed, SubmitEvidenceNotSent, CodeLocalQueuedInterrupted, nil,
		)
		return
	}
	engine.settleSubmitFailure(record, SubmitEvidenceNotSent, &TaskError{Code: CodeLocalQueuedInterrupted})
}

func (engine *taskEngine) settleUnwiredFailure(taskID string, candidateIndex int) {
	service := engine.service
	var updated TaskSummary
	changed := false
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		record, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		now := engine.nowMs()
		if candidateIndex >= 0 && len(record.Candidates) > 0 {
			pos := candidateIndexIn(record.Candidates, candidateIndex)
			if pos < 0 || record.Candidates[pos].Status != TaskStatusSubmitting ||
				record.Candidates[pos].SubmitEvidence != SubmitEvidenceNotSent {
				return nil
			}
			candidates := cloneCandidateRecords(record.Candidates)
			candidates[pos].Status = TaskStatusFailed
			candidates[pos].SubmitEvidence = SubmitEvidenceNotSent
			candidates[pos].ErrorCode = CodeExecutionDriverUnavailable
			candidates[pos].ErrorParams = map[string]string{}
			candidates[pos].NextPollAt = 0
			candidates[pos].PollFailCount = 0
			candidates[pos].FinishedAt = now
			candidates[pos].UpdatedAt = now
			stmts, agg, err := buildCandidateCommitStatements(record, candidates, []int{pos}, now)
			if err != nil {
				return err
			}
			if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
				return err
			}
			applyAggregateToRecord(&record, agg, candidates)
			updated = service.presentTaskSummaryCtx(writeCtx, record)
			changed = true
			return nil
		}
		if record.Status != TaskStatusSubmitting {
			return nil
		}
		if record.NodeKind == NodeKindText {
			if record.SubmitEvidence != SubmitEvidenceNotSent {
				return nil
			}
			const match = `status='submitting' AND submit_evidence='not_sent'`
			results, err := service.store.Transaction(writeCtx, []sqlite.Statement{
				{
					SQL: `DELETE FROM generation_task_inputs
						WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND ` + match + `)`,
					Args: []any{taskID, taskID},
				},
				{
					SQL: `UPDATE generation_tasks
						SET status=?, submit_evidence=?, error_code=?, error_params='{}',
							next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
						WHERE id=? AND ` + match,
					Args: []any{
						string(TaskStatusFailed), string(SubmitEvidenceNotSent),
						CodeExecutionDriverUnavailable, now, now, taskID,
					},
				},
			})
			if err != nil {
				return err
			}
			if len(results) < 2 || results[1].Changes != 1 {
				return nil
			}
			record.Status = TaskStatusFailed
			record.SubmitEvidence = SubmitEvidenceNotSent
			record.ErrorCode = CodeExecutionDriverUnavailable
			record.ErrorParams = map[string]string{}
			record.NextPollAt = 0
			record.PollFailCount = 0
			record.FinishedAt = now
			record.UpdatedAt = now
			updated = service.presentTaskSummary(record)
			changed = true
			return nil
		}
		if len(record.Candidates) == 0 {
			return nil
		}
		candidates := cloneCandidateRecords(record.Candidates)
		changedIdx := make([]int, 0, len(candidates))
		for i := range candidates {
			if candidates[i].Status != TaskStatusSubmitting || candidates[i].SubmitEvidence != SubmitEvidenceNotSent {
				continue
			}
			candidates[i].Status = TaskStatusFailed
			candidates[i].SubmitEvidence = SubmitEvidenceNotSent
			candidates[i].ErrorCode = CodeExecutionDriverUnavailable
			candidates[i].ErrorParams = map[string]string{}
			candidates[i].NextPollAt = 0
			candidates[i].PollFailCount = 0
			candidates[i].FinishedAt = now
			candidates[i].UpdatedAt = now
			changedIdx = append(changedIdx, i)
		}
		if len(changedIdx) == 0 {
			return nil
		}
		stmts, agg, err := buildCandidateCommitStatements(record, candidates, changedIdx, now)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(writeCtx, stmts); err != nil {
			return err
		}
		applyAggregateToRecord(&record, agg, candidates)
		updated = service.presentTaskSummaryCtx(writeCtx, record)
		changed = true
		return nil
	})
	if err != nil || !changed {
		return
	}
	service.publishTask(updated, "updated", false)
}

func (engine *taskEngine) lockTask(taskID string) func() {
	engine.mu.Lock()
	entry := engine.taskLocks[taskID]
	if entry == nil {
		entry = &taskMutexEntry{}
		engine.taskLocks[taskID] = entry
	}
	entry.refs++
	engine.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		engine.mu.Lock()
		entry.refs--
		if entry.refs == 0 && engine.taskLocks[taskID] == entry {
			delete(engine.taskLocks, taskID)
		}
		engine.mu.Unlock()
	}
}

func (service *Service) Close() error {
	if service == nil || service.tasks == nil {
		return nil
	}
	engine := service.tasks
	engine.mu.Lock()
	if engine.closed {
		engine.mu.Unlock()
		return nil
	}
	engine.closed = true
	cancel := engine.cancel
	done := engine.dispatcherDone
	engine.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
	engine.wg.Wait()
	engine.mu.Lock()
	clear(engine.preUploads)
	engine.mu.Unlock()
	engine.textHub.close()
	if service.requestHTTPClient != nil {
		service.requestHTTPClient.CloseIdleConnections()
	}
	if service.textHTTPClient != nil {
		service.textHTTPClient.CloseIdleConnections()
	}
	return nil
}
