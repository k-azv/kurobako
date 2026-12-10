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
		return SubmitResult{}, &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}
	resolution := strings.TrimSpace(request.Params["resolution"])
	if request.InputMode == "first-last-frame" {
		if conn.ModelID != "MiniMax-Hailuo-02" {
			return SubmitResult{}, &TaskError{
				Code:      "invalid_request",
				Message:   "当前型号不支持首尾帧图生视频，请切换至 MiniMax-Hailuo-02",
				Retryable: false,
			}
		}
		if resolution == "512P" {
			return SubmitResult{}, &TaskError{
				Code:      "invalid_request",
				Message:   "首尾帧图生视频不支持 512P 分辨率",
				Retryable: false,
			}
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
				return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "首帧参考图片最多支持 1 张", Retryable: false}
			}
			firstFrameImage, err = encodeInputDataURI(ctx, input, maxMiniMaxV1ImageBytes)
			if err != nil {
				return SubmitResult{}, err
			}
		case "last_frame":
			if lastFrameImage != "" {
				return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "尾帧参考图片最多支持 1 张", Retryable: false}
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
			return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "首帧图生视频缺少首帧图片", Retryable: false}
		}
	case "first-last-frame":
		if firstFrameImage == "" || lastFrameImage == "" {
			return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "首尾帧图生视频需要同时提供首帧与尾帧图片", Retryable: false}
		}
	}

	prompt, err := compileMiniMaxPrompt(request, true)
	if err != nil {
		return SubmitResult{}, err
	}
	if prompt == "" && request.InputMode == "text-to-video" {
		return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "缺少视频生成提示词", Retryable: false}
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
		return SubmitResult{}, &TaskError{Code: "remote_id", Message: "远端受理结果缺少任务标识", Retryable: true}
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
		return RemoteTask{}, &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}
	taskID := strings.TrimSpace(remoteTaskID)
	if taskID == "" {
		return RemoteTask{}, &TaskError{Code: "invalid_request", Message: "缺少远端任务标识", Retryable: false}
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
		return RemoteTask{}, &TaskError{Code: "invalid_response", Message: "解析远端任务状态失败", Retryable: true}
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
				return nil, &TaskError{Code: "empty_output", Message: "远端任务已完成但缺少文件标识", Retryable: false}
			}
		case RemoteStatusNotFound, RemoteStatusFailed, RemoteStatusCancelled:
			return nil, nonRetryableRemoteStatusError(remote)
		default:
			return nil, &TaskError{Code: "remote_task_pending", Message: "远端任务尚未完成，请稍后重试", Retryable: true}
		}
	}
	return resolveFileDownloadURL(ctx, conn, fileID)
}

func (miniMaxV1VideoDriver) Cancel(context.Context, Connection, string) (CancelResult, error) {
	return CancelResult{Accepted: false}, ErrTaskCannotCancel
}

func (miniMaxV1VideoDriver) StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error {
	return &TaskError{Code: "unsupported", Message: "媒体驱动不支持文本流式输出", Retryable: false}
}
