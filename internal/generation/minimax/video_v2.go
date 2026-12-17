package minimax

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

type videoV2Protocol struct{}

func (*videoV2Protocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		VendorID: vendorID, VendorName: vendorName, ProtocolID: protocolVideoV2,
		DisplayName: "MiniMax Video V2", NodeKind: generation.NodeKindVideo,
		CommonCapabilities: videoV2CommonCapabilities(),
		UploadSupport: []generation.UploadRequirement{{
			InputKinds: []string{generation.NodeKindImage, generation.NodeKindVideo, generation.NodeKindAudio},
			Purpose:    uploadPurposeVideoInput, Required: false,
			MaxBytes: map[string]int64{
				generation.NodeKindImage: maxV2VideoImageBytes,
				generation.NodeKindVideo: maxVideoInputBytes,
				generation.NodeKindAudio: maxAudioInputBytes,
			},
		}},
	}
}

func (*videoV2Protocol) ValidateExtra(_ context.Context, req generation.ExtraValidationRequest) []generation.ValidationIssue {
	if req.InputMode != "omni-reference" {
		return nil
	}
	mediaCount := 0
	for _, input := range req.Inputs {
		if input.Empty {
			continue
		}
		switch input.Kind {
		case generation.NodeKindImage, generation.NodeKindVideo, generation.NodeKindAudio:
			mediaCount++
		}
	}
	ratio, err := req.Params.String(generation.ParamKeyAspectRatio)
	if err != nil {
		return nil
	}
	ratio = strings.TrimSpace(ratio)
	if mediaCount == 0 && (ratio == "" || ratio == "adaptive") {
		return []generation.ValidationIssue{{
			Severity: "error", Code: "video_adaptive_ratio_requires_media", Field: "params.aspect_ratio",
		}}
	}
	return nil
}

type videoV2URLRef struct {
	URL string `json:"url"`
}

type videoV2ContentItem struct {
	Type     string         `json:"type"`
	Text     string         `json:"text,omitempty"`
	ImageURL *videoV2URLRef `json:"image_url,omitempty"`
	VideoURL *videoV2URLRef `json:"video_url,omitempty"`
	AudioURL *videoV2URLRef `json:"audio_url,omitempty"`
	Role     string         `json:"role,omitempty"`
}

type videoV2Request struct {
	Model      string               `json:"model"`
	Content    []videoV2ContentItem `json:"content"`
	Resolution string               `json:"resolution,omitempty"`
	Duration   int                  `json:"duration,omitempty"`
	Ratio      string               `json:"ratio,omitempty"`
	Extra      map[string]string    `json:"extra,omitempty"`
}

func v2InputMaxBytes(kind string) int64 {
	switch kind {
	case generation.NodeKindImage:
		return maxV2VideoImageBytes
	case generation.NodeKindVideo:
		return maxVideoInputBytes
	case generation.NodeKindAudio:
		return maxAudioInputBytes
	default:
		return maxVideoInputBytes
	}
}

func (*videoV2Protocol) Submit(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
	base := v2Base(conn.BaseURL)
	if base == "" {
		return generation.SubmitOutcome{}, localTaskError("minimax_base_url_missing", nil)
	}
	duration, err := req.Params.Int(generation.ParamKeyDuration)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	resolution, err := req.Params.String(generation.ParamKeyResolution)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	ratio, err := req.Params.String(generation.ParamKeyAspectRatio)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	expansionMode := ""
	if req.Params.Declared(paramPromptExpansionMode) {
		expansionMode, err = req.Params.String(paramPromptExpansionMode)
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		expansionMode = strings.TrimSpace(expansionMode)
	}
	prompt, err := generation.CompilePrompt(req.Prompt, req.Inputs)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	content := make([]videoV2ContentItem, 0, len(req.Inputs)+1)
	if prompt != "" {
		content = append(content, videoV2ContentItem{Type: "text", Text: prompt})
	}
	uploadedRefs := []string{}
	var rawTotal, encodedTotal int64
	for _, input := range req.Inputs {
		if input.Kind == generation.NodeKindText {
			continue
		}
		ref := strings.TrimSpace(input.UploadedRef)
		if ref != "" {
			if strings.HasPrefix(ref, "mm_file://") {
				uploadedRefs = append(uploadedRefs, ref)
			}
		} else {
			data, mimeType, readErr := generation.ReadMediaInput(ctx, input, v2InputMaxBytes(input.Kind))
			if readErr != nil {
				return generation.SubmitOutcome{}, readErr
			}
			rawTotal += int64(len(data))
			if rawTotal > maxV2RequestBytes {
				return generation.SubmitOutcome{}, localTaskError("payload_too_large", map[string]string{
					"maxMiB": strconv.FormatInt(maxV2RequestBytes/(1<<20), 10),
				})
			}
			ref = "data:" + mimeType + ";base64," + base64.StdEncoding.EncodeToString(data)
			encodedTotal += int64(len(ref))
			if encodedTotal > maxV2RequestBytes {
				return generation.SubmitOutcome{}, localTaskError("payload_too_large", map[string]string{
					"maxMiB": strconv.FormatInt(maxV2RequestBytes/(1<<20), 10),
				})
			}
		}
		switch input.Kind {
		case generation.NodeKindImage:
			role := "reference_image"
			if input.Role == "first_frame" || input.Role == "last_frame" {
				role = input.Role
			}
			content = append(content, videoV2ContentItem{
				Type: "image_url", ImageURL: &videoV2URLRef{URL: ref}, Role: role,
			})
		case generation.NodeKindVideo:
			content = append(content, videoV2ContentItem{
				Type: "video_url", VideoURL: &videoV2URLRef{URL: ref}, Role: "reference_video",
			})
		case generation.NodeKindAudio:
			content = append(content, videoV2ContentItem{
				Type: "audio_url", AudioURL: &videoV2URLRef{URL: ref}, Role: "reference_audio",
			})
		}
	}
	var extra map[string]string
	if expansionMode != "" {
		extra = map[string]string{paramPromptExpansionMode: expansionMode}
	}
	payload := videoV2Request{
		Model: req.ModelID, Content: content, Resolution: strings.TrimSpace(resolution),
		Duration: duration, Ratio: strings.TrimSpace(ratio), Extra: extra,
	}
	var parsed struct {
		TaskID json.RawMessage `json:"task_id"`
		ID     json.RawMessage `json:"id"`
	}
	if err := doJSONRequest(ctx, conn, stageSubmit, http.MethodPost, base+"/video_generation", payload, maxResponseBytes, &parsed, requestOptions{uploadedRefs: uploadedRefs}); err != nil {
		return generation.SubmitOutcome{}, err
	}
	taskID := decodeJSONIdentifier(parsed.TaskID)
	if taskID == "" {
		taskID = decodeJSONIdentifier(parsed.ID)
	}
	if taskID == "" {
		return generation.SubmitOutcome{}, &generation.TaskError{Code: "remote_task_id_missing", Retryable: true}
	}
	return generation.SubmitOutcome{
		Remote: &generation.RemoteHandle{ID: taskID}, InitialStatus: generation.RemoteStatusQueued,
	}, nil
}

type videoV2TaskBody struct {
	TaskID   json.RawMessage `json:"task_id"`
	ID       json.RawMessage `json:"id"`
	Status   string          `json:"status"`
	Action   string          `json:"action"`
	Progress *float64        `json:"progress"`
	Content  *struct {
		URL string `json:"url"`
	} `json:"content"`
	Error json.RawMessage `json:"error"`
}

func mergeVideoV2TaskBody(base, nested videoV2TaskBody) videoV2TaskBody {
	if decodeJSONIdentifier(nested.TaskID) != "" {
		base.TaskID = nested.TaskID
	}
	if decodeJSONIdentifier(nested.ID) != "" {
		base.ID = nested.ID
	}
	if strings.TrimSpace(nested.Status) != "" {
		base.Status = nested.Status
	}
	if strings.TrimSpace(nested.Action) != "" {
		base.Action = nested.Action
	}
	if nested.Progress != nil {
		base.Progress = nested.Progress
	}
	if nested.Content != nil {
		base.Content = nested.Content
	}
	if trimmed := bytes.TrimSpace(nested.Error); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		base.Error = nested.Error
	}
	return base
}

func normalizeProgress(value *float64) float64 {
	if value == nil || *value <= 0 {
		return 0
	}
	progress := *value
	if progress > 1 {
		progress /= 100
	}
	if progress > 1 {
		progress = 1
	}
	return progress
}

func (*videoV2Protocol) Poll(ctx context.Context, conn generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
	base := v2Base(conn.BaseURL)
	if base == "" {
		return generation.PollResult{}, localTaskError("minimax_base_url_missing", nil)
	}
	taskID := strings.TrimSpace(handle.ID)
	if taskID == "" {
		return generation.PollResult{}, localTaskError("remote_task_id_required", nil)
	}
	target := base + "/query/video_generation/" + url.PathEscape(taskID)
	statusCode, header, body, err := doRawRequest(ctx, conn, stagePoll, http.MethodGet, target, nil, maxResponseBytes)
	if err != nil {
		return generation.PollResult{}, err
	}
	if isTaskNotFound(statusCode, body, nil) {
		return generation.PollResult{Status: generation.RemoteStatusNotFound, Error: newTaskNotFoundError()}, nil
	}
	if statusCode < 200 || statusCode >= 300 {
		return generation.PollResult{}, classifyResponseError(stagePoll, statusCode, header, body, conn.APIKey, requestOptions{})
	}
	var parsed struct {
		videoV2TaskBody
		Task *videoV2TaskBody `json:"task"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return generation.PollResult{}, &generation.TaskError{Code: "invalid_task_status_response", Retryable: true}
	}
	taskBody := parsed.videoV2TaskBody
	if parsed.Task != nil {
		taskBody = mergeVideoV2TaskBody(taskBody, *parsed.Task)
	}
	progress := normalizeProgress(taskBody.Progress)
	normalizedStatus := strings.ToLower(strings.TrimSpace(taskBody.Status))
	if normalizedStatus == "" {
		if err := checkErrorPayload(stagePoll, statusCode, header, body, conn.APIKey, requestOptions{}); err != nil {
			if isTaskNotFound(statusCode, nil, err) {
				return generation.PollResult{Status: generation.RemoteStatusNotFound, Error: newTaskNotFoundError()}, nil
			}
			return generation.PollResult{}, err
		}
		return generation.PollResult{Status: generation.RemoteStatusUnknown, Progress: progress}, nil
	}
	switch normalizedStatus {
	case "queued":
		return generation.PollResult{Status: generation.RemoteStatusQueued, Progress: progress}, nil
	case "running":
		return generation.PollResult{Status: generation.RemoteStatusRunning, Progress: progress}, nil
	case "succeeded":
		videoURL := ""
		if taskBody.Content != nil {
			videoURL = strings.TrimSpace(taskBody.Content.URL)
		}
		updatedMeta := map[string]string(nil)
		if videoURL != "" {
			updatedMeta = map[string]string{"url": videoURL}
		}
		return generation.PollResult{Status: generation.RemoteStatusCompleted, Progress: progress, UpdatedMeta: updatedMeta}, nil
	case "failed":
		errBody := body
		if trimmed := bytes.TrimSpace(taskBody.Error); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			errBody, _ = json.Marshal(struct {
				Error json.RawMessage `json:"error"`
			}{Error: taskBody.Error})
		}
		return generation.PollResult{
			Status: generation.RemoteStatusFailed, Progress: progress,
			Error: extractFailedTaskError(statusCode, header, errBody, conn.APIKey),
		}, nil
	case "cancelled", "canceled":
		return generation.PollResult{
			Status: generation.RemoteStatusCancelled, Progress: progress,
			Error: &generation.TaskError{Code: "remote_cancelled", Retryable: false},
		}, nil
	default:
		return generation.PollResult{Status: generation.RemoteStatusUnknown, Progress: progress}, nil
	}
}

func (protocol *videoV2Protocol) Download(ctx context.Context, conn generation.Connection, handle generation.RemoteHandle) (*generation.ArtifactStream, error) {
	videoURL := strings.TrimSpace(handle.Meta["url"])
	if videoURL == "" {
		result, err := protocol.Poll(ctx, conn, handle)
		if err != nil {
			return nil, normalizeDownloadQueryError(err)
		}
		switch result.Status {
		case generation.RemoteStatusCompleted:
			videoURL = strings.TrimSpace(result.UpdatedMeta["url"])
			if videoURL == "" {
				return nil, &generation.TaskError{Code: "remote_output_url_missing", Retryable: false}
			}
		case generation.RemoteStatusNotFound, generation.RemoteStatusFailed, generation.RemoteStatusCancelled:
			return nil, nonRetryableRemoteStatusError(result)
		default:
			return nil, &generation.TaskError{Code: "remote_task_pending", Retryable: true}
		}
	}
	return downloadMediaURL(ctx, conn, videoURL, "video.mp4")
}

func (*videoV2Protocol) CancelCapability() generation.CancelCapability {
	return generation.CancelCapabilityQueuedOnly
}

func cancelResponseFromPoll(result generation.PollResult) generation.CancelResponse {
	switch result.Status {
	case generation.RemoteStatusCompleted:
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeAlreadyCompleted, RemoteStatus: generation.RemoteStatusCompleted,
			Progress: result.Progress, UpdatedMeta: result.UpdatedMeta,
		}
	case generation.RemoteStatusCancelled:
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled,
			Progress: result.Progress, UpdatedMeta: result.UpdatedMeta,
		}
	default:
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: result.Status,
			Progress: result.Progress, UpdatedMeta: result.UpdatedMeta, Error: result.Error,
		}
	}
}

func isCancelledStatus(value string) bool {
	return value == "cancelled" || value == "canceled"
}

func (protocol *videoV2Protocol) Cancel(ctx context.Context, conn generation.Connection, handle generation.RemoteHandle) (generation.CancelResponse, error) {
	base := v2Base(conn.BaseURL)
	if base == "" {
		return generation.CancelResponse{}, localTaskError("minimax_base_url_missing", nil)
	}
	taskID := strings.TrimSpace(handle.ID)
	if taskID == "" {
		return generation.CancelResponse{}, localTaskError("remote_task_id_required", nil)
	}
	result, err := protocol.Poll(ctx, conn, handle)
	if err != nil {
		return generation.CancelResponse{}, err
	}
	switch result.Status {
	case generation.RemoteStatusCompleted:
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeAlreadyCompleted, RemoteStatus: generation.RemoteStatusCompleted,
			Progress: result.Progress, UpdatedMeta: result.UpdatedMeta,
		}, nil
	case generation.RemoteStatusCancelled:
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled,
			Progress: result.Progress, UpdatedMeta: result.UpdatedMeta,
		}, nil
	case generation.RemoteStatusQueued:
	default:
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: result.Status,
			Progress: result.Progress, UpdatedMeta: result.UpdatedMeta, Error: result.Error,
		}, nil
	}

	target := base + "/video_generation/" + url.PathEscape(taskID)
	statusCode, header, body, err := doRawRequest(ctx, conn, stageCancel, http.MethodDelete, target, nil, maxResponseBytes)
	if err != nil {
		return generation.CancelResponse{}, err
	}
	if isTaskNotFound(statusCode, body, nil) {
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: generation.RemoteStatusNotFound,
			Error: newTaskNotFoundError(),
		}, nil
	}
	if statusCode >= 500 || statusCode == http.StatusTooManyRequests {
		return generation.CancelResponse{}, classifyResponseError(stageCancel, statusCode, header, body, conn.APIKey, requestOptions{})
	}
	if statusCode == http.StatusBadRequest || statusCode == http.StatusConflict {
		latest, pollErr := protocol.Poll(ctx, conn, handle)
		if pollErr == nil && latest.Status != generation.RemoteStatusQueued {
			return cancelResponseFromPoll(latest), nil
		}
		return generation.CancelResponse{Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusQueued}, nil
	}
	if statusCode < 200 || statusCode >= 300 {
		return generation.CancelResponse{}, classifyResponseError(stageCancel, statusCode, header, body, conn.APIKey, requestOptions{})
	}
	var parsed struct {
		videoV2TaskBody
		Task *videoV2TaskBody `json:"task"`
	}
	if len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, &parsed); err != nil {
			return generation.CancelResponse{}, &generation.TaskError{Code: "invalid_cancel_response", Retryable: true}
		}
	}
	taskBody := parsed.videoV2TaskBody
	if parsed.Task != nil {
		taskBody = mergeVideoV2TaskBody(taskBody, *parsed.Task)
	}
	statusValue := strings.ToLower(strings.TrimSpace(taskBody.Status))
	actionValue := strings.ToLower(strings.TrimSpace(taskBody.Action))
	progress := normalizeProgress(taskBody.Progress)
	if isCancelledStatus(statusValue) || isCancelledStatus(actionValue) {
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeCancelled, RemoteStatus: generation.RemoteStatusCancelled, Progress: progress,
		}, nil
	}
	if statusValue == "deleted" || actionValue == "deleted" {
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: generation.RemoteStatusNotFound,
			Progress: progress, Error: &generation.TaskError{Code: "remote_deleted", Retryable: false},
		}, nil
	}
	if err := checkErrorPayload(stageCancel, statusCode, header, body, conn.APIKey, requestOptions{}); err != nil {
		if isTaskNotFound(statusCode, nil, err) {
			return generation.CancelResponse{
				Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: generation.RemoteStatusNotFound,
				Error: newTaskNotFoundError(),
			}, nil
		}
		return generation.CancelResponse{}, err
	}
	switch statusValue {
	case "running":
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: generation.RemoteStatusRunning, Progress: progress,
		}, nil
	case "succeeded":
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeAlreadyCompleted, RemoteStatus: generation.RemoteStatusCompleted, Progress: progress,
		}, nil
	case "failed":
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeUnsupportedInState, RemoteStatus: generation.RemoteStatusFailed,
			Progress: progress, Error: extractFailedTaskError(statusCode, header, body, conn.APIKey),
		}, nil
	default:
		return generation.CancelResponse{
			Outcome: generation.CancelOutcomeAccepted, RemoteStatus: generation.RemoteStatusQueued, Progress: progress,
		}, nil
	}
}
