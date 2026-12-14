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
			Retryable: false,
		}, err)
	}
	if errors.Is(err, context.Canceled) {
		return &TaskError{
			Code:      "canceled",
			Retryable: false,
		}
	}
	retryable := stage != miniMaxStagePreSubmit
	code := "transport_error"
	if errors.Is(err, context.DeadlineExceeded) {
		code = "request_timeout"
	}
	return &TaskError{
		Code:      code,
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
	code := "permission_denied"
	if scope == miniMaxScopeMusic {
		code = "music_permission_denied"
	}
	return &TaskError{Code: code, Retryable: false}
}

func newMiniMaxRateLimitError(stage miniMaxStage) *TaskError {
	retryable := stage == miniMaxStageGetTask || stage == miniMaxStageDownload
	return &TaskError{
		Code:      "rate_limited",
		Retryable: retryable,
	}
}

func miniMaxBusinessCode(bizCode int, bizCodeStr string) string {
	if trimmed := strings.TrimSpace(bizCodeStr); trimmed != "" {
		return trimmed
	}
	if bizCode != 0 {
		return strconv.Itoa(bizCode)
	}
	return ""
}

func miniMaxDetailTaskError(base, code, detail string, retryable bool) *TaskError {
	suffix := ""
	switch {
	case code != "" && detail != "":
		suffix = "_code_detail"
	case code != "":
		suffix = "_code"
	case detail != "":
		suffix = "_detail"
	}
	var params map[string]string
	if code != "" || detail != "" {
		params = make(map[string]string, 2)
		if code != "" {
			params["code"] = code
		}
		if detail != "" {
			params["detail"] = detail
		}
	}
	return &TaskError{Code: base + suffix, Params: params, Retryable: retryable}
}

func miniMaxKnownBizCode(bizCode int) (string, bool) {
	switch bizCode {
	case 1004, 2049:
		return "auth_failed", true
	case 2057:
		return "credential_plan_mismatch", true
	case 1008, 2053, 2067:
		return "insufficient_balance", true
	case 20132:
		return "invalid_voice_param", true
	case 2042, 2043, 2054:
		return "voice_unavailable", true
	case 1026, 1027, 1040, 1046:
		return "content_safety_rejected", true
	case 2022, 2061, 2068, 2069:
		return "permission_denied", true
	case 1002, 1039, 1041, 1045, 2045, 2046, 2047, 2056, 2062:
		return "rate_limited", true
	}
	return "", false
}

func mapMiniMaxError(stage miniMaxStage, httpStatus, bizCode int, bizCodeStr, bizMsg string, body []byte, apiKey string, scope miniMaxErrorScope) error {
	safeDetail := strings.TrimSpace(miniMaxRedactKey(bizMsg, apiKey))
	if safeDetail == "" && len(body) > 0 && (httpStatus < 200 || httpStatus >= 300) {
		snippet := strings.TrimSpace(miniMaxRedactKey(errorSnippet(body), apiKey))
		if !strings.HasPrefix(snippet, "<") {
			safeDetail = snippet
		}
	}

	if bizCode == 0 && bizCodeStr != "" {
		if parsed, err := strconv.Atoi(bizCodeStr); err == nil {
			bizCode = parsed
		}
	}
	codeStr := miniMaxBusinessCode(bizCode, bizCodeStr)

	if code, ok := miniMaxKnownBizCode(bizCode); ok {
		switch code {
		case "permission_denied":
			return newMiniMaxPermissionError(scope)
		case "rate_limited":
			return newMiniMaxRateLimitError(stage)
		default:
			return &TaskError{Code: code, Retryable: false}
		}
	}

	switch bizCode {
	case 1000, 1001, 1024, 1033, 2064, 2066:
		retryable := stage != miniMaxStagePreSubmit
		return miniMaxDetailTaskError("transient_error", codeStr, safeDetail, retryable)
	case 2013, 2014, 1042:
		return miniMaxDetailTaskError("invalid_request", codeStr, safeDetail, false)
	}

	switch {
	case httpStatus == http.StatusUnauthorized:
		return &TaskError{Code: "auth_failed", Retryable: false}
	case httpStatus == http.StatusPaymentRequired:
		return &TaskError{Code: "insufficient_balance", Retryable: false}
	case httpStatus == http.StatusUnprocessableEntity:
		return &TaskError{Code: "content_safety_rejected", Retryable: false}
	case httpStatus == http.StatusForbidden:
		return newMiniMaxPermissionError(scope)
	case httpStatus == http.StatusTooManyRequests:
		return newMiniMaxRateLimitError(stage)
	case httpStatus == http.StatusRequestTimeout:
		return &TaskError{
			Code:      "request_timeout",
			Retryable: stage != miniMaxStagePreSubmit,
		}
	case httpStatus >= 500:
		retryable := stage != miniMaxStagePreSubmit
		return &TaskError{
			Code:      "remote_server_error",
			Params:    map[string]string{"status": strconv.Itoa(httpStatus)},
			Retryable: retryable,
		}
	case httpStatus >= 400 && httpStatus < 500:
		params := map[string]string{"status": strconv.Itoa(httpStatus)}
		if httpStatus == http.StatusBadRequest && safeDetail != "" {
			params["detail"] = safeDetail
			return &TaskError{Code: "remote_rejected_request_detail", Params: params, Retryable: false}
		}
		return &TaskError{Code: "remote_rejected_request", Params: params, Retryable: false}
	default:
		return miniMaxDetailTaskError("remote_business_error", codeStr, safeDetail, false)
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
		return &TaskError{Code: "remote_cancelled", Retryable: false}
	}
	return &TaskError{
		Code:      "remote_task_incomplete",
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
		Code:      "remote_status_recheck_failed",
		Retryable: true,
	}
}
