package llm_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
)

func TestEndpointBaseNormalization(t *testing.T) {
	t.Parallel()
	recorder := &llmRecorder{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		recorder.add(request)
		writer.Header().Set("Content-Type", "text/event-stream")
		writer.WriteHeader(http.StatusOK)
		switch {
		case strings.HasSuffix(request.URL.Path, "/chat/completions"):
			_, _ = io.WriteString(writer, `data: {"choices":[{"delta":{},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		case strings.HasSuffix(request.URL.Path, "/responses"):
			_, _ = io.WriteString(writer, "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n")
		case strings.HasSuffix(request.URL.Path, "/messages"):
			_, _ = io.WriteString(writer, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
		case strings.Contains(request.URL.Path, ":streamGenerateContent"):
			_, _ = io.WriteString(writer, `data: {"candidates":[{"finishReason":"STOP"}]}`+"\n\n")
		default:
			writer.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	reg := newTestRegistry(t)
	chat, _ := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
	responses, _ := reg.ResolveLLM(generation.BindingLLMOpenAIResponses)
	anthropic, _ := reg.ResolveLLM(generation.BindingLLMAnthropicMessages)
	gemini, _ := reg.ResolveLLM(generation.BindingLLMGoogleGemini)

	cases := []struct {
		protocol generation.LLMProtocol
		baseURL  string
		modelID  string
		wantPath string
	}{
		{chat, server.URL, "gpt-4o", "/v1/chat/completions"},
		{chat, server.URL + "/", "gpt-4o", "/v1/chat/completions"},
		{chat, server.URL + "/custom", "gpt-4o", "/custom/chat/completions"},
		{responses, server.URL, "gpt-5", "/v1/responses"},
		{responses, server.URL + "/api/v1", "gpt-5", "/api/v1/responses"},
		{anthropic, server.URL, "claude-sonnet-4-5", "/v1/messages"},
		{anthropic, server.URL + "/v1", "claude-sonnet-4-5", "/v1/messages"},
		{gemini, server.URL, "gemini-2.5-pro", "/v1beta/models/gemini-2.5-pro:streamGenerateContent"},
		{gemini, server.URL + "/v1beta", "models/gemini-2.5-pro", "/v1beta/models/gemini-2.5-pro:streamGenerateContent"},
		{gemini, server.URL + "/v1", "gemini-2.5-pro", "/v1/models/gemini-2.5-pro:streamGenerateContent"},
		{gemini, server.URL + "/api/v1alpha", "gemini-2.5-pro", "/api/v1alpha/models/gemini-2.5-pro:streamGenerateContent"},
		{gemini, server.URL + "/proxy", "gemini-2.5-pro", "/proxy/v1beta/models/gemini-2.5-pro:streamGenerateContent"},
	}
	for _, tc := range cases {
		recorder.mu.Lock()
		recorder.requests = nil
		recorder.mu.Unlock()
		conn := generation.Connection{BaseURL: tc.baseURL, APIKey: "sk-secret", Client: server.Client()}
		if _, err := collectStream(t, tc.protocol, conn, textRequest(tc.modelID, false, "", 64)); err != nil {
			t.Fatalf("%s %s stream error: %v", tc.protocol.Spec().ProtocolID, tc.baseURL, err)
		}
		requests := recorder.snapshot()
		if len(requests) != 1 || requests[0].Path != tc.wantPath {
			t.Fatalf("%s %s requests = %+v, want path %s", tc.protocol.Spec().ProtocolID, tc.baseURL, requests, tc.wantPath)
		}
	}
}

func TestHTTPErrorClassificationAndRedaction(t *testing.T) {
	t.Parallel()
	type responseSpec struct {
		status      int
		body        string
		headers     map[string]string
		contentType string
	}
	cases := []struct {
		name       string
		response   responseSpec
		code       string
		retryable  bool
		retryAfter time.Duration
		detail     string
	}{
		{"unauthorized", responseSpec{401, `{"error":{"message":"nope"}}`, nil, "application/json"}, "auth_failed", false, 0, ""},
		{"payment required", responseSpec{402, `{}`, nil, "application/json"}, "insufficient_balance", false, 0, ""},
		{"forbidden", responseSpec{403, `{}`, nil, "application/json"}, "permission_denied", false, 0, ""},
		{"request timeout", responseSpec{408, `{}`, nil, "application/json"}, "request_timeout", true, 0, ""},
		{"server error", responseSpec{500, `{}`, nil, "application/json"}, "remote_server_error", true, 0, ""},
		{"bad request detail", responseSpec{400, `{"error":{"message":"bad key sk-secret"}}`, nil, "application/json"}, "text_http_error_detail", false, 0, "bad key [REDACTED]"},
		{"unprocessable no detail", responseSpec{422, `{}`, nil, "application/json"}, "text_http_error", false, 0, ""},
		{"429 quota openai", responseSpec{429, `{"error":{"code":"insufficient_quota","message":"no credits"}}`, nil, "application/json"}, "insufficient_balance", false, 0, ""},
		{"429 quota credit exhausted", responseSpec{429, `{"error":{"code":"credit_balance_exhausted"}}`, nil, "application/json"}, "insufficient_balance", false, 0, ""},
		{"429 quota anthropic", responseSpec{429, `{"error":{"type":"billing_error","message":"billing"}}`, nil, "application/json"}, "insufficient_balance", false, 0, ""},
		{"429 quota minimax", responseSpec{429, `{"base_resp":{"status_code":1008,"status_msg":"quota"}}`, nil, "application/json"}, "insufficient_balance", false, 0, ""},
		{"429 quota kling", responseSpec{429, `{"error":{"code":1101,"message":"quota"}}`, nil, "application/json"}, "insufficient_balance", false, 0, ""},
		{"429 rate limit", responseSpec{429, `{"error":{"type":"rate_limit_exceeded"}}`, map[string]string{"Retry-After": "2"}, "application/json"}, "rate_limited", true, 2 * time.Second, ""},
		{"200 business known auth", responseSpec{200, `{"base_resp":{"status_code":1004,"status_msg":"auth"}}`, nil, "application/json"}, "auth_failed", false, 0, ""},
		{"200 business known balance", responseSpec{200, `{"base_resp":{"status_code":1008,"status_msg":"balance"}}`, nil, "application/json"}, "insufficient_balance", false, 0, ""},
		{"200 business generic", responseSpec{200, `{"error":{"message":"bad key sk-secret"}}`, nil, "application/json"}, "text_api_error_detail", false, 0, "bad key [REDACTED]"},
		{"200 business no detail", responseSpec{200, `{}`, nil, "application/json"}, "text_api_error", false, 0, ""},
		{"200 business +json", responseSpec{200, `{"message":"oops sk-secret"}`, nil, "application/vnd.api+json"}, "text_api_error_detail", false, 0, "oops [REDACTED]"},
	}
	for _, tc := range cases {
		server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			var body struct {
				Model string `json:"model"`
			}
			data, _ := io.ReadAll(request.Body)
			_ = json.Unmarshal(data, &body)
			spec := cases[0].response
			for _, candidate := range cases {
				if candidate.name == body.Model {
					spec = candidate.response
					break
				}
			}
			for name, value := range spec.headers {
				writer.Header().Set(name, value)
			}
			if spec.contentType != "" {
				writer.Header().Set("Content-Type", spec.contentType)
			}
			writer.WriteHeader(spec.status)
			_, _ = io.WriteString(writer, spec.body)
		}))
		reg := newTestRegistry(t)
		chat, _ := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
		conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-secret", Client: server.Client()}
		_, streamErr := collectStream(t, chat, conn, textRequest(tc.name, false, "", 64))
		server.Close()
		var taskErr *generation.TaskError
		if !errors.As(streamErr, &taskErr) {
			t.Fatalf("%s: error = %v, want *TaskError", tc.name, streamErr)
		}
		if taskErr.Code != tc.code || taskErr.Retryable != tc.retryable || taskErr.RetryAfter != tc.retryAfter {
			t.Fatalf("%s: TaskError = %+v, want code=%s retryable=%v retryAfter=%v", tc.name, taskErr, tc.code, tc.retryable, tc.retryAfter)
		}
		if tc.detail != "" && taskErr.Params["detail"] != tc.detail {
			t.Fatalf("%s: detail = %q, want %q", tc.name, taskErr.Params["detail"], tc.detail)
		}
	}
}

func TestReadIdleTimeoutReturnsRetryableTimeout(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "text/event-stream")
		writer.WriteHeader(http.StatusOK)
		flusher, _ := writer.(http.Flusher)
		_, _ = io.WriteString(writer, `data: {"choices":[{"delta":{"content":"partial"}}]}`+"\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		close(started)
		<-request.Context().Done()
	}))
	defer server.Close()

	reg := generation.NewRegistry()
	if _, err := llm.Register(reg, llm.Options{DataDir: t.TempDir(), ReadIdleTimeout: 40 * time.Millisecond}); err != nil {
		t.Fatalf("register: %v", err)
	}
	chat, _ := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
	conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-secret", Client: server.Client()}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var streamErr error
	sawPartial := false
	for event, err := range chat.Stream(ctx, conn, textRequest("gpt-4o", false, "", 64)) {
		if err != nil {
			streamErr = err
			break
		}
		if event.Kind == generation.EventTextDelta && event.Text == "partial" {
			sawPartial = true
		}
	}
	select {
	case <-started:
	default:
		t.Fatal("server did not start streaming")
	}
	if !sawPartial {
		t.Fatal("partial text delta not observed before idle timeout")
	}
	requireTaskError(t, streamErr, "request_timeout", true)
}

func TestResponseHeaderTimeoutReturnsRetryableTimeout(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	var once sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		<-release
		writer.WriteHeader(http.StatusOK)
	}))
	defer func() {
		once.Do(func() { close(release) })
		server.Close()
	}()

	reg := generation.NewRegistry()
	if _, err := llm.Register(reg, llm.Options{DataDir: t.TempDir(), ResponseHeaderTimeout: 40 * time.Millisecond}); err != nil {
		t.Fatalf("register: %v", err)
	}
	chat, _ := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
	// Client 为 nil 时由协议按 ResponseHeaderTimeout 创建平台受控客户端
	conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-secret"}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var streamErr error
	for _, err := range chat.Stream(ctx, conn, textRequest("gpt-4o", false, "", 64)) {
		if err != nil {
			streamErr = err
			break
		}
	}
	requireTaskError(t, streamErr, "request_timeout", true)
}

func TestReadSSEFrameByteLimit(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "text/event-stream")
		line := "data: " + strings.Repeat("x", 900_000) + "\n"
		for index := 0; index < 5; index++ {
			_, _ = io.WriteString(writer, line)
		}
		_, _ = io.WriteString(writer, "\n")
	}))
	defer server.Close()
	reg := newTestRegistry(t)
	chat, _ := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
	conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-test", Client: server.Client()}
	_, streamErr := collectStream(t, chat, conn, textRequest("gpt-4o", false, "", 64))
	requireTaskError(t, streamErr, "stream_protocol", false)
}

func TestErrorResponseBodyIdleTimeoutReturnsRetryableTimeout(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name        string
		status      int
		contentType string
	}{
		{name: "non_2xx", status: http.StatusInternalServerError, contentType: "application/json"},
		{name: "json_2xx", status: http.StatusOK, contentType: "application/json"},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				writer.Header().Set("Content-Type", tc.contentType)
				writer.WriteHeader(tc.status)
				if flusher, ok := writer.(http.Flusher); ok {
					flusher.Flush()
				}
				<-request.Context().Done()
			}))
			defer server.Close()
			reg := generation.NewRegistry()
			if _, err := llm.Register(reg, llm.Options{DataDir: t.TempDir(), ReadIdleTimeout: 40 * time.Millisecond}); err != nil {
				t.Fatalf("register: %v", err)
			}
			chat, _ := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
			conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-test", Client: server.Client()}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			var streamErr error
			for _, err := range chat.Stream(ctx, conn, textRequest("gpt-4o", false, "", 64)) {
				if err != nil {
					streamErr = err
					break
				}
			}
			requireTaskError(t, streamErr, "request_timeout", true)
		})
	}
}

func TestLLMProbeStatusStructuredErrors(t *testing.T) {
	t.Parallel()
	reg := newTestRegistry(t)
	chat, _ := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
	prober, ok := chat.(generation.Prober)
	if !ok {
		t.Fatal("openai_chat does not implement Prober")
	}
	cases := []struct {
		status         int
		wantStatus     generation.ProbeStatus
		wantCode       string
		wantRetry      bool
		wantRetryAfter time.Duration
	}{
		{status: http.StatusNotFound, wantStatus: generation.ProbeStatusUnsupported},
		{status: http.StatusMethodNotAllowed, wantStatus: generation.ProbeStatusUnsupported},
		{status: http.StatusNotImplemented, wantStatus: generation.ProbeStatusUnsupported},
		{status: http.StatusUnauthorized, wantStatus: generation.ProbeStatusFailed, wantCode: "auth_failed"},
		{status: http.StatusForbidden, wantStatus: generation.ProbeStatusFailed, wantCode: "permission_denied"},
		{status: http.StatusTooManyRequests, wantStatus: generation.ProbeStatusFailed, wantCode: "rate_limited", wantRetry: true, wantRetryAfter: 2 * time.Second},
		{status: http.StatusInternalServerError, wantStatus: generation.ProbeStatusFailed, wantCode: "remote_server_error", wantRetry: true},
	}
	for _, tc := range cases {
		server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			if request.URL.Path != "/v1/models" {
				writer.WriteHeader(http.StatusNotFound)
				return
			}
			if tc.status == http.StatusTooManyRequests {
				writer.Header().Set("Retry-After", "2")
			}
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(tc.status)
			_, _ = io.WriteString(writer, `{"error":{"message":"probe failure sk-secret"}}`)
		}))
		conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-secret", Client: server.Client()}
		result := prober.Ping(context.Background(), conn)
		server.Close()
		if result.Status != tc.wantStatus {
			t.Fatalf("status %d: result = %+v", tc.status, result)
		}
		if tc.wantCode == "" {
			if result.Error != nil {
				t.Fatalf("status %d: unexpected error %v", tc.status, result.Error)
			}
			continue
		}
		var taskErr *generation.TaskError
		if !errors.As(result.Error, &taskErr) || taskErr.Code != tc.wantCode ||
			taskErr.Retryable != tc.wantRetry || taskErr.RetryAfter != tc.wantRetryAfter {
			t.Fatalf("status %d: error = %#v", tc.status, result.Error)
		}
	}
}
