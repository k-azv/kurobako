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

func (engine *taskEngine) dispatchMediaTask(
	_ context.Context,
	exec *activeExecution,
	releaseSlot func(),
	taskID string,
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
	engine.executeMediaTask(context.Background(), exec, releaseSlot, record)
	return true
}

func (engine *taskEngine) executeMediaTask(
	ctx context.Context,
	exec *activeExecution,
	releaseSlot func(),
	record TaskRecord,
) {
	resolved, protocol, err := engine.service.mediaProtocolForSnapshot(record.Snapshot)
	if err != nil {
		engine.settleSubmitFailure(record, SubmitEvidenceNotSent, &TaskError{
			Code: CodeExecutionDriverUnavailable,
		})
		return
	}
	success, ok := engine.executeMediaSubmit(ctx, exec, record, resolved, protocol)
	if !ok || success == nil {
		return
	}
	engine.handleSubmitOutcome(exec, releaseSlot, record, resolved, success)
}

func (engine *taskEngine) executeMediaSubmit(
	ctx context.Context,
	exec *activeExecution,
	record TaskRecord,
	resolved ResolvedMediaBinding,
	protocol MediaProtocol,
) (*submitSuccess, bool) {
	service := engine.service
	var uploaded []uploadedMediaRef
	var uploader FileUploader
	for attempt := 0; attempt <= 1; attempt++ {
		provider, ok := service.providerCopy(record.ProviderID)
		if !ok {
			engine.settleSubmitFailure(record, SubmitEvidenceNotSent, &TaskError{Code: CodeProviderMissing})
			return nil, false
		}
		conn := service.mediaConnectionForRecord(record, provider, resolved)
		preCtx, err := engine.transitionExecStage(record.ID, execStagePreUpload, false)
		if err != nil {
			engine.settleSubmitFailure(record, SubmitEvidenceNotSent, pauseAwareSubmitError(engine, err))
			return nil, false
		}
		preCtx, preCancel := context.WithTimeout(preCtx, preUploadTimeout)
		uploader, uploaded, err = engine.preUploadMedia(preCtx, record, protocol, conn)
		preCancel()
		if err != nil {
			if engine.isPaused() {
				engine.settleSubmitFailure(record, SubmitEvidenceNotSent, &TaskError{Code: CodeLocalQueuedInterrupted})
			} else {
				engine.settleSubmitFailure(record, SubmitEvidenceNotSent, err)
			}
			return nil, false
		}
		inputs, err := engine.submitMediaInputs(record, uploaded)
		if err != nil {
			engine.settleSubmitFailure(record, SubmitEvidenceNotSent, err)
			return nil, false
		}
		ambCtx, err := engine.transitionExecStage(record.ID, execStageAmbiguous, false)
		if err != nil {
			engine.settleSubmitFailure(record, SubmitEvidenceNotSent, pauseAwareSubmitError(engine, err))
			return nil, false
		}
		if hooks := engine.options.Hooks; hooks != nil && hooks.OnBeforeAmbiguousWrite != nil {
			hooks.OnBeforeAmbiguousWrite(ambCtx, record.ID)
		}
		if err := engine.writeSubmitEvidenceAmbiguous(record.ID); err != nil {
			engine.settleSubmitFailure(record, SubmitEvidenceNotSent, &TaskError{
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
		}
		submitCtx, submitCancel := context.WithTimeout(ambCtx, submitRequestTimeout)
		outcome, submitErr := protocol.Submit(submitCtx, conn, request)
		submitCancel()
		if submitErr != nil {
			if exec != nil && exec.graceExp.Load() {
				engine.settleSubmitUncertain(record, &TaskError{Code: CodeSubmitInterruptedUncertain})
				return nil, false
			}
			disposition, taskErr := classifySubmitError(submitErr)
			switch disposition {
			case FailureNotSent:
				engine.settleSubmitFailure(record, SubmitEvidenceNotSent, taskErr)
				return nil, false
			case FailureFileExpired:
				if attempt == 0 && len(uploaded) > 0 && !isNilValue(uploader) {
					if invalidateErr := engine.invalidateUploadedRefs(ambCtx, conn, uploader, uploaded, taskErr); invalidateErr == nil {
						if resetErr := engine.resetSubmitEvidenceNotSent(record.ID); resetErr == nil {
							continue
						}
					}
				}
				engine.settleSubmitFailure(record, SubmitEvidenceRejected, taskErr)
				return nil, false
			case FailureRejected:
				engine.settleSubmitFailure(record, SubmitEvidenceRejected, taskErr)
				return nil, false
			default:
				engine.settleSubmitUncertain(record, taskErr)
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
	resolved ResolvedMediaBinding,
	success *submitSuccess,
) {
	outcome := success.outcome
	if outcome.Direct != nil {
		direct := outcome.Direct
		if direct.Body != nil {
			engine.archiveDirectBody(exec, record, direct)
			return
		}
		if strings.TrimSpace(direct.URL) != "" {
			engine.archiveDirectURL(exec, record, resolved, direct)
			return
		}
		engine.settleSubmitUncertain(record, &TaskError{Code: "submit_outcome_invalid"})
		return
	}
	if outcome.Remote != nil {
		engine.acceptRemoteHandle(record, releaseSlot, outcome.Remote, outcome.InitialStatus, outcome.NextPollAfter)
		return
	}
	engine.settleSubmitUncertain(record, &TaskError{Code: "submit_outcome_invalid"})
}

func (engine *taskEngine) acceptRemoteHandle(
	record TaskRecord,
	releaseSlot func(),
	handle *RemoteHandle,
	initialStatus RemoteStatus,
	nextPollAfter time.Duration,
) {
	if handle == nil || strings.TrimSpace(handle.ID) == "" {
		engine.settleSubmitUncertain(record, &TaskError{Code: "remote_task_id_missing"})
		return
	}
	status := TaskStatusQueued
	if initialStatus == RemoteStatusRunning {
		status = TaskStatusRunning
	}
	meta := PersistedRemoteMeta{HandleMeta: cloneStringMap(handle.Meta)}
	encodedMeta, err := json.Marshal(meta)
	if err != nil {
		engine.settleSubmitUncertain(record, &TaskError{Code: "remote_meta_encode_failed"})
		return
	}
	now := engine.nowMs()
	delay := pollDelayFor(now, record.CreatedAt, nextPollAfter)
	nextPollAt := now + delay.Milliseconds()
	if nextPollAt <= now {
		nextPollAt = now + 1
	}
	_, ok := engine.runTaskMutation(record, []sqlite.Statement{{
		SQL: `UPDATE generation_tasks
			SET status=?, submit_evidence=?, remote_task_id=?, remote_meta_json=?,
				next_poll_at=?, poll_fail_count=0, error_code='', error_params='{}', updated_at=?
			WHERE id=? AND status=? AND submit_evidence=?`,
		Args: []any{
			string(status), string(SubmitEvidenceAccepted), strings.TrimSpace(handle.ID),
			string(encodedMeta), nextPollAt, now, record.ID,
			string(TaskStatusSubmitting), string(SubmitEvidenceAmbiguous),
		},
	}}, 0, true, func(rec *TaskRecord) {
		rec.Status = status
		rec.SubmitEvidence = SubmitEvidenceAccepted
		rec.RemoteTaskID = strings.TrimSpace(handle.ID)
		rec.RemoteMeta = meta
		rec.NextPollAt = nextPollAt
		rec.PollFailCount = 0
		rec.ErrorCode = ""
		rec.ErrorParams = map[string]string{}
		rec.UpdatedAt = now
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
	if exec != nil && exec.graceExp.Load() {
		engine.settleTerminalTask(
			record, []TaskStatus{TaskStatusSubmitting}, TaskStatusFailed,
			SubmitEvidenceAccepted, CodeSyncArchiveInterrupted, nil,
		)
		return
	}
	archiveCtx, err := engine.transitionExecStage(record.ID, execStageArchivingBody, true)
	if err != nil {
		engine.settleSubmitUncertain(record, transitionTaskError(err))
		return
	}
	if exec != nil && exec.graceExp.Load() {
		engine.settleTerminalTask(
			record, []TaskStatus{TaskStatusSubmitting}, TaskStatusFailed,
			SubmitEvidenceAccepted, CodeSyncArchiveInterrupted, nil,
		)
		return
	}
	archiving, ok := engine.markArchiving(record, PersistedRemoteMeta{})
	if !ok {
		return
	}
	handedOff = true
	stream := &ArtifactStream{
		Body:     body,
		Name:     nonEmptyString(direct.Name, "media"),
		MIMEType: direct.MIMEType,
	}
	if err := engine.archiveStreamAndCommit(archiveCtx, archiving, stream); err != nil {
		if errors.Is(err, errTaskAlreadyTerminal) {
			return
		}
		code, params := archiveFailureDetails(err)
		engine.settleTerminalTask(
			archiving, []TaskStatus{TaskStatusArchiving},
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
	unlock := engine.lockTask(record.ID)
	archiving, ok := engine.markArchiving(record, PersistedRemoteMeta{DirectOutput: persisted})
	if !ok {
		unlock()
		return
	}
	if engine.isPaused() || engine.isClosed() {
		unlock()
		return
	}
	downloadCtx, err := engine.transitionExecStage(record.ID, execStageArchivingRemote, false)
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
	engine.downloadDirectURLAndArchive(downloadCtx, archiving, resolved, persisted)
}

func (engine *taskEngine) markArchiving(record TaskRecord, meta PersistedRemoteMeta) (TaskRecord, bool) {
	encodedMeta, err := json.Marshal(meta)
	if err != nil {
		return TaskRecord{}, false
	}
	now := engine.nowMs()
	updated := record
	_, ok := engine.runTaskMutation(record, []sqlite.Statement{{
		SQL: `UPDATE generation_tasks
			SET status=?, submit_evidence=?, remote_meta_json=?, next_poll_at=0,
				poll_fail_count=0, error_code='', error_params='{}', updated_at=?
			WHERE id=? AND status=? AND submit_evidence=?`,
		Args: []any{
			string(TaskStatusArchiving), string(SubmitEvidenceAccepted), string(encodedMeta),
			now, record.ID, string(TaskStatusSubmitting), string(SubmitEvidenceAmbiguous),
		},
	}}, 0, true, func(rec *TaskRecord) {
		rec.Status = TaskStatusArchiving
		rec.SubmitEvidence = SubmitEvidenceAccepted
		rec.RemoteMeta = meta
		rec.NextPollAt = 0
		rec.PollFailCount = 0
		rec.ErrorCode = ""
		rec.ErrorParams = map[string]string{}
		rec.UpdatedAt = now
		updated = *rec
	})
	if !ok {
		return TaskRecord{}, false
	}
	return updated, true
}

func (engine *taskEngine) downloadDirectURLAndArchive(
	downloadCtx context.Context,
	record TaskRecord,
	resolved ResolvedMediaBinding,
	direct *PersistedDirectOutput,
) {
	provider, ok := engine.service.providerCopy(record.ProviderID)
	if !ok {
		engine.settleUncertainTask(
			record, []TaskStatus{TaskStatusArchiving}, record.SubmitEvidence,
			CodeProviderMissing, nil, nil,
		)
		return
	}
	conn := engine.service.mediaConnectionForRecord(record, provider, resolved)
	engine.archiveDownloadWithRetry(downloadCtx, record, func(attemptCtx context.Context) (*ArtifactStream, error) {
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

// archiveDownloadWithRetry 每次下载尝试以独立有界上下文覆盖响应头与正文复制，
// 正文断流或单次尝试超时按轻退避重试同一已落盘定位符，父上下文取消或放弃立即退出
func (engine *taskEngine) archiveDownloadWithRetry(
	parentCtx context.Context,
	record TaskRecord,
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
			engine.settleTerminalTask(
				record, []TaskStatus{TaskStatusArchiving}, TaskStatusFailed,
				record.SubmitEvidence, "download_empty", nil,
			)
			return
		}
		if err == nil {
			tracker := &downloadBodyTracker{body: stream.Body}
			wrapped := *stream
			wrapped.Body = tracker
			archiveErr := engine.archiveStreamAndCommit(attemptCtx, record, &wrapped)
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
				engine.handleArchiveFailure(parentCtx, record, []TaskStatus{TaskStatusArchiving}, archiveErr)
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
			engine.settleTerminalTask(
				record, []TaskStatus{TaskStatusArchiving}, TaskStatusFailed,
				SubmitEvidenceAccepted, CodeDirectOutputURLExpired, taskErr.Params,
			)
			return
		}
		if !taskErr.Retryable {
			engine.settleTerminalTask(
				record, []TaskStatus{TaskStatusArchiving}, TaskStatusFailed,
				record.SubmitEvidence, taskErr.Code, taskErr.Params,
			)
			return
		}
		if attempt >= len(directDownloadBackoffs) {
			engine.settleUncertainTask(
				record, []TaskStatus{TaskStatusArchiving}, record.SubmitEvidence,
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
	targetURL := strings.TrimSpace(direct.URL)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, &TaskError{Code: "download_url_invalid", Retryable: false}
	}
	request.Header.Set("User-Agent", "Kurobako/0.1")
	if conn.APIKey != "" {
		request.Header.Set("Authorization", "Bearer "+conn.APIKey)
	}
	baseClient := engine.service.requestHTTPClient
	if baseClient == nil {
		baseClient = platform.NewHTTPClient(0)
	}
	client := platform.WrapCredentialScopedClient(baseClient, platform.CredentialScope{
		BaseURL:      conn.BaseURL,
		AllowedHosts: slices.Clone(direct.AllowedAuthHosts),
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
		retryAfter := parseRetryAfterHeader(response.Header, engine.nowMs())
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
		mediaType = direct.MIMEType
	}
	name := strings.TrimSpace(direct.Name)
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

func (engine *taskEngine) writeSubmitEvidenceAmbiguous(taskID string) error {
	now := engine.nowMs()
	err := engine.withDBWrite(func(writeCtx context.Context) error {
		results, err := engine.service.store.Transaction(writeCtx, []sqlite.Statement{{
			SQL: `UPDATE generation_tasks SET submit_evidence=?, updated_at=?
				WHERE id=? AND status=? AND submit_evidence=?`,
			Args: []any{
				string(SubmitEvidenceAmbiguous), now, taskID,
				string(TaskStatusSubmitting), string(SubmitEvidenceNotSent),
			},
		}})
		if err != nil {
			return err
		}
		if len(results) != 1 || results[0].Changes != 1 {
			return errSubmitEvidenceCAS
		}
		return nil
	})
	return err
}

func (engine *taskEngine) resetSubmitEvidenceNotSent(taskID string) error {
	now := engine.nowMs()
	return engine.withDBWrite(func(writeCtx context.Context) error {
		results, err := engine.service.store.Transaction(writeCtx, []sqlite.Statement{{
			SQL: `UPDATE generation_tasks SET submit_evidence=?, updated_at=?
				WHERE id=? AND status=? AND submit_evidence=?`,
			Args: []any{
				string(SubmitEvidenceNotSent), now, taskID,
				string(TaskStatusSubmitting), string(SubmitEvidenceAmbiguous),
			},
		}})
		if err != nil {
			return err
		}
		if len(results) != 1 || results[0].Changes != 1 {
			return errSubmitEvidenceCAS
		}
		return nil
	})
}

func (engine *taskEngine) archiveStreamAndCommit(
	downloadCtx context.Context,
	task TaskRecord,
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
	prepared, err := assets.PrepareMedia(
		downloadCtx, task.ProjectID, nonEmptyString(stream.Name, "media"),
		stream.MIMEType, stream.Body, task.NodeKind,
	)
	if err != nil {
		return err
	}
	defer prepared.Release()
	if err := downloadCtx.Err(); err != nil {
		return err
	}
	if hooks := engine.options.Hooks; hooks != nil && hooks.OnBeforeArchiveCommit != nil {
		hooks.OnBeforeArchiveCommit(downloadCtx, task.ID)
	}
	if err := downloadCtx.Err(); err != nil {
		return err
	}
	unlock := engine.lockTask(task.ID)
	defer unlock()
	dbCtx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	defer cancel()
	var batch []platform.Change
	err = engine.service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		current, err := engine.service.loadTaskRecord(writeCtx, task.ID)
		if err != nil {
			return err
		}
		if current.Status != TaskStatusArchiving {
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
		plan, err := builder.BuildMediaOutcomeStatements(writeCtx, MediaOutcome{
			ProjectID:       current.ProjectID,
			NodeID:          current.NodeID,
			NodeKind:        current.NodeKind,
			VersionID:       versionID,
			OutputAssetID:   prepared.Asset.ID,
			OutputProjectID: current.ProjectID,
			OutputKind:      current.NodeKind,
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
		statements = append(statements, sqlite.Statement{
			SQL:  `DELETE FROM generation_task_inputs WHERE task_id=?`,
			Args: []any{current.ID},
		})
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
	if engine.service.changes != nil && len(batch) > 0 {
		engine.service.changes.PublishBatch(batch...)
	}
	return nil
}

func (engine *taskEngine) handleArchiveFailure(
	downloadCtx context.Context,
	record TaskRecord,
	expectedStatuses []TaskStatus,
	err error,
) {
	if err == nil || errors.Is(err, errTaskAlreadyTerminal) {
		return
	}
	if downloadCtx.Err() != nil {
		return
	}
	if errors.Is(err, asset.ErrInvalidMedia) {
		engine.settleTerminalTask(
			record, expectedStatuses, TaskStatusFailed,
			SubmitEvidenceAccepted, CodeInvalidOutputMedia, nil,
		)
		return
	}
	code, params := archiveFailureDetails(err)
	engine.settleUncertainTask(record, expectedStatuses, record.SubmitEvidence, code, params, nil)
}

func (engine *taskEngine) settleSubmitFailure(record TaskRecord, evidence SubmitEvidence, err error) (TaskSummary, bool) {
	code, params := taskErrorCodeParams(err)
	return engine.settleTerminalTask(
		record, []TaskStatus{TaskStatusSubmitting}, TaskStatusFailed,
		evidence, code, params,
	)
}

func (engine *taskEngine) settleSubmitUncertain(record TaskRecord, err error) (TaskSummary, bool) {
	code, params := taskErrorCodeParams(err)
	return engine.settleUncertainTask(
		record, []TaskStatus{TaskStatusSubmitting}, SubmitEvidenceAmbiguous,
		code, params, nil,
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
	if evidence == "" {
		evidence = record.SubmitEvidence
	}
	if code == "" && next != TaskStatusCancelled {
		code = "request_failed"
	}
	now := engine.nowMs()
	where, whereArgs := statusInClause(expectedStatuses)
	deleteStmt := sqlite.Statement{
		SQL: `DELETE FROM generation_task_inputs
			WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND status IN (` + where + `))`,
		Args: append([]any{record.ID, record.ID}, whereArgs...),
	}
	updateArgs := []any{string(next), string(evidence), code, encodeTaskErrorParams(params), now, now, record.ID}
	updateArgs = append(updateArgs, whereArgs...)
	updateStmt := sqlite.Statement{
		SQL: `UPDATE generation_tasks
			SET status=?, submit_evidence=?, error_code=?, error_params=?,
				next_poll_at=0, poll_fail_count=0, updated_at=?, finished_at=?
			WHERE id=? AND status IN (` + where + `)`,
		Args: updateArgs,
	}
	return engine.runTaskMutation(record, []sqlite.Statement{deleteStmt, updateStmt}, 1, true, func(rec *TaskRecord) {
		rec.Status = next
		rec.SubmitEvidence = evidence
		rec.ErrorCode = code
		rec.ErrorParams = cloneParamsOrEmpty(params)
		rec.NextPollAt = 0
		rec.PollFailCount = 0
		rec.UpdatedAt = now
		rec.FinishedAt = now
	})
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
	if evidence == "" {
		evidence = record.SubmitEvidence
	}
	now := engine.nowMs()
	where, whereArgs := statusInClause(expectedStatuses)
	sets := `status=?, submit_evidence=?, error_code=?, error_params=?, next_poll_at=0, updated_at=?`
	args := []any{string(TaskStatusUncertain), string(evidence), code, encodeTaskErrorParams(params), now}
	if pollFailCount != nil {
		sets += `, poll_fail_count=?`
		args = append(args, *pollFailCount)
	}
	args = append(args, record.ID)
	args = append(args, whereArgs...)
	stmt := sqlite.Statement{
		SQL:  `UPDATE generation_tasks SET ` + sets + ` WHERE id=? AND status IN (` + where + `)`,
		Args: args,
	}
	return engine.runTaskMutation(record, []sqlite.Statement{stmt}, 0, true, func(rec *TaskRecord) {
		rec.Status = TaskStatusUncertain
		rec.SubmitEvidence = evidence
		rec.ErrorCode = code
		rec.ErrorParams = cloneParamsOrEmpty(params)
		rec.NextPollAt = 0
		rec.UpdatedAt = now
		if pollFailCount != nil {
			rec.PollFailCount = *pollFailCount
		}
	})
}

func (engine *taskEngine) runTaskMutation(
	record TaskRecord,
	statements []sqlite.Statement,
	checkIndex int,
	publish bool,
	mutate func(*TaskRecord),
) (TaskSummary, bool) {
	dbCtx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
	defer cancel()
	var summary TaskSummary
	ok := false
	err := engine.service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		results, err := engine.service.store.Transaction(writeCtx, statements)
		if err != nil {
			return err
		}
		if checkIndex < 0 || len(results) <= checkIndex || results[checkIndex].Changes != 1 {
			return nil
		}
		updated := record
		if mutate != nil {
			mutate(&updated)
		}
		summary = engine.service.presentTaskSummary(updated)
		ok = true
		return nil
	})
	if err != nil || !ok {
		return TaskSummary{}, false
	}
	if publish {
		engine.service.publishTask(summary, "updated", false)
	}
	return summary, true
}

func statusInClause(statuses []TaskStatus) (string, []any) {
	placeholders := make([]string, 0, len(statuses))
	args := make([]any, 0, len(statuses))
	for _, status := range statuses {
		placeholders = append(placeholders, "?")
		args = append(args, string(status))
	}
	return strings.Join(placeholders, ","), args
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
	exec := engine.activeExec[taskID]
	if exec != nil && exec.cancel != nil {
		engine.activeDownloads[taskID] = exec.cancel
	}
	engine.mu.Unlock()
	return func() {
		engine.mu.Lock()
		delete(engine.activeDownloads, taskID)
		engine.mu.Unlock()
	}
}

func (engine *taskEngine) cancelActiveDownload(taskID string) {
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
