package llm_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestGoogleGeminiStreamPayloadAndFinishReasons(t *testing.T) {
	t.Parallel()
	recorder := &llmRecorder{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body := recorder.add(request)
		if request.Method == http.MethodGet && request.URL.Path == "/v1beta/models" {
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"models":[]}`)
			return
		}
		if request.Method != http.MethodPost ||
			request.URL.Path != "/v1beta/models/gemini-2.5-pro:streamGenerateContent" ||
			request.URL.Query().Get("alt") != "sse" {
			writer.WriteHeader(http.StatusNotFound)
			return
		}
		var payload struct {
			Contents []struct {
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"contents"`
		}
		_ = json.Unmarshal(body, &payload)
		prompt := ""
		if len(payload.Contents) > 0 && len(payload.Contents[0].Parts) > 0 {
			prompt = payload.Contents[0].Parts[0].Text
		}
		writer.Header().Set("Content-Type", "text/event-stream")
		switch prompt {
		case "completed":
			_, _ = io.WriteString(writer, ": keepalive\n\n")
			_, _ = io.WriteString(writer, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"think\",\"thought\":true}]}}]}\n\n")
			_, _ = io.WriteString(writer, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hello\"}]}}]}\n\n")
			_, _ = io.WriteString(writer, "data: {\"candidates\":[{\"content\":{\"parts\":[]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":8,\"candidatesTokenCount\":5,\"thoughtsTokenCount\":2}}\n\n")
		case "length":
			_, _ = io.WriteString(writer, "data: {\"candidates\":[{\"finishReason\":\"MAX_TOKENS\"}]}\n\n")
		case "safety":
			_, _ = io.WriteString(writer, "data: {\"candidates\":[{\"finishReason\":\"SAFETY\"}]}\n\n")
		case "blocked":
			_, _ = io.WriteString(writer, "data: {\"promptFeedback\":{\"blockReason\":\"PROHIBITED_CONTENT\"}}\n\n")
		case "truncated":
			_, _ = io.WriteString(writer, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"partial\"}]}}]}\n\n")
		case "other":
			_, _ = io.WriteString(writer, "data: {\"candidates\":[{\"finishReason\":\"OTHER\"}]}\n\n")
		}
	}))
	defer server.Close()

	reg := newTestRegistry(t)
	protocol, err := reg.ResolveLLM(generation.BindingLLMGoogleGemini)
	if err != nil {
		t.Fatalf("resolve google_gemini: %v", err)
	}
	conn := generation.Connection{BaseURL: server.URL, APIKey: "sk-secret", Client: server.Client()}

	request := generation.LLMRequest{
		ModelID: "models/gemini-2.5-pro",
		Messages: []generation.LLMMessage{
			{Role: "system", Text: "sys"},
			{
				Role: "user", Text: "completed",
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
	if done.FinishReason != generation.FinishReasonStop || done.Usage == nil ||
		done.Usage.InputTokens != 8 || done.Usage.OutputTokens != 5 || done.Usage.ReasoningTokens != 2 {
		t.Fatalf("done = %+v usage=%+v", done, done.Usage)
	}
	requests := recorder.snapshot()
	if len(requests) != 1 {
		t.Fatalf("requests = %d", len(requests))
	}
	if requests[0].Header.Get("x-goog-api-key") != "sk-secret" {
		t.Fatalf("x-goog-api-key = %q", requests[0].Header.Get("x-goog-api-key"))
	}
	if got := requests[0].Header.Get("Authorization"); got != "" {
		t.Fatalf("Authorization must be omitted, got %q", got)
	}
	payload := decodeRequestJSON(t, requests[0].Body)
	for _, forbidden := range []string{"generationConfig", "temperature", "top_p"} {
		if _, exists := payload[forbidden]; exists {
			t.Fatalf("payload contains unexpected %q: %+v", forbidden, payload)
		}
	}
	systemInstruction, _ := payload["systemInstruction"].(map[string]any)
	systemParts, _ := systemInstruction["parts"].([]any)
	if len(systemParts) != 1 {
		t.Fatalf("systemInstruction = %+v", payload["systemInstruction"])
	}
	systemPart, _ := systemParts[0].(map[string]any)
	if systemPart["text"] != "sys" {
		t.Fatalf("system part = %+v", systemPart)
	}
	contents, _ := payload["contents"].([]any)
	if len(contents) != 1 {
		t.Fatalf("contents = %+v", payload["contents"])
	}
	content, _ := contents[0].(map[string]any)
	if content["role"] != "user" {
		t.Fatalf("content role = %+v", content["role"])
	}
	parts, _ := content["parts"].([]any)
	if len(parts) != 2 {
		t.Fatalf("parts = %+v", content["parts"])
	}
	textPart, _ := parts[0].(map[string]any)
	if textPart["text"] != "completed" {
		t.Fatalf("text part = %+v", textPart)
	}
	imagePart, _ := parts[1].(map[string]any)
	inline, _ := imagePart["inlineData"].(map[string]any)
	wantData := base64.StdEncoding.EncodeToString([]byte("pngdata"))
	if inline["mimeType"] != "image/png" || inline["data"] != wantData {
		t.Fatalf("inlineData = %+v", imagePart)
	}

	cases := []struct {
		prompt string
		want   generation.FinishReason
	}{
		{"length", generation.FinishReasonLength},
		{"safety", generation.FinishReasonContentFilter},
		{"blocked", generation.FinishReasonContentFilter},
	}
	for _, tc := range cases {
		events, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
			ModelID: "gemini-2.5-pro", Messages: []generation.LLMMessage{{Role: "user", Text: tc.prompt}},
		})
		if streamErr != nil || len(events) != 1 || events[0].Kind != generation.EventDone || events[0].FinishReason != tc.want {
			t.Fatalf("%s events=%+v err=%v", tc.prompt, events, streamErr)
		}
	}
	_, streamErr = collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "gemini-2.5-pro", Messages: []generation.LLMMessage{{Role: "user", Text: "truncated"}},
	})
	requireTaskError(t, streamErr, "stream_truncated", false)
	otherEvents, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "gemini-2.5-pro", Messages: []generation.LLMMessage{{Role: "user", Text: "other"}},
	})
	if streamErr != nil || len(otherEvents) != 1 || otherEvents[0].Kind != generation.EventDone ||
		otherEvents[0].FinishReason != generation.FinishReasonOther {
		t.Fatalf("other events=%+v err=%v", otherEvents, streamErr)
	}

	recorder.mu.Lock()
	recorder.requests = nil
	recorder.mu.Unlock()
	if _, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "gemini-2.5-pro", Messages: []generation.LLMMessage{{Role: "user", Text: "completed"}},
		ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortOff, MaxOutputTokens: 0,
	}); streamErr != nil {
		t.Fatalf("reasoning off stream error: %v", streamErr)
	}
	payload = decodeRequestJSON(t, recorder.snapshot()[0].Body)
	if _, exists := payload["generationConfig"]; exists {
		t.Fatalf("reasoning off with zero max tokens must omit generationConfig: %+v", payload)
	}

	recorder.mu.Lock()
	recorder.requests = nil
	recorder.mu.Unlock()
	if _, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
		ModelID: "gemini-2.5-pro", Messages: []generation.LLMMessage{{Role: "user", Text: "completed"}},
		ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortOff, MaxOutputTokens: 256,
	}); streamErr != nil {
		t.Fatalf("reasoning off with max tokens stream error: %v", streamErr)
	}
	payload = decodeRequestJSON(t, recorder.snapshot()[0].Body)
	config, _ := payload["generationConfig"].(map[string]any)
	if config["maxOutputTokens"] != float64(256) {
		t.Fatalf("reasoning off maxOutputTokens = %+v", config)
	}
	if _, hasThinking := config["thinkingConfig"]; hasThinking {
		t.Fatalf("reasoning off must omit thinkingConfig: %+v", config)
	}

	for _, tc := range []struct {
		effort    generation.ReasoningEffort
		wantLevel string
	}{
		{generation.ReasoningEffortMinimal, "MINIMAL"},
		{generation.ReasoningEffortLow, "LOW"},
		{generation.ReasoningEffortMedium, "MEDIUM"},
		{generation.ReasoningEffortHigh, "HIGH"},
		{generation.ReasoningEffortXHigh, "XHIGH"},
		{generation.ReasoningEffortMax, "MAX"},
	} {
		recorder.mu.Lock()
		recorder.requests = nil
		recorder.mu.Unlock()
		if _, streamErr := collectStream(t, protocol, conn, generation.LLMRequest{
			ModelID: "gemini-2.5-pro", Messages: []generation.LLMMessage{{Role: "user", Text: "completed"}},
			ReasoningEnabled: true, ReasoningEffort: tc.effort, MaxOutputTokens: 256,
		}); streamErr != nil {
			t.Fatalf("reasoning %s stream error: %v", tc.effort, streamErr)
		}
		payload = decodeRequestJSON(t, recorder.snapshot()[0].Body)
		config, _ = payload["generationConfig"].(map[string]any)
		thinking, _ := config["thinkingConfig"].(map[string]any)
		if thinking["includeThoughts"] != true || thinking["thinkingLevel"] != tc.wantLevel || config["maxOutputTokens"] != float64(256) {
			t.Fatalf("reasoning %s generationConfig = %+v, want thinkingLevel=%s", tc.effort, config, tc.wantLevel)
		}
		if _, hasLegacyBudget := thinking["thinkingBudget"]; hasLegacyBudget {
			t.Fatalf("reasoning %s must not include legacy thinkingBudget: %+v", tc.effort, thinking)
		}
	}

	prober, ok := protocol.(generation.Prober)
	if !ok {
		t.Fatal("google_gemini does not implement Prober")
	}
	if prober.ProbeSpec().ProbeKey != "llm:google_gemini_models" {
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
	if len(probeRequests) != 1 || probeRequests[0].Method != http.MethodGet || probeRequests[0].Path != "/v1beta/models" ||
		probeRequests[0].Header.Get("x-goog-api-key") != "sk-secret" || probeRequests[0].Header.Get("Authorization") != "" {
		t.Fatalf("probe requests = %+v", probeRequests)
	}
}
