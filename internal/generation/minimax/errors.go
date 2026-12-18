package minimax

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type errorScope string

const (
	scopeDefault errorScope = ""
	scopeMusic   errorScope = "music"
)

type errorStage uint8

const (
	stageUpload errorStage = iota
	stageSubmit
	stagePoll
	stageDownload
	stageCancel
	stageProbe
	stageOptions
)

type requestOptions struct {
	scope        errorScope
	uploadedRefs []string
}

type oaiErrorDetail struct {
	Message string `json:"message"`
	Type    string `json:"type"`
	Code    any    `json:"code"`
	Param   string `json:"param"`
}

type miniMaxBaseResp struct {
	StatusCode int    `json:"status_code"`
	StatusMsg  string `json:"status_msg"`
}

type miniMaxErrorEnvelope struct {
	BaseResp   *miniMaxBaseResp `json:"base_resp"`
	StatusCode int              `json:"status_code"`
	StatusMsg  string           `json:"status_msg"`
	Error      json.RawMessage  `json:"error"`
}

func localTaskError(code string, params map[string]string) *generation.TaskError {
	return &generation.TaskError{Code: code, Params: params, Retryable: false, Disposition: generation.FailureNotSent}
}

func classifyTransportError(stage errorStage, err error) error {
	if errors.Is(err, platform.ErrLoopbackOnly) {
		return errors.Join(&generation.TaskError{
			Code:      "loopback_blocked",
			Retryable: false,
		}, err)
	}
	if errors.Is(err, context.Canceled) {
		return &generation.TaskError{
			Code:      "canceled",
			Retryable: false,
		}
	}
	retryable := stage != stageUpload
	code := "transport_error"
	if errors.Is(err, context.DeadlineExceeded) {
		code = "request_timeout"
	}
	return &generation.TaskError{
		Code:      code,
		Retryable: retryable,
	}
}

func parseErrorEnvelope(body []byte) (bizCode int, bizCodeStr, bizMsg string, hasErr bool) {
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

func checkErrorPayload(stage errorStage, httpStatus int, header http.Header, body []byte, apiKey string, opts requestOptions) error {
	bizCode, bizCodeStr, bizMsg, hasErr := parseErrorEnvelope(body)
	if httpStatus >= 200 && httpStatus < 300 && !hasErr {
		return nil
	}
	return mapError(stage, httpStatus, header, bizCode, bizCodeStr, bizMsg, body, apiKey, opts)
}

func classifyResponseError(stage errorStage, httpStatus int, header http.Header, body []byte, apiKey string, opts requestOptions) error {
	bizCode, bizCodeStr, bizMsg, _ := parseErrorEnvelope(body)
	return mapError(stage, httpStatus, header, bizCode, bizCodeStr, bizMsg, body, apiKey, opts)
}

func redactKey(message, apiKey string) string {
	if apiKey == "" || message == "" {
		return message
	}
	return strings.ReplaceAll(message, apiKey, "[REDACTED]")
}

func errorSnippet(body []byte, apiKey string) string {
	text := strings.TrimSpace(redactKey(string(body), apiKey))
	if len(text) > 300 {
		text = text[:300]
	}
	return text
}

func newPermissionError(scope errorScope) *generation.TaskError {
	code := "permission_denied"
	if scope == scopeMusic {
		code = "music_permission_denied"
	}
	return &generation.TaskError{Code: code, Retryable: false}
}

func newRateLimitError(stage errorStage) *generation.TaskError {
	retryable := stage == stagePoll || stage == stageDownload || stage == stageCancel || stage == stageOptions
	return &generation.TaskError{Code: "rate_limited", Retryable: retryable}
}

func businessCodeString(bizCode int, bizCodeStr string) string {
	if trimmed := strings.TrimSpace(bizCodeStr); trimmed != "" {
		return trimmed
	}
	if bizCode != 0 {
		return strconv.Itoa(bizCode)
	}
	return ""
}

func detailTaskError(base, code, detail string, retryable bool) *generation.TaskError {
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
	return &generation.TaskError{Code: base + suffix, Params: params, Retryable: retryable}
}

func knownBusinessCode(bizCode int) (string, bool) {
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

func mapError(stage errorStage, httpStatus int, header http.Header, bizCode int, bizCodeStr, bizMsg string, body []byte, apiKey string, opts requestOptions) error {
	safeDetail := strings.TrimSpace(redactKey(bizMsg, apiKey))
	if safeDetail == "" && len(body) > 0 && (httpStatus < 200 || httpStatus >= 300) {
		snippet := strings.TrimSpace(errorSnippet(body, apiKey))
		if !strings.HasPrefix(snippet, "<") {
			safeDetail = snippet
		}
	}
	if err := mapErrorWithoutRetryAfter(stage, httpStatus, bizCode, bizCodeStr, safeDetail, opts, apiKey); err != nil {
		var taskErr *generation.TaskError
		if errors.As(err, &taskErr) && taskErr != nil {
			if retryAfter := parseRetryAfter(header); retryAfter > 0 && taskErr.RetryAfter == 0 {
				taskErr.RetryAfter = retryAfter
			}
		}
		return err
	}
	return nil
}

func mapErrorWithoutRetryAfter(stage errorStage, httpStatus, bizCode int, bizCodeStr, safeDetail string, opts requestOptions, apiKey string) error {
	if stage == stageSubmit && (httpStatus >= 500 || httpStatus == http.StatusRequestTimeout) {
		if httpStatus == http.StatusRequestTimeout {
			return &generation.TaskError{
				Code: "request_timeout", Retryable: true,
				Disposition: generation.FailureUnknown,
			}
		}
		return &generation.TaskError{
			Code: "remote_server_error", Params: map[string]string{"status": strconv.Itoa(httpStatus)},
			Retryable: true, Disposition: generation.FailureUnknown,
		}
	}
	if bizCode == 0 && bizCodeStr != "" {
		if parsed, err := strconv.Atoi(bizCodeStr); err == nil {
			bizCode = parsed
		}
	}
	codeStr := businessCodeString(bizCode, redactKey(bizCodeStr, apiKey))

	if stage == stageSubmit && len(opts.uploadedRefs) > 0 && isUploadedFileExpiredMessage(safeDetail) &&
		isExplicitSubmitRejection(httpStatus, bizCode, bizCodeStr) {
		var params map[string]string
		if ref := uploadedRefFromMessage(safeDetail, opts.uploadedRefs); ref != "" {
			params = map[string]string{"uploaded_ref": ref}
		}
		return &generation.TaskError{
			Code: "uploaded_file_expired", Params: params, Retryable: false,
			Disposition: generation.FailureFileExpired,
		}
	}
	if stage == stageDownload && (httpStatus == http.StatusForbidden || httpStatus == http.StatusNotFound || httpStatus == http.StatusGone) {
		return &generation.TaskError{
			Code: "direct_output_url_expired", Retryable: false,
			Disposition: generation.FailureDirectURLExpired,
		}
	}

	if code, ok := knownBusinessCode(bizCode); ok {
		switch code {
		case "permission_denied":
			failure := newPermissionError(opts.scope)
			failure.Disposition = generation.FailureRejected
			return failure
		case "rate_limited":
			failure := newRateLimitError(stage)
			failure.Disposition = generation.FailureRejected
			return failure
		default:
			return &generation.TaskError{Code: code, Retryable: false, Disposition: generation.FailureRejected}
		}
	}
	switch bizCode {
	case 1000, 1001, 1024, 1033, 2064, 2066:
		failure := detailTaskError("transient_error", codeStr, safeDetail, stage != stageUpload)
		failure.Disposition = generation.FailureRejected
		return failure
	case 2013, 2014, 1042:
		failure := detailTaskError("invalid_request", codeStr, safeDetail, false)
		failure.Disposition = generation.FailureRejected
		return failure
	}

	switch {
	case httpStatus == http.StatusUnauthorized:
		return &generation.TaskError{Code: "auth_failed", Retryable: false, Disposition: generation.FailureRejected}
	case httpStatus == http.StatusPaymentRequired:
		return &generation.TaskError{Code: "insufficient_balance", Retryable: false, Disposition: generation.FailureRejected}
	case httpStatus == http.StatusUnprocessableEntity:
		return &generation.TaskError{Code: "content_safety_rejected", Retryable: false, Disposition: generation.FailureRejected}
	case httpStatus == http.StatusForbidden:
		failure := newPermissionError(opts.scope)
		failure.Disposition = generation.FailureRejected
		return failure
	case httpStatus == http.StatusTooManyRequests:
		failure := newRateLimitError(stage)
		failure.Disposition = generation.FailureRejected
		return failure
	case httpStatus == http.StatusRequestTimeout:
		return &generation.TaskError{
			Code: "request_timeout", Retryable: stage != stageUpload,
			Disposition: generation.FailureUnknown,
		}
	case httpStatus >= 500:
		return &generation.TaskError{
			Code: "remote_server_error", Params: map[string]string{"status": strconv.Itoa(httpStatus)},
			Retryable: stage != stageUpload, Disposition: generation.FailureUnknown,
		}
	case httpStatus >= 400 && httpStatus < 500:
		params := map[string]string{"status": strconv.Itoa(httpStatus)}
		if httpStatus == http.StatusBadRequest && safeDetail != "" {
			params["detail"] = safeDetail
			return &generation.TaskError{
				Code: "remote_rejected_request_detail", Params: params, Retryable: false,
				Disposition: generation.FailureRejected,
			}
		}
		return &generation.TaskError{
			Code: "remote_rejected_request", Params: params, Retryable: false,
			Disposition: generation.FailureRejected,
		}
	default:
		failure := detailTaskError("remote_business_error", codeStr, safeDetail, false)
		failure.Disposition = generation.FailureRejected
		return failure
	}
}

func isExplicitSubmitRejection(httpStatus, bizCode int, bizCodeStr string) bool {
	if httpStatus >= 400 && httpStatus < 500 && httpStatus != http.StatusRequestTimeout {
		return true
	}
	return httpStatus >= 200 && httpStatus < 300 &&
		(bizCode != 0 || strings.TrimSpace(bizCodeStr) != "")
}

func isUploadedFileExpiredMessage(message string) bool {
	lower := strings.ToLower(strings.TrimSpace(message))
	if lower == "" {
		return false
	}
	for _, phrase := range []string{
		"file expired", "file has expired", "file not found", "file does not exist",
		"file_id not found", "file_id expired", "file_id does not exist",
	} {
		if strings.Contains(lower, phrase) {
			return true
		}
	}
	if strings.Contains(lower, "mm_file") {
		for _, hint := range []string{"not found", "expired", "does not exist"} {
			if strings.Contains(lower, hint) {
				return true
			}
		}
	}
	return false
}

func isReferenceIdentifierByte(ch byte) bool {
	isAlnum := (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
	return isAlnum || ch == '_' || ch == '-'
}

func containsBoundedReference(message, ref string) bool {
	if ref == "" {
		return false
	}
	for offset := 0; offset <= len(message)-len(ref); {
		index := strings.Index(message[offset:], ref)
		if index < 0 {
			return false
		}
		start := offset + index
		end := start + len(ref)
		beforeOK := start == 0 || !isReferenceIdentifierByte(message[start-1])
		afterOK := end == len(message) || !isReferenceIdentifierByte(message[end])
		if beforeOK && afterOK {
			return true
		}
		offset = start + 1
	}
	return false
}

func fileRefTokens(message string) []string {
	const marker = "mm_file://"
	tokens := []string{}
	for offset := 0; ; {
		index := strings.Index(message[offset:], marker)
		if index < 0 {
			return tokens
		}
		start := offset + index
		if start > 0 && isReferenceIdentifierByte(message[start-1]) {
			offset = start + 1
			continue
		}
		end := start + len(marker)
		for end < len(message) && isReferenceIdentifierByte(message[end]) {
			end++
		}
		if end > start+len(marker) {
			tokens = append(tokens, message[start:end])
		}
		offset = end
	}
}

func uploadedRefFromMessage(message string, refs []string) string {
	known := make(map[string]struct{}, len(refs))
	for _, ref := range refs {
		if ref != "" {
			known[ref] = struct{}{}
		}
	}
	matched := ""
	for ref := range known {
		if !containsBoundedReference(message, ref) {
			continue
		}
		if matched != "" && matched != ref {
			return ""
		}
		matched = ref
	}
	for _, token := range fileRefTokens(message) {
		if _, ok := known[token]; !ok {
			return ""
		}
	}
	return matched
}

func parseRetryAfter(header http.Header) time.Duration {
	if header == nil {
		return 0
	}
	raw := strings.TrimSpace(header.Get("Retry-After"))
	if raw == "" {
		return 0
	}
	if seconds, err := strconv.Atoi(raw); err == nil {
		if seconds > 0 {
			return time.Duration(seconds) * time.Second
		}
		return 0
	}
	if parsed, err := http.ParseTime(raw); err == nil {
		if delta := time.Until(parsed); delta > 0 {
			return delta
		}
	}
	return 0
}

func containsTaskNotFoundHint(text string) bool {
	lower := strings.ToLower(text)
	return strings.Contains(lower, "invalid task_id") ||
		strings.Contains(lower, "invalid_task_id") ||
		strings.Contains(lower, "task_id not found") ||
		strings.Contains(lower, "task_id does not exist") ||
		strings.Contains(lower, "task not found") ||
		strings.Contains(lower, "task does not exist")
}

func isTaskNotFound(httpStatus int, body []byte, err error) bool {
	if httpStatus == http.StatusNotFound {
		return true
	}
	if err != nil && containsTaskNotFoundHint(err.Error()) {
		return true
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return false
	}
	_, codeStr, msg, hasErr := parseErrorEnvelope(body)
	if hasErr {
		return containsTaskNotFoundHint(codeStr + " " + msg)
	}
	if httpStatus < 200 || httpStatus >= 300 {
		return containsTaskNotFoundHint(errorSnippet(body, ""))
	}
	return false
}

func newTaskNotFoundError() *generation.TaskError {
	return &generation.TaskError{Code: "task_expired_or_not_found", Retryable: false}
}

func extractFailedTaskError(httpStatus int, header http.Header, body []byte, apiKey string) *generation.TaskError {
	bizCode, bizCodeStr, bizMsg, hasErr := parseErrorEnvelope(body)
	if hasErr {
		mapped := mapError(stagePoll, httpStatus, header, bizCode, bizCodeStr, bizMsg, body, apiKey, requestOptions{})
		var taskErr *generation.TaskError
		if errors.As(mapped, &taskErr) && taskErr != nil {
			copyErr := *taskErr
			copyErr.Retryable = false
			return &copyErr
		}
	}
	return &generation.TaskError{Code: "remote_task_failed", Retryable: false}
}

func nonRetryableRemoteStatusError(result generation.PollResult) error {
	if result.Error != nil {
		copyErr := *result.Error
		copyErr.Retryable = false
		return &copyErr
	}
	if result.Status == generation.RemoteStatusCancelled {
		return &generation.TaskError{Code: "remote_cancelled", Retryable: false}
	}
	return &generation.TaskError{Code: "remote_task_incomplete", Retryable: false}
}

func normalizeDownloadQueryError(err error) error {
	if errors.Is(err, platform.ErrLoopbackOnly) || errors.Is(err, context.Canceled) {
		return err
	}
	var taskErr *generation.TaskError
	if errors.As(err, &taskErr) && taskErr != nil {
		if taskErr.Retryable {
			return err
		}
		copyErr := *taskErr
		copyErr.Retryable = true
		return &copyErr
	}
	return &generation.TaskError{Code: "remote_status_recheck_failed", Retryable: true}
}
