package generation

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
)

type taskQueueEntry struct {
	id         string
	nodeID     string
	providerID string
	recover    bool
}

type taskJob struct {
	id         string
	nodeID     string
	providerID string
	ctx        context.Context
	cancel     context.CancelFunc
	done       chan struct{}
	commands   chan taskCommand
	refreshCh  chan taskCommand
	refresh    bool
	cancelOnly bool
	recover    bool
	submitting bool
	reply      chan taskCommandReply
}

type taskCommand struct {
	deadline time.Time
	reply    chan taskCommandReply
}

type taskCommandReply struct {
	task TaskSummary
	err  error
}

type taskEngine struct {
	service *Service

	mu               sync.Mutex
	starting         bool
	started          bool
	closed           bool
	paused           bool
	ctx              context.Context
	cancel           context.CancelFunc
	options          TaskEngineOptions
	queue            []taskQueueEntry
	queued           map[string]bool
	jobs             map[string]*taskJob
	providerActive   map[string]int
	nodeActive       map[string]int
	globalActive     int
	notify           chan struct{}
	mediaDrivers     map[string]Driver
	textDrivers      map[string]Driver
	driversSealed    bool
	dispatcherDone   chan struct{}
	submittingActive int
	submittingIdle   chan struct{}
	wg               sync.WaitGroup
}

func newTaskEngine(service *Service) *taskEngine {
	return &taskEngine{
		service:        service,
		queued:         map[string]bool{},
		jobs:           map[string]*taskJob{},
		providerActive: map[string]int{},
		nodeActive:     map[string]int{},
		notify:         make(chan struct{}, 1),
		mediaDrivers:   map[string]Driver{},
		textDrivers:    map[string]Driver{},
	}
}

// AttachAssets provides frozen-input reads and outcome file preparation for
// the task engine.
func (service *Service) AttachAssets(assetRecord *asset.Service) {
	if service == nil || service.tasks == nil {
		return
	}
	service.tasks.mu.Lock()
	defer service.tasks.mu.Unlock()
	service.assets = assetRecord
}

// AttachOutcomeStatementBuilder registers the node-side builder that appends
// node-domain statements to generation's archive transactions. The builder is
// invoked only while generation already holds Store.WithWrite; it builds
// statements for that transaction and publishes nothing itself.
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

func driverKey(left, right string) string {
	return left + "\x00" + right
}

func providerProtocol(provider Provider, nodeKind string) string {
	if nodeKind == NodeKindText && provider.Track == TrackMedia {
		return ProtocolOpenAIChat
	}
	return provider.Protocol
}

func (service *Service) RegisterMediaDriver(presetID, modelID string, driver Driver) error {
	if service == nil || service.tasks == nil {
		return ErrDriverConflict
	}
	if presetID == "" || modelID == "" || driver == nil {
		return fmt.Errorf("%w: media driver requires preset, model and implementation", ErrDriverConflict)
	}
	service.tasks.mu.Lock()
	defer service.tasks.mu.Unlock()
	if service.tasks.started || service.tasks.driversSealed {
		return fmt.Errorf("%w: registration is closed", ErrDriverConflict)
	}
	key := driverKey(presetID, modelID)
	if _, exists := service.tasks.mediaDrivers[key]; exists {
		return fmt.Errorf("%w: %s/%s", ErrDriverConflict, presetID, modelID)
	}
	service.tasks.mediaDrivers[key] = driver
	return nil
}

func (service *Service) RegisterTextDriver(protocol string, driver Driver) error {
	if service == nil || service.tasks == nil {
		return ErrDriverConflict
	}
	if !validTextProtocol(protocol) || driver == nil {
		return fmt.Errorf("%w: invalid text protocol or implementation", ErrDriverConflict)
	}
	service.tasks.mu.Lock()
	defer service.tasks.mu.Unlock()
	if service.tasks.started || service.tasks.driversSealed {
		return fmt.Errorf("%w: registration is closed", ErrDriverConflict)
	}
	if _, exists := service.tasks.textDrivers[protocol]; exists {
		return fmt.Errorf("%w: %s", ErrDriverConflict, protocol)
	}
	service.tasks.textDrivers[protocol] = driver
	return nil
}

func (engine *taskEngine) driverFor(provider Provider, nodeKind, modelID string) (Driver, bool) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if nodeKind == NodeKindText {
		protocol := providerProtocol(provider, nodeKind)
		driver, ok := engine.textDrivers[protocol]
		return driver, ok
	}
	driver, ok := engine.mediaDrivers[driverKey(provider.PresetID, modelID)]
	return driver, ok
}

// Start reconciles interrupted tasks, launches the dispatch loop, seals driver
// registration, and derives worker contexts from ctx. Recovery queries run
// before any queued task is dispatched. The engine runs until Close.
func (service *Service) Start(ctx context.Context, options TaskEngineOptions) error {
	if service == nil || service.tasks == nil {
		return fmt.Errorf("generation: task engine is unavailable")
	}
	if service.store == nil {
		return fmt.Errorf("generation: task engine requires a store")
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
	if ctx == nil {
		ctx = context.Background()
	}
	engine.options = normalizeTaskEngineOptions(options)
	engine.starting = true
	engine.driversSealed = true
	engine.mu.Unlock()

	if err := service.reconcileInterruptedTextTasks(ctx); err != nil {
		engine.mu.Lock()
		engine.starting = false
		engine.mu.Unlock()
		return err
	}

	changed, recoveries, err := service.scanInterruptedTasks(ctx)
	if err != nil {
		engine.mu.Lock()
		engine.starting = false
		engine.mu.Unlock()
		return err
	}
	for _, change := range changed {
		service.publishTask(change.summary, "updated", change.terminal)
	}

	engine.mu.Lock()
	if engine.closed {
		engine.starting = false
		engine.mu.Unlock()
		return fmt.Errorf("generation: task engine is closed")
	}
	engine.ctx, engine.cancel = context.WithCancel(ctx)
	engine.started = true
	engine.starting = false
	engine.dispatcherDone = make(chan struct{})
	for _, entry := range recoveries {
		if engine.queued[entry.id] {
			continue
		}
		engine.queued[entry.id] = true
		engine.queue = append(engine.queue, entry)
	}
	engine.mu.Unlock()
	select {
	case engine.notify <- struct{}{}:
	default:
	}

	engine.wg.Add(1)
	go func() {
		defer engine.wg.Done()
		engine.dispatchLoop()
	}()
	return nil
}

func normalizeTaskEngineOptions(options TaskEngineOptions) TaskEngineOptions {
	if options.MaxProviderTasks <= 0 {
		options.MaxProviderTasks = 2
	}
	if options.MaxGlobalTasks <= 0 {
		options.MaxGlobalTasks = 4
	}
	if options.PollInterval <= 0 {
		options.PollInterval = 500 * time.Millisecond
	}
	if options.RequestTimeout <= 0 {
		options.RequestTimeout = 20 * time.Second
	}
	if options.CancelTimeout <= 0 {
		options.CancelTimeout = 5 * time.Second
	}
	if options.DownloadTimeout <= 0 {
		options.DownloadTimeout = 30 * time.Second
	}
	return options
}

func (engine *taskEngine) enqueue(id, nodeID, providerID string) {
	engine.mu.Lock()
	if engine.closed || engine.queued[id] {
		engine.mu.Unlock()
		return
	}
	engine.queued[id] = true
	engine.queue = append(engine.queue, taskQueueEntry{id: id, nodeID: nodeID, providerID: providerID})
	engine.mu.Unlock()
	select {
	case engine.notify <- struct{}{}:
	default:
	}
}

func (engine *taskEngine) dispatchLoop() {
	defer close(engine.dispatcherDone)
	for {
		select {
		case <-engine.ctx.Done():
			return
		case <-engine.notify:
		}
		for {
			job := engine.tryStartNext()
			if job == nil {
				break
			}
			engine.wg.Add(1)
			go engine.runJob(job)
		}
	}
}

func (engine *taskEngine) tryStartNext() *taskJob {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.paused || engine.closed {
		return nil
	}
	for index := 0; index < len(engine.queue); {
		entry := engine.queue[index]
		if _, running := engine.jobs[entry.id]; running {
			engine.queue = append(engine.queue[:index], engine.queue[index+1:]...)
			delete(engine.queued, entry.id)
			continue
		}
		if engine.nodeActive[entry.nodeID] > 0 ||
			engine.providerActive[entry.providerID] >= engine.options.MaxProviderTasks ||
			engine.globalActive >= engine.options.MaxGlobalTasks {
			index++
			continue
		}
		jobCtx, cancel := context.WithCancel(engine.ctx)
		job := &taskJob{
			id: entry.id, nodeID: entry.nodeID, providerID: entry.providerID,
			ctx: jobCtx, cancel: cancel, done: make(chan struct{}),
			commands: make(chan taskCommand, 1), refreshCh: make(chan taskCommand, 1),
			recover: entry.recover,
		}
		if !entry.recover {
			job.submitting = true
			if engine.submittingActive == 0 {
				engine.submittingIdle = make(chan struct{})
			}
			engine.submittingActive++
		}
		engine.jobs[entry.id] = job
		engine.queued[entry.id] = false
		engine.nodeActive[entry.nodeID]++
		engine.providerActive[entry.providerID]++
		engine.globalActive++
		engine.queue = append(engine.queue[:index], engine.queue[index+1:]...)
		delete(engine.queued, entry.id)
		return job
	}
	return nil
}

func (engine *taskEngine) tryStartManual(task taskRecord, refresh, cancelOnly bool, initial *taskCommand) (*taskJob, error) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if !engine.started || engine.closed {
		return nil, ErrTaskEngineNotStarted
	}
	if engine.paused {
		return nil, ErrTaskEnginePaused
	}
	if _, exists := engine.jobs[task.ID]; exists {
		return nil, ErrTaskBusy
	}
	if engine.nodeActive[task.NodeID] > 0 ||
		engine.providerActive[task.ProviderID] >= engine.options.MaxProviderTasks ||
		engine.globalActive >= engine.options.MaxGlobalTasks {
		return nil, ErrTaskBusy
	}
	jobCtx, cancel := context.WithCancel(engine.ctx)
	job := &taskJob{
		id: task.ID, nodeID: task.NodeID, providerID: task.ProviderID,
		ctx: jobCtx, cancel: cancel, done: make(chan struct{}),
		commands: make(chan taskCommand, 1), refreshCh: make(chan taskCommand, 1),
		refresh: refresh, cancelOnly: cancelOnly,
	}
	if refresh {
		job.reply = make(chan taskCommandReply, 1)
	}
	if initial != nil {
		job.commands <- *initial
	}
	engine.jobs[task.ID] = job
	engine.nodeActive[task.NodeID]++
	engine.providerActive[task.ProviderID]++
	engine.globalActive++
	engine.wg.Add(1)
	go engine.runJob(job)
	return job, nil
}

func (engine *taskEngine) finishJob(job *taskJob) {
	job.cancel()
	engine.mu.Lock()
	delete(engine.jobs, job.id)
	engine.nodeActive[job.nodeID]--
	if engine.nodeActive[job.nodeID] <= 0 {
		delete(engine.nodeActive, job.nodeID)
	}
	engine.providerActive[job.providerID]--
	if engine.providerActive[job.providerID] <= 0 {
		delete(engine.providerActive, job.providerID)
	}
	engine.globalActive--
	engine.mu.Unlock()
	close(job.done)
	select {
	case engine.notify <- struct{}{}:
	default:
	}
}

func (engine *taskEngine) finishSubmittingPhase(job *taskJob) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if !job.submitting {
		return
	}
	job.submitting = false
	engine.submittingActive--
	if engine.submittingActive == 0 && engine.submittingIdle != nil {
		close(engine.submittingIdle)
		engine.submittingIdle = nil
	}
}

func (engine *taskEngine) runJob(job *taskJob) {
	defer engine.wg.Done()
	defer engine.finishJob(job)
	defer engine.finishSubmittingPhase(job)
	engine.executeJob(job)
}

// Close cancels the dispatcher and worker contexts and waits for them to exit.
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
	service.textHTTPClient.CloseIdleConnections()
	return nil
}

func (engine *taskEngine) jobFor(id string) *taskJob {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.jobs[id]
}

func isTerminalStatus(status TaskStatus) bool {
	switch status {
	case TaskStatusSucceeded, TaskStatusFailed, TaskStatusCancelled, TaskStatusAbandoned:
		return true
	default:
		return false
	}
}
