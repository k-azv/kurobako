package llm_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
)

type recordedLLMRequest struct {
	Method string
	Path   string
	Header http.Header
	Body   []byte
}

type llmRecorder struct {
	mu       sync.Mutex
	requests []recordedLLMRequest
}

func (recorder *llmRecorder) add(request *http.Request) []byte {
	body, _ := io.ReadAll(request.Body)
	recorder.mu.Lock()
	recorder.requests = append(recorder.requests, recordedLLMRequest{
		Method: request.Method,
		Path:   request.URL.Path,
		Header: request.Header.Clone(),
		Body:   body,
	})
	recorder.mu.Unlock()
	return body
}

func (recorder *llmRecorder) snapshot() []recordedLLMRequest {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	return append([]recordedLLMRequest(nil), recorder.requests...)
}

func newTestRegistry(t *testing.T) *generation.Registry {
	t.Helper()
	reg := generation.NewRegistry()
	if _, err := llm.Register(reg, llm.Options{DataDir: t.TempDir()}); err != nil {
		t.Fatalf("register llm: %v", err)
	}
	return reg
}

func collectStream(t *testing.T, protocol generation.LLMProtocol, conn generation.Connection, request generation.LLMRequest) ([]generation.StreamEvent, error) {
	t.Helper()
	var events []generation.StreamEvent
	var streamErr error
	for event, err := range protocol.Stream(context.Background(), conn, request) {
		if err != nil {
			streamErr = err
			break
		}
		events = append(events, event)
	}
	return events, streamErr
}

func decodeRequestJSON(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("decode request JSON: %v (%s)", err, string(body))
	}
	return payload
}

func TestOpenAIChatStreamBasics(t *testing.T) {
	t.Parallel()
	recorder := &llmRecorder{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body := recorder.add(request)
		if request.Method != http.MethodPost || request.URL.Path != "/v1/chat/completions" {
			writer.WriteHeader(http.StatusNotFound)
			return
		}
		var payload struct {
			Model string `json:"model"`
		}
		if err := json.Unmarshal(body, &payload); err != nil || payload.Model != "gpt-4o" {
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		writer.Header().Set("Content-Type", "text/event-stream")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, ": keepalive\n\n")
		_, _ = io.WriteString(writer, `data: {"choices":[{"delta":{"reasoning_content":"step"}}]}`+"\n\n")
		_, _ = io.WriteString(writer, `data: {"choices":[{"delta":{"content":"hello"}}]}`+"\n\n")
		_, _ = io.WriteString(writer, `data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":7,"completion_tokens_details":{"reasoning_tokens":3}}}`+"\n\n")
		_, _ = io.WriteString(writer, "data: [DONE]\n\n")
	}))
	defer server.Close()

	reg := newTestRegistry(t)
	protocol, err := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
	if err != nil {
		t.Fatalf("resolve openai_chat: %v", err)
	}
	conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-test", Client: server.Client()}
	request := generation.LLMRequest{
		ModelID: "gpt-4o",
		Messages: []generation.LLMMessage{{
			Role: "user", Text: "describe",
			Images: []generation.TextImageAttachment{{MIMEType: "image/png", Data: []byte("pngdata")}},
		}},
		ReasoningEnabled: false,
		MaxOutputTokens:  0,
	}
	events, streamErr := collectStream(t, protocol, conn, request)
	if streamErr != nil {
		t.Fatalf("stream error: %v", streamErr)
	}
	wantKinds := []generation.StreamEventKind{
		generation.EventKeepalive, generation.EventReasoningDelta, generation.EventTextDelta, generation.EventDone,
	}
	if len(events) != len(wantKinds) {
		t.Fatalf("events = %+v, want kinds %v", events, wantKinds)
	}
	for index, kind := range wantKinds {
		if events[index].Kind != kind {
			t.Fatalf("events[%d].Kind = %s, want %s", index, events[index].Kind, kind)
		}
	}
	if events[1].Reasoning != "step" || events[2].Text != "hello" {
		t.Fatalf("delta events = %+v", events)
	}
	done := events[3]
	if done.FinishReason != generation.FinishReasonStop || done.Usage == nil ||
		done.Usage.InputTokens != 11 || done.Usage.OutputTokens != 7 || done.Usage.ReasoningTokens != 3 {
		t.Fatalf("done event = %+v usage=%+v", done, done.Usage)
	}

	requests := recorder.snapshot()
	if len(requests) != 1 {
		t.Fatalf("requests = %d, want 1", len(requests))
	}
	if got := requests[0].Header.Get("Authorization"); got != "Bearer sk-test" {
		t.Fatalf("Authorization = %q", got)
	}
	if got := requests[0].Header.Get("Content-Type"); got != "application/json" {
		t.Fatalf("Content-Type = %q", got)
	}
	payload := decodeRequestJSON(t, requests[0].Body)
	if payload["stream"] != true || payload["model"] != "gpt-4o" {
		t.Fatalf("payload = %+v", payload)
	}
	for _, forbidden := range []string{"temperature", "top_p", "max_completion_tokens", "reasoning_effort", "thinking", "reasoning"} {
		if _, exists := payload[forbidden]; exists {
			t.Fatalf("payload contains forbidden field %q: %+v", forbidden, payload)
		}
	}
	messages, _ := payload["messages"].([]any)
	if len(messages) != 1 {
		t.Fatalf("messages = %+v", payload["messages"])
	}
	message, _ := messages[0].(map[string]any)
	parts, _ := message["content"].([]any)
	if len(parts) != 2 {
		t.Fatalf("content parts = %+v", message["content"])
	}
	imagePart, _ := parts[1].(map[string]any)
	imageURL, _ := imagePart["image_url"].(map[string]any)
	wantURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("pngdata"))
	if imagePart["type"] != "image_url" || imageURL["url"] != wantURL {
		t.Fatalf("image part = %+v", imagePart)
	}
}

func TestOpenAIChatReasoningAndTruncation(t *testing.T) {
	t.Parallel()
	recorder := &llmRecorder{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body := recorder.add(request)
		var payload struct {
			Model string `json:"model"`
		}
		_ = json.Unmarshal(body, &payload)
		if payload.Model == "truncate" {
			writer.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(writer, `data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"stop"}]}`+"\n\n")
			return
		}
		writer.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(writer, `data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"length"}]}`+"\n\n")
		_, _ = io.WriteString(writer, "data: [DONE]\n\n")
	}))
	defer server.Close()

	reg := newTestRegistry(t)
	protocol, err := reg.ResolveLLM(generation.BindingLLMOpenAIChat)
	if err != nil {
		t.Fatalf("resolve openai_chat: %v", err)
	}
	conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-test", Client: server.Client()}

	if _, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "truncate", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	}); streamErr == nil || !isTaskError(streamErr, "stream_truncated", false) {
		t.Fatalf("truncated stream error = %v", streamErr)
	}

	cases := []struct {
		name      string
		modelID   string
		effort    generation.ReasoningEffort
		want      map[string]any
		forbidden []string
	}{
		{
			name:      "deepseek off",
			modelID:   "opencode-go/deepseek-v4.1-flash",
			effort:    generation.ReasoningEffortOff,
			want:      map[string]any{"thinking": map[string]any{"type": "disabled"}},
			forbidden: []string{"reasoning_effort", "enable_thinking", "reasoning"},
		},
		{
			name:      "deepseek max preserves effort",
			modelID:   "opencode-go/deepseek-v4.1-flash",
			effort:    generation.ReasoningEffortMax,
			want:      map[string]any{"thinking": map[string]any{"type": "enabled"}, "reasoning_effort": "max"},
			forbidden: []string{"enable_thinking", "reasoning"},
		},
		{
			name:      "glm high preserves effort",
			modelID:   "glm-5.4",
			effort:    generation.ReasoningEffortHigh,
			want:      map[string]any{"thinking": map[string]any{"type": "enabled"}, "reasoning_effort": "high"},
			forbidden: []string{"enable_thinking", "reasoning"},
		},
		{
			name:      "qwen off",
			modelID:   "qwen4-max",
			effort:    generation.ReasoningEffortOff,
			want:      map[string]any{"enable_thinking": false},
			forbidden: []string{"thinking", "reasoning_effort", "reasoning"},
		},
		{
			name:      "qwen xhigh preserves effort",
			modelID:   "qwen4-max",
			effort:    generation.ReasoningEffortXHigh,
			want:      map[string]any{"enable_thinking": true, "reasoning_effort": "xhigh"},
			forbidden: []string{"thinking", "reasoning"},
		},
		{
			name:      "minimax m4 direct pass-through",
			modelID:   "MiniMax-M4",
			effort:    generation.ReasoningEffortMax,
			want:      map[string]any{"reasoning_effort": "max"},
			forbidden: []string{"thinking", "enable_thinking", "reasoning"},
		},
		{
			name:      "minimax m3.1-flash direct pass-through",
			modelID:   "MiniMax-M3.1-Flash",
			effort:    generation.ReasoningEffortXHigh,
			want:      map[string]any{"reasoning_effort": "xhigh"},
			forbidden: []string{"thinking", "enable_thinking", "reasoning"},
		},
		{
			name:      "gpt-6.1-terra off",
			modelID:   "gpt-6.1-terra",
			effort:    generation.ReasoningEffortOff,
			want:      map[string]any{"reasoning_effort": "none"},
			forbidden: []string{"thinking", "enable_thinking", "reasoning"},
		},
		{
			name:      "custom model minimal pass-through",
			modelID:   "custom-reasoner",
			effort:    generation.ReasoningEffortMinimal,
			want:      map[string]any{"reasoning_effort": "minimal"},
			forbidden: []string{"thinking", "enable_thinking", "reasoning"},
		},
		{
			name:      "grok xhigh pass-through",
			modelID:   "grok-4.7",
			effort:    generation.ReasoningEffortXHigh,
			want:      map[string]any{"reasoning_effort": "xhigh"},
			forbidden: []string{"thinking", "enable_thinking", "reasoning"},
		},
	}
	for _, tc := range cases {
		recorder.mu.Lock()
		recorder.requests = nil
		recorder.mu.Unlock()
		events, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
			ModelID: tc.modelID, Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
			ReasoningEnabled: true, ReasoningEffort: tc.effort, MaxOutputTokens: 64,
		})
		if streamErr != nil {
			t.Fatalf("%s stream error: %v", tc.name, streamErr)
		}
		doneFound := false
		for _, event := range events {
			if event.Kind == generation.EventDone {
				doneFound = event.FinishReason == generation.FinishReasonLength
			}
		}
		if !doneFound {
			t.Fatalf("%s events = %+v", tc.name, events)
		}
		requests := recorder.snapshot()
		if len(requests) != 1 {
			t.Fatalf("%s requests = %d", tc.name, len(requests))
		}
		payload := decodeRequestJSON(t, requests[0].Body)
		if payload["max_completion_tokens"] != float64(64) {
			t.Fatalf("%s max_completion_tokens = %+v", tc.name, payload["max_completion_tokens"])
		}
		for key, want := range tc.want {
			if !reflect.DeepEqual(payload[key], want) {
				t.Fatalf("%s payload[%s] = %#v, want %#v", tc.name, key, payload[key], want)
			}
		}
		for _, key := range tc.forbidden {
			if _, exists := payload[key]; exists {
				t.Fatalf("%s payload unexpectedly contains %q: %+v", tc.name, key, payload)
			}
		}
	}
}

func isTaskError(err error, code string, retryable bool) bool {
	var taskErr *generation.TaskError
	if !errors.As(err, &taskErr) {
		return false
	}
	return taskErr.Code == code && taskErr.Retryable == retryable
}
