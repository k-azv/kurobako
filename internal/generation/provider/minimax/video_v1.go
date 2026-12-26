package minimax

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

type videoV1Protocol struct{}

func (*videoV1Protocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: namespaceID, NamespaceName: namespaceName, ProtocolID: protocolVideoV1,
		DisplayName: "MiniMax Video V1", EndpointPath: "/v1/video_generation", NodeKind: generation.NodeKindVideo,
		CommonCapabilities: videoV1CommonCapabilities(),
	}
}

type videoV1Request struct {
	Model           string `json:"model"`
	Prompt          string `json:"prompt,omitempty"`
	Duration        int    `json:"duration,omitempty"`
	Resolution      string `json:"resolution,omitempty"`
	PromptOptimizer bool   `json:"prompt_optimizer"`
	FirstFrameImage string `json:"first_frame_image,omitempty"`
	LastFrameImage  string `json:"last_frame_image,omitempty"`
}

func (*videoV1Protocol) Submit(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
	base := v1Base(conn.BaseURL)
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
	promptOptimizer, err := req.Params.Bool(paramPromptOptimizer)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	prompt, err := generation.CompilePromptWithLabels(req.Prompt, req.Inputs, referenceLabel)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	if req.InputMode == "text-to-video" && strings.TrimSpace(prompt) == "" {
		return generation.SubmitOutcome{}, localTaskError("video_prompt_missing", nil)
	}
	var firstFrameImage, lastFrameImage string
	for _, input := range req.Inputs {
		if input.Kind != generation.NodeKindImage {
			continue
		}
		switch input.Role {
		case "first_frame":
			if firstFrameImage != "" {
				return generation.SubmitOutcome{}, localTaskError("video_first_frame_limit_exceeded", map[string]string{"max": "1"})
			}
			dataURI, err := encodeInputDataURI(ctx, input, maxV1ImageBytes)
			if err != nil {
				return generation.SubmitOutcome{}, err
			}
			firstFrameImage = dataURI
		case "last_frame":
			if lastFrameImage != "" {
				return generation.SubmitOutcome{}, localTaskError("video_last_frame_limit_exceeded", map[string]string{"max": "1"})
			}
			dataURI, err := encodeInputDataURI(ctx, input, maxV1ImageBytes)
			if err != nil {
				return generation.SubmitOutcome{}, err
			}
			lastFrameImage = dataURI
		}
	}
	switch req.InputMode {
	case "first-frame":
		if firstFrameImage == "" {
			return generation.SubmitOutcome{}, localTaskError("video_first_frame_missing", nil)
		}
	case "first-last-frame":
		if firstFrameImage == "" || lastFrameImage == "" {
			return generation.SubmitOutcome{}, localTaskError("video_first_last_frame_missing", nil)
		}
	}
	payload := videoV1Request{
		Model: req.ModelID, Prompt: prompt, Duration: duration, Resolution: strings.TrimSpace(resolution),
		PromptOptimizer: promptOptimizer, FirstFrameImage: firstFrameImage, LastFrameImage: lastFrameImage,
	}
	var parsed struct {
		TaskID json.RawMessage `json:"task_id"`
	}
	if err := doJSONRequest(ctx, conn, stageSubmit, http.MethodPost, base+"/video_generation", payload, maxResponseBytes, &parsed, requestOptions{}); err != nil {
		return generation.SubmitOutcome{}, err
	}
	taskID := decodeJSONIdentifier(parsed.TaskID)
	if taskID == "" {
		return generation.SubmitOutcome{}, &generation.TaskError{Code: "remote_task_id_missing", Retryable: true}
	}
	return generation.SubmitOutcome{
		Remote: &generation.RemoteHandle{ID: taskID}, InitialStatus: generation.RemoteStatusQueued,
	}, nil
}

func (*videoV1Protocol) Poll(ctx context.Context, conn generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
	base := v1Base(conn.BaseURL)
	if base == "" {
		return generation.PollResult{}, localTaskError("minimax_base_url_missing", nil)
	}
	taskID := strings.TrimSpace(handle.ID)
	if taskID == "" {
		return generation.PollResult{}, localTaskError("remote_task_id_required", nil)
	}
	target := base + "/query/video_generation?task_id=" + url.QueryEscape(taskID)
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
		TaskID json.RawMessage `json:"task_id"`
		Status string          `json:"status"`
		FileID json.RawMessage `json:"file_id"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return generation.PollResult{}, &generation.TaskError{Code: "invalid_task_status_response", Retryable: true}
	}
	normalizedStatus := strings.ToLower(strings.TrimSpace(parsed.Status))
	if normalizedStatus == "fail" {
		return generation.PollResult{
			Status: generation.RemoteStatusFailed,
			Error:  extractFailedTaskError(statusCode, header, body, conn.APIKey),
		}, nil
	}
	if err := checkErrorPayload(stagePoll, statusCode, header, body, conn.APIKey, requestOptions{}); err != nil {
		if isTaskNotFound(statusCode, nil, err) {
			return generation.PollResult{Status: generation.RemoteStatusNotFound, Error: newTaskNotFoundError()}, nil
		}
		return generation.PollResult{}, err
	}
	switch normalizedStatus {
	case "preparing", "queueing":
		return generation.PollResult{Status: generation.RemoteStatusQueued}, nil
	case "processing":
		return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
	case "success":
		updatedMeta := map[string]string(nil)
		if fileID := decodeJSONIdentifier(parsed.FileID); fileID != "" {
			updatedMeta = map[string]string{"file_id": fileID}
		}
		return generation.PollResult{Status: generation.RemoteStatusCompleted, UpdatedMeta: updatedMeta}, nil
	default:
		return generation.PollResult{Status: generation.RemoteStatusUnknown}, nil
	}
}

func (protocol *videoV1Protocol) Download(ctx context.Context, conn generation.Connection, handle generation.RemoteHandle) (*generation.ArtifactStream, error) {
	fileID := strings.TrimSpace(handle.Meta["file_id"])
	if fileID == "" {
		result, err := protocol.Poll(ctx, conn, handle)
		if err != nil {
			return nil, normalizeDownloadQueryError(err)
		}
		switch result.Status {
		case generation.RemoteStatusCompleted:
			fileID = strings.TrimSpace(result.UpdatedMeta["file_id"])
			if fileID == "" {
				return nil, &generation.TaskError{Code: "remote_output_file_id_missing", Retryable: false}
			}
		case generation.RemoteStatusNotFound, generation.RemoteStatusFailed, generation.RemoteStatusCancelled:
			return nil, nonRetryableRemoteStatusError(result)
		default:
			return nil, &generation.TaskError{Code: "remote_task_pending", Retryable: true}
		}
	}
	base := v1Base(conn.BaseURL)
	if base == "" {
		return nil, localTaskError("minimax_base_url_missing", nil)
	}
	target := base + "/files/retrieve?file_id=" + url.QueryEscape(fileID)
	var parsed struct {
		DownloadURL string `json:"download_url"`
		File        *struct {
			DownloadURL string `json:"download_url"`
		} `json:"file"`
	}
	if err := doJSONRequest(ctx, conn, stageDownload, http.MethodGet, target, nil, maxResponseBytes, &parsed, requestOptions{}); err != nil {
		return nil, err
	}
	downloadURL := strings.TrimSpace(parsed.DownloadURL)
	if parsed.File != nil && strings.TrimSpace(parsed.File.DownloadURL) != "" {
		downloadURL = strings.TrimSpace(parsed.File.DownloadURL)
	}
	if downloadURL == "" {
		target = base + "/files/retrieve_content?file_id=" + url.QueryEscape(fileID)
		return downloadMediaURL(ctx, conn, target, "media")
	}
	return downloadMediaURL(ctx, conn, downloadURL, "media")
}
