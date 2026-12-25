package mediajob

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/rs/zerolog/log"
)

var (
	errJobCancelled       = errors.New("mediajob: job cancelled")
	errJobQuitInterrupted = errors.New("mediajob: job interrupted by quit")
)

type jobEntry struct {
	summary JobSummary
	inputs  []InputRef
	bounds  SourceBounds

	outputFileName string
	archiveSuffix  string
	paramsJSON     string
	expectedUS     int64
	state          any

	createSeq uint64
	finishSeq uint64

	cancelReq       bool
	quitInterrupted bool
	committing      bool
	cancelExec      context.CancelFunc
	done            chan struct{}
}

type Service struct {
	assets                *asset.Service
	committer             OutputCommitter
	tempRoot              string
	maxConcurrency        int
	maxTerminalPerProject int
	ffmpegPath            string
	ffprobePath           string
	progressThrottle      time.Duration
	termGrace             time.Duration
	operations            map[string]OperationSpec
	onEvent               func(JobSummary)

	baseCtx    context.Context
	baseCancel context.CancelFunc
	wg         sync.WaitGroup

	// 单向锁序：Store.WithWrite -> Service.mu；持有 mu 期间严禁调用任何 SQLite、asset 或外部回调
	mu             sync.Mutex
	jobs           map[string]*jobEntry
	projectJobs    map[string][]string
	queue          []string
	runningCount   int
	pausing        bool
	paused         bool
	closing        bool
	closed         bool
	admitting      int
	admitCond      *sync.Cond
	nextCreateSeq  uint64
	nextFinishSeq  uint64
	eventQueue     []JobSummary
	eventCond      *sync.Cond
	eventEnqueued  uint64
	eventDelivered uint64
	eventClosing   bool
	eventClosed    bool
	eventDone      chan struct{}
}

func New(cfg Config) (*Service, error) {
	if cfg.Assets == nil {
		return nil, fmt.Errorf("mediajob: assets service is required")
	}
	if cfg.Committer == nil {
		return nil, fmt.Errorf("mediajob: output committer is required")
	}
	if strings.TrimSpace(cfg.TempRoot) == "" {
		return nil, fmt.Errorf("mediajob: temp root is required")
	}
	maxConc := cfg.MaxConcurrency
	if maxConc <= 0 {
		maxConc = DefaultMaxConcurrency(runtime.NumCPU())
	}
	maxTerminal := cfg.MaxTerminalPerProject
	if maxTerminal <= 0 {
		maxTerminal = DefaultMaxTerminalPerProject
	}
	ffmpegPath := strings.TrimSpace(cfg.FFmpegPath)
	if ffmpegPath == "" {
		ffmpegPath = "ffmpeg"
	}
	ffprobePath := strings.TrimSpace(cfg.FFprobePath)
	if ffprobePath == "" {
		ffprobePath = "ffprobe"
	}
	throttle := cfg.ProgressThrottle
	if throttle <= 0 {
		throttle = defaultProgressThrottle
	}
	grace := cfg.TermGrace
	if grace <= 0 {
		grace = defaultTermGrace
	}

	ops := make(map[string]OperationSpec)
	for _, spec := range defaultOperations() {
		ops[spec.ID] = spec
	}
	for _, spec := range cfg.ExtraOperations {
		if strings.TrimSpace(spec.ID) == "" {
			return nil, fmt.Errorf("mediajob: operation id is required")
		}
		if spec.Validate == nil || spec.Prepare == nil {
			return nil, fmt.Errorf("mediajob: operation %q requires Validate and Prepare", spec.ID)
		}
		if _, exists := ops[spec.ID]; exists {
			return nil, fmt.Errorf("mediajob: duplicate operation %q", spec.ID)
		}
		ops[spec.ID] = spec
	}

	baseCtx, baseCancel := context.WithCancel(context.Background())
	service := &Service{
		assets:                cfg.Assets,
		committer:             cfg.Committer,
		tempRoot:              filepath.Clean(cfg.TempRoot),
		maxConcurrency:        maxConc,
		maxTerminalPerProject: maxTerminal,
		ffmpegPath:            ffmpegPath,
		ffprobePath:           ffprobePath,
		progressThrottle:      throttle,
		termGrace:             grace,
		operations:            ops,
		onEvent:               cfg.OnEvent,
		baseCtx:               baseCtx,
		baseCancel:            baseCancel,
		jobs:                  map[string]*jobEntry{},
		projectJobs:           map[string][]string{},
		eventDone:             make(chan struct{}),
	}
	service.eventCond = sync.NewCond(&service.mu)
	service.admitCond = sync.NewCond(&service.mu)
	go service.eventLoop()
	return service, nil
}

func (service *Service) eventLoop() {
	defer close(service.eventDone)
	for {
		service.mu.Lock()
		for len(service.eventQueue) == 0 && !service.eventClosing {
			service.eventCond.Wait()
		}
		if len(service.eventQueue) == 0 && service.eventClosing {
			service.eventClosed = true
			service.eventCond.Broadcast()
			service.mu.Unlock()
			return
		}
		batch := service.eventQueue
		service.eventQueue = nil
		target := service.eventEnqueued
		callback := service.onEvent
		service.mu.Unlock()

		if callback != nil {
			for _, item := range batch {
				callback(item.clone())
			}
		}

		service.mu.Lock()
		service.eventDelivered = target
		service.eventCond.Broadcast()
		service.mu.Unlock()
	}
}

func (service *Service) enqueueEventLocked(summary JobSummary) {
	if service.eventClosing || service.eventClosed {
		return
	}
	service.eventQueue = append(service.eventQueue, summary.clone())
	service.eventEnqueued++
	service.eventCond.Signal()
}

func (service *Service) drainEvents() {
	service.mu.Lock()
	target := service.eventEnqueued
	for service.eventDelivered < target && !service.eventClosed {
		service.eventCond.Wait()
	}
	service.mu.Unlock()
}

func (service *Service) CleanupTempRoot() error {
	if err := os.MkdirAll(service.tempRoot, 0o700); err != nil {
		return fmt.Errorf("mediajob: create temp root: %w", err)
	}
	entries, err := os.ReadDir(service.tempRoot)
	if err != nil {
		return fmt.Errorf("mediajob: read temp root: %w", err)
	}
	var errs []error
	for _, entry := range entries {
		path := filepath.Join(service.tempRoot, entry.Name())
		if err := os.RemoveAll(path); err != nil {
			errs = append(errs, fmt.Errorf("mediajob: remove stale temp entry %s: %w", path, err))
		}
	}
	return errors.Join(errs...)
}

func (service *Service) ProbeVideoAudio(ctx context.Context, path string) (VideoAudioProbe, error) {
	streams, err := probeMediaStreams(ctx, service.ffprobePath, path)
	if err != nil {
		return VideoAudioProbe{}, err
	}
	displayW, displayH, _ := squarePixelDimensions(
		streams.displayWidth,
		streams.displayHeight,
		streams.sarNum,
		streams.sarDen,
	)
	return VideoAudioProbe{
		HasVideo:      streams.videoIndex >= 0,
		HasAudio:      streams.audioIndex >= 0,
		DisplayWidth:  displayW,
		DisplayHeight: displayH,
	}, nil
}

func (service *Service) Enqueue(req EnqueueRequest) (JobSummary, error) {
	return service.EnqueueWithCommit(req, nil)
}

// EnqueueWithCommit 仅执行一次纯内存校验并在无队列锁状态下执行 commitFn，
// 配合 PauseForQuit/Close 的 admitting 屏障保证 Store.WithWrite -> Service.mu 单向锁序与准入原子性
func (service *Service) EnqueueWithCommit(req EnqueueRequest, commitFn func() error) (JobSummary, error) {
	if strings.TrimSpace(req.ProjectID) == "" {
		return JobSummary{}, platform.NewAppError("project_id_required", nil)
	}
	spec, ok := service.operations[req.Operation]
	if !ok {
		return JobSummary{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if err := validateInputs(req.Inputs); err != nil {
		return JobSummary{}, err
	}
	plan, err := spec.Validate(req)
	if err != nil {
		return JobSummary{}, err
	}
	if strings.TrimSpace(plan.OutputFileName) == "" {
		return JobSummary{}, fmt.Errorf("mediajob: operation %q returned empty output filename", spec.ID)
	}
	inputs := slices.Clone(req.Inputs)
	sourceAssetID := inputs[0].AssetID
	jobID := rand.Text()

	service.mu.Lock()
	if service.pausing || service.paused || service.closing || service.closed {
		service.mu.Unlock()
		return JobSummary{}, platform.NewAppError(CodeLocalTranscodeInterrupted, nil)
	}
	if commitFn == nil {
		snapshot := service.registerJobLocked(req, spec, plan, inputs, sourceAssetID, jobID, time.Now().UnixMilli())
		service.mu.Unlock()
		return snapshot, nil
	}
	service.admitting++
	service.mu.Unlock()

	released := false
	defer func() {
		if released {
			return
		}
		service.mu.Lock()
		service.admitting--
		if service.admitting == 0 {
			service.admitCond.Broadcast()
		}
		service.mu.Unlock()
	}()

	commitErr := commitFn()

	service.mu.Lock()
	released = true
	service.admitting--
	if service.admitting == 0 {
		service.admitCond.Broadcast()
	}
	if commitErr != nil {
		service.mu.Unlock()
		return JobSummary{}, commitErr
	}
	// paused/closing/closed 时不挂入 queue 防僵尸任务，但 commitFn 已提交，需直接结算为终态并返 nil 以保持调用方事件与状态一致
	if service.paused || service.closing || service.closed {
		entry := service.insertJobLocked(req, spec, plan, inputs, sourceAssetID, jobID, time.Now().UnixMilli())
		service.finishLocked(entry, StatusFailed, CodeLocalTranscodeInterrupted, nil, CommittedDerivedOutput{})
		snapshot := entry.summary.clone()
		service.mu.Unlock()
		return snapshot, nil
	}
	snapshot := service.registerJobLocked(req, spec, plan, inputs, sourceAssetID, jobID, time.Now().UnixMilli())
	service.mu.Unlock()
	return snapshot, nil
}

func (service *Service) insertJobLocked(
	req EnqueueRequest,
	spec OperationSpec,
	plan OperationPlan,
	inputs []InputRef,
	sourceAssetID string,
	jobID string,
	now int64,
) *jobEntry {
	service.nextCreateSeq++
	entry := &jobEntry{
		summary: JobSummary{
			ID:             jobID,
			ProjectID:      req.ProjectID,
			Operation:      spec.ID,
			Status:         StatusQueued,
			Progress:       0,
			SourceNodeID:   req.SourceNodeID,
			SourceNodeName: req.SourceNodeName,
			SourceNodeKind: req.SourceNodeKind,
			SourceAssetID:  sourceAssetID,
			CreatedAt:      now,
			UpdatedAt:      now,
		},
		inputs:         inputs,
		bounds:         req.SourceBounds,
		outputFileName: plan.OutputFileName,
		archiveSuffix:  plan.ArchiveSuffix,
		paramsJSON:     plan.ParamsJSON,
		expectedUS:     plan.ExpectedDurationUS,
		state:          plan.State,
		createSeq:      service.nextCreateSeq,
		done:           make(chan struct{}),
	}
	service.jobs[jobID] = entry
	service.projectJobs[req.ProjectID] = append(service.projectJobs[req.ProjectID], jobID)
	return entry
}

func (service *Service) registerJobLocked(
	req EnqueueRequest,
	spec OperationSpec,
	plan OperationPlan,
	inputs []InputRef,
	sourceAssetID string,
	jobID string,
	now int64,
) JobSummary {
	entry := service.insertJobLocked(req, spec, plan, inputs, sourceAssetID, jobID, now)
	service.queue = append(service.queue, jobID)
	snapshot := entry.summary.clone()
	service.enqueueEventLocked(snapshot)
	service.dispatchLocked()
	return snapshot
}

func validateInputs(inputs []InputRef) error {
	if len(inputs) == 0 {
		return platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	seenSlots := make(map[int]bool, len(inputs))
	for _, input := range inputs {
		if seenSlots[input.SlotIndex] {
			return platform.NewAppError(CodeLocalTranscodeFailed, nil)
		}
		seenSlots[input.SlotIndex] = true
		if strings.TrimSpace(input.Role) == "" ||
			strings.TrimSpace(input.Kind) == "" ||
			strings.TrimSpace(input.AssetID) == "" ||
			strings.TrimSpace(input.BlobID) == "" {
			return platform.NewAppError(CodeLocalTranscodeFailed, nil)
		}
	}
	return nil
}

func (service *Service) ListProjectJobs(projectID string) []JobSummary {
	service.mu.Lock()
	defer service.mu.Unlock()
	ids := service.projectJobs[projectID]
	entries := make([]*jobEntry, 0, len(ids))
	for _, id := range ids {
		if entry := service.jobs[id]; entry != nil {
			entries = append(entries, entry)
		}
	}
	sort.Slice(entries, func(left, right int) bool {
		a, b := entries[left], entries[right]
		if a.summary.CreatedAt != b.summary.CreatedAt {
			return a.summary.CreatedAt > b.summary.CreatedAt
		}
		return a.createSeq > b.createSeq
	})
	out := make([]JobSummary, len(entries))
	for idx, entry := range entries {
		out[idx] = entry.summary.clone()
	}
	return out
}

func (service *Service) ActiveCount() int {
	service.mu.Lock()
	defer service.mu.Unlock()
	count := 0
	for _, entry := range service.jobs {
		if entry.summary.Status.IsActive() {
			count++
		}
	}
	return count
}

func (service *Service) HasActiveProjectJobs(projectID string) bool {
	service.mu.Lock()
	defer service.mu.Unlock()
	for _, id := range service.projectJobs[projectID] {
		if entry := service.jobs[id]; entry != nil && entry.summary.Status.IsActive() {
			return true
		}
	}
	return false
}

func (service *Service) AssetUsages(_ context.Context, assetID string) ([]asset.AssetUsage, error) {
	if assetID == "" {
		return nil, nil
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	var usages []asset.AssetUsage
	for _, entry := range service.jobs {
		if !entry.summary.Status.IsActive() {
			continue
		}
		for _, input := range entry.inputs {
			if input.AssetID != assetID {
				continue
			}
			usages = append(usages, asset.AssetUsage{
				Tier:     asset.UsageTierBlocking,
				Kind:     UsageKindLocalMediaJobInput,
				NodeID:   entry.summary.SourceNodeID,
				NodeName: entry.summary.SourceNodeName,
				Location: fmt.Sprintf("local_media_job:%s:%d:%s", entry.summary.ID, input.SlotIndex, input.Role),
			})
		}
	}
	return usages, nil
}

func (service *Service) ClearProject(projectID string) {
	service.mu.Lock()
	defer service.mu.Unlock()
	ids := service.projectJobs[projectID]
	if len(ids) == 0 {
		return
	}
	kept := make([]string, 0)
	removedQueued := make(map[string]bool)
	for _, id := range ids {
		entry := service.jobs[id]
		if entry == nil {
			continue
		}
		switch {
		case entry.summary.Status.IsTerminal():
			delete(service.jobs, id)
		case entry.summary.Status == StatusQueued:
			removedQueued[id] = true
			entry.summary.Status = StatusCancelled
			entry.summary.UpdatedAt = nextTimestampLocked(entry.summary.UpdatedAt)
			entry.summary.FinishedAt = entry.summary.UpdatedAt
			close(entry.done)
			delete(service.jobs, id)
		default:
			kept = append(kept, id)
		}
	}
	if len(removedQueued) > 0 {
		filtered := service.queue[:0]
		for _, id := range service.queue {
			if !removedQueued[id] {
				filtered = append(filtered, id)
			}
		}
		service.queue = filtered
	}
	if len(kept) == 0 {
		delete(service.projectJobs, projectID)
	} else {
		service.projectJobs[projectID] = kept
	}
}

func (service *Service) CancelJob(jobID string) (JobSummary, error) {
	service.mu.Lock()
	entry := service.jobs[jobID]
	if entry == nil {
		service.mu.Unlock()
		return JobSummary{}, platform.NewAppError(CodeLocalJobNotFound, nil)
	}
	if entry.summary.Status.IsTerminal() {
		service.mu.Unlock()
		return JobSummary{}, platform.NewAppError(CodeLocalJobStateConflict, nil)
	}
	if entry.summary.Status == StatusQueued {
		service.removeFromQueueLocked(jobID)
		service.finishLocked(entry, StatusCancelled, "", nil, CommittedDerivedOutput{})
		snapshot := entry.summary.clone()
		service.mu.Unlock()
		return snapshot, nil
	}
	var cancelFn context.CancelFunc
	if !entry.committing {
		entry.cancelReq = true
		cancelFn = entry.cancelExec
	}
	doneCh := entry.done
	service.mu.Unlock()

	if cancelFn != nil {
		cancelFn()
	}
	<-doneCh

	service.mu.Lock()
	snapshot := entry.summary.clone()
	service.mu.Unlock()
	return snapshot, nil
}

func (service *Service) failQueuedAndCollectCancelsLocked() ([]context.CancelFunc, []chan struct{}) {
	queued := append([]string(nil), service.queue...)
	service.queue = nil
	for _, id := range queued {
		if entry := service.jobs[id]; entry != nil && entry.summary.Status == StatusQueued {
			service.finishLocked(entry, StatusFailed, CodeLocalTranscodeInterrupted, nil, CommittedDerivedOutput{})
		}
	}
	var cancels []context.CancelFunc
	var waits []chan struct{}
	for _, entry := range service.jobs {
		if !entry.summary.Status.IsActive() {
			continue
		}
		if !entry.committing {
			entry.quitInterrupted = true
			if entry.cancelExec != nil {
				cancels = append(cancels, entry.cancelExec)
			}
		}
		waits = append(waits, entry.done)
	}
	return cancels, waits
}

func (service *Service) PauseForQuit(ctx context.Context) error {
	service.mu.Lock()
	service.pausing = true
	// 回调内获取同一互斥锁后再广播，消除 ctx.Err() 检查与 Wait() 之间的唤醒丢失窗口
	stop := context.AfterFunc(ctx, func() {
		service.mu.Lock()
		service.admitCond.Broadcast()
		service.mu.Unlock()
	})
	for service.admitting > 0 && ctx.Err() == nil {
		service.admitCond.Wait()
	}
	if err := ctx.Err(); err != nil {
		service.mu.Unlock()
		stop()
		return err
	}
	service.paused = true
	cancels, waits := service.failQueuedAndCollectCancelsLocked()
	service.mu.Unlock()
	stop()

	for _, cancelFn := range cancels {
		cancelFn()
	}
	for _, doneCh := range waits {
		select {
		case <-doneCh:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	service.drainEvents()
	return nil
}

func (service *Service) ResumeFromQuit() {
	service.mu.Lock()
	if service.closed || service.closing {
		service.mu.Unlock()
		return
	}
	service.pausing = false
	service.paused = false
	service.dispatchLocked()
	service.mu.Unlock()
}

func (service *Service) Close() error {
	// 先置 closing 防止关闭期间并发 ResumeFromQuit 重新开放准入
	service.mu.Lock()
	service.closing = true
	service.mu.Unlock()

	closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	pauseErr := service.PauseForQuit(closeCtx)
	service.baseCancel()

	service.mu.Lock()
	if service.closed {
		service.mu.Unlock()
		<-service.eventDone
		return pauseErr
	}
	service.closed = true
	service.paused = true
	cancels, _ := service.failQueuedAndCollectCancelsLocked()
	service.mu.Unlock()

	for _, cancelFn := range cancels {
		cancelFn()
	}

	service.wg.Wait()

	service.mu.Lock()
	service.eventClosing = true
	service.eventCond.Broadcast()
	service.mu.Unlock()
	<-service.eventDone
	return pauseErr
}

func (service *Service) dispatchLocked() {
	if service.pausing || service.paused || service.closing || service.closed {
		return
	}
	for service.runningCount < service.maxConcurrency && len(service.queue) > 0 {
		id := service.queue[0]
		service.queue = service.queue[1:]
		entry := service.jobs[id]
		if entry == nil || entry.summary.Status != StatusQueued {
			continue
		}
		entry.summary.Status = StatusRunning
		entry.summary.UpdatedAt = nextTimestampLocked(entry.summary.UpdatedAt)
		service.runningCount++
		service.enqueueEventLocked(entry.summary.clone())
		service.wg.Add(1)
		go service.runJob(entry)
	}
}

func (service *Service) removeFromQueueLocked(jobID string) {
	for idx, id := range service.queue {
		if id == jobID {
			service.queue = append(service.queue[:idx], service.queue[idx+1:]...)
			return
		}
	}
}

func (service *Service) finishLocked(entry *jobEntry, status JobStatus, errCode string, errParams map[string]string, committed CommittedDerivedOutput) {
	if entry.summary.Status.IsTerminal() {
		return
	}
	now := nextTimestampLocked(entry.summary.UpdatedAt)
	entry.summary.Status = status
	entry.summary.UpdatedAt = now
	entry.summary.FinishedAt = now
	entry.summary.ErrorCode = errCode
	entry.summary.ErrorParams = errParams
	if status == StatusSucceeded {
		entry.summary.Progress = 1
		entry.summary.OutputNodeID = committed.OutputNodeID
		entry.summary.OutputNodeName = committed.OutputNodeName
		entry.summary.OutputNodeKind = committed.OutputNodeKind
		entry.summary.OutputAssetID = committed.OutputAssetID
	}
	service.nextFinishSeq++
	entry.finishSeq = service.nextFinishSeq
	service.enqueueEventLocked(entry.summary.clone())
	service.evictTerminalLocked(entry.summary.ProjectID)
	close(entry.done)
}

func (service *Service) evictTerminalLocked(projectID string) {
	ids := service.projectJobs[projectID]
	terminal := make([]*jobEntry, 0, len(ids))
	for _, id := range ids {
		if entry := service.jobs[id]; entry != nil && entry.summary.Status.IsTerminal() {
			terminal = append(terminal, entry)
		}
	}
	overflow := len(terminal) - service.maxTerminalPerProject
	if overflow <= 0 {
		return
	}
	sort.Slice(terminal, func(left, right int) bool {
		a, b := terminal[left], terminal[right]
		if a.summary.FinishedAt != b.summary.FinishedAt {
			return a.summary.FinishedAt < b.summary.FinishedAt
		}
		return a.finishSeq < b.finishSeq
	})
	evicted := make(map[string]bool, overflow)
	for i := range overflow {
		id := terminal[i].summary.ID
		evicted[id] = true
		delete(service.jobs, id)
	}
	kept := ids[:0]
	for _, id := range ids {
		if !evicted[id] {
			kept = append(kept, id)
		}
	}
	service.projectJobs[projectID] = kept
}

func (service *Service) abortReason(entry *jobEntry) (JobStatus, string, bool) {
	service.mu.Lock()
	defer service.mu.Unlock()
	if entry.quitInterrupted {
		return StatusFailed, CodeLocalTranscodeInterrupted, true
	}
	if entry.cancelReq {
		return StatusCancelled, "", true
	}
	return "", "", false
}

func (service *Service) runJob(entry *jobEntry) {
	defer service.wg.Done()

	var (
		finalStatus  = StatusFailed
		finalErrCode = CodeLocalTranscodeFailed
		finalParams  map[string]string
		committed    CommittedDerivedOutput
		prepared     *asset.PreparedMedia
		workDir      string
	)
	jobCtx, cancel := context.WithCancel(service.baseCtx)
	service.mu.Lock()
	entry.cancelExec = cancel
	if entry.quitInterrupted || entry.cancelReq {
		quit := entry.quitInterrupted
		service.mu.Unlock()
		cancel()
		if quit {
			finalStatus, finalErrCode = StatusFailed, CodeLocalTranscodeInterrupted
		} else {
			finalStatus, finalErrCode = StatusCancelled, ""
		}
		service.settleWorker(entry, finalStatus, finalErrCode, nil, CommittedDerivedOutput{})
		return
	}
	spec := service.operations[entry.summary.Operation]
	snapshot := JobSnapshot{
		ID:             entry.summary.ID,
		ProjectID:      entry.summary.ProjectID,
		Operation:      entry.summary.Operation,
		SourceNodeID:   entry.summary.SourceNodeID,
		SourceNodeName: entry.summary.SourceNodeName,
		SourceNodeKind: entry.summary.SourceNodeKind,
		Inputs:         slices.Clone(entry.inputs),
		OutputKind:     spec.OutputKind,
		OutputFileName: entry.outputFileName,
		ArchiveSuffix:  entry.archiveSuffix,
		ParamsJSON:     entry.paramsJSON,
		State:          entry.state,
	}
	expectedUS := entry.expectedUS
	bounds := entry.bounds
	service.mu.Unlock()

	defer func() {
		cancel()
		// 必须先释放未提交受管媒体再删临时目录，且在 close(entry.done) 前完成全部清理
		prepared.Release()
		if workDir != "" {
			if err := os.RemoveAll(workDir); err != nil {
				log.Error().Err(err).Str("job_id", snapshot.ID).Str("path", workDir).Msg("mediajob: remove job temp dir")
			}
		}
		service.settleWorker(entry, finalStatus, finalErrCode, finalParams, committed)
	}()

	classifyFailure := func(err error, stderr string) (JobStatus, string, map[string]string) {
		if status, code, aborted := service.abortReason(entry); aborted {
			return status, code, nil
		}
		if errors.Is(err, errJobQuitInterrupted) {
			return StatusFailed, CodeLocalTranscodeInterrupted, nil
		}
		if errors.Is(err, errJobCancelled) {
			return StatusCancelled, "", nil
		}
		if stderr != "" {
			log.Error().Str("job_id", snapshot.ID).Str("operation", snapshot.Operation).Str("stderr", stderr).Err(err).Msg("mediajob: transcode failed")
		} else {
			log.Error().Str("job_id", snapshot.ID).Str("operation", snapshot.Operation).Err(err).Msg("mediajob: job failed")
		}
		if appErr, ok := platform.AsAppError(err); ok && strings.TrimSpace(appErr.Code) != "" {
			return StatusFailed, appErr.Code, appErr.Params
		}
		return StatusFailed, CodeLocalTranscodeFailed, nil
	}

	workDir = filepath.Join(service.tempRoot, snapshot.ID)
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		finalStatus, finalErrCode, finalParams = classifyFailure(err, "")
		return
	}

	env := ExecutionEnv{
		FFmpegPath:  service.ffmpegPath,
		FFprobePath: service.ffprobePath,
		Assets:      service.assets,
	}
	plan, err := spec.Prepare(jobCtx, env, snapshot, workDir)
	if err != nil {
		finalStatus, finalErrCode, finalParams = classifyFailure(err, "")
		return
	}
	if plan.ExpectedDurationUS > 0 {
		expectedUS = plan.ExpectedDurationUS
	}
	if strings.TrimSpace(plan.OutputPath) == "" {
		plan.OutputPath = filepath.Join(workDir, snapshot.OutputFileName)
	}

	stderr, err := runFFmpeg(jobCtx, service.ffmpegPath, plan.Args, expectedUS, service.progressThrottle, service.termGrace, func(ratio float64) {
		service.updateProgress(entry, ratio)
	})
	if err != nil {
		finalStatus, finalErrCode, finalParams = classifyFailure(err, stderr)
		return
	}

	service.mu.Lock()
	if entry.quitInterrupted {
		service.mu.Unlock()
		finalStatus, finalErrCode = StatusFailed, CodeLocalTranscodeInterrupted
		return
	}
	if entry.cancelReq {
		service.mu.Unlock()
		finalStatus, finalErrCode = StatusCancelled, ""
		return
	}
	entry.summary.Status = StatusArchiving
	entry.summary.UpdatedAt = nextTimestampLocked(entry.summary.UpdatedAt)
	service.enqueueEventLocked(entry.summary.clone())
	service.mu.Unlock()

	prepared, err = service.assets.PrepareMediaFromFile(jobCtx, snapshot.ProjectID, plan.OutputPath)
	if err != nil {
		finalStatus, finalErrCode, finalParams = classifyFailure(err, "")
		return
	}
	if status, code, aborted := service.abortReason(entry); aborted {
		finalStatus, finalErrCode = status, code
		return
	}

	outputKind := snapshot.OutputKind
	if outputKind == "" {
		outputKind = prepared.Blob.Kind
	}
	archiveSuffix := snapshot.ArchiveSuffix
	paramsJSON := snapshot.ParamsJSON
	if spec.Finalize != nil {
		outSpec, err := spec.Finalize(jobCtx, env, snapshot, plan, prepared)
		if err != nil {
			finalStatus, finalErrCode, finalParams = classifyFailure(err, "")
			return
		}
		if outSpec.OutputKind != "" {
			outputKind = outSpec.OutputKind
		}
		if outSpec.ArchiveSuffix != "" {
			archiveSuffix = outSpec.ArchiveSuffix
		}
		if outSpec.ParamsJSON != "" {
			paramsJSON = outSpec.ParamsJSON
		}
	}

	derivationInputs := make([]asset.AssetDerivationInput, len(snapshot.Inputs))
	for idx, input := range snapshot.Inputs {
		derivationInputs[idx] = asset.AssetDerivationInput{
			SlotIndex:    input.SlotIndex,
			Role:         input.Role,
			Kind:         input.Kind,
			Name:         input.Name,
			InputAssetID: input.AssetID,
			InputBlobID:  input.BlobID,
		}
	}

	beforeTransaction := func() error {
		service.mu.Lock()
		defer service.mu.Unlock()
		if entry.quitInterrupted {
			return errJobQuitInterrupted
		}
		if entry.cancelReq {
			return errJobCancelled
		}
		entry.committing = true
		return nil
	}

	committed, err = service.committer.CommitDerivedOutput(jobCtx, CommitDerivedOutputRequest{
		ProjectID:         snapshot.ProjectID,
		SourceNodeID:      snapshot.SourceNodeID,
		SourceNodeName:    snapshot.SourceNodeName,
		SourceBounds:      bounds,
		OutputKind:        outputKind,
		Operation:         snapshot.Operation,
		ParamsJSON:        paramsJSON,
		Inputs:            derivationInputs,
		ArchiveSuffix:     archiveSuffix,
		PreparedMedia:     prepared,
		BeforeTransaction: beforeTransaction,
	})
	if err != nil {
		service.mu.Lock()
		committing := entry.committing
		service.mu.Unlock()
		if committing {
			// 已越过 BeforeTransaction 不可取消边界，即使外部伴随取消请求也按真实事务失败收敛
			if appErr, ok := platform.AsAppError(err); ok && strings.TrimSpace(appErr.Code) != "" {
				finalStatus, finalErrCode, finalParams = StatusFailed, appErr.Code, appErr.Params
			} else {
				log.Error().Str("job_id", snapshot.ID).Str("operation", snapshot.Operation).Err(err).Msg("mediajob: commit failed")
				finalStatus, finalErrCode = StatusFailed, CodeLocalTranscodeFailed
			}
			return
		}
		finalStatus, finalErrCode, finalParams = classifyFailure(err, "")
		return
	}
	finalStatus = StatusSucceeded
	finalErrCode = ""
	finalParams = nil
}

func (service *Service) updateProgress(entry *jobEntry, ratio float64) {
	service.mu.Lock()
	defer service.mu.Unlock()
	if entry.summary.Status != StatusRunning && entry.summary.Status != StatusArchiving {
		return
	}
	if ratio > 0.99 {
		ratio = 0.99
	}
	if ratio <= entry.summary.Progress {
		return
	}
	entry.summary.Progress = ratio
	entry.summary.UpdatedAt = nextTimestampLocked(entry.summary.UpdatedAt)
	service.enqueueEventLocked(entry.summary.clone())
}

func (service *Service) settleWorker(entry *jobEntry, status JobStatus, errCode string, errParams map[string]string, committed CommittedDerivedOutput) {
	service.mu.Lock()
	entry.cancelExec = nil
	service.finishLocked(entry, status, errCode, errParams, committed)
	service.runningCount--
	service.dispatchLocked()
	service.mu.Unlock()
}

func nextTimestampLocked(prev int64) int64 {
	now := time.Now().UnixMilli()
	if now < prev {
		return prev
	}
	return now
}

func defaultOperations() []OperationSpec {
	return []OperationSpec{
		videoTrimOperationSpec(),
		audioFadeOperationSpec(),
		videoSpeedOperationSpec(),
		videoMuxAudioOperationSpec(),
		videoOverlayTextOperationSpec(),
		videoOverlayWatermarkOperationSpec(),
	}
}
