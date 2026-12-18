package llm_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestAnthropicMessagesStreamPayloadAndErrors(t *testing.T) {
	t.Parallel()
	recorder := &llmRecorder{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body := recorder.add(request)
		if request.Method == http.MethodGet && request.URL.Path == "/v1/models" {
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"data":[]}`)
			return
		}
		if request.Method != http.MethodPost || request.URL.Path != "/v1/messages" {
			writer.WriteHeader(http.StatusNotFound)
			return
		}
		var payload struct {
			Model string `json:"model"`
		}
		_ = json.Unmarshal(body, &payload)
		writer.Header().Set("Content-Type", "text/event-stream")
		switch payload.Model {
		case "completed":
			_, _ = io.WriteString(writer, "event: ping\ndata: {\"type\":\"ping\"}\n\n")
			_, _ = io.WriteString(writer, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":9}}}\n\n")
			_, _ = io.WriteString(writer, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"think\"}}\n\n")
			_, _ = io.WriteString(writer, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}\n\n")
			_, _ = io.WriteString(writer, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"},\"usage\":{\"output_tokens\":4}}\n\n")
			_, _ = io.WriteString(writer, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
		case "refusal":
			_, _ = io.WriteString(writer, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\"}}\n\n")
			_, _ = io.WriteString(writer, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
		case "truncated":
			_, _ = io.WriteString(writer, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n")
		case "trailing-no-blank":
			_, _ = io.WriteString(writer, "event: message_stop\ndata: {\"type\":\"message_stop\"}")
		case "stream-error":
			_, _ = io.WriteString(writer, "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"bad key sk-secret\"}}\n\n")
		}
	}))
	defer server.Close()

	reg := newTestRegistry(t)
	protocol, err := reg.ResolveLLM(generation.BindingLLMAnthropicMessages)
	if err != nil {
		t.Fatalf("resolve anthropic_messages: %v", err)
	}
	conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-secret", Client: server.Client()}

	request := generation.LLMRequest{
		ModelID: "completed",
		Messages: []generation.LLMMessage{
			{Role: "system", Text: "sys"},
			{
				Role: "user", Text: "look",
				Images: []generation.TextImageAttachment{{MIMEType: "image/png", Data: []byte("pngdata")}},
			},
		},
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
		t.Fatalf("events = %+v", events)
	}
	for index, kind := range wantKinds {
		if events[index].Kind != kind {
			t.Fatalf("events[%d].Kind = %s, want %s", index, events[index].Kind, kind)
		}
	}
	if events[1].Reasoning != "think" || events[2].Text != "hello" {
		t.Fatalf("deltas = %+v", events)
	}
	done := events[3]
	if done.FinishReason != generation.FinishReasonLength || done.Usage == nil ||
		done.Usage.InputTokens != 9 || done.Usage.OutputTokens != 4 {
		t.Fatalf("done = %+v usage=%+v", done, done.Usage)
	}
	requests := recorder.snapshot()
	if len(requests) != 1 {
		t.Fatalf("requests = %d", len(requests))
	}
	if requests[0].Header.Get("x-api-key") != "sk-secret" {
		t.Fatalf("x-api-key = %q", requests[0].Header.Get("x-api-key"))
	}
	if requests[0].Header.Get("anthropic-version") != "2023-06-01" {
		t.Fatalf("anthropic-version = %q", requests[0].Header.Get("anthropic-version"))
	}
	if got := requests[0].Header.Get("Authorization"); got != "" {
		t.Fatalf("Authorization must be omitted, got %q", got)
	}
	payload := decodeRequestJSON(t, requests[0].Body)
	if payload["system"] != "sys" || payload["max_tokens"] != float64(16384) {
		t.Fatalf("payload = %+v", payload)
	}
	for _, forbidden := range []string{"temperature", "top_p", "thinking"} {
		if _, exists := payload[forbidden]; exists {
			t.Fatalf("payload contains unexpected %q: %+v", forbidden, payload)
		}
	}
	messages, _ := payload["messages"].([]any)
	if len(messages) != 1 {
		t.Fatalf("messages = %+v", payload["messages"])
	}
	message, _ := messages[0].(map[string]any)
	content, _ := message["content"].([]any)
	if len(content) != 2 {
		t.Fatalf("content = %+v", content)
	}
	textBlock, _ := content[0].(map[string]any)
	if textBlock["type"] != "text" || textBlock["text"] != "look" {
		t.Fatalf("text block = %+v", textBlock)
	}
	imageBlock, _ := content[1].(map[string]any)
	source, _ := imageBlock["source"].(map[string]any)
	wantData := base64.StdEncoding.EncodeToString([]byte("pngdata"))
	if imageBlock["type"] != "image" || source["type"] != "base64" || source["media_type"] != "image/png" || source["data"] != wantData {
		t.Fatalf("image block = %+v", imageBlock)
	}

	refusalEvents, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "refusal", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	})
	if streamErr != nil || len(refusalEvents) != 1 || refusalEvents[0].Kind != generation.EventDone ||
		refusalEvents[0].FinishReason != generation.FinishReasonContentFilter {
		t.Fatalf("refusal events=%+v err=%v", refusalEvents, streamErr)
	}
	_, streamErr = collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "truncated", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	})
	requireTaskError(t, streamErr, "stream_truncated", false)
	_, streamErr = collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "trailing-no-blank", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	})
	requireTaskError(t, streamErr, "stream_truncated", false)
	_, streamErr = collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "stream-error", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	})
	requireTaskError(t, streamErr, "text_stream_error_detail", false)
	var taskErr *generation.TaskError
	if !errors.As(streamErr, &taskErr) || taskErr.Params["detail"] != "bad key [REDACTED]" {
		t.Fatalf("stream error detail = %+v", taskErr)
	}

	recorder.mu.Lock()
	recorder.requests = nil
	recorder.mu.Unlock()
	if _, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "completed", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
		ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortOff, MaxOutputTokens: 1024,
	}); streamErr != nil {
		t.Fatalf("reasoning off stream error: %v", streamErr)
	}
	payload = decodeRequestJSON(t, recorder.snapshot()[0].Body)
	thinking, _ := payload["thinking"].(map[string]any)
	if thinking["type"] != "disabled" || payload["max_tokens"] != float64(1024) {
		t.Fatalf("reasoning off payload = %+v", payload)
	}

	recorder.mu.Lock()
	recorder.requests = nil
	recorder.mu.Unlock()
	if _, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "completed", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
		ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortHigh, MaxOutputTokens: 0,
	}); streamErr != nil {
		t.Fatalf("reasoning high stream error: %v", streamErr)
	}
	payload = decodeRequestJSON(t, recorder.snapshot()[0].Body)
	thinking, _ = payload["thinking"].(map[string]any)
	maxTokens, _ := payload["max_tokens"].(float64)
	budget, _ := thinking["budget_tokens"].(float64)
	if thinking["type"] != "enabled" || budget != 16384 || maxTokens <= budget {
		t.Fatalf("reasoning high payload = %+v", payload)
	}

	for _, tc := range []struct {
		name              string
		effort            generation.ReasoningEffort
		maxOutputTokens   int
		wantMaxTokens     float64
		wantEnabled       bool
		wantBudgetAtLeast float64
		wantBudgetAtMost  float64
		wantBudgetExact   float64
	}{
		{name: "medium_keeps_cap", effort: generation.ReasoningEffortMedium, maxOutputTokens: 12000, wantMaxTokens: 12000, wantEnabled: true, wantBudgetExact: 8192},
		{name: "high_clamps_under_cap", effort: generation.ReasoningEffortHigh, maxOutputTokens: 4096, wantMaxTokens: 4096, wantEnabled: true, wantBudgetAtLeast: 1024, wantBudgetAtMost: 4096},
		{name: "low_clamps_under_cap", effort: generation.ReasoningEffortLow, maxOutputTokens: 2048, wantMaxTokens: 2048, wantEnabled: true, wantBudgetExact: 1024},
		{name: "cap_too_small_disables_thinking", effort: generation.ReasoningEffortHigh, maxOutputTokens: 1024, wantMaxTokens: 1024, wantEnabled: false},
	} {
		recorder.mu.Lock()
		recorder.requests = nil
		recorder.mu.Unlock()
		if _, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
			ModelID: "completed", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
			ReasoningEnabled: true, ReasoningEffort: tc.effort, MaxOutputTokens: tc.maxOutputTokens,
		}); streamErr != nil {
			t.Fatalf("%s stream error: %v", tc.name, streamErr)
		}
		payload = decodeRequestJSON(t, recorder.snapshot()[0].Body)
		if payload["max_tokens"] != tc.wantMaxTokens {
			t.Fatalf("%s max_tokens = %+v, want %v", tc.name, payload["max_tokens"], tc.wantMaxTokens)
		}
		thinking, _ = payload["thinking"].(map[string]any)
		if tc.wantEnabled {
			if thinking["type"] != "enabled" {
				t.Fatalf("%s thinking = %+v", tc.name, thinking)
			}
			budget, _ = thinking["budget_tokens"].(float64)
			if budget >= tc.wantMaxTokens || budget < 1024 {
				t.Fatalf("%s budget = %v, max_tokens = %v", tc.name, budget, tc.wantMaxTokens)
			}
			if tc.wantBudgetExact > 0 && budget != tc.wantBudgetExact {
				t.Fatalf("%s budget = %v, want %v", tc.name, budget, tc.wantBudgetExact)
			}
			if tc.wantBudgetAtLeast > 0 && budget < tc.wantBudgetAtLeast {
				t.Fatalf("%s budget = %v, want >= %v", tc.name, budget, tc.wantBudgetAtLeast)
			}
			if tc.wantBudgetAtMost > 0 && budget > tc.wantBudgetAtMost-1024 {
				t.Fatalf("%s budget = %v leaves insufficient output headroom", tc.name, budget)
			}
		} else if thinking["type"] != "disabled" {
			t.Fatalf("%s thinking = %+v, want disabled", tc.name, thinking)
		}
	}

	v1Server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		recorder.add(request)
		if request.URL.Path != "/v1/messages" {
			writer.WriteHeader(http.StatusNotFound)
			return
		}
		writer.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(writer, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n")
		_, _ = io.WriteString(writer, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
	}))
	defer v1Server.Close()
	v1Conn := generation.Connection{BaseURL: v1Server.URL + "/v1", APIKey: "sk-secret", Client: v1Server.Client()}
	recorder.mu.Lock()
	recorder.requests = nil
	recorder.mu.Unlock()
	if _, streamErr := collectStream(t, protocol, v1Conn, generation.LLMRequest{
		ModelID: "completed", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	}); streamErr != nil || len(recorder.snapshot()) != 1 || recorder.snapshot()[0].Path != "/v1/messages" {
		t.Fatalf("v1 base path error=%v requests=%+v", streamErr, recorder.snapshot())
	}

	prober, ok := protocol.(generation.Prober)
	if !ok {
		t.Fatal("anthropic_messages does not implement Prober")
	}
	if prober.ProbeSpec().ProbeKey != "llm:anthropic_models" {
		t.Fatalf("ProbeKey = %q", prober.ProbeSpec().ProbeKey)
	}
	recorder.mu.Lock()
	recorder.requests = nil
	recorder.mu.Unlock()
	probeResult := prober.Ping(context.Background(), conn)
	if probeResult.Status != generation.ProbeStatusPassed {
		t.Fatalf("probe result = %+v", probeResult)
	}
	probeRequests := recorder.snapshot()
	if len(probeRequests) != 1 || probeRequests[0].Method != http.MethodGet || probeRequests[0].Path != "/v1/models" ||
		probeRequests[0].Header.Get("x-api-key") != "sk-secret" || probeRequests[0].Header.Get("Authorization") != "" {
		t.Fatalf("probe requests = %+v", probeRequests)
	}
}
