package llm_test

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/conformance"
)

const suiteAPIKey = "conformance-api-key"

func suiteHandler() http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method == http.MethodGet {
			if request.URL.Path == "/v1/models" || request.URL.Path == "/v1beta/models" {
				writer.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(writer, `{"data":[]}`)
				return
			}
			writer.WriteHeader(http.StatusNotFound)
			return
		}
		if request.Method != http.MethodPost {
			writer.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		body, _ := io.ReadAll(request.Body)
		protocol, model := suiteRequestProtocolAndModel(request.URL.Path, body)
		if protocol == "" {
			writer.WriteHeader(http.StatusNotFound)
			return
		}
		switch model {
		case "quota":
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(writer, `{"error":{"type":"insufficient_quota"}}`)
			return
		case "rate-limit":
			writer.Header().Set("Content-Type", "application/json")
			writer.Header().Set("Retry-After", "3")
			writer.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(writer, `{"error":{"type":"rate_limit_exceeded"}}`)
			return
		case "business-error":
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(writer, `{"error":{"message":"invalid key `+suiteAPIKey+`"}}`)
			return
		}
		writer.Header().Set("Content-Type", "text/event-stream")
		writer.WriteHeader(http.StatusOK)
		for _, frame := range suiteSSEFrames(protocol, model) {
			_, _ = io.WriteString(writer, frame)
		}
	})
}

func suiteRequestProtocolAndModel(path string, body []byte) (string, string) {
	switch path {
	case "/v1/chat/completions":
		return "openai_chat", suiteBodyModel(body)
	case "/v1/responses":
		return "openai_responses", suiteBodyModel(body)
	case "/v1/messages":
		return "anthropic_messages", suiteBodyModel(body)
	}
	const prefix = "/v1beta/models/"
	const suffix = ":streamGenerateContent"
	if strings.HasPrefix(path, prefix) && strings.HasSuffix(path, suffix) {
		return "google_gemini", strings.TrimSuffix(strings.TrimPrefix(path, prefix), suffix)
	}
	return "", ""
}

func suiteBodyModel(body []byte) string {
	var payload struct {
		Model string `json:"model"`
	}
	_ = json.Unmarshal(body, &payload)
	return payload.Model
}

func suiteSSEFrames(protocol, model string) []string {
	if model == "truncated" {
		switch protocol {
		case "openai_chat":
			return []string{`data: {"choices":[{"delta":{"content":"partial"}}]}` + "\n\n"}
		case "openai_responses":
			return []string{"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n"}
		case "anthropic_messages":
			return []string{"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}\n\n"}
		case "google_gemini":
			return []string{`data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}` + "\n\n"}
		}
	}
	switch protocol {
	case "openai_chat":
		switch model {
		case "content-filter":
			return []string{
				`data: {"choices":[{"delta":{"content":"filtered"},"finish_reason":"content_filter"}]}` + "\n\n",
				"data: [DONE]\n\n",
			}
		}
		return []string{
			": keepalive\n\n",
			`data: {"choices":[{"delta":{"reasoning_content":"think"}}]}` + "\n\n",
			`data: {"choices":[{"delta":{"content":"hello"}}]}` + "\n\n",
			`data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":4,"completion_tokens_details":{"reasoning_tokens":1}}}` + "\n\n",
			"data: [DONE]\n\n",
		}
	case "openai_responses":
		switch model {
		case "incomplete-length":
			return []string{"event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"usage\":{\"input_tokens\":1,\"output_tokens\":2}}}\n\n"}
		case "incomplete-content-filter":
			return []string{"event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"content_filter\"}}}\n\n"}
		case "incomplete-other":
			return []string{"event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"unexpected\"}}}\n\n"}
		}
		return []string{
			": keepalive\n\n",
			"event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"think\"}\n\n",
			"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n",
			"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":3,\"output_tokens\":4,\"output_tokens_details\":{\"reasoning_tokens\":1}}}}\n\n",
		}
	case "anthropic_messages":
		switch model {
		case "refusal":
			return []string{
				"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\"}}\n\n",
				"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
			}
		case "length":
			return []string{
				"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"}}\n\n",
				"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
			}
		}
		return []string{
			"event: ping\ndata: {\"type\":\"ping\"}\n\n",
			"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":3}}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"think\"}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}\n\n",
			"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":4}}\n\n",
			"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
		}
	case "google_gemini":
		switch model {
		case "safety":
			return []string{`data: {"candidates":[{"finishReason":"SAFETY"}]}` + "\n\n"}
		case "length":
			return []string{`data: {"candidates":[{"finishReason":"MAX_TOKENS"}]}` + "\n\n"}
		}
		return []string{
			": keepalive\n\n",
			`data: {"candidates":[{"content":{"parts":[{"text":"think","thought":true}]}}]}` + "\n\n",
			`data: {"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}` + "\n\n",
			`data: {"candidates":[{"content":{"parts":[]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4,"thoughtsTokenCount":1}}` + "\n\n",
		}
	}
	return nil
}

func walkJSON(value any, path ...any) (any, bool) {
	current := value
	for _, step := range path {
		switch typed := step.(type) {
		case string:
			object, ok := current.(map[string]any)
			if !ok {
				return nil, false
			}
			current, ok = object[typed]
			if !ok {
				return nil, false
			}
		case int:
			array, ok := current.([]any)
			if !ok || typed < 0 || typed >= len(array) {
				return nil, false
			}
			current = array[typed]
		}
	}
	return current, true
}

func expectJSON(payload map[string]any, path []any, want any) error {
	got, ok := walkJSON(payload, path...)
	if !ok {
		return fmt.Errorf("missing path %v", path)
	}
	if !reflect.DeepEqual(got, want) {
		return fmt.Errorf("path %v = %#v, want %#v", path, got, want)
	}
	return nil
}

func forbidKeys(payload map[string]any, keys ...string) error {
	for _, key := range keys {
		if _, exists := payload[key]; exists {
			return fmt.Errorf("payload contains forbidden key %q", key)
		}
	}
	return nil
}

func checkRequestPayload(assert func(payload map[string]any, request conformance.RecordedRequest) error) func(conformance.LLMCaseResult) error {
	return func(result conformance.LLMCaseResult) error {
		if result.Err != nil {
			return fmt.Errorf("stream error: %v", result.Err)
		}
		if len(result.Requests) == 0 {
			return errors.New("no HTTP request captured")
		}
		request := result.Requests[0]
		var payload map[string]any
		if err := json.Unmarshal(request.Body, &payload); err != nil {
			return fmt.Errorf("decode request body: %w", err)
		}
		if err := forbidKeys(payload, "temperature", "top_p"); err != nil {
			return err
		}
		return assert(payload, request)
	}
}

func checkTaskError(code string, retryable bool) func(conformance.LLMCaseResult) error {
	return func(result conformance.LLMCaseResult) error {
		var taskErr *generation.TaskError
		if !errors.As(result.Err, &taskErr) {
			return fmt.Errorf("error = %v, want *TaskError", result.Err)
		}
		if taskErr.Code != code || taskErr.Retryable != retryable {
			return fmt.Errorf("TaskError = %+v, want code=%s retryable=%v", taskErr, code, retryable)
		}
		return nil
	}
}

func checkRedactedDetail(code string) func(conformance.LLMCaseResult) error {
	return func(result conformance.LLMCaseResult) error {
		var taskErr *generation.TaskError
		if !errors.As(result.Err, &taskErr) {
			return fmt.Errorf("error = %v, want *TaskError", result.Err)
		}
		if taskErr.Code != code || taskErr.Retryable {
			return fmt.Errorf("TaskError = %+v", taskErr)
		}
		detail := taskErr.Params["detail"]
		if detail != "invalid key [REDACTED]" || strings.Contains(detail, suiteAPIKey) {
			return fmt.Errorf("detail = %q", detail)
		}
		return nil
	}
}

func checkDoneEvent(finish generation.FinishReason) func(conformance.LLMCaseResult) error {
	return func(result conformance.LLMCaseResult) error {
		if result.Err != nil {
			return fmt.Errorf("stream error: %v", result.Err)
		}
		if len(result.Events) == 0 {
			return errors.New("no events")
		}
		done := result.Events[len(result.Events)-1]
		if done.Kind != generation.EventDone || done.FinishReason != finish {
			return fmt.Errorf("last event = %+v, want done %s", done, finish)
		}
		return nil
	}
}

func imageDataURI() string {
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("pngdata"))
}

func userWithImageRequest(modelID string, reasoningEnabled bool, effort generation.ReasoningEffort, maxTokens int) generation.LLMRequest {
	return generation.LLMRequest{
		ModelID: modelID,
		Messages: []generation.LLMMessage{{
			Role: "user", Text: "look",
			Images: []generation.TextImageAttachment{{MIMEType: "image/png", Data: []byte("pngdata")}},
		}},
		ReasoningEnabled: reasoningEnabled,
		ReasoningEffort:  effort,
		MaxOutputTokens:  maxTokens,
	}
}

func textRequest(modelID string, reasoningEnabled bool, effort generation.ReasoningEffort, maxTokens int) generation.LLMRequest {
	return generation.LLMRequest{
		ModelID:          modelID,
		Messages:         []generation.LLMMessage{{Role: "user", Text: "hi"}},
		ReasoningEnabled: reasoningEnabled,
		ReasoningEffort:  effort,
		MaxOutputTokens:  maxTokens,
	}
}

func openAIChatCases() []conformance.LLMProtocolCase {
	return []conformance.LLMProtocolCase{
		{
			Name:    "zero max tokens image",
			Request: userWithImageRequest("gpt-4o", false, "", 0),
			Check: checkRequestPayload(func(payload map[string]any, request conformance.RecordedRequest) error {
				if request.Header.Get("Authorization") != "Bearer "+suiteAPIKey {
					return fmt.Errorf("Authorization = %q", request.Header.Get("Authorization"))
				}
				if err := forbidKeys(payload, "max_completion_tokens", "reasoning_effort", "thinking", "reasoning", "enable_thinking"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"messages", 0, "content", 0, "type"}, "text"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"messages", 0, "content", 1, "type"}, "image_url"); err != nil {
					return err
				}
				return expectJSON(payload, []any{"messages", 0, "content", 1, "image_url", "url"}, imageDataURI())
			}),
		},
		{
			Name:    "reasoning off deepseek",
			Request: textRequest("opencode-go/deepseek-v4.1-flash", true, generation.ReasoningEffortOff, 64),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"thinking", "type"}, "disabled"); err != nil {
					return err
				}
				return forbidKeys(payload, "reasoning_effort", "enable_thinking", "reasoning")
			}),
		},
		{
			Name:    "reasoning max deepseek",
			Request: textRequest("opencode-go/deepseek-v4.1-flash", true, generation.ReasoningEffortMax, 64),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"thinking", "type"}, "enabled"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"reasoning_effort"}, "max"); err != nil {
					return err
				}
				return forbidKeys(payload, "enable_thinking", "reasoning")
			}),
		},
		{
			Name:    "reasoning off qwen",
			Request: textRequest("qwen4-max", true, generation.ReasoningEffortOff, 64),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"enable_thinking"}, false); err != nil {
					return err
				}
				return forbidKeys(payload, "thinking", "reasoning_effort", "reasoning")
			}),
		},
		{
			Name:    "reasoning xhigh qwen",
			Request: textRequest("qwen4-max", true, generation.ReasoningEffortXHigh, 64),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"enable_thinking"}, true); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"reasoning_effort"}, "xhigh"); err != nil {
					return err
				}
				return forbidKeys(payload, "thinking", "reasoning")
			}),
		},
		{
			Name:    "reasoning off openai",
			Request: textRequest("gpt-6.1-terra", true, generation.ReasoningEffortOff, 64),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"reasoning_effort"}, "none"); err != nil {
					return err
				}
				return forbidKeys(payload, "thinking", "enable_thinking", "reasoning")
			}),
		},
		{
			Name:    "reasoning enabled glm",
			Request: textRequest("glm-5.4", true, generation.ReasoningEffortHigh, 64),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"thinking", "type"}, "enabled"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"reasoning_effort"}, "high"); err != nil {
					return err
				}
				return forbidKeys(payload, "enable_thinking", "reasoning")
			}),
		},
		{
			Name:    "reasoning enabled minimax m4",
			Request: textRequest("MiniMax-M4", true, generation.ReasoningEffortMax, 64),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"reasoning_effort"}, "max"); err != nil {
					return err
				}
				return forbidKeys(payload, "thinking", "enable_thinking", "reasoning")
			}),
		},
		{
			Name: "alias reasoning deepseek family",
			Request: generation.LLMRequest{
				ModelID: "vip-writer", ReasoningModelID: "deepseek-3.2",
				Messages:         []generation.LLMMessage{{Role: "user", Text: "hi"}},
				ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortHigh, MaxOutputTokens: 64,
			},
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"model"}, "vip-writer"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"thinking", "type"}, "enabled"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"reasoning_effort"}, "high"); err != nil {
					return err
				}
				return forbidKeys(payload, "enable_thinking", "reasoning")
			}),
		},
		{
			Name: "alias reasoning qwen family",
			Request: generation.LLMRequest{
				ModelID: "vip-writer", ReasoningModelID: "qwen3",
				Messages:         []generation.LLMMessage{{Role: "user", Text: "hi"}},
				ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortHigh, MaxOutputTokens: 64,
			},
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"model"}, "vip-writer"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"enable_thinking"}, true); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"reasoning_effort"}, "high"); err != nil {
					return err
				}
				return forbidKeys(payload, "thinking", "reasoning")
			}),
		},
		{
			Name: "alias reasoning standard family ignores real model id",
			Request: generation.LLMRequest{
				ModelID: "deepseek-proxy", ReasoningModelID: "gpt-4o",
				Messages:         []generation.LLMMessage{{Role: "user", Text: "hi"}},
				ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortHigh, MaxOutputTokens: 64,
			},
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"model"}, "deepseek-proxy"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"reasoning_effort"}, "high"); err != nil {
					return err
				}
				return forbidKeys(payload, "thinking", "enable_thinking", "reasoning")
			}),
		},
		{
			Name:    "truncated stream",
			Request: textRequest("truncated", false, "", 64),
			Check:   checkTaskError("stream_truncated", false),
		},
		{
			Name:    "quota exhausted",
			Request: textRequest("quota", false, "", 64),
			Check:   checkTaskError("insufficient_balance", false),
		},
		{
			Name:    "rate limited",
			Request: textRequest("rate-limit", false, "", 64),
			Check: func(result conformance.LLMCaseResult) error {
				if err := checkTaskError("rate_limited", true)(result); err != nil {
					return err
				}
				var taskErr *generation.TaskError
				if errors.As(result.Err, &taskErr) && taskErr.RetryAfter != 3*time.Second {
					return fmt.Errorf("RetryAfter = %v", taskErr.RetryAfter)
				}
				return nil
			},
		},
		{
			Name:    "business error",
			Request: textRequest("business-error", false, "", 64),
			Check:   checkRedactedDetail("text_api_error_detail"),
		},
		{
			Name:    "content filter finish",
			Request: textRequest("content-filter", false, "", 64),
			Check:   checkDoneEvent(generation.FinishReasonContentFilter),
		},
	}
}

func openAIResponsesCases() []conformance.LLMProtocolCase {
	return []conformance.LLMProtocolCase{
		{
			Name: "zero max tokens image",
			Request: generation.LLMRequest{
				ModelID: "gpt-5",
				Messages: []generation.LLMMessage{{
					Role: "user", Text: "look",
					Images: []generation.TextImageAttachment{{MIMEType: "image/png", Data: []byte("pngdata")}},
				}},
				ReasoningEnabled: false, MaxOutputTokens: 0,
			},
			Check: checkRequestPayload(func(payload map[string]any, request conformance.RecordedRequest) error {
				if request.Header.Get("Authorization") != "Bearer "+suiteAPIKey {
					return fmt.Errorf("Authorization = %q", request.Header.Get("Authorization"))
				}
				if err := forbidKeys(payload, "max_output_tokens", "reasoning"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"input", 0, "content", 0, "type"}, "input_text"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"input", 0, "content", 1, "type"}, "input_image"); err != nil {
					return err
				}
				return expectJSON(payload, []any{"input", 0, "content", 1, "image_url"}, imageDataURI())
			}),
		},
		{
			Name:    "reasoning off",
			Request: textRequest("gpt-5", true, generation.ReasoningEffortOff, 128),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"reasoning"}, map[string]any{"effort": "none"}); err != nil {
					return err
				}
				return expectJSON(payload, []any{"max_output_tokens"}, float64(128))
			}),
		},
		{
			Name:    "reasoning xhigh",
			Request: textRequest("gpt-6.3-astra", true, generation.ReasoningEffortXHigh, 128),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				return expectJSON(payload, []any{"reasoning"}, map[string]any{"effort": "xhigh", "summary": "auto"})
			}),
		},
		{
			Name:    "truncated stream",
			Request: textRequest("truncated", false, "", 64),
			Check:   checkTaskError("stream_truncated", false),
		},
		{
			Name:    "quota exhausted",
			Request: textRequest("quota", false, "", 64),
			Check:   checkTaskError("insufficient_balance", false),
		},
		{
			Name:    "rate limited",
			Request: textRequest("rate-limit", false, "", 64),
			Check:   checkTaskError("rate_limited", true),
		},
		{
			Name:    "business error",
			Request: textRequest("business-error", false, "", 64),
			Check:   checkRedactedDetail("text_api_error_detail"),
		},
		{
			Name:    "incomplete length",
			Request: textRequest("incomplete-length", false, "", 64),
			Check:   checkDoneEvent(generation.FinishReasonLength),
		},
		{
			Name:    "incomplete content filter",
			Request: textRequest("incomplete-content-filter", false, "", 64),
			Check:   checkDoneEvent(generation.FinishReasonContentFilter),
		},
		{
			Name:    "incomplete other",
			Request: textRequest("incomplete-other", false, "", 64),
			Check:   checkTaskError("text_stream_incomplete", false),
		},
	}
}

func anthropicMessagesCases() []conformance.LLMProtocolCase {
	return []conformance.LLMProtocolCase{
		{
			Name:    "zero max tokens image",
			Request: userWithImageRequest("claude-sonnet-4-5", false, "", 0),
			Check: checkRequestPayload(func(payload map[string]any, request conformance.RecordedRequest) error {
				if request.Header.Get("x-api-key") != suiteAPIKey {
					return fmt.Errorf("x-api-key = %q", request.Header.Get("x-api-key"))
				}
				if request.Header.Get("anthropic-version") != "2023-06-01" {
					return fmt.Errorf("anthropic-version = %q", request.Header.Get("anthropic-version"))
				}
				if request.Header.Get("Authorization") != "" {
					return fmt.Errorf("Authorization must be omitted, got %q", request.Header.Get("Authorization"))
				}
				if err := forbidKeys(payload, "thinking", "output_config"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"max_tokens"}, float64(16384)); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"messages", 0, "content", 1, "type"}, "image"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"messages", 0, "content", 1, "source", "type"}, "base64"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"messages", 0, "content", 1, "source", "media_type"}, "image/png"); err != nil {
					return err
				}
				return expectJSON(payload, []any{"messages", 0, "content", 1, "source", "data"},
					base64.StdEncoding.EncodeToString([]byte("pngdata")))
			}),
		},
		{
			Name:    "reasoning off",
			Request: textRequest("claude-haiku-5-5", true, generation.ReasoningEffortOff, 1024),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"thinking"}, map[string]any{"type": "disabled"}); err != nil {
					return err
				}
				return forbidKeys(payload, "output_config")
			}),
		},
		{
			Name:    "reasoning xhigh adaptive",
			Request: textRequest("claude-opus-5-5", true, generation.ReasoningEffortXHigh, 16384),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"thinking"}, map[string]any{"type": "adaptive"}); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"output_config"}, map[string]any{"effort": "xhigh"}); err != nil {
					return err
				}
				return expectJSON(payload, []any{"max_tokens"}, float64(16384))
			}),
		},
		{
			Name:    "truncated stream",
			Request: textRequest("truncated", false, "", 64),
			Check:   checkTaskError("stream_truncated", false),
		},
		{
			Name:    "quota exhausted",
			Request: textRequest("quota", false, "", 64),
			Check:   checkTaskError("insufficient_balance", false),
		},
		{
			Name:    "rate limited",
			Request: textRequest("rate-limit", false, "", 64),
			Check:   checkTaskError("rate_limited", true),
		},
		{
			Name:    "business error",
			Request: textRequest("business-error", false, "", 64),
			Check:   checkRedactedDetail("text_api_error_detail"),
		},
		{
			Name:    "refusal",
			Request: textRequest("refusal", false, "", 64),
			Check:   checkDoneEvent(generation.FinishReasonContentFilter),
		},
		{
			Name:    "length",
			Request: textRequest("length", false, "", 64),
			Check:   checkDoneEvent(generation.FinishReasonLength),
		},
	}
}

func googleGeminiCases() []conformance.LLMProtocolCase {
	return []conformance.LLMProtocolCase{
		{
			Name:    "zero max tokens image",
			Request: userWithImageRequest("gemini-2.5-pro", false, "", 0),
			Check: checkRequestPayload(func(payload map[string]any, request conformance.RecordedRequest) error {
				if request.Header.Get("x-goog-api-key") != suiteAPIKey {
					return fmt.Errorf("x-goog-api-key = %q", request.Header.Get("x-goog-api-key"))
				}
				if request.Header.Get("Authorization") != "" {
					return fmt.Errorf("Authorization must be omitted, got %q", request.Header.Get("Authorization"))
				}
				if err := forbidKeys(payload, "generationConfig"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"contents", 0, "parts", 0, "text"}, "look"); err != nil {
					return err
				}
				if err := expectJSON(payload, []any{"contents", 0, "parts", 1, "inlineData", "mimeType"}, "image/png"); err != nil {
					return err
				}
				return expectJSON(payload, []any{"contents", 0, "parts", 1, "inlineData", "data"},
					base64.StdEncoding.EncodeToString([]byte("pngdata")))
			}),
		},
		{
			Name:    "reasoning off",
			Request: textRequest("gemini-4-neon", true, generation.ReasoningEffortOff, 0),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				return forbidKeys(payload, "generationConfig")
			}),
		},
		{
			Name:    "reasoning xhigh",
			Request: textRequest("gemini-4-neon", true, generation.ReasoningEffortXHigh, 256),
			Check: checkRequestPayload(func(payload map[string]any, _ conformance.RecordedRequest) error {
				if err := expectJSON(payload, []any{"generationConfig", "thinkingConfig"}, map[string]any{
					"includeThoughts": true, "thinkingLevel": "XHIGH",
				}); err != nil {
					return err
				}
				return expectJSON(payload, []any{"generationConfig", "maxOutputTokens"}, float64(256))
			}),
		},
		{
			Name:    "truncated stream",
			Request: textRequest("truncated", false, "", 64),
			Check:   checkTaskError("stream_truncated", false),
		},
		{
			Name:    "quota exhausted",
			Request: textRequest("quota", false, "", 64),
			Check:   checkTaskError("insufficient_balance", false),
		},
		{
			Name:    "rate limited",
			Request: textRequest("rate-limit", false, "", 64),
			Check:   checkTaskError("rate_limited", true),
		},
		{
			Name:    "business error",
			Request: textRequest("business-error", false, "", 64),
			Check:   checkRedactedDetail("text_api_error_detail"),
		},
		{
			Name:    "safety",
			Request: textRequest("safety", false, "", 64),
			Check:   checkDoneEvent(generation.FinishReasonContentFilter),
		},
		{
			Name:    "max tokens",
			Request: textRequest("length", false, "", 64),
			Check:   checkDoneEvent(generation.FinishReasonLength),
		},
	}
}

func TestLLMConformanceSuite(t *testing.T) {
	t.Parallel()
	reg := newTestRegistry(t)
	conformance.RunLLMSuite(t, reg, conformance.LLMSuiteConfig{
		Handler: suiteHandler(),
		ProtocolChecks: map[string][]conformance.LLMProtocolCase{
			generation.BindingLLMOpenAIChat:        openAIChatCases(),
			generation.BindingLLMOpenAIResponses:   openAIResponsesCases(),
			generation.BindingLLMAnthropicMessages: anthropicMessagesCases(),
			generation.BindingLLMGoogleGemini:      googleGeminiCases(),
		},
		MetadataChecks: []conformance.TextMetadataCase{
			{
				Name: "exact snapshot match", ModelID: "gpt-4o", WantFound: true,
				WantMetadata: generation.TextModelMetadata{CanonicalID: "gpt-4o", DisplayName: "GPT-4o", Vision: true, Reasoning: false, MaxOutputTokens: 16384, DefaultProtocol: generation.BindingLLMOpenAIResponses},
			},
			{
				Name: "bare prefix match", ModelID: "openai/gpt-4o", WantFound: true,
				WantMetadata: generation.TextModelMetadata{CanonicalID: "gpt-4o", DisplayName: "GPT-4o", Vision: true, Reasoning: false, MaxOutputTokens: 16384, DefaultProtocol: generation.BindingLLMOpenAIResponses},
			},
			{
				Name: "normalized mandatory sota match", ModelID: "claude-opus-5.5", WantFound: true,
				WantMetadata: generation.TextModelMetadata{
					CanonicalID: "claude-opus-5.5",
					DisplayName: "Claude Opus 5.5",
					Vision:      true,
					Reasoning:   true,
					SupportedEfforts: []generation.ReasoningEffort{
						generation.ReasoningEffortLow,
						generation.ReasoningEffortMedium,
						generation.ReasoningEffortHigh,
						generation.ReasoningEffortXHigh,
						generation.ReasoningEffortMax,
					},
					MaxOutputTokens: 128000,
					DefaultProtocol: generation.BindingLLMAnthropicMessages,
				},
			},
			{
				Name: "gateway prefix toggle plus effort", ModelID: "opencode-go/deepseek-v4.1-flash", WantFound: true,
				WantMetadata: generation.TextModelMetadata{
					CanonicalID: "deepseek-v4.1-flash",
					DisplayName: "DeepSeek V4.1 Flash",
					Vision:      true,
					Reasoning:   true,
					SupportedEfforts: []generation.ReasoningEffort{
						generation.ReasoningEffortOff,
						generation.ReasoningEffortLow,
						generation.ReasoningEffortHigh,
						generation.ReasoningEffortMax,
					},
					MaxOutputTokens: 384000,
					DefaultProtocol: generation.BindingLLMOpenAIChat,
				},
			},
			{Name: "missing", ModelID: "unknown-model-xyz", WantFound: false},
		},
	})
}
