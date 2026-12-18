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

func requireTaskError(t *testing.T, err error, code string, retryable bool) {
	t.Helper()
	var taskErr *generation.TaskError
	if !errors.As(err, &taskErr) {
		t.Fatalf("error = %v, want *TaskError", err)
	}
	if taskErr.Code != code || taskErr.Retryable != retryable {
		t.Fatalf("TaskError = %+v, want code=%s retryable=%v", taskErr, code, retryable)
	}
}

func TestOpenAIResponsesStreamPayloadAndIncomplete(t *testing.T) {
	t.Parallel()
	recorder := &llmRecorder{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body := recorder.add(request)
		if request.Method != http.MethodPost || request.URL.Path != "/v1/responses" {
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
			_, _ = io.WriteString(writer, ": keepalive\n\n")
			_, _ = io.WriteString(writer, "event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"think\"}\n\n")
			_, _ = io.WriteString(writer, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n")
			_, _ = io.WriteString(writer, "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":5,\"output_tokens\":6,\"output_tokens_details\":{\"reasoning_tokens\":2}}}}\n\n")
		case "incomplete-length":
			_, _ = io.WriteString(writer, "event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"usage\":{\"input_tokens\":1,\"output_tokens\":2}}}\n\n")
		case "incomplete-filter":
			_, _ = io.WriteString(writer, "event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"content_filter\"}}}\n\n")
		case "incomplete-other":
			_, _ = io.WriteString(writer, "event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"unexpected\"}}}\n\n")
		case "truncated":
			_, _ = io.WriteString(writer, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n")
		}
	}))
	defer server.Close()

	reg := newTestRegistry(t)
	protocol, err := reg.ResolveLLM(generation.BindingLLMOpenAIResponses)
	if err != nil {
		t.Fatalf("resolve openai_responses: %v", err)
	}
	conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-test", Client: server.Client()}

	baseRequest := generation.LLMRequest{
		ModelID: "completed",
		Messages: []generation.LLMMessage{{
			Role: "user", Text: "look",
			Images: []generation.TextImageAttachment{{MIMEType: "image/png", Data: []byte("pngdata")}},
		}},
		ReasoningEnabled: false,
		MaxOutputTokens:  0,
	}
	events, streamErr := collectStream(t, protocol, conn, baseRequest)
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
	if events[3].FinishReason != generation.FinishReasonStop || events[3].Usage == nil ||
		events[3].Usage.InputTokens != 5 || events[3].Usage.OutputTokens != 6 || events[3].Usage.ReasoningTokens != 2 {
		t.Fatalf("done = %+v usage=%+v", events[3], events[3].Usage)
	}
	requests := recorder.snapshot()
	if len(requests) != 1 {
		t.Fatalf("requests = %d", len(requests))
	}
	if requests[0].Header.Get("Authorization") != "Bearer sk-test" {
		t.Fatalf("Authorization = %q", requests[0].Header.Get("Authorization"))
	}
	payload := decodeRequestJSON(t, requests[0].Body)
	for _, forbidden := range []string{"temperature", "top_p", "max_output_tokens", "reasoning"} {
		if _, exists := payload[forbidden]; exists {
			t.Fatalf("payload contains unexpected %q: %+v", forbidden, payload)
		}
	}
	input, _ := payload["input"].([]any)
	if len(input) != 1 {
		t.Fatalf("input = %+v", payload["input"])
	}
	message, _ := input[0].(map[string]any)
	content, _ := message["content"].([]any)
	if len(content) != 2 {
		t.Fatalf("content = %+v", message["content"])
	}
	textPart, _ := content[0].(map[string]any)
	if textPart["type"] != "input_text" || textPart["text"] != "look" {
		t.Fatalf("text part = %+v", textPart)
	}
	imagePart, _ := content[1].(map[string]any)
	wantURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("pngdata"))
	if imagePart["type"] != "input_image" || imagePart["image_url"] != wantURL {
		t.Fatalf("image part = %+v", imagePart)
	}

	lengthEvents, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "incomplete-length", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	})
	if streamErr != nil || len(lengthEvents) != 1 || lengthEvents[0].Kind != generation.EventDone ||
		lengthEvents[0].FinishReason != generation.FinishReasonLength || lengthEvents[0].Usage == nil {
		t.Fatalf("incomplete length events=%+v err=%v", lengthEvents, streamErr)
	}
	filterEvents, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "incomplete-filter", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	})
	if streamErr != nil || len(filterEvents) != 1 || filterEvents[0].Kind != generation.EventDone ||
		filterEvents[0].FinishReason != generation.FinishReasonContentFilter {
		t.Fatalf("incomplete filter events=%+v err=%v", filterEvents, streamErr)
	}
	_, streamErr = collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "incomplete-other", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	})
	requireTaskError(t, streamErr, "text_stream_incomplete", false)
	_, streamErr = collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "truncated", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
	})
	requireTaskError(t, streamErr, "stream_truncated", false)

	recorder.mu.Lock()
	recorder.requests = nil
	recorder.mu.Unlock()
	if _, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "completed", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
		ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortOff, MaxOutputTokens: 128,
	}); streamErr != nil {
		t.Fatalf("reasoning off stream error: %v", streamErr)
	}
	reasoningRequests := recorder.snapshot()
	payload = decodeRequestJSON(t, reasoningRequests[0].Body)
	reasoning, _ := payload["reasoning"].(map[string]any)
	if reasoning["effort"] != "none" || payload["max_output_tokens"] != float64(128) {
		t.Fatalf("reasoning off payload = %+v", payload)
	}
	if _, hasSummary := reasoning["summary"]; hasSummary {
		t.Fatalf("reasoning off payload has summary: %+v", reasoning)
	}

	for _, effort := range []generation.ReasoningEffort{
		generation.ReasoningEffortMinimal,
		generation.ReasoningEffortLow,
		generation.ReasoningEffortMedium,
		generation.ReasoningEffortHigh,
		generation.ReasoningEffortXHigh,
		generation.ReasoningEffortMax,
	} {
		recorder.mu.Lock()
		recorder.requests = nil
		recorder.mu.Unlock()
		if _, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
			ModelID: "completed", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
			ReasoningEnabled: true, ReasoningEffort: effort, MaxOutputTokens: 128,
		}); streamErr != nil {
			t.Fatalf("reasoning %s stream error: %v", effort, streamErr)
		}
		payload = decodeRequestJSON(t, recorder.snapshot()[0].Body)
		reasoning, _ = payload["reasoning"].(map[string]any)
		if reasoning["effort"] != string(effort) || reasoning["summary"] != "auto" {
			t.Fatalf("reasoning %s payload = %+v", effort, reasoning)
		}
	}

	prober, ok := protocol.(generation.Prober)
	if !ok {
		t.Fatal("openai_responses does not implement Prober")
	}
	if prober.ProbeSpec().ProbeKey != "llm:openai_models" {
		t.Fatalf("ProbeKey = %q", prober.ProbeSpec().ProbeKey)
	}
	recorder.mu.Lock()
	recorder.requests = nil
	recorder.mu.Unlock()
	probeResult := prober.Ping(context.Background(), conn)
	_ = probeResult
	probeRequests := recorder.snapshot()
	if len(probeRequests) != 1 || probeRequests[0].Method != http.MethodGet || probeRequests[0].Path != "/v1/models" {
		t.Fatalf("probe requests = %+v", probeRequests)
	}
}
