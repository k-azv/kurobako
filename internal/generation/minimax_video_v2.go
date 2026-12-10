package generation

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

type miniMaxH3VideoDriver struct{}

type miniMaxV2URLRef struct {
	URL string `json:"url"`
}

type miniMaxV2ContentItem struct {
	Type     string           `json:"type"`
	Text     string           `json:"text,omitempty"`
	ImageURL *miniMaxV2URLRef `json:"image_url,omitempty"`
	VideoURL *miniMaxV2URLRef `json:"video_url,omitempty"`
	AudioURL *miniMaxV2URLRef `json:"audio_url,omitempty"`
	Role     string           `json:"role,omitempty"`
}

type miniMaxV2VideoRequest struct {
	Model      string                 `json:"model"`
	Content    []miniMaxV2ContentItem `json:"content"`
	Resolution string                 `json:"resolution,omitempty"`
	Duration   int                    `json:"duration,omitempty"`
	Ratio      string                 `json:"ratio,omitempty"`
	Extra      map[string]string      `json:"extra,omitempty"`
}

func (miniMaxH3VideoDriver) Submit(ctx context.Context, conn Connection, request ExecutionRequest) (SubmitResult, error) {
	v2 := miniMaxV2Base(conn.BaseURL)
	if v2 == "" {
		return SubmitResult{}, &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}

	var imageCount, videoCount, audioCount int
	for _, input := range request.Inputs {
		switch input.Kind {
		case NodeKindImage:
			imageCount++
		case NodeKindVideo:
			videoCount++
		case NodeKindAudio:
			audioCount++
		}
	}
	mediaTotal := imageCount + videoCount + audioCount
	aspectRatio := strings.TrimSpace(request.Params["aspect_ratio"])

	if (request.InputMode == "text-to-video" || (request.InputMode == "omni-reference" && mediaTotal == 0)) &&
		(aspectRatio == "" || aspectRatio == "adaptive") {
		return SubmitResult{}, &TaskError{
			Code:      "invalid_request",
			Message:   "文生视频或纯文本参考模式下需选择具体宽高比，不能使用 adaptive",
			Retryable: false,
		}
	}
	if conn.ModelID == "MiniMax-H3-Lite" && request.InputMode == "omni-reference" &&
		(aspectRatio == "" || aspectRatio == "adaptive") {
		return SubmitResult{}, &TaskError{
			Code:      "invalid_request",
			Message:   "MiniMax-H3-Lite 全能参考模式不支持 adaptive 宽高比，请选择具体宽高比",
			Retryable: false,
		}
	}
	if request.InputMode == "omni-reference" {
		if imageCount > omniReferenceMaxImages {
			return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "全能参考模式最多支持 9 张参考图片", Retryable: false}
		}
		if videoCount > omniReferenceMaxVideos {
			return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "全能参考模式最多支持 3 个参考视频", Retryable: false}
		}
		if audioCount > omniReferenceMaxAudios {
			return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "全能参考模式最多支持 3 个参考音频", Retryable: false}
		}
		if mediaTotal > omniReferenceMaxTotalMedia {
			return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "全能参考模式参考媒体总数不能超过 12 个", Retryable: false}
		}
	}

	duration, err := parseMiniMaxVideoDuration(request.Params["duration"])
	if err != nil {
		return SubmitResult{}, err
	}
	mergedPrompt, err := compileMiniMaxPrompt(request, false)
	if err != nil {
		return SubmitResult{}, err
	}
	if mergedPrompt == "" && mediaTotal == 0 {
		return SubmitResult{}, &TaskError{Code: "invalid_request", Message: "缺少视频生成提示词", Retryable: false}
	}

	content := make([]miniMaxV2ContentItem, 0, 1+mediaTotal)
	if mergedPrompt != "" {
		content = append(content, miniMaxV2ContentItem{
			Type: "text",
			Text: mergedPrompt,
		})
	}
	for _, input := range request.Inputs {
		switch input.Kind {
		case NodeKindText:
			continue
		case NodeKindImage:
			fileURI, err := uploadMiniMaxFile(ctx, conn, input, "video_generation_input", maxMiniMaxV2VideoImageBytes)
			if err != nil {
				return SubmitResult{}, err
			}
			role := "reference_image"
			if input.Role == "first_frame" || input.Role == "last_frame" {
				role = input.Role
			}
			content = append(content, miniMaxV2ContentItem{
				Type:     "image_url",
				ImageURL: &miniMaxV2URLRef{URL: fileURI},
				Role:     role,
			})
		case NodeKindVideo:
			fileURI, err := uploadMiniMaxFile(ctx, conn, input, "video_generation_input", maxMiniMaxVideoBytes)
			if err != nil {
				return SubmitResult{}, err
			}
			content = append(content, miniMaxV2ContentItem{
				Type:     "video_url",
				VideoURL: &miniMaxV2URLRef{URL: fileURI},
				Role:     "reference_video",
			})
		case NodeKindAudio:
			fileURI, err := uploadMiniMaxFile(ctx, conn, input, "video_generation_input", maxMiniMaxAudioBytes)
			if err != nil {
				return SubmitResult{}, err
			}
			content = append(content, miniMaxV2ContentItem{
				Type:     "audio_url",
				AudioURL: &miniMaxV2URLRef{URL: fileURI},
				Role:     "reference_audio",
			})
		}
	}

	ratio := aspectRatio
	if request.InputMode == "first-frame" || request.InputMode == "first-last-frame" {
		ratio = "adaptive"
	}

	var extra map[string]string
	if conn.ModelID == "MiniMax-H3-Max" {
		expansionMode := "disabled"
		if request.Params["prompt_optimizer"] == "true" {
			expansionMode = "balanced"
		}
		extra = map[string]string{"prompt_expansion_mode": expansionMode}
	}

	payload := miniMaxV2VideoRequest{
		Model:      conn.ModelID,
		Content:    content,
		Resolution: strings.TrimSpace(request.Params["resolution"]),
		Duration:   duration,
		Ratio:      ratio,
		Extra:      extra,
	}
	var parsed struct {
		TaskID json.RawMessage `json:"task_id"`
		ID     json.RawMessage `json:"id"`
	}
	if err := doMiniMaxJSONRequest(ctx, conn, miniMaxStageSubmit, http.MethodPost, v2+"/video_generation", payload, miniMaxScopeDefault, &parsed); err != nil {
		return SubmitResult{}, err
	}
	taskID := decodeMiniMaxJSONIdentifier(parsed.TaskID)
	if taskID == "" {
		taskID = decodeMiniMaxJSONIdentifier(parsed.ID)
	}
	if taskID == "" {
		return SubmitResult{}, &TaskError{Code: "remote_id", Message: "远端受理结果缺少任务标识", Retryable: true}
	}
	return SubmitResult{
		Mode:         SubmitModeAsyncMedia,
		RemoteTaskID: taskID,
		Status:       RemoteStatusQueued,
	}, nil
}

type miniMaxV2TaskBody struct {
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

func (miniMaxH3VideoDriver) GetTask(ctx context.Context, conn Connection, remoteTaskID string) (RemoteTask, error) {
	v2 := miniMaxV2Base(conn.BaseURL)
	if v2 == "" {
		return RemoteTask{}, &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}
	taskID := strings.TrimSpace(remoteTaskID)
	if taskID == "" {
		return RemoteTask{}, &TaskError{Code: "invalid_request", Message: "缺少远端任务标识", Retryable: false}
	}
	target := v2 + "/query/video_generation/" + url.PathEscape(taskID)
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
		miniMaxV2TaskBody
		Task *miniMaxV2TaskBody `json:"task"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return RemoteTask{}, &TaskError{Code: "invalid_response", Message: "解析远端任务状态失败", Retryable: true}
	}

	taskBody := parsed.miniMaxV2TaskBody
	if parsed.Task != nil {
		if decodeMiniMaxJSONIdentifier(parsed.Task.TaskID) != "" {
			taskBody.TaskID = parsed.Task.TaskID
		}
		if decodeMiniMaxJSONIdentifier(parsed.Task.ID) != "" {
			taskBody.ID = parsed.Task.ID
		}
		if strings.TrimSpace(parsed.Task.Status) != "" {
			taskBody.Status = parsed.Task.Status
		}
		if parsed.Task.Progress != nil {
			taskBody.Progress = parsed.Task.Progress
		}
		if parsed.Task.Content != nil {
			taskBody.Content = parsed.Task.Content
		}
		if len(bytes.TrimSpace(parsed.Task.Error)) > 0 && !bytes.Equal(bytes.TrimSpace(parsed.Task.Error), []byte("null")) {
			taskBody.Error = parsed.Task.Error
		}
	}

	resolvedID := decodeMiniMaxJSONIdentifier(taskBody.TaskID)
	if resolvedID == "" {
		resolvedID = decodeMiniMaxJSONIdentifier(taskBody.ID)
	}
	if resolvedID == "" {
		resolvedID = taskID
	}

	progress := 0.0
	if taskBody.Progress != nil && *taskBody.Progress > 0 {
		progress = *taskBody.Progress
		if progress > 1 {
			progress /= 100
		}
	}

	normalizedStatus := strings.ToLower(strings.TrimSpace(taskBody.Status))
	if normalizedStatus == "" {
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
		return RemoteTask{RemoteTaskID: resolvedID, Status: RemoteStatusUnknown, Progress: progress}, nil
	}

	switch normalizedStatus {
	case "queued":
		return RemoteTask{RemoteTaskID: resolvedID, Status: RemoteStatusQueued, Progress: progress}, nil
	case "running":
		return RemoteTask{RemoteTaskID: resolvedID, Status: RemoteStatusRunning, Progress: progress}, nil
	case "succeeded":
		videoURL := ""
		if taskBody.Content != nil {
			videoURL = strings.TrimSpace(taskBody.Content.URL)
		}
		return RemoteTask{
			RemoteTaskID: resolvedID,
			Status:       RemoteStatusCompleted,
			Progress:     progress,
			Output:       &RemoteOutput{Values: map[string]string{"url": videoURL}},
		}, nil
	case "failed":
		errBody := body
		if len(bytes.TrimSpace(taskBody.Error)) > 0 && !bytes.Equal(bytes.TrimSpace(taskBody.Error), []byte("null")) {
			errBody, _ = json.Marshal(struct {
				Error json.RawMessage `json:"error"`
			}{Error: taskBody.Error})
		}
		return RemoteTask{
			RemoteTaskID: resolvedID,
			Status:       RemoteStatusFailed,
			Progress:     progress,
			Error:        extractMiniMaxFailedTaskError(statusCode, errBody, conn.APIKey),
		}, nil
	case "cancelled", "canceled":
		return RemoteTask{
			RemoteTaskID: resolvedID,
			Status:       RemoteStatusCancelled,
			Progress:     progress,
			Error:        &TaskError{Code: "remote_cancelled", Message: "远端任务已取消", Retryable: false},
		}, nil
	default:
		return RemoteTask{RemoteTaskID: resolvedID, Status: RemoteStatusUnknown, Progress: progress}, nil
	}
}

func (driver miniMaxH3VideoDriver) Download(ctx context.Context, conn Connection, remoteTaskID string, output *RemoteOutput) (*MediaOutput, error) {
	videoURL := ""
	if output != nil && output.Values != nil {
		videoURL = strings.TrimSpace(output.Values["url"])
	}
	if videoURL == "" {
		remote, err := driver.GetTask(ctx, conn, remoteTaskID)
		if err != nil {
			return nil, normalizeDownloadQueryError(err)
		}
		switch remote.Status {
		case RemoteStatusCompleted:
			if remote.Output != nil && remote.Output.Values != nil {
				videoURL = strings.TrimSpace(remote.Output.Values["url"])
			}
			if videoURL == "" {
				return nil, &TaskError{Code: "empty_output", Message: "远端任务已完成但缺少视频下载地址", Retryable: false}
			}
		case RemoteStatusNotFound, RemoteStatusFailed, RemoteStatusCancelled:
			return nil, nonRetryableRemoteStatusError(remote)
		default:
			return nil, &TaskError{Code: "remote_task_pending", Message: "远端任务尚未完成，请稍后重试", Retryable: true}
		}
	}
	return downloadMediaURL(ctx, conn, videoURL, "video.mp4", true)
}

func (driver miniMaxH3VideoDriver) Cancel(ctx context.Context, conn Connection, remoteTaskID string) (CancelResult, error) {
	v2 := miniMaxV2Base(conn.BaseURL)
	if v2 == "" {
		return CancelResult{}, &TaskError{Code: "invalid_config", Message: "未配置 MiniMax 服务地址", Retryable: false}
	}
	taskID := strings.TrimSpace(remoteTaskID)
	if taskID == "" {
		return CancelResult{}, &TaskError{Code: "invalid_request", Message: "缺少远端任务标识", Retryable: false}
	}

	// Pre-check current remote status so running/succeeded/failed tasks are
	// never mutated or deleted by a late DELETE request.
	remote, err := driver.GetTask(ctx, conn, taskID)
	if err != nil {
		return CancelResult{}, err
	}
	if remote.Status != RemoteStatusQueued {
		return CancelResult{
			Accepted: false,
			Status:   remote.Status,
			Progress: remote.Progress,
			Error:    remote.Error,
		}, nil
	}

	target := v2 + "/video_generation/" + url.PathEscape(taskID)
	statusCode, body, err := doMiniMaxRawRequest(ctx, conn, miniMaxStageGetTask, http.MethodDelete, target, nil, maxResponseBytes)
	if err != nil {
		return CancelResult{}, err
	}
	if isMiniMaxTaskNotFound(statusCode, body, nil) {
		return CancelResult{
			Accepted: false,
			Status:   RemoteStatusNotFound,
			Error:    newMiniMaxTaskNotFoundError(),
		}, nil
	}
	if statusCode >= 500 || statusCode == http.StatusTooManyRequests {
		return CancelResult{}, classifyMiniMaxResponseError(miniMaxStageGetTask, statusCode, body, conn.APIKey, miniMaxScopeDefault)
	}
	if statusCode == http.StatusBadRequest || statusCode == http.StatusConflict {
		latest, qErr := driver.GetTask(ctx, conn, taskID)
		if qErr == nil && latest.Status != RemoteStatusQueued {
			return CancelResult{
				Accepted: false,
				Status:   latest.Status,
				Progress: latest.Progress,
				Error:    latest.Error,
			}, nil
		}
		return CancelResult{Accepted: false}, nil
	}
	if statusCode < 200 || statusCode >= 300 {
		return CancelResult{}, classifyMiniMaxResponseError(miniMaxStageGetTask, statusCode, body, conn.APIKey, miniMaxScopeDefault)
	}

	var parsed struct {
		miniMaxV2TaskBody
		Task *miniMaxV2TaskBody `json:"task"`
	}
	if len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, &parsed); err != nil {
			return CancelResult{}, &TaskError{Code: "invalid_response", Message: "解析远端取消响应失败", Retryable: true}
		}
	}
	statusVal := strings.ToLower(strings.TrimSpace(parsed.Status))
	actionVal := strings.ToLower(strings.TrimSpace(parsed.Action))
	if parsed.Task != nil {
		if statusVal == "" {
			statusVal = strings.ToLower(strings.TrimSpace(parsed.Task.Status))
		}
		if actionVal == "" {
			actionVal = strings.ToLower(strings.TrimSpace(parsed.Task.Action))
		}
	}
	if statusVal == "cancelled" || statusVal == "canceled" || actionVal == "cancelled" || actionVal == "canceled" {
		return CancelResult{Accepted: true, Status: RemoteStatusCancelled}, nil
	}
	if statusVal == "deleted" || actionVal == "deleted" {
		return CancelResult{
			Accepted: false,
			Status:   RemoteStatusNotFound,
			Error: &TaskError{
				Code:      "remote_deleted",
				Message:   "远端任务在取消瞬间已结束并被清理",
				Retryable: false,
			},
		}, nil
	}
	if err := checkMiniMaxErrorPayload(miniMaxStageGetTask, statusCode, body, conn.APIKey, miniMaxScopeDefault); err != nil {
		if isMiniMaxTaskNotFound(statusCode, nil, err) {
			return CancelResult{
				Accepted: false,
				Status:   RemoteStatusNotFound,
				Error:    newMiniMaxTaskNotFoundError(),
			}, nil
		}
		return CancelResult{}, err
	}
	switch statusVal {
	case "running":
		return CancelResult{Accepted: false, Status: RemoteStatusRunning}, nil
	case "succeeded":
		latest, qErr := driver.GetTask(ctx, conn, taskID)
		if qErr == nil && latest.Status != RemoteStatusQueued {
			return CancelResult{
				Accepted: false,
				Status:   latest.Status,
				Progress: latest.Progress,
				Error:    latest.Error,
			}, nil
		}
		return CancelResult{Accepted: false, Status: RemoteStatusCompleted}, nil
	case "failed":
		return CancelResult{
			Accepted: false,
			Status:   RemoteStatusFailed,
			Error:    extractMiniMaxFailedTaskError(statusCode, body, conn.APIKey),
		}, nil
	default:
		return CancelResult{Accepted: true, Status: RemoteStatusQueued}, nil
	}
}

func (miniMaxH3VideoDriver) StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error {
	return &TaskError{Code: "unsupported", Message: "媒体驱动不支持文本流式输出", Retryable: false}
}
