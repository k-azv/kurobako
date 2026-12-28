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

func (engine *taskEngine) mutateTaskTx(
	taskID string,
	publish bool,
	mutate func(current *TaskRecord, now int64) (changed bool, extra []sqlite.Statement, err error),
) (TaskSummary, bool, error) {
	var (
		summary   TaskSummary
		applied   bool
		reclaimed []string
	)
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		now := engine.nowMs()
		changed, extra, err := mutate(&current, now)
		if err != nil || !changed {
			return err
		}
		stmt, err := updateTaskStatement(current)
		if err != nil {
			return err
		}
		statements := make([]sqlite.Statement, 0, len(extra)+2)
		statements = append(statements, extra...)
		statements = append(statements, stmt)
		var candidates []string
		if isTerminalStatus(current.Status) {
			candidates = engine.service.loadTaskInputAssetIDs(writeCtx, current.ID)
			statements = append(statements, deleteTaskInputsStatement(current.ID))
		}
		if _, err := engine.service.store.Transaction(writeCtx, statements); err != nil {
			return err
		}
		reclaimed = engine.service.reclaimReleasedInternalAssets(writeCtx, candidates)
		summary = engine.service.presentTaskSummaryCtx(writeCtx, current)
		applied = true
		return nil
	})
	if err != nil || !applied {
		return TaskSummary{}, false, err
	}
	engine.service.publishDeletedAssets(reclaimed)
	if publish {
		engine.service.publishTask(summary, "updated", false)
	}
	return summary, true, nil
}

func (engine *taskEngine) dispatchMediaWave(
	exec *activeExecution,
	releaseSlot func(),
	waveTaskIDs []string,
) bool {
	if len(waveTaskIDs) == 0 {
		return true
	}
	readCtx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	record, err := engine.service.loadTaskRecord(readCtx, waveTaskIDs[0])
	cancel()
	if err != nil {
		return true
	}
	if record.NodeKind == NodeKindText {
		return false
	}
	engine.executeMediaWave(exec, releaseSlot, record, waveTaskIDs)
	return true
}

func (engine *taskEngine) executeMediaWave(
	exec *activeExecution,
	releaseSlot func(),
	record TaskRecord,
	waveTaskIDs []string,
) {
	resolved, protocol, err := engine.service.mediaProtocolForSnapshot(record.Snapshot)
	if err != nil {
		engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceNotSent, &TaskError{
			Code: CodeExecutionDriverUnavailable,
		})
		return
	}
	success, ok := engine.executeMediaSubmit(exec, record, waveTaskIDs, resolved, protocol)
	if !ok || success == nil {
		return
	}
	engine.handleSubmitOutcome(exec, releaseSlot, record, waveTaskIDs, resolved, success)
}

func (engine *taskEngine) executeMediaSubmit(
	exec *activeExecution,
	record TaskRecord,
	waveTaskIDs []string,
	resolved ResolvedMediaBinding,
	protocol MediaProtocol,
) (*submitSuccess, bool) {
	service := engine.service
	useSharedPreUpload := record.BatchID != ""
	execKey := record.ID
	if exec != nil && exec.execKey != "" {
		execKey = exec.execKey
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
			engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceNotSent, &TaskError{Code: CodeProviderMissing})
			return nil, false
		}
		conn := service.mediaConnectionForRecord(record, provider, resolved)
		if !havePreUpload {
			preCtx, err := engine.transitionExecStage(execKey, execStagePreUpload, false)
			if err != nil {
				engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceNotSent, pauseAwareSubmitError(engine, err))
				return nil, false
			}
			if useSharedPreUpload {
				res, uploadErr := engine.acquireTaskPreUpload(preCtx, record, protocol, conn)
				uploader, uploaded, uploadEpoch, err = res.uploader, res.refs, res.epoch, uploadErr
			} else {
				timeoutCtx, preCancel := context.WithTimeout(preCtx, preUploadTimeout)
				uploader, uploaded, err = engine.preUploadMedia(timeoutCtx, record, protocol, conn)
				preCancel()
			}
			if err != nil {
				if engine.isPaused() {
					engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceNotSent, &TaskError{Code: CodeLocalQueuedInterrupted})
				} else {
					engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceNotSent, err)
				}
				return nil, false
			}
			preUploadConn = conn
			havePreUpload = true
		}
		inputs, err := engine.submitMediaInputs(record, uploaded)
		if err != nil {
			engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceNotSent, err)
			return nil, false
		}
		ambCtx, err := engine.transitionExecStage(execKey, execStageAmbiguous, false)
		if err != nil {
			engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceNotSent, pauseAwareSubmitError(engine, err))
			return nil, false
		}
		if hooks := engine.options.Hooks; hooks != nil && hooks.OnBeforeAmbiguousWrite != nil {
			hooks.OnBeforeAmbiguousWrite(ambCtx, record.ID)
		}
		if err := engine.writeWaveSubmitEvidenceAmbiguous(waveTaskIDs); err != nil {
			if errors.Is(err, errSubmitEvidenceCAS) {
				return nil, false
			}
			engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceNotSent, &TaskError{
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
		request := SubmitRequest{
			ModelID:   modelID,
			InputMode: record.Snapshot.InputMode,
			Prompt:    asset.CloneArchivedPromptTokens(prompt),
			Params:    NewTrackedParamReader(resolved.Capabilities, record.Snapshot.InputMode, record.Snapshot.Params),
			Inputs:    inputs,
			Count:     len(waveTaskIDs),
		}
		submitCtx, submitCancel := context.WithTimeout(ambCtx, submitRequestTimeout)
		outcome, submitErr := protocol.Submit(submitCtx, conn, request)
		submitCancel()
		if submitErr != nil {
			if exec != nil && exec.graceExp.Load() {
				engine.settleWaveSubmitUncertain(waveTaskIDs, &TaskError{Code: CodeSubmitInterruptedUncertain})
				return nil, false
			}
			disposition, taskErr := classifySubmitError(submitErr)
			switch disposition {
			case FailureNotSent:
				if resetErr := engine.resetWaveSubmitEvidenceNotSent(waveTaskIDs); resetErr != nil {
					if errors.Is(resetErr, errSubmitEvidenceCAS) {
						return nil, false
					}
					engine.settleWaveSubmitUncertain(waveTaskIDs, taskErr)
					return nil, false
				}
				engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceNotSent, taskErr)
				return nil, false
			case FailureFileExpired:
				if attempt == 0 && len(uploaded) > 0 && !isNilValue(uploader) {
					if useSharedPreUpload {
						refreshed, refreshErr := engine.refreshTaskPreUpload(
							ambCtx, record, protocol, resolved, preUploadConn, uploader, uploadEpoch, uploaded, taskErr,
						)
						if refreshErr != nil {
							if (exec != nil && exec.graceExp.Load()) || ambCtx.Err() != nil {
								engine.settleWaveSubmitUncertain(waveTaskIDs, &TaskError{Code: CodeSubmitInterruptedUncertain})
							} else {
								engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceRejected, taskErr)
							}
							return nil, false
						}
						if resetErr := engine.resetWaveSubmitEvidenceNotSent(waveTaskIDs); resetErr != nil {
							if errors.Is(resetErr, errSubmitEvidenceCAS) {
								return nil, false
							}
							engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceRejected, taskErr)
							return nil, false
						}
						uploader = refreshed.uploader
						uploaded = refreshed.refs
						uploadEpoch = refreshed.epoch
						havePreUpload = true
						continue
					}
					if invalidateErr := engine.invalidateUploadedRefs(ambCtx, conn, uploader, uploaded, taskErr); invalidateErr == nil {
						if resetErr := engine.resetWaveSubmitEvidenceNotSent(waveTaskIDs); resetErr == nil {
							havePreUpload = false
							continue
						} else if errors.Is(resetErr, errSubmitEvidenceCAS) {
							return nil, false
						}
					}
				}
				engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceRejected, taskErr)
				return nil, false
			case FailureRejected:
				engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceRejected, taskErr)
				return nil, false
			default:
				engine.settleWaveSubmitUncertain(waveTaskIDs, taskErr)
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
	waveTaskIDs []string,
	resolved ResolvedMediaBinding,
	success *submitSuccess,
) {
	outcome := success.outcome
	if len(waveTaskIDs) > 1 {
		items := outcome.DirectItems
		if len(items) == 0 && outcome.Direct != nil {
			items = []DirectOutputItem{{Index: 0, Direct: outcome.Direct}}
		}
		engine.handleDirectBatchOutcome(exec, releaseSlot, record, waveTaskIDs, items)
		return
	}
	direct := outcome.Direct
	if direct == nil && len(outcome.DirectItems) > 0 {
		item := outcome.DirectItems[0]
		if item.Error != nil {
			engine.settleWaveSubmitFailure(waveTaskIDs, SubmitEvidenceAccepted, item.Error)
			return
		}
		direct = item.Direct
	}
	if direct != nil {
		if direct.Body != nil {
			engine.archiveDirectBody(exec, record, direct)
			return
		}
		if strings.TrimSpace(direct.URL) != "" {
			engine.archiveDirectURL(exec, record, resolved, direct)
			return
		}
		engine.settleWaveSubmitUncertain(waveTaskIDs, &TaskError{Code: "submit_outcome_invalid"})
		return
	}
	if outcome.Remote != nil {
		engine.acceptRemoteHandle(record, releaseSlot, outcome.Remote, outcome.InitialStatus, outcome.NextPollAfter)
		return
	}
	engine.settleWaveSubmitUncertain(waveTaskIDs, &TaskError{Code: "submit_outcome_invalid"})
}

func (engine *taskEngine) handleDirectBatchOutcome(
	exec *activeExecution,
	releaseSlot func(),
	record TaskRecord,
	waveTaskIDs []string,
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

	type bodyTarget struct {
		taskID string
		direct *DirectOutput
	}
	var (
		urlTargets      []TaskRecord
		bodyItems       []bodyTarget
		updated         []TaskSummary
		releasedTaskIDs []string
		reclaimed       []string
		applied         bool
	)
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		now := engine.nowMs()
		statements := make([]sqlite.Statement, 0, len(waveTaskIDs)*2)
		updated = make([]TaskSummary, 0, len(waveTaskIDs))
		for waveSlot, taskID := range waveTaskIDs {
			current, err := engine.service.loadTaskRecord(writeCtx, taskID)
			if err != nil {
				return err
			}
			if current.Status != TaskStatusSubmitting || current.SubmitEvidence != SubmitEvidenceAmbiguous {
				return errSubmitEvidenceCAS
			}
			item, ok := byIndex[waveSlot]
			switch {
			case !ok:
				current.Status = TaskStatusFailed
				current.SubmitEvidence = SubmitEvidenceAccepted
				current.ErrorCode = CodeBatchOutputShortfall
				current.ErrorParams = map[string]string{}
				current.NextPollAt = 0
				current.PollFailCount = 0
				current.FinishedAt = now
				current.UpdatedAt = now
				statements = append(statements, deleteTaskInputsStatement(current.ID))
				releasedTaskIDs = append(releasedTaskIDs, current.ID)
			case item.Error != nil:
				code, params := taskErrorCodeParams(item.Error)
				current.Status = TaskStatusFailed
				current.SubmitEvidence = SubmitEvidenceAccepted
				current.ErrorCode = code
				current.ErrorParams = cloneParamsOrEmpty(params)
				if current.ErrorParams == nil {
					current.ErrorParams = map[string]string{}
				}
				current.NextPollAt = 0
				current.PollFailCount = 0
				current.FinishedAt = now
				current.UpdatedAt = now
				statements = append(statements, deleteTaskInputsStatement(current.ID))
				releasedTaskIDs = append(releasedTaskIDs, current.ID)
			case item.Direct != nil && strings.TrimSpace(item.Direct.URL) != "":
				persisted := &PersistedDirectOutput{
					URL:              strings.TrimSpace(item.Direct.URL),
					Name:             item.Direct.Name,
					MIMEType:         item.Direct.MIMEType,
					AllowedAuthHosts: slices.Clone(item.Direct.AllowedAuthHosts),
				}
				current.Status = TaskStatusArchiving
				current.SubmitEvidence = SubmitEvidenceAccepted
				current.RemoteMeta = PersistedRemoteMeta{DirectOutput: persisted}
				current.HasDirectOutput = true
				current.NextPollAt = 0
				current.PollFailCount = 0
				current.ErrorCode = ""
				current.ErrorParams = map[string]string{}
				current.UpdatedAt = now
				urlTargets = append(urlTargets, current)
			case item.Direct != nil && item.Direct.Body != nil:
				current.Status = TaskStatusArchiving
				current.SubmitEvidence = SubmitEvidenceAccepted
				current.RemoteMeta = PersistedRemoteMeta{}
				current.HasDirectOutput = false
				current.NextPollAt = 0
				current.PollFailCount = 0
				current.ErrorCode = ""
				current.ErrorParams = map[string]string{}
				current.UpdatedAt = now
				bodyItems = append(bodyItems, bodyTarget{taskID: current.ID, direct: item.Direct})
			default:
				current.Status = TaskStatusFailed
				current.SubmitEvidence = SubmitEvidenceAccepted
				current.ErrorCode = CodeBatchOutputShortfall
				current.ErrorParams = map[string]string{}
				current.NextPollAt = 0
				current.PollFailCount = 0
				current.FinishedAt = now
				current.UpdatedAt = now
				statements = append(statements, deleteTaskInputsStatement(current.ID))
				releasedTaskIDs = append(releasedTaskIDs, current.ID)
			}
			stmt, err := updateTaskStatement(current)
			if err != nil {
				return err
			}
			statements = append(statements, stmt)
			updated = append(updated, engine.service.presentTaskSummaryCtx(writeCtx, current))
		}
		candidates := engine.service.loadTaskInputAssetIDs(writeCtx, releasedTaskIDs...)
		if _, err := engine.service.store.Transaction(writeCtx, statements); err != nil {
			return err
		}
		reclaimed = engine.service.reclaimReleasedInternalAssets(writeCtx, candidates)
		applied = true
		return nil
	})
	if err != nil || !applied {
		return
	}
	engine.service.publishDeletedAssets(reclaimed)
	engine.service.publishTasksUpdated(updated, true)

	if len(bodyItems) == 0 {
		// Release the lead wave exec and slot before enqueueing URL siblings so enqueueTaskArchive does not defer waveTaskIDs[0].
		if exec != nil {
			engine.unregisterExec(exec)
		}
		if releaseSlot != nil {
			releaseSlot()
		}
		for _, target := range urlTargets {
			engine.enqueueTaskArchive(target.ID, target.BatchID, target.ProviderID)
		}
		return
	}
	execKey := record.ID
	if exec != nil {
		// Move the wave exec off any URL-targeted lead task ID before enqueueing URL siblings.
		execKey = engine.rekeyExec(exec, bodyItems[0].taskID)
	}
	for _, target := range urlTargets {
		engine.enqueueTaskArchive(target.ID, target.BatchID, target.ProviderID)
	}
	for i := range items {
		if items[i].Direct != nil && items[i].Direct.Body != nil {
			handedOff[i] = true
		}
	}
	archiveCtx, err := engine.transitionExecStage(execKey, execStageArchivingBody, true)
	if err != nil {
		for _, item := range bodyItems {
			_ = item.direct.Body.Close()
			engine.settleTaskTerminal(
				item.taskID, []TaskStatus{TaskStatusArchiving}, "",
				TaskStatusFailed, SubmitEvidenceAccepted, CodeSyncArchiveInterrupted, nil,
			)
		}
		return
	}
	for _, item := range bodyItems {
		if exec != nil && exec.graceExp.Load() {
			_ = item.direct.Body.Close()
			engine.settleTaskTerminal(
				item.taskID, []TaskStatus{TaskStatusArchiving}, "",
				TaskStatusFailed, SubmitEvidenceAccepted, CodeSyncArchiveInterrupted, nil,
			)
			continue
		}
		stream := &ArtifactStream{
			Body:     item.direct.Body,
			Name:     nonEmptyString(item.direct.Name, "media"),
			MIMEType: item.direct.MIMEType,
		}
		if archiveErr := engine.archiveTaskStreamAndCommit(archiveCtx, item.taskID, "", stream); archiveErr != nil {
			if errors.Is(archiveErr, errTaskAlreadyTerminal) {
				continue
			}
			code, params := archiveFailureDetails(archiveErr)
			engine.settleTaskTerminal(
				item.taskID, []TaskStatus{TaskStatusArchiving}, "",
				TaskStatusFailed, SubmitEvidenceAccepted, code, params,
			)
		}
	}
}

func (engine *taskEngine) acceptRemoteHandle(
	record TaskRecord,
	releaseSlot func(),
	handle *RemoteHandle,
	initialStatus RemoteStatus,
	nextPollAfter time.Duration,
) {
	if handle == nil || strings.TrimSpace(handle.ID) == "" {
		engine.settleWaveSubmitUncertain([]string{record.ID}, &TaskError{Code: "remote_task_id_missing"})
		return
	}
	status := TaskStatusQueued
	if initialStatus == RemoteStatusRunning {
		status = TaskStatusRunning
	}
	meta := PersistedRemoteMeta{HandleMeta: cloneStringMap(handle.Meta)}
	if _, err := json.Marshal(meta); err != nil {
		engine.settleWaveSubmitUncertain([]string{record.ID}, &TaskError{Code: "remote_meta_encode_failed"})
		return
	}
	_, ok, _ := engine.mutateTaskTx(record.ID, true, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
		if current.Status != TaskStatusSubmitting || current.SubmitEvidence != SubmitEvidenceAmbiguous {
			return false, nil, nil
		}
		delay := pollDelayFor(now, current.CreatedAt, nextPollAfter)
		nextPollAt := now + delay.Milliseconds()
		if nextPollAt <= now {
			nextPollAt = now + 1
		}
		current.Status = status
		current.SubmitEvidence = SubmitEvidenceAccepted
		current.RemoteTaskID = strings.TrimSpace(handle.ID)
		current.RemoteMeta = meta
		current.HasDirectOutput = false
		current.NextPollAt = nextPollAt
		current.PollFailCount = 0
		current.ErrorCode = ""
		current.ErrorParams = map[string]string{}
		current.UpdatedAt = now
		return true, nil, nil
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
	direct *DirectOutput,
) {
	body := direct.Body
	handedOff := false
	defer func() {
		if !handedOff && body != nil {
			_ = body.Close()
		}
	}()
	execKey := record.ID
	if exec != nil && exec.execKey != "" {
		execKey = exec.execKey
	}
	if exec != nil && exec.graceExp.Load() {
		engine.settleWaveSubmitFailure([]string{record.ID}, SubmitEvidenceAccepted, &TaskError{Code: CodeSyncArchiveInterrupted})
		return
	}
	archiveCtx, err := engine.transitionExecStage(execKey, execStageArchivingBody, true)
	if err != nil {
		engine.settleWaveSubmitUncertain([]string{record.ID}, transitionTaskError(err))
		return
	}
	if exec != nil && exec.graceExp.Load() {
		engine.settleWaveSubmitFailure([]string{record.ID}, SubmitEvidenceAccepted, &TaskError{Code: CodeSyncArchiveInterrupted})
		return
	}
	archiving, ok := engine.markTaskArchiving(record.ID, PersistedRemoteMeta{})
	if !ok {
		return
	}
	handedOff = true
	stream := &ArtifactStream{
		Body:     body,
		Name:     nonEmptyString(direct.Name, "media"),
		MIMEType: direct.MIMEType,
	}
	if err := engine.archiveTaskStreamAndCommit(archiveCtx, archiving.ID, "", stream); err != nil {
		if errors.Is(err, errTaskAlreadyTerminal) {
			return
		}
		code, params := archiveFailureDetails(err)
		engine.settleTaskTerminal(
			archiving.ID, []TaskStatus{TaskStatusArchiving}, "",
			TaskStatusFailed, SubmitEvidenceAccepted, code, params,
		)
	}
}

func (engine *taskEngine) archiveDirectURL(
	exec *activeExecution,
	record TaskRecord,
	resolved ResolvedMediaBinding,
	direct *DirectOutput,
) {
	persisted := &PersistedDirectOutput{
		URL:              strings.TrimSpace(direct.URL),
		Name:             direct.Name,
		MIMEType:         direct.MIMEType,
		AllowedAuthHosts: slices.Clone(direct.AllowedAuthHosts),
	}
	execKey := record.ID
	if exec != nil && exec.execKey != "" {
		execKey = exec.execKey
	}
	unlock := engine.lockTask(record.ID)
	archiving, ok := engine.markTaskArchiving(record.ID, PersistedRemoteMeta{DirectOutput: persisted})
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
	unregister := engine.bindActiveDownload(record.ID)
	defer unregister()
	current, loadErr := engine.service.loadTaskRecord(downloadCtx, record.ID)
	if loadErr != nil || current.Status != TaskStatusArchiving || !current.HasRemoteLocator() {
		unlock()
		return
	}
	archiving = current
	unlock()
	if downloadCtx.Err() != nil {
		return
	}
	engine.downloadTaskDirectURLAndArchive(downloadCtx, archiving, resolved, persisted)
}

func (engine *taskEngine) markTaskArchiving(taskID string, meta PersistedRemoteMeta) (TaskRecord, bool) {
	if _, err := json.Marshal(meta); err != nil {
		return TaskRecord{}, false
	}
	var updated TaskRecord
	_, ok, _ := engine.mutateTaskTx(taskID, true, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
		if current.Status != TaskStatusSubmitting || current.SubmitEvidence != SubmitEvidenceAmbiguous {
			return false, nil, nil
		}
		current.Status = TaskStatusArchiving
		current.SubmitEvidence = SubmitEvidenceAccepted
		current.RemoteMeta = meta
		current.HasDirectOutput = meta.DirectOutput != nil && strings.TrimSpace(meta.DirectOutput.URL) != ""
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.ErrorCode = ""
		current.ErrorParams = map[string]string{}
		current.UpdatedAt = now
		updated = *current
		return true, nil, nil
	})
	if !ok {
		return TaskRecord{}, false
	}
	return updated, true
}

func (engine *taskEngine) downloadTaskDirectURLAndArchive(
	downloadCtx context.Context,
	record TaskRecord,
	resolved ResolvedMediaBinding,
	direct *PersistedDirectOutput,
) {
	provider, ok := engine.service.providerCopy(record.ProviderID)
	if !ok {
		engine.settleTaskUncertain(
			record.ID, []TaskStatus{TaskStatusArchiving}, "", "",
			CodeProviderMissing, nil, nil,
		)
		return
	}
	conn := engine.service.mediaConnectionForRecord(record, provider, resolved)
	engine.archiveTaskDownloadWithRetry(downloadCtx, record.ID, "", func(attemptCtx context.Context) (*ArtifactStream, error) {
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

func (engine *taskEngine) archiveTaskDownloadWithRetry(
	parentCtx context.Context,
	taskID string,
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
			engine.settleTaskTerminal(
				taskID, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, TaskStatusFailed,
				"", "download_empty", nil,
			)
			return
		}
		if err == nil {
			tracker := &downloadBodyTracker{body: stream.Body}
			wrapped := *stream
			wrapped.Body = tracker
			archiveErr := engine.archiveTaskStreamAndCommit(attemptCtx, taskID, expectedRemoteTaskID, &wrapped)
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
				engine.handleTaskArchiveFailure(parentCtx, taskID, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, archiveErr)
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
			engine.settleTaskTerminal(
				taskID, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, TaskStatusFailed,
				SubmitEvidenceAccepted, CodeDirectOutputURLExpired, taskErr.Params,
			)
			return
		}
		if !taskErr.Retryable {
			engine.settleTaskTerminal(
				taskID, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, TaskStatusFailed,
				"", taskErr.Code, taskErr.Params,
			)
			return
		}
		if attempt >= len(directDownloadBackoffs) {
			engine.settleTaskUncertain(
				taskID, []TaskStatus{TaskStatusArchiving}, expectedRemoteTaskID, "",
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

func (engine *taskEngine) lockSortedTasks(taskIDs []string) func() {
	sorted := slices.Clone(taskIDs)
	slices.Sort(sorted)
	sorted = slices.Compact(sorted)
	unlocks := make([]func(), 0, len(sorted))
	for _, id := range sorted {
		unlocks = append(unlocks, engine.lockTask(id))
	}
	return func() {
		for i := len(unlocks) - 1; i >= 0; i-- {
			unlocks[i]()
		}
	}
}

func (engine *taskEngine) writeWaveSubmitEvidenceAmbiguous(waveTaskIDs []string) error {
	unlock := engine.lockSortedTasks(waveTaskIDs)
	defer unlock()
	return engine.withDBWrite(func(writeCtx context.Context) error {
		now := engine.nowMs()
		stmts := make([]sqlite.Statement, len(waveTaskIDs))
		for i, taskID := range waveTaskIDs {
			stmts[i] = sqlite.Statement{
				SQL: `UPDATE generation_tasks
					SET submit_evidence=?, updated_at=?
					WHERE id=? AND status=? AND submit_evidence=?`,
				Args: []any{
					string(SubmitEvidenceAmbiguous), now, taskID,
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
		for _, res := range results {
			if res.Changes != 1 {
				return errSubmitEvidenceCAS
			}
		}
		return nil
	})
}

func (engine *taskEngine) resetWaveSubmitEvidenceNotSent(waveTaskIDs []string) error {
	unlock := engine.lockSortedTasks(waveTaskIDs)
	defer unlock()
	return engine.withDBWrite(func(writeCtx context.Context) error {
		now := engine.nowMs()
		stmts := make([]sqlite.Statement, len(waveTaskIDs))
		for i, taskID := range waveTaskIDs {
			stmts[i] = sqlite.Statement{
				SQL: `UPDATE generation_tasks
					SET submit_evidence=?, updated_at=?
					WHERE id=? AND status=? AND submit_evidence=?`,
				Args: []any{
					string(SubmitEvidenceNotSent), now, taskID,
					string(TaskStatusSubmitting), string(SubmitEvidenceAmbiguous),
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
		for _, res := range results {
			if res.Changes != 1 {
				return errSubmitEvidenceCAS
			}
		}
		return nil
	})
}

func (engine *taskEngine) archiveTaskStreamAndCommit(
	downloadCtx context.Context,
	taskID string,
	expectedRemoteTaskID string,
	stream *ArtifactStream,
) error {
	if stream == nil || stream.Body == nil {
		return &TaskError{Code: "download_empty", Retryable: false}
	}
	body := stream.Body
	defer func() {
		if body != nil {
			_ = body.Close()
		}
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
		stream.MIMEType, body, initial.NodeKind,
	)
	_ = body.Close()
	body = nil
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
	var (
		batch   []platform.Change
		batchID string
		cleanup bool
	)
	err = engine.withDBWrite(func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if current.Status != TaskStatusArchiving || !remoteTaskIDMatches(current, expectedRemoteTaskID) {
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
		adoptAsCurrent := true
		if current.BatchID != "" {
			// Project tasks are retained for the project's lifetime and succeeded rows never reset,
			// so checking existing succeeded siblings derives first-adoption latching with zero extra columns.
			hasSucceededSibling, err := countTasks(writeCtx, engine.service.store,
				`SELECT COUNT(*) FROM generation_tasks WHERE batch_id != '' AND batch_id=? AND status='succeeded'`,
				current.BatchID,
			)
			if err != nil {
				return err
			}
			adoptAsCurrent = !hasSucceededSibling
		}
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

		statements := make([]sqlite.Statement, 0, len(prepared.Statements)+len(metadataStatements)+len(plan.Statements)+3)
		statements = append(statements, prepared.Statements...)
		statements = append(statements, metadataStatements...)
		statements = append(statements, insertGenerationVersionStatement(
			versionID, current.ID, current.ProjectID, current.NodeID,
			prepared.Asset.ID, plan.VersionNumber, createdAt,
		))
		statements = append(statements, plan.Statements...)
		updateIndex := len(statements)
		statements = append(statements, sqlite.Statement{
			SQL: `UPDATE generation_tasks
				SET status=?, output_asset_id=?, progress=1, next_poll_at=0,
					poll_fail_count=0, error_code='', error_params='{}', updated_at=?, finished_at=?
				WHERE id=? AND status=?`,
			Args: []any{
				string(TaskStatusSucceeded), prepared.Asset.ID, createdAt, createdAt,
				current.ID, string(TaskStatusArchiving),
			},
		})
		candidates := engine.service.loadTaskInputAssetIDs(writeCtx, current.ID)
		statements = append(statements, deleteTaskInputsStatement(current.ID))
		results, err := engine.service.store.Transaction(writeCtx, statements)
		if err != nil {
			return err
		}
		if len(results) <= updateIndex || results[updateIndex].Changes != 1 {
			return errTaskAlreadyTerminal
		}
		prepared.Commit()
		for _, id := range engine.service.reclaimReleasedInternalAssets(writeCtx, candidates) {
			batch = append(batch, platform.Change{Resource: platform.AssetResource, ID: id, Kind: "deleted"})
		}
		batchID = current.BatchID
		cleanup = true
		batch = append(batch, plan.Changes...)
		batch = append(batch,
			platform.Change{Resource: platform.AssetResource, ID: prepared.Asset.ID, Kind: "created"},
			platform.Change{Resource: platform.TaskResource, ID: current.ID, Kind: "updated"},
			platform.Change{Resource: platform.ProviderResource, ID: current.ProviderID, Kind: "tasks_changed"},
		)
		return nil
	})
	if err != nil {
		if errors.Is(err, errTaskAlreadyTerminal) {
			return nil
		}
		return err
	}
	if cleanup {
		engine.maybeReleasePreUploadState(taskID, batchID)
	}
	if engine.service.changes != nil && len(batch) > 0 {
		engine.service.changes.PublishBatch(batch...)
	}
	return nil
}

func (engine *taskEngine) handleTaskArchiveFailure(
	downloadCtx context.Context,
	taskID string,
	expectedStatuses []TaskStatus,
	expectedRemoteTaskID string,
	err error,
) {
	if err == nil || errors.Is(err, errTaskAlreadyTerminal) || downloadCtx.Err() != nil {
		return
	}
	if errors.Is(err, asset.ErrInvalidMedia) {
		engine.settleTaskTerminal(
			taskID, expectedStatuses, expectedRemoteTaskID, TaskStatusFailed,
			SubmitEvidenceAccepted, CodeInvalidOutputMedia, nil,
		)
		return
	}
	code, params := archiveFailureDetails(err)
	engine.settleTaskUncertain(taskID, expectedStatuses, expectedRemoteTaskID, "", code, params, nil)
}

func remoteTaskIDMatches(record TaskRecord, expectedRemoteTaskID string) bool {
	return expectedRemoteTaskID == "" || strings.TrimSpace(record.RemoteTaskID) == expectedRemoteTaskID
}

func (engine *taskEngine) settleTaskTerminal(
	taskID string,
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
	summary, ok, _ := engine.mutateTaskTx(taskID, true, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
		if !slices.Contains(expectedStatuses, current.Status) || !remoteTaskIDMatches(*current, expectedRemoteTaskID) {
			return false, nil, nil
		}
		current.Status = next
		if evidence != "" {
			current.SubmitEvidence = evidence
		}
		current.ErrorCode = code
		current.ErrorParams = cloneParamsOrEmpty(params)
		if current.ErrorParams == nil {
			current.ErrorParams = map[string]string{}
		}
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.UpdatedAt = now
		current.FinishedAt = now
		return true, nil, nil
	})
	return summary, ok
}

func (engine *taskEngine) settleTaskUncertain(
	taskID string,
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
	summary, ok, _ := engine.mutateTaskTx(taskID, true, func(current *TaskRecord, now int64) (bool, []sqlite.Statement, error) {
		if !slices.Contains(expectedStatuses, current.Status) || !remoteTaskIDMatches(*current, expectedRemoteTaskID) {
			return false, nil, nil
		}
		current.Status = TaskStatusUncertain
		if evidence != "" {
			current.SubmitEvidence = evidence
		}
		current.ErrorCode = code
		current.ErrorParams = cloneParamsOrEmpty(params)
		if current.ErrorParams == nil {
			current.ErrorParams = map[string]string{}
		}
		current.NextPollAt = 0
		current.UpdatedAt = now
		if pollFailCount != nil {
			current.PollFailCount = *pollFailCount
		}
		return true, nil, nil
	})
	return summary, ok
}

func (engine *taskEngine) settleWaveSubmitFailure(waveTaskIDs []string, evidence SubmitEvidence, err error) {
	code, params := taskErrorCodeParams(err)
	if code == "" {
		code = "request_failed"
	}
	var (
		updated         []TaskSummary
		releasedTaskIDs []string
		reclaimed       []string
	)
	dbErr := engine.withDBWrite(func(writeCtx context.Context) error {
		now := engine.nowMs()
		stmts := make([]sqlite.Statement, 0, len(waveTaskIDs)*2)
		for _, taskID := range waveTaskIDs {
			current, loadErr := engine.service.loadTaskRecord(writeCtx, taskID)
			if loadErr != nil || current.Status != TaskStatusSubmitting {
				continue
			}
			if evidence == SubmitEvidenceNotSent && current.SubmitEvidence != SubmitEvidenceNotSent {
				continue
			}
			current.Status = TaskStatusFailed
			if evidence != "" {
				current.SubmitEvidence = evidence
			}
			current.ErrorCode = code
			current.ErrorParams = cloneParamsOrEmpty(params)
			if current.ErrorParams == nil {
				current.ErrorParams = map[string]string{}
			}
			current.NextPollAt = 0
			current.PollFailCount = 0
			current.UpdatedAt = now
			current.FinishedAt = now
			stmt, err := updateTaskStatement(current)
			if err != nil {
				return err
			}
			stmts = append(stmts, stmt, deleteTaskInputsStatement(current.ID))
			releasedTaskIDs = append(releasedTaskIDs, current.ID)
			updated = append(updated, engine.service.presentTaskSummaryCtx(writeCtx, current))
		}
		if len(stmts) == 0 {
			return nil
		}
		candidates := engine.service.loadTaskInputAssetIDs(writeCtx, releasedTaskIDs...)
		_, txErr := engine.service.store.Transaction(writeCtx, stmts)
		if txErr != nil {
			return txErr
		}
		reclaimed = engine.service.reclaimReleasedInternalAssets(writeCtx, candidates)
		return nil
	})
	if dbErr != nil || len(updated) == 0 {
		return
	}
	engine.service.publishDeletedAssets(reclaimed)
	engine.service.publishTasksUpdated(updated, true)
}

func (engine *taskEngine) settleWaveSubmitUncertain(waveTaskIDs []string, err error) {
	code, params := taskErrorCodeParams(err)
	if code == "" {
		code = "remote_status_unconfirmed"
	}
	var updated []TaskSummary
	dbErr := engine.withDBWrite(func(writeCtx context.Context) error {
		now := engine.nowMs()
		stmts := make([]sqlite.Statement, 0, len(waveTaskIDs))
		for _, taskID := range waveTaskIDs {
			current, loadErr := engine.service.loadTaskRecord(writeCtx, taskID)
			if loadErr != nil || current.Status != TaskStatusSubmitting {
				continue
			}
			current.Status = TaskStatusUncertain
			current.SubmitEvidence = SubmitEvidenceAmbiguous
			current.ErrorCode = code
			current.ErrorParams = cloneParamsOrEmpty(params)
			if current.ErrorParams == nil {
				current.ErrorParams = map[string]string{}
			}
			current.NextPollAt = 0
			current.UpdatedAt = now
			stmt, err := updateTaskStatement(current)
			if err != nil {
				return err
			}
			stmts = append(stmts, stmt)
			updated = append(updated, engine.service.presentTaskSummaryCtx(writeCtx, current))
		}
		if len(stmts) == 0 {
			return nil
		}
		_, txErr := engine.service.store.Transaction(writeCtx, stmts)
		return txErr
	})
	if dbErr != nil || len(updated) == 0 {
		return
	}
	engine.service.publishTasksUpdated(updated, false)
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

func (engine *taskEngine) bindActiveDownload(taskID string) func() {
	engine.mu.Lock()
	if exec := engine.activeExec[taskID]; exec != nil && exec.cancel != nil {
		engine.activeDownloads[taskID] = exec.cancel
	}
	engine.mu.Unlock()
	return func() {
		engine.mu.Lock()
		delete(engine.activeDownloads, taskID)
		engine.mu.Unlock()
	}
}

func (engine *taskEngine) cancelTaskDownload(taskID string) {
	engine.mu.Lock()
	cancel := engine.activeDownloads[taskID]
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
