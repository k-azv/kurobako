package llm

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	defaultReadIdleTimeout       = 45 * time.Second
	defaultResponseHeaderTimeout = 60 * time.Second
	maxResponseBytes             = 4 << 20
	llmUserAgent                 = "Kurobako/0.1"
)

type streamConfig struct {
	readIdleTimeout       time.Duration
	responseHeaderTimeout time.Duration
}

func (config streamConfig) withDefaults() streamConfig {
	if config.readIdleTimeout <= 0 {
		config.readIdleTimeout = defaultReadIdleTimeout
	}
	if config.responseHeaderTimeout <= 0 {
		config.responseHeaderTimeout = defaultResponseHeaderTimeout
	}
	return config
}

type liveStream struct {
	ctx       context.Context
	cancel    context.CancelCauseFunc
	body      io.ReadCloser
	closeIdle func()
}

func (stream *liveStream) close() {
	if stream == nil {
		return
	}
	_ = stream.body.Close()
	stream.cancel(nil)
	if stream.closeIdle != nil {
		stream.closeIdle()
	}
}

func (config streamConfig) openStream(
	parent context.Context,
	conn generation.Connection,
	endpoint string,
	headers map[string]string,
	payload any,
) (*liveStream, error) {
	config = config.withDefaults()
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, newFailureTaskError("text_request_encode_failed")
	}
	requestCtx, cancel := context.WithCancelCause(parent)
	httpRequest, err := http.NewRequestWithContext(requestCtx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		cancel(nil)
		return nil, newFailureTaskError("text_request_build_failed")
	}
	httpRequest.Header.Set("Accept", "text/event-stream")
	httpRequest.Header.Set("Content-Type", "application/json")
	httpRequest.Header.Set("User-Agent", llmUserAgent)
	applyHeaders(httpRequest, headers)

	client := conn.Client
	var closeIdle func()
	if client == nil {
		created := platform.NewHTTPClientWithResponseHeaderTimeout(config.responseHeaderTimeout)
		client = created
		closeIdle = created.CloseIdleConnections
	}
	scoped := platform.WrapCredentialScopedClient(client, platform.CredentialScope{BaseURL: conn.BaseURL})
	response, err := scoped.Do(httpRequest)
	if err != nil {
		if closeIdle != nil {
			closeIdle()
		}
		classified := classifyTransportError(parent, requestCtx, err)
		cancel(nil)
		return nil, classified
	}
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		body, readErr := readResponseBodyWithIdleTimeout(response, config.readIdleTimeout, cancel, maxResponseBytes)
		var resultErr error
		if readErr != nil {
			resultErr = classifyTransportError(parent, requestCtx, readErr)
		} else {
			resultErr = classifyHTTPError(response.StatusCode, response.Header.Get("Retry-After"), body, conn.APIKey)
		}
		cancel(nil)
		if closeIdle != nil {
			closeIdle()
		}
		return nil, resultErr
	}
	if responseIsJSON(response.Header.Get("Content-Type")) {
		body, readErr := readResponseBodyWithIdleTimeout(response, config.readIdleTimeout, cancel, maxResponseBytes)
		var resultErr error
		if readErr != nil {
			resultErr = classifyTransportError(parent, requestCtx, readErr)
		} else {
			resultErr = classifyBusinessError(body, conn.APIKey)
		}
		cancel(nil)
		if closeIdle != nil {
			closeIdle()
		}
		return nil, resultErr
	}
	response.Body = &idleReadCloser{ReadCloser: response.Body, timeout: config.readIdleTimeout, cancel: cancel}
	return &liveStream{ctx: requestCtx, cancel: cancel, body: response.Body, closeIdle: closeIdle}, nil
}

func applyHeaders(request *http.Request, headers map[string]string) {
	for name, value := range headers {
		if value == "" {
			continue
		}
		request.Header.Set(name, value)
	}
}

func bearerAuthHeaders(apiKey string) map[string]string {
	headers := map[string]string{}
	if apiKey != "" {
		headers["Authorization"] = "Bearer " + apiKey
	}
	return headers
}

func anthropicAuthHeaders(apiKey string) map[string]string {
	headers := map[string]string{"anthropic-version": "2023-06-01"}
	if apiKey != "" {
		headers["x-api-key"] = apiKey
	}
	return headers
}

func googleGeminiAuthHeaders(apiKey string) map[string]string {
	headers := map[string]string{}
	if apiKey != "" {
		headers["x-goog-api-key"] = apiKey
	}
	return headers
}

func newFailureTaskError(code string) *generation.TaskError {
	return &generation.TaskError{Code: code, Retryable: false, Disposition: generation.FailureNotSent}
}

func newRejectedTaskError(code string) *generation.TaskError {
	return &generation.TaskError{Code: code, Retryable: false, Disposition: generation.FailureRejected}
}

func newDetailTaskError(code, detail string) *generation.TaskError {
	return &generation.TaskError{
		Code:        code,
		Params:      map[string]string{"detail": detail},
		Retryable:   false,
		Disposition: generation.FailureRejected,
	}
}

func classifyTransportError(parent, requestCtx context.Context, err error) error {
	if parent != nil && parent.Err() != nil {
		return parent.Err()
	}
	if errors.Is(err, platform.ErrLoopbackOnly) {
		return errors.Join(newRejectedTaskError("loopback_blocked"), err)
	}
	if cause := context.Cause(requestCtx); cause != nil {
		if errors.Is(cause, context.DeadlineExceeded) {
			return &generation.TaskError{Code: "request_timeout", Retryable: true}
		}
		if errors.Is(cause, context.Canceled) {
			return newRejectedTaskError("canceled")
		}
	}
	var netErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
		return &generation.TaskError{Code: "request_timeout", Retryable: true}
	}
	if errors.Is(err, context.Canceled) {
		return newRejectedTaskError("canceled")
	}
	return &generation.TaskError{Code: "transport_error", Retryable: true}
}

func mapStreamFailure(parent, requestCtx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, errConsumerStopped) {
		return err
	}
	var taskErr *generation.TaskError
	if errors.As(err, &taskErr) {
		return err
	}
	if parent != nil && parent.Err() != nil {
		return parent.Err()
	}
	if cause := context.Cause(requestCtx); cause != nil {
		if errors.Is(cause, context.DeadlineExceeded) {
			return &generation.TaskError{Code: "request_timeout", Retryable: true}
		}
		if errors.Is(cause, context.Canceled) {
			return newRejectedTaskError("canceled")
		}
		return cause
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &generation.TaskError{Code: "request_timeout", Retryable: true}
	}
	return newRejectedTaskError("stream_truncated")
}

type idleReadCloser struct {
	io.ReadCloser
	timeout time.Duration
	cancel  context.CancelCauseFunc
}

func (body *idleReadCloser) Read(buffer []byte) (int, error) {
	if body.timeout <= 0 {
		return body.ReadCloser.Read(buffer)
	}
	expire := func() { body.cancel(context.DeadlineExceeded) }
	timer := time.AfterFunc(body.timeout, expire)
	n, err := body.ReadCloser.Read(buffer)
	if !timer.Stop() {
		expire()
	}
	return n, err
}

func readResponseBodyWithIdleTimeout(
	response *http.Response,
	timeout time.Duration,
	cancel context.CancelCauseFunc,
	limit int64,
) ([]byte, error) {
	reader := io.ReadCloser(&idleReadCloser{ReadCloser: response.Body, timeout: timeout, cancel: cancel})
	body, err := io.ReadAll(io.LimitReader(reader, limit))
	_ = reader.Close()
	return body, err
}

func responseIsJSON(contentType string) bool {
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		mediaType = strings.ToLower(strings.TrimSpace(contentType))
		if index := strings.IndexByte(mediaType, ';'); index >= 0 {
			mediaType = strings.TrimSpace(mediaType[:index])
		}
	}
	return mediaType == "application/json" || strings.HasSuffix(mediaType, "+json")
}

type errorBaseResp struct {
	StatusCode int    `json:"status_code"`
	StatusMsg  string `json:"status_msg"`
}

type parsedErrorEnvelope struct {
	BaseResp   *errorBaseResp
	StatusCode *int
	StatusMsg  string
	Message    string
	ErrorType  string
	ErrorCode  string
	ErrorMsg   string
	HasError   bool
}

type errorObjectDetail struct {
	Message string `json:"message"`
	Type    string `json:"type"`
	Code    any    `json:"code"`
}

func parseErrorEnvelope(body []byte) parsedErrorEnvelope {
	var envelope struct {
		BaseResp   *errorBaseResp  `json:"base_resp"`
		StatusCode *int            `json:"status_code"`
		StatusMsg  string          `json:"status_msg"`
		Error      json.RawMessage `json:"error"`
		Message    string          `json:"message"`
	}
	parsed := parsedErrorEnvelope{}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return parsed
	}
	parsed.BaseResp = envelope.BaseResp
	parsed.StatusCode = envelope.StatusCode
	parsed.StatusMsg = strings.TrimSpace(envelope.StatusMsg)
	parsed.Message = strings.TrimSpace(envelope.Message)
	if envelope.BaseResp != nil && envelope.BaseResp.StatusCode != 0 {
		parsed.HasError = true
	}
	if envelope.StatusCode != nil && *envelope.StatusCode != 0 {
		parsed.HasError = true
	}
	if parsed.Message != "" {
		parsed.HasError = true
	}
	rawError := bytes.TrimSpace(envelope.Error)
	if len(rawError) > 0 && !bytes.Equal(rawError, []byte("null")) {
		parsed.HasError = true
		if rawError[0] == '{' {
			var detail errorObjectDetail
			if json.Unmarshal(rawError, &detail) == nil {
				parsed.ErrorMsg = strings.TrimSpace(detail.Message)
				parsed.ErrorType = strings.TrimSpace(detail.Type)
				parsed.ErrorCode = errorCodeString(detail.Code)
			}
		} else if rawError[0] == '"' {
			var text string
			if json.Unmarshal(rawError, &text) == nil {
				parsed.ErrorMsg = strings.TrimSpace(text)
			}
		}
	}
	return parsed
}

func errorCodeString(code any) string {
	switch typed := code.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(typed)
	case float64:
		if typed == float64(int64(typed)) {
			return strconv.FormatInt(int64(typed), 10)
		}
		return strconv.FormatFloat(typed, 'f', -1, 64)
	default:
		return strings.TrimSpace(fmt.Sprint(typed))
	}
}

func (parsed parsedErrorEnvelope) bizCode() int {
	if parsed.BaseResp != nil && parsed.BaseResp.StatusCode != 0 {
		return parsed.BaseResp.StatusCode
	}
	if parsed.StatusCode != nil && *parsed.StatusCode != 0 {
		return *parsed.StatusCode
	}
	if code, err := strconv.Atoi(parsed.ErrorCode); err == nil {
		return code
	}
	return 0
}

func (parsed parsedErrorEnvelope) detail() string {
	if parsed.BaseResp != nil && parsed.BaseResp.StatusCode != 0 && strings.TrimSpace(parsed.BaseResp.StatusMsg) != "" {
		return strings.TrimSpace(parsed.BaseResp.StatusMsg)
	}
	if parsed.ErrorMsg != "" {
		return parsed.ErrorMsg
	}
	if parsed.Message != "" {
		return parsed.Message
	}
	if parsed.StatusMsg != "" {
		return parsed.StatusMsg
	}
	return ""
}

func sanitizeDetail(message, apiKey string) string {
	message = strings.TrimSpace(message)
	if apiKey == "" || message == "" {
		return message
	}
	return strings.ReplaceAll(message, apiKey, "[REDACTED]")
}

func knownBusinessError(code int) *generation.TaskError {
	switch code {
	case 1004, 2049:
		return newRejectedTaskError("auth_failed")
	case 2057:
		return newRejectedTaskError("credential_plan_mismatch")
	case 1008, 2053, 2067:
		return newRejectedTaskError("insufficient_balance")
	case 20132:
		return newRejectedTaskError("invalid_voice_param")
	case 2042, 2043, 2054:
		return newRejectedTaskError("voice_unavailable")
	case 1026, 1027, 1040, 1046:
		return newRejectedTaskError("content_safety_rejected")
	case 2022, 2061, 2068, 2069:
		return newRejectedTaskError("permission_denied")
	case 1002, 1039, 1041, 1045, 2045, 2046, 2047, 2056, 2062:
		return &generation.TaskError{Code: "rate_limited", Retryable: true}
	default:
		return nil
	}
}

func (parsed parsedErrorEnvelope) knownError() *generation.TaskError {
	if code := parsed.bizCode(); code != 0 {
		return knownBusinessError(code)
	}
	return nil
}

func isQuotaExhausted(body []byte, parsed parsedErrorEnvelope) bool {
	if mapped := parsed.knownError(); mapped != nil && mapped.Code == "insufficient_balance" {
		return true
	}
	switch parsed.ErrorCode {
	case "1100", "1101", "1102":
		return true
	}
	lower := strings.ToLower(string(body))
	for _, marker := range []string{
		"insufficient_quota", "credit_balance_exhausted", "billing_error", "insufficient_balance", "quota_exceeded",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func classifyHTTPError(status int, retryAfter string, body []byte, apiKey string) error {
	parsed := parseErrorEnvelope(body)
	if mapped := parsed.knownError(); mapped != nil {
		if status == http.StatusTooManyRequests && mapped.Retryable {
			mapped.RetryAfter = parseRetryAfter(retryAfter)
		}
		return mapped
	}
	switch status {
	case http.StatusUnauthorized:
		return newRejectedTaskError("auth_failed")
	case http.StatusPaymentRequired:
		return newRejectedTaskError("insufficient_balance")
	case http.StatusForbidden:
		return newRejectedTaskError("permission_denied")
	case http.StatusRequestTimeout:
		return &generation.TaskError{Code: "request_timeout", Retryable: true}
	case http.StatusTooManyRequests:
		if isQuotaExhausted(body, parsed) {
			return newRejectedTaskError("insufficient_balance")
		}
		return &generation.TaskError{
			Code:       "rate_limited",
			Retryable:  true,
			RetryAfter: parseRetryAfter(retryAfter),
		}
	}
	params := map[string]string{"status": strconv.Itoa(status)}
	if status >= http.StatusInternalServerError {
		return &generation.TaskError{Code: "remote_server_error", Params: params, Retryable: true}
	}
	if status == http.StatusBadRequest || status == http.StatusUnprocessableEntity {
		if detail := sanitizeDetail(parsed.detail(), apiKey); detail != "" {
			params["detail"] = detail
			return &generation.TaskError{
				Code: "text_http_error_detail", Params: params, Retryable: false, Disposition: generation.FailureRejected,
			}
		}
	}
	return &generation.TaskError{
		Code: "text_http_error", Params: params, Retryable: false, Disposition: generation.FailureRejected,
	}
}

func classifyBusinessError(body []byte, apiKey string) error {
	parsed := parseErrorEnvelope(body)
	if mapped := parsed.knownError(); mapped != nil {
		return mapped
	}
	if detail := sanitizeDetail(parsed.detail(), apiKey); detail != "" {
		return newDetailTaskError("text_api_error_detail", detail)
	}
	return newRejectedTaskError("text_api_error")
}

func textStreamError(data []byte, apiKey string) error {
	parsed := parseErrorEnvelope(data)
	if mapped := parsed.knownError(); mapped != nil {
		return mapped
	}
	if detail := sanitizeDetail(parsed.detail(), apiKey); detail != "" {
		return newDetailTaskError("text_stream_error_detail", detail)
	}
	return newRejectedTaskError("text_stream_error")
}

func parseRetryAfter(value string) time.Duration {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0
	}
	if seconds, err := strconv.Atoi(value); err == nil && seconds > 0 {
		return time.Duration(seconds) * time.Second
	}
	if when, err := http.ParseTime(value); err == nil {
		if delta := time.Until(when); delta > 0 {
			return delta
		}
	}
	return 0
}

func runProbe(
	ctx context.Context,
	conn generation.Connection,
	endpoint string,
	headers map[string]string,
	config streamConfig,
) generation.ProbeResult {
	config = config.withDefaults()
	requestCtx, cancelProbe := context.WithCancelCause(ctx)
	defer cancelProbe(nil)
	request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: sanitizeProbeError(err, conn.APIKey)}
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", llmUserAgent)
	applyHeaders(request, headers)

	client := conn.Client
	var closeIdle func()
	if client == nil {
		created := platform.NewHTTPClientWithResponseHeaderTimeout(config.responseHeaderTimeout)
		client = created
		closeIdle = created.CloseIdleConnections
	}
	if closeIdle != nil {
		defer closeIdle()
	}
	scoped := platform.WrapCredentialScopedClient(client, platform.CredentialScope{BaseURL: conn.BaseURL})
	response, err := scoped.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: ctx.Err()}
		}
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: sanitizeProbeError(err, conn.APIKey)}
	}
	defer func() { _ = response.Body.Close() }()
	switch {
	case response.StatusCode >= http.StatusOK && response.StatusCode < http.StatusMultipleChoices:
		return generation.ProbeResult{Status: generation.ProbeStatusPassed}
	case response.StatusCode == http.StatusNotFound ||
		response.StatusCode == http.StatusMethodNotAllowed ||
		response.StatusCode == http.StatusNotImplemented:
		return generation.ProbeResult{Status: generation.ProbeStatusUnsupported}
	default:
		body, readErr := readResponseBodyWithIdleTimeout(response, config.readIdleTimeout, cancelProbe, 64<<10)
		if readErr != nil {
			if ctx.Err() != nil {
				return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: ctx.Err()}
			}
			return generation.ProbeResult{
				Status: generation.ProbeStatusFailed,
				Error:  classifyTransportError(ctx, requestCtx, readErr),
			}
		}
		return generation.ProbeResult{
			Status: generation.ProbeStatusFailed,
			Error:  classifyHTTPError(response.StatusCode, response.Header.Get("Retry-After"), body, conn.APIKey),
		}
	}
}

func sanitizeProbeError(err error, apiKey string) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, platform.ErrLoopbackOnly) {
		return platform.ErrLoopbackOnly
	}
	message := sanitizeDetail(err.Error(), apiKey)
	if message == "" {
		return errors.New("llm probe failed")
	}
	return errors.New(message)
}
