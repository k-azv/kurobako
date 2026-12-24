package generation

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"mime"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	mediaDBTimeout       = 10 * time.Second
	mediaCancelTimeout   = 30 * time.Second
	preUploadTimeout     = 2 * time.Minute
	submitRequestTimeout = 5 * time.Minute
)

var (
	errTaskAlreadyTerminal = errors.New("generation: task already terminal")
	errSubmitEvidenceCAS   = errors.New("generation: submit evidence state conflict")
	directDownloadBackoffs = [...]time.Duration{time.Second, 2 * time.Second, 4 * time.Second}
)

type uploadedMediaRef struct {
	SlotIndex int
	BlobID    string
	Purpose   string
	Ref       string
}

type submitSuccess struct {
	outcome SubmitOutcome
}

func (engine *taskEngine) dispatchMediaCandidate(
	_ context.Context,
	exec *activeExecution,
	releaseSlot func(),
	taskID string,
	candidateIndex int,
) bool {
	readCtx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	record, err := engine.service.loadTaskRecord(readCtx, taskID)
	cancel()
	if err != nil {
		return true
	}
	if record.NodeKind == NodeKindText {
		return false
	}
	engine.executeMediaCandidate(context.Background(), exec, releaseSlot, record, candidateIndex)
	return true
}

func (engine *taskEngine) executeMediaCandidate(
	ctx context.Context,
	exec *activeExecution,
	releaseSlot func(),
	record TaskRecord,
	candidateIndex int,
) {
	resolved, protocol, err := engine.service.mediaProtocolForSnapshot(record.Snapshot)
	if err != nil {
		engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceNotSent, &TaskError{
			Code: CodeExecutionDriverUnavailable,
		})
		return
	}
	success, ok := engine.executeMediaSubmit(ctx, exec, record, candidateIndex, resolved, protocol)
	if !ok || success == nil {
		return
	}
	engine.handleSubmitOutcome(exec, releaseSlot, record, candidateIndex, resolved, success)
}

func (engine *taskEngine) executeMediaSubmit(
	ctx context.Context,
	exec *activeExecution,
	record TaskRecord,
	candidateIndex int,
	resolved ResolvedMediaBinding,
	protocol MediaProtocol,
) (*submitSuccess, bool) {
	service := engine.service
	isFanout := record.ExecutionMode == ExecutionModeFanout
	execKey := taskExecKey(record.ID)
	if exec != nil && exec.execKey != "" {
		execKey = exec.execKey
	} else if isFanout {
		execKey = candidateExecKey(record.ID, candidateIndex)
	}
	var (
		uploaded      []uploadedMediaRef
		uploader      FileUploader
		uploadEpoch   int
		havePreUpload bool
		preUploadConn Connection
	)
	for attempt := 0; attempt <= 1; attempt++ {
		provider, ok := service.providerCopy(record.ProviderID)
		if !ok {
			engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceNotSent, &TaskError{Code: CodeProviderMissing})
			return nil, false
		}
		conn := service.mediaConnectionForRecord(record, provider, resolved)
		if !havePreUpload {
			preCtx, err := engine.transitionExecStage(execKey, execStagePreUpload, false)
			if err != nil {
				engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceNotSent, pauseAwareSubmitError(engine, err))
				return nil, false
			}
			if isFanout {
				res, uploadErr := engine.acquireTaskPreUpload(preCtx, record, protocol, conn)
				uploader, uploaded, uploadEpoch, err = res.uploader, res.refs, res.epoch, uploadErr
			} else {
				timeoutCtx, preCancel := context.WithTimeout(preCtx, preUploadTimeout)
				uploader, uploaded, err = engine.preUploadMedia(timeoutCtx, record, protocol, conn)
				preCancel()
			}
			if err != nil {
				if engine.isPaused() {
					engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceNotSent, &TaskError{Code: CodeLocalQueuedInterrupted})
				} else {
					engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceNotSent, err)
				}
				return nil, false
			}
			preUploadConn = conn
			havePreUpload = true
		}
		inputs, err := engine.submitMediaInputs(record, uploaded)
		if err != nil {
			engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceNotSent, err)
			return nil, false
		}
		ambCtx, err := engine.transitionExecStage(execKey, execStageAmbiguous, false)
		if err != nil {
			engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceNotSent, pauseAwareSubmitError(engine, err))
			return nil, false
		}
		if hooks := engine.options.Hooks; hooks != nil && hooks.OnBeforeAmbiguousWrite != nil {
			hooks.OnBeforeAmbiguousWrite(ambCtx, record.ID)
		}
		waveIndices, err := engine.writeSubmitEvidenceAmbiguousForTarget(record.ID, candidateIndex, isFanout)
		if err != nil {
			if errors.Is(err, errSubmitEvidenceCAS) {
				return nil, false
			}
			engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceNotSent, &TaskError{
				Code: codeTaskStateWriteFailed,
			})
			return nil, false
		}
		if hooks := engine.options.Hooks; hooks != nil && hooks.OnBeforeSubmitHTTP != nil {
			hooks.OnBeforeSubmitHTTP(ambCtx, record.ID)
		}
		prompt := record.Snapshot.Prompt
		if len(prompt) == 0 {
			prompt = record.Prompt
		}
		modelID := record.Snapshot.ModelID
		if modelID == "" {
			modelID = record.ModelID
		}
		submitCount := 1
		if record.ExecutionMode == ExecutionModeNativeBatch && len(waveIndices) > 0 {
			submitCount = len(waveIndices)
		}
		request := SubmitRequest{
			ModelID:   modelID,
			InputMode: record.Snapshot.InputMode,
			Prompt:    asset.CloneArchivedPromptTokens(prompt),
			Params:    NewTrackedParamReader(resolved.Capabilities, record.Snapshot.InputMode, record.Snapshot.Params),
			Inputs:    inputs,
			Count:     submitCount,
		}
		submitCtx, submitCancel := context.WithTimeout(ambCtx, submitRequestTimeout)
		outcome, submitErr := protocol.Submit(submitCtx, conn, request)
		submitCancel()
		if submitErr != nil {
			if exec != nil && exec.graceExp.Load() {
				engine.settleSubmitUncertainForTarget(record, candidateIndex, &TaskError{Code: CodeSubmitInterruptedUncertain})
				return nil, false
			}
			disposition, taskErr := classifySubmitError(submitErr)
			switch disposition {
			case FailureNotSent:
				engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceNotSent, taskErr)
				return nil, false
			case FailureFileExpired:
				if attempt == 0 && len(uploaded) > 0 && !isNilValue(uploader) {
					if isFanout {
						refreshed, refreshErr := engine.refreshTaskPreUpload(
							ambCtx, record, protocol, resolved, preUploadConn, uploader, uploadEpoch, uploaded, taskErr,
						)
						if refreshErr != nil {
							if (exec != nil && exec.graceExp.Load()) || ambCtx.Err() != nil {
								engine.settleSubmitUncertainForTarget(record, candidateIndex, &TaskError{Code: CodeSubmitInterruptedUncertain})
							} else {
								engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceRejected, taskErr)
							}
							return nil, false
						}
						if resetErr := engine.resetSubmitEvidenceNotSentForTarget(record.ID, candidateIndex, true); resetErr != nil {
							if errors.Is(resetErr, errSubmitEvidenceCAS) {
								return nil, false
							}
							engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceRejected, taskErr)
							return nil, false
						}
						uploader = refreshed.uploader
						uploaded = refreshed.refs
						uploadEpoch = refreshed.epoch
						havePreUpload = true
						continue
					}
					if invalidateErr := engine.invalidateUploadedRefs(ambCtx, conn, uploader, uploaded, taskErr); invalidateErr == nil {
						if resetErr := engine.resetSubmitEvidenceNotSentForTarget(record.ID, candidateIndex, false); resetErr == nil {
							havePreUpload = false
							continue
						} else if errors.Is(resetErr, errSubmitEvidenceCAS) {
							return nil, false
						}
					}
				}
				engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceRejected, taskErr)
				return nil, false
			case FailureRejected:
				engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceRejected, taskErr)
				return nil, false
			default:
				engine.settleSubmitUncertainForTarget(record, candidateIndex, taskErr)
				return nil, false
			}
		}
		return &submitSuccess{outcome: outcome}, true
	}
	return nil, false
}

func (engine *taskEngine) handleSubmitOutcome(
	exec *activeExecution,
	releaseSlot func(),
	record TaskRecord,
	candidateIndex int,
	resolved ResolvedMediaBinding,
	success *submitSuccess,
) {
	outcome := success.outcome
	if record.ExecutionMode != ExecutionModeFanout &&
		(len(outcome.DirectItems) > 0 || (outcome.Direct != nil && record.RequestedCount > 1)) {
		items := outcome.DirectItems
		if len(items) == 0 && outcome.Direct != nil {
			items = []DirectOutputItem{{Index: 0, Direct: outcome.Direct}}
		}
		engine.handleDirectBatchOutcome(exec, record, items)
		return
	}
	direct := outcome.Direct
	if direct == nil && len(outcome.DirectItems) > 0 {
		item := outcome.DirectItems[0]
		if item.Error != nil {
			engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceAccepted, item.Error)
			return
		}
		direct = item.Direct
	}
	if direct != nil {
		if direct.Body != nil {
			engine.archiveDirectBody(exec, record, candidateIndex, direct)
			return
		}
		if strings.TrimSpace(direct.URL) != "" {
			engine.archiveDirectURL(exec, record, candidateIndex, resolved, direct)
			return
		}
		engine.settleSubmitUncertainForTarget(record, candidateIndex, &TaskError{Code: "submit_outcome_invalid"})
		return
	}
	if outcome.Remote != nil {
		engine.acceptRemoteHandle(record, candidateIndex, releaseSlot, outcome.Remote, outcome.InitialStatus, outcome.NextPollAfter)
		return
	}
	engine.settleSubmitUncertainForTarget(record, candidateIndex, &TaskError{Code: "submit_outcome_invalid"})
}

func (engine *taskEngine) handleDirectBatchOutcome(
	exec *activeExecution,
	record TaskRecord,
	items []DirectOutputItem,
) {
	byIndex := make(map[int]DirectOutputItem, len(items))
	handedOff := make(map[int]bool, len(items))
	defer func() {
		for idx, item := range items {
			if !handedOff[idx] && item.Direct != nil && item.Direct.Body != nil {
				_ = item.Direct.Body.Close()
			}
		}
	}()
	for _, item := range items {
		if item.Index < 0 {
			continue
		}
		if _, exists := byIndex[item.Index]; !exists {
			byIndex[item.Index] = item
		}
	}

	var (
		urlIndices  []int
		bodyItems   []DirectOutputItem
		updatedTask TaskSummary
		applied     bool
	)
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, record.ID)
		if err != nil {
			return err
		}
		if len(current.Candidates) == 0 {
			return errSubmitEvidenceCAS
		}
		candidates := cloneCandidateRecords(current.Candidates)
		changed := make([]int, 0, len(candidates))
		now := engine.nowMs()
		waveSlot := 0
		for i := range candidates {
			c := &candidates[i]
			if isTerminalStatus(c.Status) {
				continue
			}
			if c.Status != TaskStatusSubmitting || c.SubmitEvidence != SubmitEvidenceAmbiguous {
				return errSubmitEvidenceCAS
			}
			// 响应槽位 0..k-1 按顺序映射到本轮有序 submitting(ambiguous) 候选子集，避免覆写已终态兄弟
			item, ok := byIndex[waveSlot]
			waveSlot++
			switch {
			case !ok:
				c.Status = TaskStatusFailed
				c.SubmitEvidence = SubmitEvidenceAccepted
				c.ErrorCode = CodeBatchOutputShortfall
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.PollFailCount = 0
				c.FinishedAt = now
				c.UpdatedAt = now
			case item.Error != nil:
				code, params := taskErrorCodeParams(item.Error)
				c.Status = TaskStatusFailed
				c.SubmitEvidence = SubmitEvidenceAccepted
				c.ErrorCode = code
				c.ErrorParams = cloneParamsOrEmpty(params)
				if c.ErrorParams == nil {
					c.ErrorParams = map[string]string{}
				}
				c.NextPollAt = 0
				c.PollFailCount = 0
				c.FinishedAt = now
				c.UpdatedAt = now
			case item.Direct != nil && strings.TrimSpace(item.Direct.URL) != "":
				persisted := &PersistedDirectOutput{
					URL:              strings.TrimSpace(item.Direct.URL),
					Name:             item.Direct.Name,
					MIMEType:         item.Direct.MIMEType,
					AllowedAuthHosts: slices.Clone(item.Direct.AllowedAuthHosts),
				}
				c.Status = TaskStatusArchiving
				c.SubmitEvidence = SubmitEvidenceAccepted
				c.RemoteMeta = PersistedRemoteMeta{DirectOutput: persisted}
				c.NextPollAt = 0
				c.PollFailCount = 0
				c.ErrorCode = ""
				c.ErrorParams = map[string]string{}
				c.UpdatedAt = now
				urlIndices = append(urlIndices, c.CandidateIndex)
			case item.Direct != nil && item.Direct.Body != nil:
				c.Status = TaskStatusArchiving
				c.SubmitEvidence = SubmitEvidenceAccepted
				c.RemoteMeta = PersistedRemoteMeta{}
				c.NextPollAt = 0
				c.PollFailCount = 0
				c.ErrorCode = ""
				c.ErrorParams = map[string]string{}
				c.UpdatedAt = now
				bodyItems = append(bodyItems, DirectOutputItem{Index: c.CandidateIndex, Direct: item.Direct})
			default:
				c.Status = TaskStatusFailed
				c.SubmitEvidence = SubmitEvidenceAccepted
				c.ErrorCode = CodeBatchOutputShortfall
				c.ErrorParams = map[string]string{}
				c.NextPollAt = 0
				c.PollFailCount = 0
				c.FinishedAt = now
				c.UpdatedAt = now
			}
			changed = append(changed, i)
		}
		if waveSlot == 0 {
			return errSubmitEvidenceCAS
		}
		stmts, agg, err := buildCandidateCommitStatements(current, candidates, changed, now)
		if err != nil {
			return err
		}
		if _, err := engine.service.store.Transaction(writeCtx, stmts); err != nil {
			return err
		}
		applyAggregateToRecord(&current, agg, candidates)
		updatedTask = engine.service.presentTaskSummaryCtx(writeCtx, current)
		applied = true
		return nil
	})
	if err != nil || !applied {
		return
	}
	engine.service.publishTask(updatedTask, "updated", false)

	// 所有直出 URL 已原子落盘；逐候选入队由 archiveLoop 按 candidateExecKey 独立并发下载归档
	for _, idx := range urlIndices {
		engine.enqueueCandidateArchive(record.ID, idx, record.ProviderID)
	}
	if len(bodyItems) == 0 {
		return
	}
	for i := range items {
		if items[i].Direct != nil && items[i].Direct.Body != nil {
			handedOff[i] = true
		}
	}
	archiveCtx, err := engine.transitionExecStage(record.ID, execStageArchivingBody, true)
	if err != nil {
		for _, item := range bodyItems {
			_ = item.Direct.Body.Close()
			engine.settleCandidateTerminal(
				record.ID, item.Index, []TaskStatus{TaskStatusArchiving}, "",
				TaskStatusFailed, SubmitEvidenceAccepted, CodeSyncArchiveInterrupted, nil,
			)
		}
		return
	}
	for _, item := range bodyItems {
		if exec != nil && exec.graceExp.Load() {
			_ = item.Direct.Body.Close()
			engine.settleCandidateTerminal(
				record.ID, item.Index, []TaskStatus{TaskStatusArchiving}, "",
				TaskStatusFailed, SubmitEvidenceAccepted, CodeSyncArchiveInterrupted, nil,
			)
			continue
		}
		stream := &ArtifactStream{
			Body:     item.Direct.Body,
			Name:     nonEmptyString(item.Direct.Name, "media"),
			MIMEType: item.Direct.MIMEType,
		}
		if archiveErr := engine.archiveCandidateStreamAndCommit(archiveCtx, record.ID, item.Index, "", stream); archiveErr != nil {
			if errors.Is(archiveErr, errTaskAlreadyTerminal) {
				continue
			}
			code, params := archiveFailureDetails(archiveErr)
			engine.settleCandidateTerminal(
				record.ID, item.Index, []TaskStatus{TaskStatusArchiving}, "",
				TaskStatusFailed, SubmitEvidenceAccepted, code, params,
			)
		}
	}
}

func (engine *taskEngine) acceptRemoteHandle(
	record TaskRecord,
	candidateIndex int,
	releaseSlot func(),
	handle *RemoteHandle,
	initialStatus RemoteStatus,
	nextPollAfter time.Duration,
) {
	if handle == nil || strings.TrimSpace(handle.ID) == "" {
		engine.settleSubmitUncertainForTarget(record, candidateIndex, &TaskError{Code: "remote_task_id_missing"})
		return
	}
	status := TaskStatusQueued
	if initialStatus == RemoteStatusRunning {
		status = TaskStatusRunning
	}
	meta := PersistedRemoteMeta{HandleMeta: cloneStringMap(handle.Meta)}
	if _, err := json.Marshal(meta); err != nil {
		engine.settleSubmitUncertainForTarget(record, candidateIndex, &TaskError{Code: "remote_meta_encode_failed"})
		return
	}
	_, ok, _ := engine.mutateCandidatesTx(record.ID, true, func(current *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		pos := candidateIndexIn(candidates, candidateIndex)
		if pos < 0 {
			return nil, nil, nil
		}
		c := &candidates[pos]
		if c.Status != TaskStatusSubmitting || c.SubmitEvidence != SubmitEvidenceAmbiguous {
			return nil, nil, nil
		}
		delay := pollDelayFor(now, current.CreatedAt, nextPollAfter)
		nextPollAt := now + delay.Milliseconds()
		if nextPollAt <= now {
			nextPollAt = now + 1
		}
		c.Status = status
		c.SubmitEvidence = SubmitEvidenceAccepted
		c.RemoteTaskID = strings.TrimSpace(handle.ID)
		c.RemoteMeta = meta
		c.NextPollAt = nextPollAt
		c.PollFailCount = 0
		c.ErrorCode = ""
		c.ErrorParams = map[string]string{}
		c.UpdatedAt = now
		return []int{pos}, nil, nil
	})
	if !ok {
		return
	}
	if releaseSlot != nil {
		releaseSlot()
	}
	engine.WakeDispatch()
}

func (engine *taskEngine) archiveDirectBody(
	exec *activeExecution,
	record TaskRecord,
	candidateIndex int,
	direct *DirectOutput,
) {
	body := direct.Body
	handedOff := false
	defer func() {
		if !handedOff && body != nil {
			_ = body.Close()
		}
	}()
	execKey := taskExecKey(record.ID)
	if exec != nil && exec.execKey != "" {
		execKey = exec.execKey
	} else if record.ExecutionMode == ExecutionModeFanout {
		execKey = candidateExecKey(record.ID, candidateIndex)
	}
	if exec != nil && exec.graceExp.Load() {
		engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceAccepted, &TaskError{Code: CodeSyncArchiveInterrupted})
		return
	}
	archiveCtx, err := engine.transitionExecStage(execKey, execStageArchivingBody, true)
	if err != nil {
		engine.settleSubmitUncertainForTarget(record, candidateIndex, transitionTaskError(err))
		return
	}
	if exec != nil && exec.graceExp.Load() {
		engine.settleSubmitFailureForTarget(record, candidateIndex, SubmitEvidenceAccepted, &TaskError{Code: CodeSyncArchiveInterrupted})
		return
	}
	archiving, ok := engine.markCandidateArchiving(record, candidateIndex, PersistedRemoteMeta{})
	if !ok {
		return
	}
	handedOff = true
	stream := &ArtifactStream{
		Body:     body,
		Name:     nonEmptyString(direct.Name, "media"),
		MIMEType: direct.MIMEType,
	}
	if err := engine.archiveCandidateStreamAndCommit(archiveCtx, archiving.ID, candidateIndex, "", stream); err != nil {
		if errors.Is(err, errTaskAlreadyTerminal) {
			return
		}
		code, params := archiveFailureDetails(err)
		engine.settleCandidateTerminal(
			archiving.ID, candidateIndex, []TaskStatus{TaskStatusArchiving}, "",
			TaskStatusFailed, SubmitEvidenceAccepted, code, params,
		)
	}
}

func (engine *taskEngine) archiveDirectURL(
	exec *activeExecution,
	record TaskRecord,
	candidateIndex int,
	resolved ResolvedMediaBinding,
	direct *DirectOutput,
) {
	persisted := &PersistedDirectOutput{
		URL:              strings.TrimSpace(direct.URL),
		Name:             direct.Name,
		MIMEType:         direct.MIMEType,
		AllowedAuthHosts: slices.Clone(direct.AllowedAuthHosts),
	}
	execKey := taskExecKey(record.ID)
	if exec != nil && exec.execKey != "" {
		execKey = exec.execKey
	} else if record.ExecutionMode == ExecutionModeFanout {
		execKey = candidateExecKey(record.ID, candidateIndex)
	}
	unlock := engine.lockTask(record.ID)
	archiving, ok := engine.markCandidateArchiving(record, candidateIndex, PersistedRemoteMeta{DirectOutput: persisted})
	if !ok {
		unlock()
		return
	}
	if engine.isPaused() || engine.isClosed() {
		unlock()
		return
	}
	downloadCtx, err := engine.transitionExecStage(execKey, execStageArchivingRemote, false)
	if err != nil {
		unlock()
		return
	}
	downloadKey := candidateExecKey(record.ID, candidateIndex)
	unregister := engine.bindActiveDownload(downloadKey, record.ID)
	defer unregister()
	current, loadErr := engine.service.loadTaskRecord(downloadCtx, record.ID)
	pos := candidateIndexIn(current.Candidates, candidateIndex)
	if loadErr != nil || pos < 0 ||
		current.Candidates[pos].Status != TaskStatusArchiving || !current.Candidates[pos].HasRemoteLocator() {
		unlock()
		return
	}
	archiving = current
	unlock()
	if downloadCtx.Err() != nil {
		return
	}
	engine.downloadCandidateDirectURLAndArchive(downloadCtx, archiving, candidateIndex, resolved, persisted)
}

func (engine *taskEngine) markCandidateArchiving(record TaskRecord, candidateIndex int, meta PersistedRemoteMeta) (TaskRecord, bool) {
	if _, err := json.Marshal(meta); err != nil {
		return TaskRecord{}, false
	}
	updated := record
	_, ok, _ := engine.mutateCandidatesTx(record.ID, true, func(current *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		pos := candidateIndexIn(candidates, candidateIndex)
		if pos < 0 {
			return nil, nil, nil
		}
		c := &candidates[pos]
		if c.Status != TaskStatusSubmitting || c.SubmitEvidence != SubmitEvidenceAmbiguous {
			return nil, nil, nil
		}
		c.Status = TaskStatusArchiving
		c.SubmitEvidence = SubmitEvidenceAccepted
		c.RemoteMeta = meta
		c.NextPollAt = 0
		c.PollFailCount = 0
		c.ErrorCode = ""
		c.ErrorParams = map[string]string{}
		c.UpdatedAt = now
		updated = *current
		return []int{pos}, nil, nil
	})
	if !ok {
		return TaskRecord{}, false
	}
	return updated, true
}

func (engine *taskEngine) downloadCandidateDirectURLAndArchive(
	downloadCtx context.Context,
	record TaskRecord,
	candidateIndex int,
	resolved ResolvedMediaBinding,
	direct *PersistedDirectOutput,
) {
	provider, ok := engine.service.providerCopy(record.ProviderID)
	if !ok {
		engine.settleCandidateUncertain(
			record.ID, candidateIndex, []TaskStatus{TaskStatusArchiving}, "", "",
			CodeProviderMissing, nil, nil,
		)
		return
	}
	conn := engine.service.mediaConnectionForRecord(record, provider, resolved)
	engine.archiveCandidateDownloadWithRetry(downloadCtx, record.ID, candidateIndex, "", func(attemptCtx context.Context) (*ArtifactStream, error) {
		return engine.fetchDirectURL(attemptCtx, conn, direct)
	})
}

type downloadBodyTracker struct {
	body    io.ReadCloser
	readErr error
}

func (tracker *downloadBodyTracker) Read(target []byte) (int, error) {
	n, err := tracker.body.Read(target)
	if err != nil && err != io.EOF && tracker.readErr == nil {
		tracker.readErr = err
	}
	return n, err
}

func (tracker *downloadBodyTracker) Close() error {
	return tracker.body.Close()
}

func downloadAttemptBodyError(timedOut bool, readErr error) *TaskError {
	if timedOut || errors.Is(readErr, context.DeadlineExceeded) {
		return &TaskError{Code: "request_timeout", Retryable: true}
	}
	return &TaskError{Code: "transport_error", Retryable: true}
}

// archiveCandidateDownloadWithRetry 每次下载尝试以独立有界上下文覆盖响应头与正文复制，
// 正文断流或单次尝试超时按轻退避重试同一已落盘定位符，父上下文取消或放弃立即退出
func (engine *taskEngine) archiveCandidateDownloadWithRetry(
	parentCtx context.Context,
	taskID string,
	candidateIndex int,
	expectedRemoteTaskID string,
	open func(context.Context) (*ArtifactStream, error),
) {
	for attempt := 0; ; attempt++ {
		attemptCtx, cancelAttempt := context.WithTimeout(parentCtx, engine.downloadAttemptTimeout())
		stream, err := open(attemptCtx)
		timedOut := attemptCtx.Err() == context.DeadlineExceeded && parentCtx.Err() == nil
		if err == nil && (stream == nil || stream.Body == nil) {
			cancelAttempt()
			if parentCtx.Err() != nil {
				return
			}
			engine.settleCandidateTerminal(
				taskID, candidateIndex, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, TaskStatusFailed,
				"", "download_empty", nil,
			)
			return
		}
		if err == nil {
			tracker := &downloadBodyTracker{body: stream.Body}
			wrapped := *stream
			wrapped.Body = tracker
			archiveErr := engine.archiveCandidateStreamAndCommit(attemptCtx, taskID, candidateIndex, expectedRemoteTaskID, &wrapped)
			attemptTimedOut := attemptCtx.Err() == context.DeadlineExceeded && parentCtx.Err() == nil
			cancelAttempt()
			if archiveErr == nil {
				return
			}
			if parentCtx.Err() != nil {
				return
			}
			bodyReadFailed := tracker.readErr != nil && !errors.Is(tracker.readErr, io.EOF)
			if bodyReadFailed {
				err = downloadAttemptBodyError(attemptTimedOut, tracker.readErr)
			} else if attemptTimedOut && errors.Is(archiveErr, context.DeadlineExceeded) {
				err = &TaskError{Code: "request_timeout", Retryable: true}
			} else {
				engine.handleCandidateArchiveFailure(parentCtx, taskID, candidateIndex, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, archiveErr)
				return
			}
		} else {
			cancelAttempt()
			if parentCtx.Err() != nil {
				return
			}
			if timedOut {
				err = &TaskError{Code: "request_timeout", Retryable: true}
			}
		}
		disposition, taskErr := classifyDownloadError(err)
		if disposition == FailureDirectURLExpired || taskErr.Code == CodeDirectOutputURLExpired {
			engine.settleCandidateTerminal(
				taskID, candidateIndex, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, TaskStatusFailed,
				SubmitEvidenceAccepted, CodeDirectOutputURLExpired, taskErr.Params,
			)
			return
		}
		if !taskErr.Retryable {
			engine.settleCandidateTerminal(
				taskID, candidateIndex, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, TaskStatusFailed,
				"", taskErr.Code, taskErr.Params,
			)
			return
		}
		if attempt >= len(directDownloadBackoffs) {
			engine.settleCandidateUncertain(
				taskID, candidateIndex, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, "",
				taskErr.Code, taskErr.Params, nil,
			)
			return
		}
		delay := directDownloadBackoffs[attempt]
		if taskErr.RetryAfter > delay {
			delay = taskErr.RetryAfter
		}
		if waitErr := engine.waitCtx(parentCtx, delay); waitErr != nil {
			return
		}
	}
}

func (engine *taskEngine) fetchDirectURL(
	ctx context.Context,
	conn Connection,
	direct *PersistedDirectOutput,
) (*ArtifactStream, error) {
	return fetchDirectOutputURL(ctx, engine.service.requestHTTPClient, conn, direct, engine.nowMs())
}

func fetchDirectOutputURL(
	ctx context.Context,
	baseClient *http.Client,
	conn Connection,
	direct *PersistedDirectOutput,
	nowMs int64,
) (*ArtifactStream, error) {
	if conn.Client == nil {
		conn.Client = baseClient
	}
	return fetchDirectURLStream(
		ctx,
		conn,
		directURLTarget{
			url:              direct.URL,
			fallbackName:     direct.Name,
			fallbackMIME:     direct.MIMEType,
			allowedAuthHosts: direct.AllowedAuthHosts,
		},
		nowMs,
	)
}

type directURLTarget struct {
	url              string
	fallbackName     string
	fallbackMIME     string
	allowedAuthHosts []string
}

func fetchDirectURLStream(
	ctx context.Context,
	conn Connection,
	target directURLTarget,
	nowMs int64,
) (*ArtifactStream, error) {
	targetURL := strings.TrimSpace(target.url)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, &TaskError{Code: "download_url_invalid", Retryable: false}
	}
	request.Header.Set("User-Agent", "Kurobako/0.1")
	if conn.APIKey != "" {
		request.Header.Set("Authorization", "Bearer "+conn.APIKey)
	}
	baseClient := conn.Client
	if baseClient == nil {
		baseClient = platform.NewHTTPClient(0)
	}
	client := platform.WrapCredentialScopedClient(baseClient, platform.CredentialScope{
		BaseURL:      conn.BaseURL,
		AllowedHosts: slices.Clone(target.allowedAuthHosts),
	})
	response, err := client.Do(request)
	if err != nil {
		if errors.Is(err, platform.ErrLoopbackOnly) {
			return nil, &TaskError{Code: "loopback_blocked", Retryable: false, Disposition: FailureRejected}
		}
		code := "transport_error"
		if errors.Is(err, context.DeadlineExceeded) {
			code = "request_timeout"
		}
		return nil, &TaskError{Code: code, Retryable: true}
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		retryAfter := parseRetryAfterHeader(response.Header, nowMs)
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
		_ = response.Body.Close()
		switch response.StatusCode {
		case http.StatusForbidden, http.StatusNotFound, http.StatusGone:
			return nil, &TaskError{
				Code: CodeDirectOutputURLExpired, Retryable: false, Disposition: FailureDirectURLExpired,
			}
		case http.StatusTooManyRequests:
			return nil, &TaskError{Code: "rate_limited", Retryable: true, RetryAfter: retryAfter}
		default:
			params := map[string]string{"status": strconv.Itoa(response.StatusCode)}
			if response.StatusCode >= 500 {
				return nil, &TaskError{Code: "remote_server_error", Params: params, Retryable: true, RetryAfter: retryAfter}
			}
			return nil, &TaskError{
				Code: "remote_rejected_request", Params: params, Retryable: false, Disposition: FailureRejected,
			}
		}
	}
	mediaType := ""
	if raw := strings.TrimSpace(response.Header.Get("Content-Type")); raw != "" {
		if parsed, _, parseErr := mime.ParseMediaType(raw); parseErr == nil {
			mediaType = strings.ToLower(parsed)
		} else {
			mediaType = strings.ToLower(raw)
		}
	}
	if mediaType == "application/octet-stream" || mediaType == "binary/octet-stream" {
		mediaType = ""
	}
	if mediaType == "" {
		mediaType = target.fallbackMIME
	}
	name := strings.TrimSpace(target.fallbackName)
	if name == "" {
		if parsedURL, parseErr := url.Parse(targetURL); parseErr == nil {
			baseName := path.Base(strings.TrimSpace(parsedURL.Path))
			if baseName != "" && baseName != "." && baseName != "/" && strings.Contains(baseName, ".") {
				name = baseName
			}
		}
	}
	if name == "" {
		name = "media"
	}
	return &ArtifactStream{Body: response.Body, Name: name, MIMEType: mediaType}, nil
}

func (engine *taskEngine) preUploadMedia(
	ctx context.Context,
	record TaskRecord,
	protocol MediaProtocol,
	conn Connection,
) (FileUploader, []uploadedMediaRef, error) {
	uploader := engine.service.fileUploaderForPreset(record.Snapshot.PresetID)
	if isNilValue(uploader) {
		return nil, nil, nil
	}
	spec := protocol.Spec()
	assets := engine.assetService()
	refs := []uploadedMediaRef{}
	for _, purpose := range record.Snapshot.UploadPurposes {
		requirement, ok := findUploadRequirement(spec, purpose)
		if !ok || !uploader.SupportsPurpose(purpose) {
			continue
		}
		for _, input := range record.Snapshot.Inputs {
			if input.AssetID == "" || input.Kind == NodeKindText || !slices.Contains(requirement.InputKinds, input.Kind) {
				continue
			}
			if input.BlobID == "" {
				return uploader, nil, &TaskError{Code: "input_unreadable", Retryable: false}
			}
			if assets == nil {
				return uploader, nil, &TaskError{Code: "asset_service_unavailable", Retryable: false}
			}
			blobID := input.BlobID
			maxBytes := requirement.MaxBytes[input.Kind]
			ref, err := uploader.Upload(ctx, conn, FileUploadInput{
				BlobID:   blobID,
				Kind:     input.Kind,
				Name:     input.Name,
				Purpose:  purpose,
				MaxBytes: maxBytes,
				Open: func(openCtx context.Context) (io.ReadCloser, error) {
					return assets.OpenBlob(openCtx, blobID)
				},
			})
			if err != nil {
				return uploader, nil, err
			}
			refs = append(refs, uploadedMediaRef{
				SlotIndex: input.SlotIndex,
				BlobID:    blobID,
				Purpose:   purpose,
				Ref:       ref,
			})
		}
	}
	return uploader, refs, nil
}

func findUploadRequirement(spec MediaProtocolSpec, purpose string) (UploadRequirement, bool) {
	for _, requirement := range spec.UploadSupport {
		if requirement.Purpose == purpose {
			return requirement, true
		}
	}
	return UploadRequirement{}, false
}

func (engine *taskEngine) submitMediaInputs(
	record TaskRecord,
	uploaded []uploadedMediaRef,
) ([]MediaInput, error) {
	assets := engine.assetService()
	refBySlot := map[int]string{}
	for _, item := range uploaded {
		refBySlot[item.SlotIndex] = item.Ref
	}
	inputs := make([]MediaInput, 0, len(record.Snapshot.Inputs))
	for _, descriptor := range record.Snapshot.Inputs {
		if descriptor.AssetID == "" {
			continue
		}
		input := MediaInput{
			SlotIndex:   descriptor.SlotIndex,
			Role:        descriptor.Role,
			Kind:        descriptor.Kind,
			Name:        descriptor.Name,
			BlobID:      descriptor.BlobID,
			Text:        descriptor.TextBody,
			UploadedRef: refBySlot[descriptor.SlotIndex],
		}
		if descriptor.Kind != NodeKindText && descriptor.BlobID != "" {
			if assets == nil {
				return nil, &TaskError{Code: "asset_service_unavailable", Retryable: false}
			}
			blobID := descriptor.BlobID
			input.Open = func(openCtx context.Context) (io.ReadCloser, error) {
				return assets.OpenBlob(openCtx, blobID)
			}
		}
		inputs = append(inputs, input)
	}
	return inputs, nil
}

func (engine *taskEngine) invalidateUploadedRefs(
	parent context.Context,
	conn Connection,
	uploader FileUploader,
	uploaded []uploadedMediaRef,
	taskErr *TaskError,
) error {
	targets := uploaded
	if taskErr != nil {
		if expectedRef := strings.TrimSpace(taskErr.Params["uploaded_ref"]); expectedRef != "" {
			matched := make([]uploadedMediaRef, 0, 1)
			for _, item := range uploaded {
				if item.Ref == expectedRef {
					matched = append(matched, item)
				}
			}
			if len(matched) > 0 {
				targets = matched
			}
		}
	}
	seen := map[string]bool{}
	ctx, cancel := context.WithTimeout(parent, preUploadTimeout)
	defer cancel()
	for _, item := range targets {
		key := item.BlobID + "\x00" + item.Purpose + "\x00" + item.Ref
		if seen[key] {
			continue
		}
		seen[key] = true
		if err := uploader.Invalidate(ctx, conn, item.BlobID, item.Purpose, item.Ref); err != nil {
			return err
		}
	}
	return nil
}

func (engine *taskEngine) withDBWrite(fn func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	defer cancel()
	return engine.service.store.WithWrite(ctx, fn)
}

// writeSubmitEvidenceAmbiguousForTarget 遵循 lockTask → WithWrite → Transaction 锁序；
// fan-out 仅对目标候选执行 CAS，非 fan-out 仅对本轮有序 submitting(not_sent) 子集执行 CAS 并返回其候选索引
func (engine *taskEngine) writeSubmitEvidenceAmbiguousForTarget(taskID string, candidateIndex int, fanoutPerCandidate bool) ([]int, error) {
	unlock := engine.lockTask(taskID)
	defer unlock()
	var waveIndices []int
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if len(current.Candidates) == 0 {
			return errSubmitEvidenceCAS
		}
		now := engine.nowMs()
		if fanoutPerCandidate {
			pos := candidateIndexIn(current.Candidates, candidateIndex)
			if pos < 0 || current.Candidates[pos].Status != TaskStatusSubmitting ||
				current.Candidates[pos].SubmitEvidence != SubmitEvidenceNotSent {
				return errSubmitEvidenceCAS
			}
			candidates := cloneCandidateRecords(current.Candidates)
			candidates[pos].SubmitEvidence = SubmitEvidenceAmbiguous
			candidates[pos].UpdatedAt = now
			stmts, _, err := buildCandidateCommitStatements(current, candidates, []int{pos}, now)
			if err != nil {
				return err
			}
			// 将候选 UPDATE 改为带 CAS 谓词，严格验证 Changes == 1
			stmts[0] = sqlite.Statement{
				SQL: `UPDATE generation_task_candidates
					SET submit_evidence=?, updated_at=?
					WHERE task_id=? AND candidate_index=? AND status=? AND submit_evidence=?`,
				Args: []any{
					string(SubmitEvidenceAmbiguous), now, taskID, candidateIndex,
					string(TaskStatusSubmitting), string(SubmitEvidenceNotSent),
				},
			}
			results, err := engine.service.store.Transaction(writeCtx, stmts)
			if err != nil {
				return err
			}
			if len(results) < 1 || results[0].Changes != 1 {
				return errSubmitEvidenceCAS
			}
			waveIndices = []int{candidateIndex}
			return nil
		}
		// native_batch 重试子集时父聚合 submit_evidence 可能仍为 accepted，严禁以父列拦子集
		candidates := cloneCandidateRecords(current.Candidates)
		changed := make([]int, 0, len(candidates))
		indices := make([]int, 0, len(candidates))
		for i := range candidates {
			if isTerminalStatus(candidates[i].Status) {
				continue
			}
			if candidates[i].Status != TaskStatusSubmitting || candidates[i].SubmitEvidence != SubmitEvidenceNotSent {
				return errSubmitEvidenceCAS
			}
			candidates[i].SubmitEvidence = SubmitEvidenceAmbiguous
			candidates[i].UpdatedAt = now
			changed = append(changed, i)
			indices = append(indices, candidates[i].CandidateIndex)
		}
		if len(changed) == 0 {
			return errSubmitEvidenceCAS
		}
		stmts, _, err := buildCandidateCommitStatements(current, candidates, changed, now)
		if err != nil {
			return err
		}
		for i, pos := range changed {
			stmts[i] = sqlite.Statement{
				SQL: `UPDATE generation_task_candidates
					SET submit_evidence=?, updated_at=?
					WHERE task_id=? AND candidate_index=? AND status=? AND submit_evidence=?`,
				Args: []any{
					string(SubmitEvidenceAmbiguous), now, taskID, candidates[pos].CandidateIndex,
					string(TaskStatusSubmitting), string(SubmitEvidenceNotSent),
				},
			}
		}
		results, err := engine.service.store.Transaction(writeCtx, stmts)
		if err != nil {
			return err
		}
		if len(results) != len(stmts) {
			return errSubmitEvidenceCAS
		}
		for i := range changed {
			if results[i].Changes != 1 {
				return errSubmitEvidenceCAS
			}
		}
		waveIndices = indices
		return nil
	})
	if err != nil {
		return nil, err
	}
	return waveIndices, nil
}

func (engine *taskEngine) resetSubmitEvidenceNotSentForTarget(taskID string, candidateIndex int, fanoutPerCandidate bool) error {
	unlock := engine.lockTask(taskID)
	defer unlock()
	return engine.withDBWrite(func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if len(current.Candidates) == 0 {
			return errSubmitEvidenceCAS
		}
		now := engine.nowMs()
		if fanoutPerCandidate {
			pos := candidateIndexIn(current.Candidates, candidateIndex)
			if pos < 0 || current.Candidates[pos].Status != TaskStatusSubmitting ||
				current.Candidates[pos].SubmitEvidence != SubmitEvidenceAmbiguous {
				return errSubmitEvidenceCAS
			}
			candidates := cloneCandidateRecords(current.Candidates)
			candidates[pos].SubmitEvidence = SubmitEvidenceNotSent
			candidates[pos].UpdatedAt = now
			stmts, _, err := buildCandidateCommitStatements(current, candidates, []int{pos}, now)
			if err != nil {
				return err
			}
			stmts[0] = sqlite.Statement{
				SQL: `UPDATE generation_task_candidates
					SET submit_evidence=?, updated_at=?
					WHERE task_id=? AND candidate_index=? AND status=? AND submit_evidence=?`,
				Args: []any{
					string(SubmitEvidenceNotSent), now, taskID, candidateIndex,
					string(TaskStatusSubmitting), string(SubmitEvidenceAmbiguous),
				},
			}
			results, err := engine.service.store.Transaction(writeCtx, stmts)
			if err != nil {
				return err
			}
			if len(results) < 1 || results[0].Changes != 1 {
				return errSubmitEvidenceCAS
			}
			return nil
		}
		// native_batch 重试子集时仅回置本轮非终态 submitting(ambiguous) 候选
		candidates := cloneCandidateRecords(current.Candidates)
		changed := make([]int, 0, len(candidates))
		for i := range candidates {
			if isTerminalStatus(candidates[i].Status) {
				continue
			}
			if candidates[i].Status != TaskStatusSubmitting || candidates[i].SubmitEvidence != SubmitEvidenceAmbiguous {
				return errSubmitEvidenceCAS
			}
			candidates[i].SubmitEvidence = SubmitEvidenceNotSent
			candidates[i].UpdatedAt = now
			changed = append(changed, i)
		}
		if len(changed) == 0 {
			return errSubmitEvidenceCAS
		}
		stmts, _, err := buildCandidateCommitStatements(current, candidates, changed, now)
		if err != nil {
			return err
		}
		_, err = engine.service.store.Transaction(writeCtx, stmts)
		return err
	})
}

func (engine *taskEngine) archiveCandidateStreamAndCommit(
	downloadCtx context.Context,
	taskID string,
	candidateIndex int,
	expectedRemoteTaskID string,
	stream *ArtifactStream,
) error {
	if stream == nil || stream.Body == nil {
		return &TaskError{Code: "download_empty", Retryable: false}
	}
	defer func() {
		_ = stream.Body.Close()
	}()
	assets := engine.assetService()
	if assets == nil {
		return &TaskError{Code: "asset_service_unavailable", Retryable: false}
	}
	builder := engine.service.outcomeBuilderSnapshot()
	if builder == nil {
		return ErrOutcomeBuilderUnavailable
	}
	readCtx, readCancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	initial, err := engine.service.loadTaskRecord(readCtx, taskID)
	readCancel()
	if err != nil {
		return err
	}
	prepared, err := assets.PrepareMedia(
		downloadCtx, initial.ProjectID, nonEmptyString(stream.Name, "media"),
		stream.MIMEType, stream.Body, initial.NodeKind,
	)
	if err != nil {
		return err
	}
	defer prepared.Release()
	if err := downloadCtx.Err(); err != nil {
		return err
	}
	if hooks := engine.options.Hooks; hooks != nil && hooks.OnBeforeArchiveCommit != nil {
		hooks.OnBeforeArchiveCommit(downloadCtx, taskID)
	}
	if err := downloadCtx.Err(); err != nil {
		return err
	}
	unlock := engine.lockTask(taskID)
	defer unlock()
	var batch []platform.Change
	err = engine.withDBWrite(func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if isTerminalStatus(current.Status) {
			return errTaskAlreadyTerminal
		}
		pos := candidateIndexIn(current.Candidates, candidateIndex)
		if pos < 0 {
			return errTaskAlreadyTerminal
		}
		if current.Candidates[pos].Status != TaskStatusArchiving ||
			!remoteTaskIDMatches(current.Candidates[pos], expectedRemoteTaskID) {
			return errTaskAlreadyTerminal
		}
		snapshot := current.Snapshot
		metadataInputs := make([]asset.AssetMetadataInput, 0, len(snapshot.Inputs))
		for _, descriptor := range snapshot.Inputs {
			if descriptor.AssetID == "" {
				continue
			}
			metadataInputs = append(metadataInputs, asset.AssetMetadataInput{
				SlotIndex:    descriptor.SlotIndex,
				Role:         descriptor.Role,
				Kind:         descriptor.Kind,
				Name:         descriptor.Name,
				InputAssetID: descriptor.AssetID,
				InputBlobID:  descriptor.BlobID,
			})
		}
		prompt := snapshot.Prompt
		if len(prompt) == 0 {
			prompt = current.Prompt
		}
		createdAt := engine.nowMs()
		metadataStatements, err := assets.PreparedAssetMetadataStatements(writeCtx, prepared.Asset, asset.AssetMetadata{
			AssetID:    prepared.Asset.ID,
			ProjectID:  current.ProjectID,
			ProviderID: current.ProviderID,
			ModelID:    current.ModelID,
			InputMode:  current.InputMode,
			Prompt:     asset.CloneArchivedPromptTokens(prompt),
			ParamsJSON: current.ParamsJSON,
			CreatedAt:  createdAt,
			Inputs:     metadataInputs,
		})
		if err != nil {
			return err
		}
		versionID := rand.Text()
		adoptAsCurrent := current.AdoptedVersionID == ""
		plan, err := builder.BuildMediaOutcomeStatements(writeCtx, MediaOutcome{
			ProjectID:       current.ProjectID,
			NodeID:          current.NodeID,
			NodeKind:        current.NodeKind,
			VersionID:       versionID,
			OutputAssetID:   prepared.Asset.ID,
			OutputProjectID: current.ProjectID,
			OutputKind:      current.NodeKind,
			AdoptAsCurrent:  adoptAsCurrent,
		})
		if err != nil {
			return err
		}
		extension := filepath.Ext(prepared.Blob.RelativePath)
		prepared.SetAssetName(plan.ArchiveBaseName + "-V" + strconv.Itoa(plan.VersionNumber) + extension)

		candidates := cloneCandidateRecords(current.Candidates)
		c := &candidates[pos]
		c.Status = TaskStatusSucceeded
		c.OutputAssetID = prepared.Asset.ID
		c.VersionID = versionID
		c.VersionNumber = plan.VersionNumber
		c.Progress = 1
		c.NextPollAt = 0
		c.PollFailCount = 0
		c.ErrorCode = ""
		c.ErrorParams = map[string]string{}
		c.UpdatedAt = createdAt
		c.FinishedAt = createdAt
		if adoptAsCurrent {
			current.AdoptedVersionID = versionID
			current.OutputAssetID = prepared.Asset.ID
		}
		agg := aggregateTaskFromCandidates(current, candidates, createdAt)

		statements := make([]sqlite.Statement, 0, len(prepared.Statements)+len(metadataStatements)+len(plan.Statements)+4)
		statements = append(statements, prepared.Statements...)
		statements = append(statements, metadataStatements...)
		statements = append(statements, insertGenerationVersionStatement(
			versionID, current.ID, candidateIndex, current.ProjectID, current.NodeID,
			prepared.Asset.ID, plan.VersionNumber, createdAt,
		))
		statements = append(statements, plan.Statements...)
		updateIndex := len(statements)
		statements = append(statements, sqlite.Statement{
			SQL: `UPDATE generation_task_candidates
				SET status=?, output_asset_id=?, progress=1, next_poll_at=0,
					poll_fail_count=0, error_code='', error_params='{}', updated_at=?, finished_at=?
				WHERE task_id=? AND candidate_index=? AND status=?`,
			Args: []any{
				string(TaskStatusSucceeded), prepared.Asset.ID, createdAt, createdAt,
				current.ID, candidateIndex, string(TaskStatusArchiving),
			},
		})
		statements = append(statements, updateTaskAggregateStatement(current, agg))
		if isTerminalStatus(agg.Status) {
			statements = append(statements, sqlite.Statement{
				SQL:  `DELETE FROM generation_task_inputs WHERE task_id=?`,
				Args: []any{current.ID},
			})
		}
		results, err := engine.service.store.Transaction(writeCtx, statements)
		if err != nil {
			return err
		}
		if len(results) <= updateIndex || results[updateIndex].Changes != 1 {
			return errTaskAlreadyTerminal
		}
		prepared.Commit()
		batch = append(batch, plan.Changes...)
		batch = append(batch,
			platform.Change{Resource: platform.AssetResource, ID: prepared.Asset.ID, Kind: "created"},
			platform.Change{Resource: platform.TaskResource, ID: current.ID, Kind: "updated"},
		)
		if isTerminalStatus(agg.Status) {
			batch = append(batch, platform.Change{
				Resource: platform.ProviderResource, ID: current.ProviderID, Kind: "tasks_changed",
			})
			engine.deletePreUploadState(current.ID)
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, errTaskAlreadyTerminal) {
			return nil
		}
		return err
	}
	if engine.service.changes != nil && len(batch) > 0 {
		engine.service.changes.PublishBatch(batch...)
	}
	return nil
}

func (engine *taskEngine) handleCandidateArchiveFailure(
	downloadCtx context.Context,
	taskID string,
	candidateIndex int,
	expectedStatuses []TaskStatus,
	expectedRemoteTaskID string,
	err error,
) {
	if err == nil || errors.Is(err, errTaskAlreadyTerminal) {
		return
	}
	if downloadCtx.Err() != nil {
		return
	}
	if errors.Is(err, asset.ErrInvalidMedia) {
		engine.settleCandidateTerminal(
			taskID, candidateIndex, expectedStatuses, expectedRemoteTaskID, TaskStatusFailed,
			SubmitEvidenceAccepted, CodeInvalidOutputMedia, nil,
		)
		return
	}
	code, params := archiveFailureDetails(err)
	engine.settleCandidateUncertain(taskID, candidateIndex, expectedStatuses, expectedRemoteTaskID, "", code, params, nil)
}

func remoteTaskIDMatches(candidate CandidateRecord, expectedRemoteTaskID string) bool {
	return expectedRemoteTaskID == "" || strings.TrimSpace(candidate.RemoteTaskID) == expectedRemoteTaskID
}

func (engine *taskEngine) settleCandidateTerminal(
	taskID string,
	candidateIndex int,
	expectedStatuses []TaskStatus,
	expectedRemoteTaskID string,
	next TaskStatus,
	evidence SubmitEvidence,
	code string,
	params map[string]string,
) (TaskSummary, bool) {
	if code == "" && next != TaskStatusCancelled {
		code = "request_failed"
	}
	summary, ok, _ := engine.mutateCandidatesTx(taskID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		pos := candidateIndexIn(candidates, candidateIndex)
		if pos < 0 {
			return nil, nil, nil
		}
		c := &candidates[pos]
		if !slices.Contains(expectedStatuses, c.Status) || !remoteTaskIDMatches(*c, expectedRemoteTaskID) {
			return nil, nil, nil
		}
		c.Status = next
		if evidence != "" {
			c.SubmitEvidence = evidence
		}
		c.ErrorCode = code
		c.ErrorParams = cloneParamsOrEmpty(params)
		if c.ErrorParams == nil {
			c.ErrorParams = map[string]string{}
		}
		c.NextPollAt = 0
		c.PollFailCount = 0
		c.UpdatedAt = now
		c.FinishedAt = now
		return []int{pos}, nil, nil
	})
	return summary, ok
}

func (engine *taskEngine) settleCandidateUncertain(
	taskID string,
	candidateIndex int,
	expectedStatuses []TaskStatus,
	expectedRemoteTaskID string,
	evidence SubmitEvidence,
	code string,
	params map[string]string,
	pollFailCount *int,
) (TaskSummary, bool) {
	if code == "" {
		code = "remote_status_unconfirmed"
	}
	summary, ok, _ := engine.mutateCandidatesTx(taskID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		pos := candidateIndexIn(candidates, candidateIndex)
		if pos < 0 {
			return nil, nil, nil
		}
		c := &candidates[pos]
		if !slices.Contains(expectedStatuses, c.Status) || !remoteTaskIDMatches(*c, expectedRemoteTaskID) {
			return nil, nil, nil
		}
		c.Status = TaskStatusUncertain
		if evidence != "" {
			c.SubmitEvidence = evidence
		}
		c.ErrorCode = code
		c.ErrorParams = cloneParamsOrEmpty(params)
		if c.ErrorParams == nil {
			c.ErrorParams = map[string]string{}
		}
		c.NextPollAt = 0
		c.UpdatedAt = now
		if pollFailCount != nil {
			c.PollFailCount = *pollFailCount
		}
		return []int{pos}, nil, nil
	})
	return summary, ok
}

func (engine *taskEngine) settleSubmitFailureForTarget(record TaskRecord, candidateIndex int, evidence SubmitEvidence, err error) (TaskSummary, bool) {
	code, params := taskErrorCodeParams(err)
	if record.ExecutionMode == ExecutionModeFanout && len(record.Candidates) > 0 {
		return engine.settleCandidateTerminal(
			record.ID, candidateIndex, []TaskStatus{TaskStatusSubmitting}, "",
			TaskStatusFailed, evidence, code, params,
		)
	}
	return engine.settleTerminalTask(
		record, []TaskStatus{TaskStatusSubmitting}, TaskStatusFailed,
		evidence, code, params,
	)
}

func (engine *taskEngine) settleSubmitUncertainForTarget(record TaskRecord, candidateIndex int, err error) (TaskSummary, bool) {
	code, params := taskErrorCodeParams(err)
	if record.ExecutionMode == ExecutionModeFanout && len(record.Candidates) > 0 {
		return engine.settleCandidateUncertain(
			record.ID, candidateIndex, []TaskStatus{TaskStatusSubmitting}, "",
			SubmitEvidenceAmbiguous, code, params, nil,
		)
	}
	return engine.settleUncertainTask(
		record, []TaskStatus{TaskStatusSubmitting}, SubmitEvidenceAmbiguous,
		code, params, nil,
	)
}

func (engine *taskEngine) settleSubmitFailure(record TaskRecord, evidence SubmitEvidence, err error) (TaskSummary, bool) {
	code, params := taskErrorCodeParams(err)
	return engine.settleTerminalTask(
		record, []TaskStatus{TaskStatusSubmitting}, TaskStatusFailed,
		evidence, code, params,
	)
}

func (engine *taskEngine) settleTerminalTask(
	record TaskRecord,
	expectedStatuses []TaskStatus,
	next TaskStatus,
	evidence SubmitEvidence,
	code string,
	params map[string]string,
) (TaskSummary, bool) {
	if code == "" && next != TaskStatusCancelled {
		code = "request_failed"
	}
	summary, ok, _ := engine.mutateCandidatesTx(record.ID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		changed := make([]int, 0, len(candidates))
		for i := range candidates {
			c := &candidates[i]
			if !slices.Contains(expectedStatuses, c.Status) {
				continue
			}
			c.Status = next
			if evidence != "" {
				c.SubmitEvidence = evidence
			}
			c.ErrorCode = code
			c.ErrorParams = cloneParamsOrEmpty(params)
			if c.ErrorParams == nil {
				c.ErrorParams = map[string]string{}
			}
			c.NextPollAt = 0
			c.PollFailCount = 0
			c.UpdatedAt = now
			c.FinishedAt = now
			changed = append(changed, i)
		}
		return changed, nil, nil
	})
	return summary, ok
}

func (engine *taskEngine) settleUncertainTask(
	record TaskRecord,
	expectedStatuses []TaskStatus,
	evidence SubmitEvidence,
	code string,
	params map[string]string,
	pollFailCount *int,
) (TaskSummary, bool) {
	if code == "" {
		code = "remote_status_unconfirmed"
	}
	summary, ok, _ := engine.mutateCandidatesTx(record.ID, true, func(_ *TaskRecord, candidates []CandidateRecord, now int64) ([]int, []sqlite.Statement, error) {
		changed := make([]int, 0, len(candidates))
		for i := range candidates {
			c := &candidates[i]
			if !slices.Contains(expectedStatuses, c.Status) {
				continue
			}
			c.Status = TaskStatusUncertain
			if evidence != "" {
				c.SubmitEvidence = evidence
			}
			c.ErrorCode = code
			c.ErrorParams = cloneParamsOrEmpty(params)
			if c.ErrorParams == nil {
				c.ErrorParams = map[string]string{}
			}
			c.NextPollAt = 0
			c.UpdatedAt = now
			if pollFailCount != nil {
				c.PollFailCount = *pollFailCount
			}
			changed = append(changed, i)
		}
		return changed, nil, nil
	})
	return summary, ok
}

func archiveFailureDetails(err error) (string, map[string]string) {
	if errors.Is(err, asset.ErrInvalidMedia) {
		return CodeInvalidOutputMedia, nil
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return CodeSyncArchiveInterrupted, nil
	}
	code, params := taskErrorCodeParams(err)
	if code == "" || code == "request_failed" {
		code = codeSyncArchiveFailed
	}
	return code, params
}

func taskErrorCodeParams(err error) (string, map[string]string) {
	if err == nil {
		return "request_failed", nil
	}
	if errors.Is(err, asset.ErrInvalidMedia) {
		return CodeInvalidOutputMedia, nil
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil {
		code := strings.TrimSpace(taskErr.Code)
		if code == "" {
			code = "request_failed"
		}
		return code, cloneParamsOrEmpty(taskErr.Params)
	}
	if appErr, ok := platform.AsAppError(err); ok && appErr != nil && strings.TrimSpace(appErr.Code) != "" {
		return appErr.Code, cloneParamsOrEmpty(appErr.Params)
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "request_timeout", nil
	case errors.Is(err, context.Canceled):
		return "canceled", nil
	case errors.Is(err, platform.ErrLoopbackOnly):
		return "loopback_blocked", nil
	default:
		return "request_failed", nil
	}
}

func classifySubmitError(err error) (ErrorDisposition, *TaskError) {
	if err == nil {
		return FailureUnknown, &TaskError{Code: "request_failed"}
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil {
		copyErr := *taskErr
		if copyErr.Code == "" {
			copyErr.Code = "request_failed"
		}
		copyErr.Params = cloneParamsOrEmpty(copyErr.Params)
		return copyErr.Disposition, &copyErr
	}
	code, params := taskErrorCodeParams(err)
	return FailureUnknown, &TaskError{Code: code, Params: params}
}

func classifyDownloadError(err error) (ErrorDisposition, *TaskError) {
	if err == nil {
		return FailureUnknown, &TaskError{Code: "download_failed"}
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil {
		copyErr := *taskErr
		if copyErr.Code == "" {
			copyErr.Code = "download_failed"
		}
		copyErr.Params = cloneParamsOrEmpty(copyErr.Params)
		return copyErr.Disposition, &copyErr
	}
	if errors.Is(err, platform.ErrLoopbackOnly) {
		return FailureRejected, &TaskError{Code: "loopback_blocked", Retryable: false}
	}
	if errors.Is(err, context.Canceled) {
		return FailureUnknown, &TaskError{Code: "canceled", Retryable: false}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return FailureUnknown, &TaskError{Code: "request_timeout", Retryable: true}
	}
	code, params := taskErrorCodeParams(err)
	return FailureUnknown, &TaskError{Code: code, Params: params, Retryable: true}
}

func transitionTaskError(err error) error {
	if errors.Is(err, ErrTaskEnginePaused) {
		return &TaskError{Code: "task_engine_paused", Retryable: false}
	}
	return &TaskError{Code: "task_engine_closed", Retryable: false}
}

func pauseAwareSubmitError(engine *taskEngine, err error) error {
	if engine.isPaused() || errors.Is(err, ErrTaskEnginePaused) {
		return &TaskError{Code: CodeLocalQueuedInterrupted}
	}
	return transitionTaskError(err)
}

func parseRetryAfterHeader(header http.Header, nowMs int64) time.Duration {
	if header == nil {
		return 0
	}
	raw := strings.TrimSpace(header.Get("Retry-After"))
	if raw == "" {
		return 0
	}
	if seconds, err := strconv.Atoi(raw); err == nil {
		if seconds <= 0 {
			return 0
		}
		return time.Duration(seconds) * time.Second
	}
	if parsed, err := http.ParseTime(raw); err == nil {
		delta := parsed.UnixMilli() - nowMs
		if delta <= 0 {
			return 0
		}
		return time.Duration(delta) * time.Millisecond
	}
	return 0
}

func mergeRemoteMeta(existing PersistedRemoteMeta, updated map[string]string) PersistedRemoteMeta {
	merged := existing
	if len(updated) > 0 {
		merged.HandleMeta = cloneStringMap(existing.HandleMeta)
		if merged.HandleMeta == nil {
			merged.HandleMeta = map[string]string{}
		}
		maps.Copy(merged.HandleMeta, updated)
	} else if existing.HandleMeta != nil {
		merged.HandleMeta = cloneStringMap(existing.HandleMeta)
	}
	if existing.DirectOutput != nil {
		direct := *existing.DirectOutput
		direct.AllowedAuthHosts = slices.Clone(existing.DirectOutput.AllowedAuthHosts)
		merged.DirectOutput = &direct
	}
	return merged
}

func cloneStringMap(values map[string]string) map[string]string {
	if len(values) == 0 {
		return nil
	}
	clone := make(map[string]string, len(values))
	maps.Copy(clone, values)
	return clone
}

func cloneParamsOrEmpty(values map[string]string) map[string]string {
	if len(values) == 0 {
		return nil
	}
	return cloneStringMap(values)
}

func nonEmptyString(value, fallback string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return fallback
	}
	return trimmed
}

func (engine *taskEngine) assetService() *asset.Service {
	if engine == nil || engine.service == nil || engine.service.tasks != engine {
		return nil
	}
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.service.assets
}

func (engine *taskEngine) isPaused() bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.paused
}

func (engine *taskEngine) isClosed() bool {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.closed
}

func (engine *taskEngine) bindActiveDownload(execKey, taskID string) func() {
	engine.mu.Lock()
	exec := engine.activeExec[execKey]
	if exec == nil {
		exec = engine.activeExec[taskID]
	}
	if exec != nil && exec.cancel != nil {
		engine.activeDownloads[execKey] = exec.cancel
	}
	engine.mu.Unlock()
	return func() {
		engine.mu.Lock()
		delete(engine.activeDownloads, execKey)
		engine.mu.Unlock()
	}
}

func (engine *taskEngine) cancelTaskDownloads(taskID string) {
	engine.mu.Lock()
	var cancels []context.CancelFunc
	for key, cancel := range engine.activeDownloads {
		if isExecKeyForTask(key, taskID) && cancel != nil {
			cancels = append(cancels, cancel)
		}
	}
	engine.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (engine *taskEngine) cancelCandidateDownload(taskID string, candidateIndex int) {
	targetKey := candidateExecKey(taskID, candidateIndex)
	engine.mu.Lock()
	cancel := engine.activeDownloads[targetKey]
	engine.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (service *Service) mediaProtocolForSnapshot(snapshot ExecutionSnapshot) (ResolvedMediaBinding, MediaProtocol, error) {
	if service == nil || service.registry == nil {
		return ResolvedMediaBinding{}, nil, fmt.Errorf("generation: registry unavailable")
	}
	resolved, err := service.registry.ResolveMedia(snapshot.Binding)
	if err != nil {
		return ResolvedMediaBinding{}, nil, err
	}
	if isNilValue(resolved.Protocol) {
		return ResolvedMediaBinding{}, nil, fmt.Errorf("generation: media protocol unavailable")
	}
	return resolved, resolved.Protocol, nil
}

func (service *Service) asyncPollerForSnapshot(snapshot ExecutionSnapshot) (ResolvedMediaBinding, AsyncPoller, error) {
	resolved, protocol, err := service.mediaProtocolForSnapshot(snapshot)
	if err != nil {
		return ResolvedMediaBinding{}, nil, err
	}
	poller, ok := protocol.(AsyncPoller)
	if !ok || isNilValue(poller) {
		return ResolvedMediaBinding{}, nil, fmt.Errorf("generation: media protocol does not implement AsyncPoller")
	}
	return resolved, poller, nil
}

func (service *Service) mediaConnectionForRecord(
	record TaskRecord,
	provider Provider,
	resolved ResolvedMediaBinding,
) Connection {
	baseURL, apiKey := service.taskConnectionCredentials(provider, record.Snapshot.EffectiveBaseURL)
	client := service.requestHTTPClient
	return Connection{
		ProviderID: provider.ID,
		PresetID:   provider.PresetID,
		SiteID:     provider.SiteID,
		Protocol:   resolved.Binding.Target,
		BaseURL:    baseURL,
		APIKey:     apiKey,
		ModelID:    record.Snapshot.ModelID,
		Client:     client,
	}
}

func (service *Service) fileUploaderForPreset(presetID string) FileUploader {
	if service == nil || service.registry == nil || presetID == "" {
		return nil
	}
	preset, ok := service.registry.Preset(presetID)
	if !ok || isNilValue(preset.FileUploader) {
		return nil
	}
	return preset.FileUploader
}
