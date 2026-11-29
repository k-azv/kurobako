package generation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/platform"
)

type miniMaxErrorScope string

const (
	miniMaxScopeDefault miniMaxErrorScope = ""
	miniMaxScopeMusic   miniMaxErrorScope = "music"
)

type miniMaxStage int

const (
	miniMaxStagePreSubmit miniMaxStage = iota
	miniMaxStageSubmit
	miniMaxStageGetTask
	miniMaxStageDownload
)

type oaiErrorDetail struct {
	Message string `json:"message"`
	Type    string `json:"type"`
	Code    any    `json:"code"`
	Param   string `json:"param"`
}

type miniMaxErrorEnvelope struct {
	BaseResp   *miniMaxBaseResp `json:"base_resp"`
	StatusCode int              `json:"status_code"`
	StatusMsg  string           `json:"status_msg"`
	Error      json.RawMessage  `json:"error"`
}

func classifyMiniMaxTransportError(stage miniMaxStage, err error, apiKey string) error {
	if errors.Is(err, platform.ErrLoopbackOnly) {
		return errors.Join(&TaskError{
			Code:      "loopback_blocked",
			Message:   "非回环网络请求已被拦截",
			Retryable: false,
		}, err)
	}
	if errors.Is(err, context.Canceled) {
		return &TaskError{
			Code:      "canceled",
			Message:   "请求已取消",
			Retryable: false,
		}
	}
	retryable := stage != miniMaxStagePreSubmit
	message := "连接生成服务失败"
	if errors.Is(err, context.DeadlineExceeded) {
		message = "远端请求超时"
	} else if sanitized := strings.TrimSpace(miniMaxRedactKey(err.Error(), apiKey)); sanitized != "" {
		message = "远端请求失败"
	}
	return &TaskError{
		Code:      "transport_error",
		Message:   message,
		Retryable: retryable,
	}
}

func parseMiniMaxErrorEnvelope(body []byte) (bizCode int, bizCodeStr, bizMsg string, hasErr bool) {
	if len(bytes.TrimSpace(body)) == 0 {
		return 0, "", "", false
	}
	var env miniMaxErrorEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		return 0, "", "", false
	}
	if env.BaseResp != nil && env.BaseResp.StatusCode != 0 {
		return env.BaseResp.StatusCode, strconv.Itoa(env.BaseResp.StatusCode), strings.TrimSpace(env.BaseResp.StatusMsg), true
	}
	if env.StatusCode != 0 {
		return env.StatusCode, strconv.Itoa(env.StatusCode), strings.TrimSpace(env.StatusMsg), true
	}
	rawErr := bytes.TrimSpace(env.Error)
	if len(rawErr) > 0 && !bytes.Equal(rawErr, []byte("null")) {
		if rawErr[0] == '{' {
			var detail oaiErrorDetail
			if err := json.Unmarshal(rawErr, &detail); err == nil {
				codeStr := ""
				if detail.Code != nil {
					codeStr = strings.TrimSpace(fmt.Sprint(detail.Code))
				}
				codeNum := 0
				if parsed, err := strconv.Atoi(codeStr); err == nil {
					codeNum = parsed
				}
				msg := strings.TrimSpace(detail.Message)
				if msg != "" || codeStr != "" || codeNum != 0 {
					return codeNum, codeStr, msg, true
				}
			}
		} else if rawErr[0] == '"' {
			var msg string
			if err := json.Unmarshal(rawErr, &msg); err == nil && strings.TrimSpace(msg) != "" {
				return 0, "", strings.TrimSpace(msg), true
			}
		}
	}
	return 0, "", "", false
}

func checkMiniMaxErrorPayload(stage miniMaxStage, httpStatus int, body []byte, apiKey string, scope miniMaxErrorScope) error {
	bizCode, bizCodeStr, bizMsg, hasErr := parseMiniMaxErrorEnvelope(body)
	if httpStatus >= 200 && httpStatus < 300 && !hasErr {
		return nil
	}
	return mapMiniMaxError(stage, httpStatus, bizCode, bizCodeStr, bizMsg, body, apiKey, scope)
}

func classifyMiniMaxResponseError(stage miniMaxStage, httpStatus int, body []byte, apiKey string, scope miniMaxErrorScope) error {
	bizCode, bizCodeStr, bizMsg, _ := parseMiniMaxErrorEnvelope(body)
	return mapMiniMaxError(stage, httpStatus, bizCode, bizCodeStr, bizMsg, body, apiKey, scope)
}

func newMiniMaxPermissionError(scope miniMaxErrorScope) *TaskError {
	msg := "模型不可用或当前账号/套餐无权限"
	if scope == miniMaxScopeMusic {
		msg = "当前账号无该音乐模型使用权限（或受 2026-08-20 后政策限制），不影响语音合成（TTS）使用"
	}
	return &TaskError{Code: "permission_denied", Message: msg, Retryable: false}
}

func newMiniMaxRateLimitError(stage miniMaxStage) *TaskError {
	retryable := stage == miniMaxStageGetTask || stage == miniMaxStageDownload
	return &TaskError{
		Code:      "rate_limited",
		Message:   "请求过于频繁或超出并发/速率限制，请稍后重试",
		Retryable: retryable,
	}
}

func mapMiniMaxError(stage miniMaxStage, httpStatus, bizCode int, bizCodeStr, bizMsg string, body []byte, apiKey string, scope miniMaxErrorScope) error {
	safeDetail := strings.TrimSpace(miniMaxRedactKey(bizMsg, apiKey))
	if safeDetail == "" && len(body) > 0 && (httpStatus < 200 || httpStatus >= 300) {
		safeDetail = strings.TrimSpace(miniMaxRedactKey(errorSnippet(body), apiKey))
	}

	if bizCode == 0 && bizCodeStr != "" {
		if parsed, err := strconv.Atoi(bizCodeStr); err == nil {
			bizCode = parsed
		}
	}

	switch bizCode {
	case 1004, 2049:
		return &TaskError{Code: "auth_failed", Message: "鉴权失败或 API Key 无效", Retryable: false}
	case 2057:
		return &TaskError{Code: "credential_plan_mismatch", Message: "凭据类型与订阅套餐不匹配", Retryable: false}
	case 1008, 2053, 2067:
		return &TaskError{Code: "insufficient_balance", Message: "账号余额或额度不足", Retryable: false}
	case 20132:
		return &TaskError{Code: "invalid_voice_param", Message: "音频样本或音色参数无效", Retryable: false}
	case 2042, 2043, 2054:
		return &TaskError{Code: "voice_unavailable", Message: "所选音色不存在或当前账号/模型无权使用", Retryable: false}
	case 1026, 1027, 1040, 1046:
		return &TaskError{Code: "content_safety_rejected", Message: "输入或输出内容未通过安全审核", Retryable: false}
	case 2022, 2061, 2068, 2069:
		return newMiniMaxPermissionError(scope)
	case 1002, 1039, 1041, 1045, 2045, 2046, 2047, 2056, 2062:
		return newMiniMaxRateLimitError(stage)
	case 1000, 1001, 1024, 1033, 2064, 2066:
		retryable := stage != miniMaxStagePreSubmit
		msg := "生成服务暂时不可用，请稍后重试"
		if safeDetail != "" {
			msg = fmt.Sprintf("生成服务暂时不可用(%d): %s", bizCode, safeDetail)
		}
		return &TaskError{Code: "transient_error", Message: msg, Retryable: retryable}
	case 2013, 2014, 1042:
		msg := "请求参数无效"
		if safeDetail != "" {
			msg = fmt.Sprintf("请求参数无效(%d): %s", bizCode, safeDetail)
		}
		return &TaskError{Code: "invalid_request", Message: msg, Retryable: false}
	}

	switch {
	case httpStatus == http.StatusUnauthorized:
		return &TaskError{Code: "auth_failed", Message: "鉴权失败或 API Key 无效", Retryable: false}
	case httpStatus == http.StatusPaymentRequired:
		return &TaskError{Code: "insufficient_balance", Message: "账号余额或额度不足", Retryable: false}
	case httpStatus == http.StatusUnprocessableEntity:
		return &TaskError{Code: "content_safety_rejected", Message: "输入或输出内容未通过安全审核", Retryable: false}
	case httpStatus == http.StatusForbidden:
		return newMiniMaxPermissionError(scope)
	case httpStatus == http.StatusTooManyRequests:
		return newMiniMaxRateLimitError(stage)
	case httpStatus >= 500:
		retryable := stage != miniMaxStagePreSubmit
		return &TaskError{
			Code:      "remote_server_error",
			Message:   fmt.Sprintf("远端服务错误(HTTP %d)", httpStatus),
			Retryable: retryable,
		}
	case httpStatus >= 400 && httpStatus < 500:
		msg := fmt.Sprintf("远端拒绝请求(HTTP %d)", httpStatus)
		if safeDetail != "" {
			msg = fmt.Sprintf("远端拒绝请求(HTTP %d): %s", httpStatus, safeDetail)
		}
		return &TaskError{Code: "invalid_request", Message: msg, Retryable: false}
	default:
		msg := "MiniMax 业务错误"
		if bizCode != 0 && safeDetail != "" {
			msg = fmt.Sprintf("MiniMax 业务错误(%d): %s", bizCode, safeDetail)
		} else if bizCode != 0 {
			msg = fmt.Sprintf("MiniMax 业务错误(%d)", bizCode)
		} else if safeDetail != "" {
			msg = "MiniMax 业务错误: " + safeDetail
		}
		return &TaskError{Code: "remote_business_error", Message: msg, Retryable: false}
	}
}

func containsMiniMaxNotFoundHint(text string) bool {
	lower := strings.ToLower(text)
	return strings.Contains(lower, "invalid task_id") ||
		strings.Contains(lower, "invalid_task_id") ||
		strings.Contains(lower, "task_id not found") ||
		strings.Contains(lower, "task_id does not exist") ||
		strings.Contains(lower, "task not found") ||
		strings.Contains(lower, "task does not exist")
}

func isMiniMaxTaskNotFound(httpStatus int, body []byte, err error) bool {
	if httpStatus == http.StatusNotFound {
		return true
	}
	if err != nil && containsMiniMaxNotFoundHint(err.Error()) {
		return true
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return false
	}
	_, codeStr, msg, hasErr := parseMiniMaxErrorEnvelope(body)
	if hasErr {
		return containsMiniMaxNotFoundHint(codeStr + " " + msg)
	}
	if httpStatus < 200 || httpStatus >= 300 {
		return containsMiniMaxNotFoundHint(errorSnippet(body))
	}
	return false
}

func newMiniMaxTaskNotFoundError() *TaskError {
	return &TaskError{
		Code:      "task_expired_or_not_found",
		Message:   "远端任务不存在或已超过 7 天保留期",
		Retryable: false,
	}
}

func extractMiniMaxFailedTaskError(httpStatus int, body []byte, apiKey string) *TaskError {
	bizCode, bizCodeStr, bizMsg, hasErr := parseMiniMaxErrorEnvelope(body)
	if hasErr {
		if mapped := mapMiniMaxError(miniMaxStageGetTask, httpStatus, bizCode, bizCodeStr, bizMsg, body, apiKey, miniMaxScopeDefault); mapped != nil {
			var taskErr *TaskError
			if errors.As(mapped, &taskErr) && taskErr != nil {
				copyErr := *taskErr
				copyErr.Retryable = false
				return &copyErr
			}
		}
	}
	return &TaskError{
		Code:      "remote_task_failed",
		Message:   "远端视频生成失败",
		Retryable: false,
	}
}

func nonRetryableRemoteStatusError(remote RemoteTask) error {
	if remote.Error != nil {
		copyErr := *remote.Error
		copyErr.Retryable = false
		return &copyErr
	}
	if remote.Status == RemoteStatusCancelled {
		return &TaskError{Code: "remote_cancelled", Message: "远端任务已取消", Retryable: false}
	}
	return &TaskError{
		Code:      "remote_task_" + string(remote.Status),
		Message:   "远端任务未能完成生成",
		Retryable: false,
	}
}

func normalizeDownloadQueryError(err error) error {
	if errors.Is(err, platform.ErrLoopbackOnly) || errors.Is(err, context.Canceled) {
		return err
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil {
		if taskErr.Retryable {
			return err
		}
		copyErr := *taskErr
		copyErr.Retryable = true
		return &copyErr
	}
	return &TaskError{
		Code:      "transport_error",
		Message:   "重查远端任务状态失败，请稍后重试",
		Retryable: true,
	}
}
