package generation

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const maxTextImageBytes = 32 << 20

var (
	errTextTaskStateConflict = errors.New("generation: text task state changed")
	errTextStopClaimed       = errors.New("generation: text stream stop claimed")
	ErrInvalidDecision       = platform.NewAppError("invalid_decision", nil)
)

type StopTextTaskOutcome string

const (
	StopTextAlreadyCompleted   StopTextTaskOutcome = "already_completed"
	StopTextAlreadyTerminal    StopTextTaskOutcome = "already_terminal"
	StopTextCancelledUnchanged StopTextTaskOutcome = "cancelled_unchanged"
	StopTextCancelledSavedPart StopTextTaskOutcome = "cancelled_saved_partial"
	StopTextAwaitingDecision   StopTextTaskOutcome = "awaiting_decision"
)

type StopTextTaskResult struct {
	Outcome    StopTextTaskOutcome `json:"outcome"`
	Task       TaskSummary         `json:"task"`
	FrozenText string              `json:"frozen_text,omitempty"`
}

type StoppedTextDecision string

const (
	StoppedTextDecisionKeep    StoppedTextDecision = "keep"
	StoppedTextDecisionRestore StoppedTextDecision = "restore"
)

func (service *Service) AttachTextOverwriteCoordinator(coordinator TextOverwriteUndoCoordinator) {
	if service == nil {
		return
	}
	service.overwriteMu.Lock()
	service.overwriteCoordinator = coordinator
	service.overwriteMu.Unlock()
}

func (service *Service) textOverwriteCoordinatorSnapshot() TextOverwriteUndoCoordinator {
	if service == nil {
		return nil
	}
	service.overwriteMu.RLock()
	defer service.overwriteMu.RUnlock()
	return service.overwriteCoordinator
}

func (service *Service) AttachTextTaskStream(taskID string) TextStreamSnapshot {
	inactive := TextStreamSnapshot{Attached: false, TaskID: taskID, Phase: TextStreamPhaseClosed}
	if service == nil || service.tasks == nil || taskID == "" {
		return inactive
	}
	return service.tasks.attachTextStream(taskID)
}

func (engine *taskEngine) nowMillis() int64 {
	if engine.options.Now != nil {
		return engine.options.Now().UnixMilli()
	}
	return time.Now().UnixMilli()
}

func reasoningEffortFromParams(params map[string]string) ReasoningEffort {
	if effort, ok := parseReasoningEffort(params[ParamKeyReasoningEffort]); ok {
		return effort
	}
	return ReasoningEffortOff
}

func textExecutionError(err error) TaskError {
	if err == nil {
		return TaskError{Code: "stream_truncated"}
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil {
		classified := *taskErr
		if classified.Params != nil {
			classified.Params = maps.Clone(classified.Params)
		}
		if classified.Code == "" {
			classified.Code = "stream_truncated"
		}
		return classified
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return TaskError{Code: "request_timeout"}
	case errors.Is(err, context.Canceled):
		return TaskError{Code: "canceled"}
	default:
		return TaskError{Code: "stream_truncated"}
	}
}

func isTextImageMIME(mimeType string) bool {
	switch mimeType {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	default:
		return false
	}
}

// buildTextExecutionInput 按冻结槽位编译文本与图片输入：未引用文本在前，提示词编译结果在后，图片标签按发送顺序编号
func buildTextExecutionInput(
	ctx context.Context,
	snapshot ExecutionSnapshot,
	assets *asset.Service,
) (string, []TextImageAttachment, error) {
	inputs := append([]FrozenInputDescriptor(nil), snapshot.Inputs...)
	sort.SliceStable(inputs, func(i, j int) bool {
		return inputs[i].SlotIndex < inputs[j].SlotIndex
	})
	executionInputs := make([]ExecutionInput, 0, len(inputs))
	imageLabels := map[int]string{}
	imageCount := 0
	for _, descriptor := range inputs {
		input := ExecutionInput{
			SlotIndex: descriptor.SlotIndex,
			Role:      descriptor.Role,
			Kind:      descriptor.Kind,
			Name:      descriptor.Name,
			AssetID:   descriptor.AssetID,
			BlobID:    descriptor.BlobID,
			Text:      descriptor.TextBody,
		}
		if descriptor.Kind == NodeKindImage {
			imageCount++
			imageLabels[descriptor.SlotIndex] = fmt.Sprintf("图片 %d", imageCount)
			blobID := descriptor.BlobID
			assetsRef := assets
			input.Open = func(ctx context.Context) (io.ReadCloser, error) {
				if assetsRef == nil {
					return nil, fmt.Errorf("generation: asset service unavailable")
				}
				return assetsRef.OpenBlob(ctx, blobID)
			}
		}
		executionInputs = append(executionInputs, input)
	}
	compiled, referenced, err := compileExecutionPrompt(snapshot.Prompt, executionInputs, func(input ExecutionInput) (string, error) {
		label, ok := imageLabels[input.SlotIndex]
		if !ok {
			return "", &TaskError{
				Code:   "prompt_ref_unsupported_model",
				Params: map[string]string{"slotIndex": strconv.Itoa(input.SlotIndex)},
			}
		}
		return label, nil
	})
	if err != nil {
		return "", nil, err
	}
	textParts := make([]string, 0, len(executionInputs)+1)
	for _, input := range executionInputs {
		if input.Kind != NodeKindText || referenced[input.SlotIndex] {
			continue
		}
		if strings.TrimSpace(input.Text) != "" {
			textParts = append(textParts, input.Text)
		}
	}
	if strings.TrimSpace(compiled) != "" {
		textParts = append(textParts, compiled)
	}
	text := strings.Join(textParts, "\n\n")
	images := make([]TextImageAttachment, 0, imageCount)
	for _, input := range executionInputs {
		if input.Kind != NodeKindImage {
			continue
		}
		mediaInput := MediaInput{
			SlotIndex: input.SlotIndex,
			Role:      input.Role,
			Kind:      input.Kind,
			Name:      input.Name,
			BlobID:    input.BlobID,
			Open:      input.Open,
		}
		data, mimeType, err := ReadMediaInput(ctx, mediaInput, maxTextImageBytes)
		if err != nil {
			return "", nil, err
		}
		if !isTextImageMIME(mimeType) {
			return "", nil, &TaskError{Code: "input_format_unsupported"}
		}
		images = append(images, TextImageAttachment{MIMEType: mimeType, Data: data})
	}
	if text == "" && len(images) == 0 {
		return "", nil, &TaskError{Code: "empty_input"}
	}
	return text, images, nil
}

func (engine *taskEngine) markTextRunning(record TaskRecord) bool {
	service := engine.service
	dbCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	unlock := engine.lockTask(record.ID)
	var summary TaskSummary
	changed := false
	err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		current, err := service.loadTaskRecord(writeCtx, record.ID)
		if err != nil {
			return err
		}
		if current.Status != TaskStatusSubmitting || current.NodeKind != NodeKindText ||
			current.SubmitEvidence != SubmitEvidenceNotSent {
			return nil
		}
		now := time.Now().UnixMilli()
		results, err := service.store.Transaction(writeCtx, []sqlite.Statement{{
			SQL: `UPDATE generation_tasks
				SET status=?, submit_evidence=?, updated_at=?
				WHERE id=? AND status='submitting' AND submit_evidence='not_sent' AND node_kind='text'`,
			Args: []any{string(TaskStatusRunning), string(SubmitEvidenceAccepted), now, record.ID},
		}})
		if err != nil {
			return err
		}
		if len(results) != 1 || results[0].Changes != 1 {
			return nil
		}
		current.Status = TaskStatusRunning
		current.SubmitEvidence = SubmitEvidenceAccepted
		current.UpdatedAt = now
		summary = service.presentTaskSummary(current)
		changed = true
		return nil
	})
	unlock()
	if err != nil || !changed {
		return false
	}
	service.publishTask(summary, "updated", false)
	return true
}

func (engine *taskEngine) settleTextFailure(
	record TaskRecord,
	session *textStreamSession,
	fromStatus TaskStatus,
	failure TaskError,
	finishReason string,
) {
	service := engine.service
	dbCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	unlock := engine.lockTask(record.ID)
	if session != nil && !textStreamAllowsTerminalCommit(session) {
		unlock()
		return
	}
	var (
		summary   TaskSummary
		reclaimed []string
	)
	changed := false
	err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		current, err := service.loadTaskRecord(writeCtx, record.ID)
		if err != nil {
			return err
		}
		if current.Status != fromStatus || current.NodeKind != NodeKindText {
			return nil
		}
		match := `status='running'`
		if fromStatus == TaskStatusSubmitting {
			if current.SubmitEvidence != SubmitEvidenceNotSent {
				return nil
			}
			match = `status='submitting' AND submit_evidence='not_sent'`
		}
		if failure.Code == "" {
			failure.Code = "stream_truncated"
		}
		candidates := service.loadTaskInputAssetIDs(writeCtx, record.ID)
		params := normalizeTaskErrorParams(failure.Params)
		now := time.Now().UnixMilli()
		results, err := service.store.Transaction(writeCtx, []sqlite.Statement{
			{
				SQL: `DELETE FROM generation_task_inputs
					WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND ` + match + `)`,
				Args: []any{record.ID, record.ID},
			},
			{
				SQL: `UPDATE generation_tasks
					SET status=?, finish_reason=?, error_code=?, error_params=?,
						next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
					WHERE id=? AND ` + match,
				Args: []any{
					string(TaskStatusFailed), finishReason, failure.Code,
					encodeTaskErrorParams(params), now, now, record.ID,
				},
			},
		})
		if err != nil {
			return err
		}
		if len(results) < 2 || results[1].Changes != 1 {
			return nil
		}
		reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		current.Status = TaskStatusFailed
		current.FinishReason = finishReason
		current.ErrorCode = failure.Code
		if params == nil {
			current.ErrorParams = map[string]string{}
		} else {
			current.ErrorParams = params
		}
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.UpdatedAt = now
		current.FinishedAt = now
		summary = service.presentTaskSummary(current)
		changed = true
		return nil
	})
	if err == nil && changed && session != nil {
		engine.closeAndDetachTextStream(session)
	}
	unlock()
	if err == nil && changed {
		service.publishDeletedAssets(reclaimed)
		service.publishTask(summary, "updated", false)
	}
}

func (engine *taskEngine) commitTextSuccess(
	record TaskRecord,
	session *textStreamSession,
	body string,
	finishReason string,
) {
	service := engine.service
	coordinator := service.textOverwriteCoordinatorSnapshot()
	var (
		publishedChanges []platform.Change
		publishedSummary TaskSummary
		committed        bool
	)
	commit := func() (TextOverwriteSnapshot, error) {
		dbCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		unlock := engine.lockTask(record.ID)
		if !textStreamAllowsTerminalCommit(session) {
			unlock()
			return TextOverwriteSnapshot{}, errTextStopClaimed
		}
		builder := service.outcomeBuilderSnapshot()
		if builder == nil {
			unlock()
			return TextOverwriteSnapshot{}, ErrOutcomeBuilderUnavailable
		}
		var (
			overwrite TextOverwriteSnapshot
			changes   []platform.Change
			summary   TaskSummary
			changed   bool
		)
		err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
			current, err := service.loadTaskRecord(writeCtx, record.ID)
			if err != nil {
				return err
			}
			if current.Status != TaskStatusRunning || current.NodeKind != NodeKindText {
				return errTextTaskStateConflict
			}
			plan, err := builder.BuildTextOutcomeStatements(writeCtx, TextOutcome{
				ProjectID: current.ProjectID,
				NodeID:    current.NodeID,
				Body:      body,
			})
			if err != nil {
				return err
			}
			if plan.OutputAssetID == "" {
				return errors.New("generation: text outcome has no output asset")
			}
			now := time.Now().UnixMilli()
			candidates := service.loadTaskInputAssetIDs(writeCtx, record.ID)
			statements := append([]sqlite.Statement{}, plan.Statements...)
			statements = append(statements,
				sqlite.Statement{
					SQL: `DELETE FROM generation_task_inputs
						WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND status='running')`,
					Args: []any{record.ID, record.ID},
				},
				sqlite.Statement{
					SQL: `UPDATE generation_tasks
						SET status=?, submit_evidence=?, output_asset_id=?, finish_reason=?,
							error_code='', error_params='{}', next_poll_at=0, poll_fail_count=0,
							progress=1, finished_at=?, updated_at=?
						WHERE id=? AND status='running'`,
					Args: []any{
						string(TaskStatusSucceeded), string(SubmitEvidenceAccepted), plan.OutputAssetID,
						finishReason, now, now, record.ID,
					},
				},
			)
			results, err := service.store.Transaction(writeCtx, statements)
			if err != nil {
				return err
			}
			if len(results) < 2 || results[len(results)-1].Changes != 1 {
				return errTextTaskStateConflict
			}
			changes = append([]platform.Change{}, plan.Changes...)
			for _, id := range service.reclaimReleasedInternalAssets(writeCtx, candidates) {
				changes = append(changes, platform.Change{Resource: platform.AssetResource, ID: id, Kind: "deleted"})
			}
			current.Status = TaskStatusSucceeded
			current.SubmitEvidence = SubmitEvidenceAccepted
			current.OutputAssetID = plan.OutputAssetID
			current.FinishReason = finishReason
			current.ErrorCode = ""
			current.ErrorParams = map[string]string{}
			current.Progress = 1
			current.NextPollAt = 0
			current.PollFailCount = 0
			current.UpdatedAt = now
			current.FinishedAt = now
			summary = service.presentTaskSummary(current)
			overwrite = plan.Overwrite
			changed = true
			return nil
		})
		if err != nil {
			unlock()
			return TextOverwriteSnapshot{}, err
		}
		if changed {
			engine.closeAndDetachTextStream(session)
		}
		unlock()
		if !changed {
			return TextOverwriteSnapshot{}, errTextTaskStateConflict
		}
		publishedChanges = changes
		publishedSummary = summary
		committed = true
		return overwrite, nil
	}

	var err error
	if coordinator != nil {
		err = coordinator.WithProjectExecLock(record.ProjectID, func(recordOverwrite func(TextOverwriteSnapshot)) error {
			overwrite, commitErr := commit()
			if commitErr != nil {
				return commitErr
			}
			recordOverwrite(overwrite)
			return nil
		})
	} else {
		_, err = commit()
	}
	if err != nil || !committed {
		if err == nil || errors.Is(err, errTextStopClaimed) || errors.Is(err, errTextTaskStateConflict) {
			return
		}
		engine.settleTextFailure(record, session, TaskStatusRunning, TaskError{Code: codeTaskStateWriteFailed}, "")
		return
	}
	service.publishTextOutcome(publishedSummary, publishedChanges)
}

func (service *Service) publishTextOutcome(summary TaskSummary, changes []platform.Change) {
	if service == nil || service.changes == nil {
		return
	}
	batch := make([]platform.Change, 0, len(changes)+2)
	batch = append(batch, changes...)
	batch = append(batch, platform.Change{Resource: platform.TaskResource, ID: summary.ID, Kind: "updated"})
	if isTerminalStatus(summary.Status) {
		batch = append(batch, platform.Change{
			Resource: platform.ProviderResource, ID: summary.ProviderID, Kind: "tasks_changed",
		})
	}
	service.changes.PublishBatch(batch...)
}

func (engine *taskEngine) finishTextTask(
	record TaskRecord,
	session *textStreamSession,
	done bool,
	finish FinishReason,
	streamErr error,
) {
	fullText, active := engine.flushTextForTerminal(session)
	if !active {
		return
	}
	if streamErr != nil {
		engine.settleTextFailure(record, session, TaskStatusRunning, textExecutionError(streamErr), "")
		return
	}
	if !done {
		engine.settleTextFailure(record, session, TaskStatusRunning, TaskError{Code: "stream_truncated"}, "")
		return
	}
	if finish == FinishReasonContentFilter {
		engine.settleTextFailure(record, session, TaskStatusRunning, TaskError{Code: "content_filtered"}, "content_filter")
		return
	}
	if strings.TrimSpace(fullText) == "" {
		engine.settleTextFailure(record, session, TaskStatusRunning, TaskError{Code: "empty_text_output"}, "")
		return
	}
	finishReason := ""
	if finish == FinishReasonLength {
		finishReason = "length"
	}
	engine.commitTextSuccess(record, session, fullText, finishReason)
}

func (engine *taskEngine) runTextTask(ctx context.Context, candidate pendingTask) {
	service := engine.service
	readCtx, readCancel := context.WithTimeout(context.Background(), 10*time.Second)
	record, err := service.loadTaskRecord(readCtx, candidate.id)
	readCancel()
	if err != nil {
		return
	}
	if record.Status != TaskStatusSubmitting || record.NodeKind != NodeKindText {
		return
	}
	if ctx.Err() != nil {
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: CodeTextStreamInterrupted}, "")
		return
	}
	snapshot := record.Snapshot
	if snapshot.ProviderID == "" {
		snapshot.ProviderID = record.ProviderID
	}
	if snapshot.ModelID == "" {
		snapshot.ModelID = record.ModelID
	}
	provider, ok := service.providerCopy(record.ProviderID)
	if !ok {
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: CodeProviderMissing}, "")
		return
	}
	protocol, ok := service.registry.LLMProtocol(snapshot.Binding)
	if !ok {
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: "unknown_text_protocol"}, "")
		return
	}
	if snapshot.EffectiveBaseURL == "" {
		snapshot.EffectiveBaseURL = effectiveBaseURL(service.registry, provider)
	}
	textInput, images, err := buildTextExecutionInput(ctx, snapshot, service.assets)
	if err != nil {
		failure := textExecutionError(err)
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, failure, "")
		return
	}
	modelID := snapshot.ModelID
	if modelID == "" {
		modelID = record.ModelID
	}
	supportsReasoning := snapshot.LLMCapabilities != nil && snapshot.LLMCapabilities.SupportsReasoning
	maxOutputTokens := 0
	reasoningModelID := modelID
	if snapshot.LLMCapabilities != nil {
		maxOutputTokens = snapshot.LLMCapabilities.MaxOutputTokens
		if snapshot.LLMCapabilities.ReasoningModelID != "" {
			reasoningModelID = snapshot.LLMCapabilities.ReasoningModelID
		}
	}
	llmRequest := LLMRequest{
		ModelID:          modelID,
		ReasoningModelID: reasoningModelID,
		Messages:         []LLMMessage{{Role: "user", Text: textInput, Images: images}},
		ReasoningEnabled: supportsReasoning,
		ReasoningEffort:  reasoningEffortFromParams(snapshot.Params),
		MaxOutputTokens:  maxOutputTokens,
	}
	textBaseURL, textAPIKey := service.taskConnectionCredentials(provider, snapshot.EffectiveBaseURL)
	connection := Connection{
		ProviderID: provider.ID,
		PresetID:   provider.PresetID,
		SiteID:     provider.SiteID,
		Protocol:   protocol.Spec().ProtocolID,
		BaseURL:    textBaseURL,
		APIKey:     textAPIKey,
		ModelID:    modelID,
		Client:     service.textHTTPClient,
	}
	session := &textStreamSession{
		taskID:    record.ID,
		projectID: record.ProjectID,
		nodeID:    record.NodeID,
		startedAt: engine.nowMillis(),
		phase:     TextStreamPhaseStreaming,
	}
	streamCtx, cancelStream, err := engine.beginTextStreaming(record.ID, session)
	if err != nil {
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: CodeTextStreamInterrupted}, "")
		return
	}
	if !engine.markTextRunning(record) {
		engine.discardTextStream(session)
		cancelStream()
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: CodeTextStreamInterrupted}, "")
		return
	}
	defer cancelStream()

	done := false
	finish := FinishReason("")
	var streamErr error
streamLoop:
	for event, err := range protocol.Stream(streamCtx, connection, llmRequest) {
		if err != nil {
			streamErr = err
			break streamLoop
		}
		switch event.Kind {
		case EventTextDelta:
			engine.appendTextDelta(session, event.Text)
		case EventReasoningDelta:
			engine.appendReasoningDelta(session, event.Reasoning)
		case EventKeepalive:
		case EventDone:
			done = true
			finish = event.FinishReason
			break streamLoop
		}
	}
	if streamErr == nil && !done && errors.Is(streamCtx.Err(), context.DeadlineExceeded) {
		streamErr = context.DeadlineExceeded
	}
	cancelStream()
	engine.finishTextTask(record, session, done, finish, streamErr)
}

func (service *Service) StopTextTask(ctx context.Context, taskID string) (StopTextTaskResult, error) {
	if service == nil || service.store == nil || service.tasks == nil {
		return StopTextTaskResult{}, ErrTaskNotFound
	}
	engine := service.tasks
	unlock := engine.lockTask(taskID)
	defer unlock()

	dbCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	record, err := service.loadTaskRecord(dbCtx, taskID)
	if err != nil {
		return StopTextTaskResult{}, err
	}
	if record.NodeKind != NodeKindText {
		return StopTextTaskResult{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}
	switch record.Status {
	case TaskStatusSucceeded:
		return StopTextTaskResult{Outcome: StopTextAlreadyCompleted, Task: service.presentTaskSummary(record)}, nil
	case TaskStatusFailed, TaskStatusCancelled, TaskStatusAbandoned:
		return StopTextTaskResult{Outcome: StopTextAlreadyTerminal, Task: service.presentTaskSummary(record)}, nil
	case TaskStatusRunning:
	default:
		return StopTextTaskResult{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, record.Status)
	}

	session := engine.textStreamFor(taskID)
	if session == nil {
		summary, err := service.settleStoppedTextUnchanged(taskID)
		if err != nil {
			return StopTextTaskResult{}, err
		}
		service.publishTask(summary, "updated", false)
		return StopTextTaskResult{Outcome: StopTextCancelledUnchanged, Task: summary}, nil
	}
	var fullText string
	session.mu.Lock()
	switch session.phase {
	case TextStreamPhaseAwaitingDecision:
		frozen := session.frozenText
		session.mu.Unlock()
		return StopTextTaskResult{
			Outcome: StopTextAwaitingDecision, Task: service.presentTaskSummary(record), FrozenText: frozen,
		}, nil
	case TextStreamPhaseClosed:
		session.mu.Unlock()
		latest, err := service.loadTaskRecord(dbCtx, taskID)
		if err != nil {
			return StopTextTaskResult{}, err
		}
		switch latest.Status {
		case TaskStatusSucceeded:
			return StopTextTaskResult{Outcome: StopTextAlreadyCompleted, Task: service.presentTaskSummary(latest)}, nil
		case TaskStatusFailed, TaskStatusCancelled, TaskStatusAbandoned:
			return StopTextTaskResult{Outcome: StopTextAlreadyTerminal, Task: service.presentTaskSummary(latest)}, nil
		}
		summary, err := service.settleStoppedTextUnchanged(taskID)
		if err != nil {
			return StopTextTaskResult{}, err
		}
		service.publishTask(summary, "updated", false)
		return StopTextTaskResult{Outcome: StopTextCancelledUnchanged, Task: summary}, nil
	case TextStreamPhaseStreaming:
		var streamCancel context.CancelFunc
		fullText, streamCancel = session.claimStopLocked()
		session.mu.Unlock()
		if streamCancel != nil {
			streamCancel()
		}
	default:
		session.mu.Unlock()
		return StopTextTaskResult{}, fmt.Errorf("%w: %s has invalid text stream phase", ErrTaskStateConflict, taskID)
	}

	if strings.TrimSpace(fullText) == "" {
		summary, err := service.settleStoppedTextUnchanged(taskID)
		if err != nil {
			return StopTextTaskResult{}, err
		}
		engine.closeAndDetachTextStream(session)
		service.publishTask(summary, "updated", false)
		return StopTextTaskResult{Outcome: StopTextCancelledUnchanged, Task: summary}, nil
	}
	awaiting, summary, changes, err := service.commitStoppedTextPartialOrAwait(taskID, fullText)
	if err != nil {
		return StopTextTaskResult{}, err
	}
	if awaiting {
		engine.enterTextAwaitingDecision(session)
		return StopTextTaskResult{
			Outcome: StopTextAwaitingDecision, Task: service.presentTaskSummary(record), FrozenText: fullText,
		}, nil
	}
	engine.closeAndDetachTextStream(session)
	service.publishTextOutcome(summary, changes)
	return StopTextTaskResult{Outcome: StopTextCancelledSavedPart, Task: summary}, nil
}

func (service *Service) ResolveStoppedTextTask(ctx context.Context, taskID string, decision StoppedTextDecision) (TaskSummary, error) {
	if decision != StoppedTextDecisionKeep && decision != StoppedTextDecisionRestore {
		return TaskSummary{}, ErrInvalidDecision
	}
	if service == nil || service.store == nil || service.tasks == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	record, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	coordinator := service.textOverwriteCoordinatorSnapshot()
	if decision == StoppedTextDecisionKeep && coordinator != nil {
		var (
			summary   TaskSummary
			changes   []platform.Change
			committed bool
		)
		err := coordinator.WithProjectExecLock(record.ProjectID, func(recordOverwrite func(TextOverwriteSnapshot)) error {
			resolved, nodeChanges, overwrite, resolveErr := service.resolveStoppedTextTask(taskID, decision)
			if resolveErr != nil {
				return resolveErr
			}
			recordOverwrite(overwrite)
			summary = resolved
			changes = nodeChanges
			committed = true
			return nil
		})
		if err != nil {
			return TaskSummary{}, err
		}
		if !committed {
			return TaskSummary{}, ErrTaskStateConflict
		}
		service.publishTextOutcome(summary, changes)
		return summary, nil
	}
	summary, changes, _, err := service.resolveStoppedTextTask(taskID, decision)
	if err != nil {
		return TaskSummary{}, err
	}
	service.publishTextOutcome(summary, changes)
	return summary, nil
}

func (service *Service) resolveStoppedTextTask(taskID string, decision StoppedTextDecision) (TaskSummary, []platform.Change, TextOverwriteSnapshot, error) {
	engine := service.tasks
	unlock := engine.lockTask(taskID)
	defer unlock()

	session := engine.textStreamFor(taskID)
	if session == nil {
		return TaskSummary{}, nil, TextOverwriteSnapshot{}, fmt.Errorf("%w: %s has no active text stream", ErrTaskStateConflict, taskID)
	}
	session.mu.Lock()
	if session.phase != TextStreamPhaseAwaitingDecision {
		phase := session.phase
		session.mu.Unlock()
		return TaskSummary{}, nil, TextOverwriteSnapshot{}, fmt.Errorf("%w: %s text stream phase is %s", ErrTaskStateConflict, taskID, phase)
	}
	frozenText := session.frozenText
	session.mu.Unlock()

	dbCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var (
		summary   TaskSummary
		changes   []platform.Change
		overwrite TextOverwriteSnapshot
		reclaimed []string
	)
	err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		current, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if current.NodeKind != NodeKindText || current.Status != TaskStatusRunning {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, current.Status)
		}
		now := time.Now().UnixMilli()
		candidates := service.loadTaskInputAssetIDs(writeCtx, taskID)
		statements := make([]sqlite.Statement, 0, 6)
		if decision == StoppedTextDecisionKeep {
			builder := service.outcomeBuilderSnapshot()
			if builder == nil {
				return ErrOutcomeBuilderUnavailable
			}
			plan, err := builder.BuildTextOutcomeStatements(writeCtx, TextOutcome{
				ProjectID: current.ProjectID,
				NodeID:    current.NodeID,
				Body:      frozenText,
			})
			if err != nil {
				return err
			}
			if plan.OutputAssetID == "" {
				return errors.New("generation: text outcome has no output asset")
			}
			statements = append(statements, plan.Statements...)
			changes = append([]platform.Change{}, plan.Changes...)
			overwrite = plan.Overwrite
		}
		statements = append(statements,
			sqlite.Statement{
				SQL: `DELETE FROM generation_task_inputs
					WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND status='running')`,
				Args: []any{taskID, taskID},
			},
			sqlite.Statement{
				SQL: `UPDATE generation_tasks
					SET status=?, next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
					WHERE id=? AND status='running'`,
				Args: []any{string(TaskStatusCancelled), now, now, taskID},
			},
		)
		results, err := service.store.Transaction(writeCtx, statements)
		if err != nil {
			return err
		}
		if len(results) < 2 || results[len(results)-1].Changes != 1 {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, current.Status)
		}
		reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		current.Status = TaskStatusCancelled
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.FinishedAt = now
		current.UpdatedAt = now
		summary = service.presentTaskSummary(current)
		return nil
	})
	if err != nil {
		return TaskSummary{}, nil, TextOverwriteSnapshot{}, err
	}
	service.publishDeletedAssets(reclaimed)
	engine.closeAndDetachTextStream(session)
	if decision != StoppedTextDecisionKeep {
		changes = nil
		overwrite = TextOverwriteSnapshot{}
	}
	return summary, changes, overwrite, nil
}

func (service *Service) settleStoppedTextUnchanged(taskID string) (TaskSummary, error) {
	dbCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var (
		summary   TaskSummary
		reclaimed []string
	)
	err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		current, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if current.NodeKind != NodeKindText || current.Status != TaskStatusRunning {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, current.Status)
		}
		candidates := service.loadTaskInputAssetIDs(writeCtx, taskID)
		now := time.Now().UnixMilli()
		results, err := service.store.Transaction(writeCtx, []sqlite.Statement{
			{
				SQL: `DELETE FROM generation_task_inputs
					WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND status='running')`,
				Args: []any{taskID, taskID},
			},
			{
				SQL: `UPDATE generation_tasks
					SET status=?, next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
					WHERE id=? AND status='running'`,
				Args: []any{string(TaskStatusCancelled), now, now, taskID},
			},
		})
		if err != nil {
			return err
		}
		if len(results) < 2 || results[1].Changes != 1 {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, current.Status)
		}
		reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		current.Status = TaskStatusCancelled
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.FinishedAt = now
		current.UpdatedAt = now
		summary = service.presentTaskSummary(current)
		return nil
	})
	if err == nil {
		service.publishDeletedAssets(reclaimed)
	}
	return summary, err
}

func (service *Service) commitStoppedTextPartialOrAwait(taskID, fullText string) (bool, TaskSummary, []platform.Change, error) {
	dbCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var (
		awaiting  bool
		summary   TaskSummary
		changes   []platform.Change
		reclaimed []string
	)
	err := service.store.WithWrite(dbCtx, func(writeCtx context.Context) error {
		current, err := service.loadTaskRecord(writeCtx, taskID)
		if err != nil {
			return err
		}
		if current.NodeKind != NodeKindText || current.Status != TaskStatusRunning {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, current.Status)
		}
		builder := service.outcomeBuilderSnapshot()
		if builder == nil {
			return ErrOutcomeBuilderUnavailable
		}
		plan, err := builder.BuildTextOutcomeStatements(writeCtx, TextOutcome{
			ProjectID: current.ProjectID,
			NodeID:    current.NodeID,
			Body:      fullText,
		})
		if err != nil {
			return err
		}
		if plan.Overwrite.HadPrevNonEmptyBody {
			awaiting = true
			return nil
		}
		if plan.OutputAssetID == "" {
			return errors.New("generation: text outcome has no output asset")
		}
		candidates := service.loadTaskInputAssetIDs(writeCtx, taskID)
		now := time.Now().UnixMilli()
		statements := append([]sqlite.Statement{}, plan.Statements...)
		statements = append(statements,
			sqlite.Statement{
				SQL: `DELETE FROM generation_task_inputs
					WHERE task_id=? AND EXISTS (SELECT 1 FROM generation_tasks WHERE id=? AND status='running')`,
				Args: []any{taskID, taskID},
			},
			sqlite.Statement{
				SQL: `UPDATE generation_tasks
					SET status=?, next_poll_at=0, poll_fail_count=0, finished_at=?, updated_at=?
					WHERE id=? AND status='running'`,
				Args: []any{string(TaskStatusCancelled), now, now, taskID},
			},
		)
		results, err := service.store.Transaction(writeCtx, statements)
		if err != nil {
			return err
		}
		if len(results) < 2 || results[len(results)-1].Changes != 1 {
			return fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, current.Status)
		}
		reclaimed = service.reclaimReleasedInternalAssets(writeCtx, candidates)
		current.Status = TaskStatusCancelled
		current.NextPollAt = 0
		current.PollFailCount = 0
		current.FinishedAt = now
		current.UpdatedAt = now
		summary = service.presentTaskSummary(current)
		changes = append([]platform.Change{}, plan.Changes...)
		return nil
	})
	if err == nil {
		service.publishDeletedAssets(reclaimed)
	}
	return awaiting, summary, changes, err
}

func (engine *taskEngine) enterTextAwaitingDecision(session *textStreamSession) {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.phase != TextStreamPhaseStreaming {
		return
	}
	session.stopClaimed = true
	session.stopFlushTimerLocked()
	session.publishedReasoning.Reset()
	session.pendingReasoning.Reset()
	session.phase = TextStreamPhaseAwaitingDecision
	session.publishedSeq++
	engine.textHub.enqueue(TextStreamEvent{
		TaskID:    session.taskID,
		ProjectID: session.projectID,
		NodeID:    session.nodeID,
		Seq:       session.publishedSeq,
		Phase:     TextStreamPhaseAwaitingDecision,
	})
}
