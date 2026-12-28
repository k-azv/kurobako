package generation

import (
	"context"
	"fmt"
	"runtime"
	"slices"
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
	execKey     string
	taskID      string
	batchID     string
	waveTaskIDs []string
	providerID  string
	stage       execStage
	cancel      context.CancelFunc
	done        chan struct{}
	graceExp    atomic.Bool
}

type taskMutexEntry struct {
	mu   sync.Mutex
	refs int
}

type pendingTask struct {
	id         string
	batchID    string
	batchIndex int
	providerID string
	nodeKind   string
	maxBatch   int
}

type taskEngine struct {
	service *Service

	mu                  sync.Mutex
	starting            bool
	started             bool
	closed              bool
	paused              bool
	ctx                 context.Context
	cancel              context.CancelFunc
	options             EngineOptions
	globalActive        int
	providerActive      map[string]int
	activeExec          map[string]*activeExecution
	taskLocks           map[string]*taskMutexEntry
	preUploads          map[string]*taskPreUploadState
	textStreams         map[string]*textStreamSession
	textHub             *textStreamHub
	dispatchNotify      chan struct{}
	dispatcherDone      chan struct{}
	controlWakeCh       chan struct{}
	pollDoneCh          chan struct{}
	archiveNotify       chan struct{}
	pollInflight        map[string]bool
	archiveQueue        []archiveEntry
	archiveQueued       map[string]bool
	pendingArchive      map[string]archiveEntry
	activeDownloads     map[string]context.CancelFunc
	localActive         int
	localActiveExec     map[string]*localExecution
	localDispatchNotify chan struct{}
	localDispatcherDone chan struct{}
	localProgressSeq    map[string]uint64
	wg                  sync.WaitGroup
}

func newTaskEngine(service *Service) *taskEngine {
	return &taskEngine{
		service:             service,
		providerActive:      map[string]int{},
		activeExec:          map[string]*activeExecution{},
		taskLocks:           map[string]*taskMutexEntry{},
		preUploads:          map[string]*taskPreUploadState{},
		textStreams:         map[string]*textStreamSession{},
		textHub:             newTextStreamHub(),
		dispatchNotify:      make(chan struct{}, 1),
		controlWakeCh:       make(chan struct{}, 1),
		pollDoneCh:          make(chan struct{}, 1),
		archiveNotify:       make(chan struct{}, 1),
		pollInflight:        map[string]bool{},
		archiveQueued:       map[string]bool{},
		pendingArchive:      map[string]archiveEntry{},
		activeDownloads:     map[string]context.CancelFunc{},
		localActiveExec:     map[string]*localExecution{},
		localDispatchNotify: make(chan struct{}, 1),
		localProgressSeq:    map[string]uint64{},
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

func (service *Service) AttachLiveNodeLister(lister LiveNodeLister) {
	if service == nil {
		return
	}
	service.outcomeMu.Lock()
	service.liveNodeLister = lister
	service.outcomeMu.Unlock()
}

func (service *Service) liveNodeListerSnapshot() LiveNodeLister {
	service.outcomeMu.RLock()
	defer service.outcomeMu.RUnlock()
	return service.liveNodeLister
}

func normalizeEngineOptions(options EngineOptions) EngineOptions {
	if options.GlobalSlotLimit <= 0 {
		options.GlobalSlotLimit = 4
	}
	if options.PerProviderSlotLimit <= 0 {
		options.PerProviderSlotLimit = 2
	}
	if options.LocalSlotLimit <= 0 {
		half := runtime.NumCPU() / 2
		if half < 1 {
			half = 1
		} else if half > 2 {
			half = 2
		}
		options.LocalSlotLimit = half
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
	engine.localDispatcherDone = make(chan struct{})
	engine.textHub.start(engine.options.Hooks)
	engine.wg.Add(4)
	go func() {
		defer engine.wg.Done()
		engine.dispatchLoop()
	}()
	go func() {
		defer engine.wg.Done()
		engine.localDispatchLoop()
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
	localDispatchNotify := engine.localDispatchNotify
	controlWake := engine.controlWakeCh
	archiveNotify := engine.archiveNotify
	engine.mu.Unlock()
	if closed {
		return
	}
	for _, notify := range []chan struct{}{dispatchNotify, localDispatchNotify, controlWake, archiveNotify} {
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

	rows, err := engine.service.store.Query(ctx, `SELECT id,batch_id,batch_index,provider_id,node_kind,
		CASE WHEN batch_id != '' AND node_kind != 'text' THEN COALESCE(json_extract(execution_snapshot_json, '$.binding'), '') ELSE '' END
		FROM generation_tasks
		WHERE driver_kind='cloud' AND status=?
		ORDER BY created_at ASC,batch_id ASC,batch_index ASC,id ASC LIMIT 64`,
		string(TaskStatusPending),
	)
	if err != nil || len(rows.Values) == 0 {
		return false
	}
	pending := make([]pendingTask, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 6 {
			continue
		}
		id, idOK := row[0].(string)
		batchID, batchOK := row[1].(string)
		batchIndex, indexOK := row[2].(int64)
		providerID, providerOK := row[3].(string)
		nodeKind, kindOK := row[4].(string)
		binding, bindingOK := row[5].(string)
		if !idOK || !batchOK || !indexOK || !providerOK || !kindOK || !bindingOK || id == "" {
			continue
		}
		maxBatch := 1
		if batchID != "" && nodeKind != NodeKindText {
			maxBatch = engine.service.maxNativeBatchForBinding(nodeKind, binding)
		}
		pending = append(pending, pendingTask{
			id: id, batchID: batchID, batchIndex: int(batchIndex),
			providerID: providerID, nodeKind: nodeKind, maxBatch: maxBatch,
		})
	}
	dispatched := false
	seenCoalesceBatch := map[string]bool{}
	for _, item := range pending {
		coalesce := item.batchID != "" && item.maxBatch > 1 && item.nodeKind != NodeKindText
		if coalesce && (seenCoalesceBatch[item.batchID] || engine.isCoalescingBatchClaiming(item.batchID)) {
			continue
		}
		execCtx, exec, releaseSlot, ok := engine.tryClaimSlotAndRegister(
			item.id, item.id, item.batchID, item.providerID, execStageClaiming,
		)
		if !ok {
			if engine.isGlobalFullOrPaused() {
				return dispatched
			}
			continue
		}
		if coalesce {
			seenCoalesceBatch[item.batchID] = true
		}
		dispatched = true
		engine.wg.Add(1)
		go func(item pendingTask, execCtx context.Context, exec *activeExecution, releaseSlot func()) {
			defer engine.wg.Done()
			engine.runClaimedTask(execCtx, exec, releaseSlot, item)
		}(item, execCtx, exec, releaseSlot)
	}
	return dispatched
}

func (engine *taskEngine) isCoalescingBatchClaiming(batchID string) bool {
	if batchID == "" {
		return false
	}
	engine.mu.Lock()
	defer engine.mu.Unlock()
	for _, exec := range engine.activeExec {
		if exec.batchID == batchID && exec.stage == execStageClaiming {
			return true
		}
	}
	return false
}

func (engine *taskEngine) setExecWaveTaskIDs(exec *activeExecution, waveIDs []string) {
	if exec == nil {
		return
	}
	engine.mu.Lock()
	exec.waveTaskIDs = slices.Clone(waveIDs)
	engine.mu.Unlock()
}

func (engine *taskEngine) execWaveTaskIDs(exec *activeExecution) []string {
	if exec == nil {
		return nil
	}
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return slices.Clone(exec.waveTaskIDs)
}

func (engine *taskEngine) isGlobalFullOrPaused() bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.closed || engine.paused || engine.globalActive >= engine.options.GlobalSlotLimit
}

func (engine *taskEngine) tryClaimSlotAndRegister(
	execKey, taskID, batchID, providerID string,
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
	ctx, exec, releaseSlot := engine.registerExecLocked(execKey, taskID, batchID, providerID, initialStage)
	return ctx, exec, releaseSlot, true
}

// registerExecLocked 要求调用方持有 engine.mu 且已校验暂停/关闭/槽位与 activeExec
func (engine *taskEngine) registerExecLocked(
	execKey, taskID, batchID, providerID string,
	initialStage execStage,
) (context.Context, *activeExecution, func()) {
	engine.globalActive++
	engine.providerActive[providerID]++
	ctx, cancel := context.WithCancel(engine.ctx)
	exec := &activeExecution{
		execKey: execKey, taskID: taskID, batchID: batchID,
		waveTaskIDs: []string{taskID},
		providerID:  providerID, stage: initialStage,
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

// claimArchiveEntry 原子扫描归档队列：跳过在途任务与满槽供应商，避免单个满槽供应商造成队头阻塞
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
	var (
		claimedEntry   archiveEntry
		claimedCtx     context.Context
		claimedExec    *activeExecution
		claimedRelease func()
	)
	for _, entry := range engine.archiveQueue {
		key := entry.taskID
		if engine.activeExec[key] != nil {
			delete(engine.archiveQueued, key)
			continue
		}
		if claimedRelease == nil &&
			engine.providerActive[entry.providerID] < engine.options.PerProviderSlotLimit {
			delete(engine.archiveQueued, key)
			claimedEntry = entry
			claimedCtx, claimedExec, claimedRelease = engine.registerExecLocked(
				key, entry.taskID, entry.batchID, entry.providerID, execStageArchivingRemote,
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

func (engine *taskEngine) rekeyExec(exec *activeExecution, newKey string) string {
	if exec == nil {
		return newKey
	}
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if newKey == "" || exec.execKey == newKey || engine.activeExec[newKey] != nil {
		return exec.execKey
	}
	if engine.activeExec[exec.execKey] == exec {
		delete(engine.activeExec, exec.execKey)
		exec.execKey = newKey
		exec.taskID = newKey
		engine.activeExec[newKey] = exec
	}
	return exec.execKey
}

func (engine *taskEngine) unregisterExec(exec *activeExecution) {
	if exec == nil {
		return
	}
	notifyArchive := false
	engine.mu.Lock()
	execKey := exec.execKey
	if engine.activeExec[execKey] == exec {
		delete(engine.activeExec, execKey)
		if exec.cancel != nil {
			exec.cancel()
		}
		close(exec.done)
	}
	if entry, ok := engine.pendingArchive[execKey]; ok {
		delete(engine.pendingArchive, execKey)
		if !engine.closed && !engine.paused && !engine.archiveQueued[execKey] && engine.activeExec[execKey] == nil {
			engine.archiveQueued[execKey] = true
			engine.archiveQueue = append(engine.archiveQueue, entry)
			notifyArchive = true
		}
	}
	engine.mu.Unlock()
	if notifyArchive {
		engine.signalArchive()
	}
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

// cancelPreUploadExecs 仅取消仍处于 claiming/pre_upload 阶段的执行，绝不误取消已跨入 ambiguous 计费边界的请求
func (engine *taskEngine) cancelPreUploadExecs(taskIDs []string) {
	if len(taskIDs) == 0 {
		return
	}
	engine.mu.Lock()
	var cancels []context.CancelFunc
	for _, exec := range engine.activeExec {
		if exec.stage != execStageClaiming && exec.stage != execStagePreUpload {
			continue
		}
		if exec.cancel == nil {
			continue
		}
		matched := slices.Contains(taskIDs, exec.taskID)
		if !matched {
			for _, id := range exec.waveTaskIDs {
				if slices.Contains(taskIDs, id) {
					matched = true
					break
				}
			}
		}
		if matched {
			cancels = append(cancels, exec.cancel)
		}
	}
	engine.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (engine *taskEngine) isExecActiveForTask(taskID string) bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.activeExec[taskID] != nil {
		return true
	}
	for _, exec := range engine.activeExec {
		if slices.Contains(exec.waveTaskIDs, taskID) {
			return true
		}
	}
	return false
}

func (engine *taskEngine) runClaimedTask(
	ctx context.Context,
	exec *activeExecution,
	releaseSlot func(),
	item pendingTask,
) {
	defer func() {
		releaseSlot()
		engine.unregisterExec(exec)
	}()
	claimed := false
	coalesce := item.batchID != "" && item.maxBatch > 1 && item.nodeKind != NodeKindText
	var waveIDs []string
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		now := engine.nowMs()
		if !coalesce {
			results, err := engine.service.store.Transaction(writeCtx, []sqlite.Statement{{
				SQL:  `UPDATE generation_tasks SET status=?, updated_at=? WHERE id=? AND driver_kind='cloud' AND status=?`,
				Args: []any{string(TaskStatusSubmitting), now, item.id, string(TaskStatusPending)},
			}})
			if err != nil {
				return err
			}
			if len(results) > 0 && results[0].Changes == 1 {
				waveIDs = []string{item.id}
				claimed = true
			}
			return nil
		}
		rows, err := engine.service.store.Query(writeCtx, `SELECT id FROM generation_tasks
			WHERE batch_id != '' AND batch_id=? AND driver_kind='cloud' AND status='pending'
			ORDER BY batch_index ASC,id ASC LIMIT ?`, item.batchID, item.maxBatch)
		if err != nil {
			return err
		}
		ids := make([]string, 0, len(rows.Values))
		for _, row := range rows.Values {
			if len(row) != 1 {
				continue
			}
			if id, ok := row[0].(string); ok && id != "" {
				ids = append(ids, id)
			}
		}
		if len(ids) == 0 {
			return nil
		}
		stmts := make([]sqlite.Statement, len(ids))
		for i, id := range ids {
			stmts[i] = sqlite.Statement{
				SQL:  `UPDATE generation_tasks SET status=?, submit_evidence='not_sent', updated_at=? WHERE id=? AND driver_kind='cloud' AND status='pending'`,
				Args: []any{string(TaskStatusSubmitting), now, id},
			}
		}
		results, err := engine.service.store.Transaction(writeCtx, stmts)
		if err != nil {
			return err
		}
		if len(results) != len(stmts) {
			return errSubmitEvidenceCAS
		}
		for _, res := range results {
			if res.Changes != 1 {
				return errSubmitEvidenceCAS
			}
		}
		waveIDs = ids
		claimed = true
		return nil
	})
	if err != nil || !claimed || len(waveIDs) == 0 {
		return
	}
	engine.setExecWaveTaskIDs(exec, waveIDs)
	if coalesce && len(waveIDs) == item.maxBatch {
		engine.WakeDispatch()
	}
	if hooks := engine.options.Hooks; hooks != nil && hooks.OnTaskClaimed != nil {
		hooks.OnTaskClaimed(ctx, item.id, item.providerID)
	}
	if ctx.Err() != nil || engine.isPaused() || engine.isClosed() {
		engine.settleClaimedBeforeStart(waveIDs, item.nodeKind)
		return
	}
	if item.nodeKind == NodeKindText {
		engine.runTextTask(ctx, item)
		return
	}
	if engine.dispatchMediaWave(exec, releaseSlot, waveIDs) {
		return
	}
	engine.settleUnwiredFailure(waveIDs)
}

func (engine *taskEngine) settleClaimedBeforeStart(taskIDs []string, nodeKind string) {
	if len(taskIDs) == 0 {
		return
	}
	if nodeKind == NodeKindText {
		readCtx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
		record, err := engine.service.loadTaskRecord(readCtx, taskIDs[0])
		cancel()
		if err != nil {
			return
		}
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: CodeTextStreamInterrupted}, "")
		return
	}
	engine.settleWaveSubmitFailure(taskIDs, SubmitEvidenceNotSent, &TaskError{Code: CodeLocalQueuedInterrupted})
}

func (engine *taskEngine) settleUnwiredFailure(taskIDs []string) {
	if len(taskIDs) == 0 {
		return
	}
	service := engine.service
	var (
		updated   []TaskSummary
		reclaimed []string
	)
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		now := engine.nowMs()
		for _, taskID := range taskIDs {
			record, err := service.loadTaskRecord(writeCtx, taskID)
			if err != nil || record.Status != TaskStatusSubmitting || record.SubmitEvidence != SubmitEvidenceNotSent {
				continue
			}
			candidates := service.loadTaskInputAssetIDs(writeCtx, taskID)
			results, err := service.store.Transaction(writeCtx, []sqlite.Statement{
				{
					SQL: `DELETE FROM generation_task_inputs
						WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND status='submitting' AND submit_evidence='not_sent')`,
					Args: []any{taskID, taskID},
				},
				{
					SQL: `UPDATE generation_tasks
						SET status=?, submit_evidence=?, error_code=?, error_params='{}',
							next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
						WHERE id=? AND status='submitting' AND submit_evidence='not_sent'`,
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
				continue
			}
			reclaimed = append(reclaimed, service.reclaimReleasedInternalAssets(writeCtx, candidates)...)
			record.Status = TaskStatusFailed
			record.SubmitEvidence = SubmitEvidenceNotSent
			record.ErrorCode = CodeExecutionDriverUnavailable
			record.ErrorParams = map[string]string{}
			record.NextPollAt = 0
			record.PollFailCount = 0
			record.FinishedAt = now
			record.UpdatedAt = now
			updated = append(updated, service.presentTaskSummaryCtx(writeCtx, record))
		}
		return nil
	})
	if err != nil || len(updated) == 0 {
		return
	}
	service.publishDeletedAssets(reclaimed)
	service.publishTasksUpdated(updated, true)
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
	localDone := engine.localDispatcherDone
	engine.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
	if localDone != nil {
		<-localDone
	}
	engine.wg.Wait()
	engine.mu.Lock()
	clear(engine.preUploads)
	clear(engine.pendingArchive)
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
