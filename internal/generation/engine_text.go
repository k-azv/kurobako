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

var errTextTaskStateConflict = errors.New("generation: text task state changed")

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
	switch ReasoningEffort(strings.TrimSpace(params[ParamKeyReasoningEffort])) {
	case ReasoningEffortLow:
		return ReasoningEffortLow
	case ReasoningEffortMedium:
		return ReasoningEffortMedium
	case ReasoningEffortHigh:
		return ReasoningEffortHigh
	default:
		return ReasoningEffortOff
	}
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

// buildTextExecutionInput 按冻结槽位编译文本与图片输入：未引用文本在前，提示词编译结果在后，图片标签按发送顺序编号。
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
	var summary TaskSummary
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
			changes = append([]platform.Change{}, plan.Changes...)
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

func (engine *taskEngine) runTextTask(ctx context.Context, candidate pendingCandidate) {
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
	if snapshot.LLMCapabilities != nil {
		maxOutputTokens = snapshot.LLMCapabilities.MaxOutputTokens
	}
	llmRequest := LLMRequest{
		ModelID:          modelID,
		Messages:         []LLMMessage{{Role: "user", Text: textInput, Images: images}},
		ReasoningEnabled: supportsReasoning,
		ReasoningEffort:  reasoningEffortFromParams(snapshot.Params),
		MaxOutputTokens:  maxOutputTokens,
	}
	connection := Connection{
		ProviderID: provider.ID,
		PresetID:   provider.PresetID,
		SiteID:     provider.SiteID,
		Protocol:   protocol.Spec().ProtocolID,
		BaseURL:    snapshot.EffectiveBaseURL,
		APIKey:     provider.APIKey,
		ModelID:    modelID,
		Client:     service.textHTTPClient,
	}
	streamBaseCtx, err := engine.transitionExecStage(record.ID, execStageTextStreaming, false)
	if err != nil {
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: "text_stream_interrupted"}, "")
		return
	}
	streamCtx, cancelStream := context.WithCancel(streamBaseCtx)
	session := &textStreamSession{
		taskID:       record.ID,
		projectID:    record.ProjectID,
		nodeID:       record.NodeID,
		startedAt:    engine.nowMillis(),
		phase:        TextStreamPhaseStreaming,
		streamCancel: cancelStream,
	}
	engine.registerTextStream(session)
	if !engine.markTextRunning(record) {
		engine.discardTextStream(session)
		cancelStream()
		engine.settleTextFailure(record, nil, TaskStatusSubmitting, TaskError{Code: "text_stream_interrupted"}, "")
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
	cancelStream()
	engine.finishTextTask(record, session, done, finish, streamErr)
}
