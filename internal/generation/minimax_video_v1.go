package generation

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

type miniMaxV1VideoDriver struct{}

type miniMaxV1VideoRequest struct {
	Model            string `json:"model"`
	Prompt           string `json:"prompt,omitempty"`
	Duration         int    `json:"duration,omitempty"`
	Resolution       string `json:"resolution,omitempty"`
	PromptOptimizer  bool   `json:"prompt_optimizer"`
	FastPretreatment bool   `json:"fast_pretreatment"`
	FirstFrameImage  string `json:"first_frame_image,omitempty"`
	LastFrameImage   string `json:"last_frame_image,omitempty"`
}

func (miniMaxV1VideoDriver) Submit(ctx context.Context, conn Connection, request ExecutionRequest) (SubmitResult, error) {
	v1 := miniMaxV1Base(conn.BaseURL)
	if v1 == "" {
		return SubmitResult{}, &TaskError{Code: "minimax_base_url_missing", Retryable: false}
	}
	resolution := strings.TrimSpace(request.Params["resolution"])
	if request.InputMode == "first-last-frame" {
		if conn.ModelID != "MiniMax-Hailuo-02" {
			return SubmitResult{}, &TaskError{Code: "video_first_last_frame_unsupported", Retryable: false}
		}
		if resolution == "512P" {
			return SubmitResult{}, &TaskError{Code: "video_first_last_frame_512p_unsupported", Retryable: false}
		}
	}
	duration, err := parseMiniMaxVideoDuration(request.Params["duration"])
	if err != nil {
		return SubmitResult{}, err
	}

	var firstFrameImage, lastFrameImage string
	for _, input := range request.Inputs {
		if input.Kind != NodeKindImage {
			continue
		}
		switch input.Role {
		case "first_frame":
			if firstFrameImage != "" {
				return SubmitResult{}, &TaskError{
					Code:      "video_first_frame_limit_exceeded",
					Params:    map[string]string{"max": "1"},
					Retryable: false,
				}
			}
			firstFrameImage, err = encodeInputDataURI(ctx, input, maxMiniMaxV1ImageBytes)
			if err != nil {
				return SubmitResult{}, err
			}
		case "last_frame":
			if lastFrameImage != "" {
				return SubmitResult{}, &TaskError{
					Code:      "video_last_frame_limit_exceeded",
					Params:    map[string]string{"max": "1"},
					Retryable: false,
				}
			}
			lastFrameImage, err = encodeInputDataURI(ctx, input, maxMiniMaxV1ImageBytes)
			if err != nil {
				return SubmitResult{}, err
			}
		}
	}
	switch request.InputMode {
	case "first-frame":
		if firstFrameImage == "" {
			return SubmitResult{}, &TaskError{Code: "video_first_frame_missing", Retryable: false}
		}
	case "first-last-frame":
		if firstFrameImage == "" || lastFrameImage == "" {
			return SubmitResult{}, &TaskError{Code: "video_first_last_frame_missing", Retryable: false}
		}
	}

	prompt, err := compileMiniMaxPrompt(request, true)
	if err != nil {
		return SubmitResult{}, err
	}
	if prompt == "" && request.InputMode == "text-to-video" {
		return SubmitResult{}, &TaskError{Code: "video_prompt_missing", Retryable: false}
	}

	payload := miniMaxV1VideoRequest{
		Model:            conn.ModelID,
		Prompt:           prompt,
		Duration:         duration,
		Resolution:       resolution,
		PromptOptimizer:  request.Params["prompt_optimizer"] == "true",
		FastPretreatment: request.Params["fast_pretreatment"] == "true",
		FirstFrameImage:  firstFrameImage,
		LastFrameImage:   lastFrameImage,
	}
	var parsed struct {
		TaskID json.RawMessage `json:"task_id"`
	}
	if err := doMiniMaxJSONRequest(ctx, conn, miniMaxStageSubmit, http.MethodPost, v1+"/video_generation", payload, miniMaxScopeDefault, &parsed); err != nil {
		return SubmitResult{}, err
	}
	taskID := decodeMiniMaxJSONIdentifier(parsed.TaskID)
	if taskID == "" {
		return SubmitResult{}, &TaskError{Code: "remote_task_id_missing", Retryable: true}
	}
	return SubmitResult{
		Mode:         SubmitModeAsyncMedia,
		RemoteTaskID: taskID,
		Status:       RemoteStatusQueued,
	}, nil
}

func (miniMaxV1VideoDriver) GetTask(ctx context.Context, conn Connection, remoteTaskID string) (RemoteTask, error) {
	v1 := miniMaxV1Base(conn.BaseURL)
	if v1 == "" {
		return RemoteTask{}, &TaskError{Code: "minimax_base_url_missing", Retryable: false}
	}
	taskID := strings.TrimSpace(remoteTaskID)
	if taskID == "" {
		return RemoteTask{}, &TaskError{Code: "remote_task_id_required", Retryable: false}
	}
	target := v1 + "/query/video_generation?task_id=" + url.QueryEscape(taskID)
	statusCode, body, err := doMiniMaxRawRequest(ctx, conn, miniMaxStageGetTask, http.MethodGet, target, nil, maxResponseBytes)
	if err != nil {
		return RemoteTask{}, err
	}
	if isMiniMaxTaskNotFound(statusCode, body, nil) {
		return RemoteTask{
			RemoteTaskID: taskID,
			Status:       RemoteStatusNotFound,
			Error:        newMiniMaxTaskNotFoundError(),
		}, nil
	}
	if statusCode < 200 || statusCode >= 300 {
		return RemoteTask{}, classifyMiniMaxResponseError(miniMaxStageGetTask, statusCode, body, conn.APIKey, miniMaxScopeDefault)
	}

	var parsed struct {
		TaskID   json.RawMessage  `json:"task_id"`
		Status   string           `json:"status"`
		FileID   json.RawMessage  `json:"file_id"`
		BaseResp *miniMaxBaseResp `json:"base_resp"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return RemoteTask{}, &TaskError{Code: "invalid_task_status_response", Retryable: true}
	}
	resolvedID := decodeMiniMaxJSONIdentifier(parsed.TaskID)
	if resolvedID == "" {
		resolvedID = taskID
	}

	normalizedStatus := strings.ToLower(strings.TrimSpace(parsed.Status))
	if normalizedStatus == "fail" {
		return RemoteTask{
			RemoteTaskID: resolvedID,
			Status:       RemoteStatusFailed,
			Error:        extractMiniMaxFailedTaskError(statusCode, body, conn.APIKey),
		}, nil
	}
	if err := checkMiniMaxErrorPayload(miniMaxStageGetTask, statusCode, body, conn.APIKey, miniMaxScopeDefault); err != nil {
		if isMiniMaxTaskNotFound(statusCode, nil, err) {
			return RemoteTask{
				RemoteTaskID: resolvedID,
				Status:       RemoteStatusNotFound,
				Error:        newMiniMaxTaskNotFoundError(),
			}, nil
		}
		return RemoteTask{}, err
	}

	switch normalizedStatus {
	case "preparing", "queueing":
		return RemoteTask{RemoteTaskID: resolvedID, Status: RemoteStatusQueued}, nil
	case "processing":
		return RemoteTask{RemoteTaskID: resolvedID, Status: RemoteStatusRunning}, nil
	case "success":
		fileID := decodeMiniMaxJSONIdentifier(parsed.FileID)
		return RemoteTask{
			RemoteTaskID: resolvedID,
			Status:       RemoteStatusCompleted,
			Output:       &RemoteOutput{ID: fileID},
		}, nil
	default:
		return RemoteTask{RemoteTaskID: resolvedID, Status: RemoteStatusUnknown}, nil
	}
}

func (driver miniMaxV1VideoDriver) Download(ctx context.Context, conn Connection, remoteTaskID string, output *RemoteOutput) (*MediaOutput, error) {
	fileID := ""
	if output != nil {
		fileID = strings.TrimSpace(output.ID)
	}
	if fileID == "" {
		remote, err := driver.GetTask(ctx, conn, remoteTaskID)
		if err != nil {
			return nil, normalizeDownloadQueryError(err)
		}
		switch remote.Status {
		case RemoteStatusCompleted:
			if remote.Output != nil {
				fileID = strings.TrimSpace(remote.Output.ID)
			}
			if fileID == "" {
				return nil, &TaskError{Code: "remote_output_file_id_missing", Retryable: false}
			}
		case RemoteStatusNotFound, RemoteStatusFailed, RemoteStatusCancelled:
			return nil, nonRetryableRemoteStatusError(remote)
		default:
			return nil, &TaskError{Code: "remote_task_pending", Retryable: true}
		}
	}
	return resolveFileDownloadURL(ctx, conn, fileID)
}

func (miniMaxV1VideoDriver) Cancel(context.Context, Connection, string) (CancelResult, error) {
	return CancelResult{Accepted: false}, ErrTaskCannotCancel
}

func (miniMaxV1VideoDriver) StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error {
	return &TaskError{Code: "unsupported_media_text_stream", Retryable: false}
}
