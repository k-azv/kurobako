package conformance_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/conformance"
	"github.com/k-azv/kurobako/internal/platform"
)

type fakeLLMBehavior struct {
	rawClient       bool
	forbiddenKeys   bool
	legacyBudgetKey bool
	reasoningLeak   bool
	probePost       bool
}

type fakeLLMProtocol struct {
	spec     generation.LLMProtocolSpec
	behavior fakeLLMBehavior
}

func (protocol *fakeLLMProtocol) Spec() generation.LLMProtocolSpec {
	return protocol.spec
}

func (protocol *fakeLLMProtocol) ProbeSpec() generation.ProbeSpec {
	return generation.ProbeSpec{ProbeKey: "fake:probe", Label: "Fake Probe"}
}

func (protocol *fakeLLMProtocol) clientFor(conn generation.Connection) *http.Client {
	if protocol.behavior.rawClient {
		return conn.Client
	}
	return platform.WrapCredentialScopedClient(conn.Client, platform.CredentialScope{BaseURL: conn.BaseURL})
}

func (protocol *fakeLLMProtocol) Ping(ctx context.Context, conn generation.Connection) generation.ProbeResult {
	method := http.MethodGet
	var body io.Reader
	if protocol.behavior.probePost {
		method = http.MethodPost
		body = bytes.NewReader([]byte(`{}`))
	}
	request, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(conn.BaseURL, "/")+"/v1/models", body)
	if err != nil {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: err}
	}
	request.Header.Set("Authorization", "Bearer "+conn.APIKey)
	response, err := protocol.clientFor(conn).Do(request)
	if err != nil {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: err}
	}
	defer response.Body.Close()
	switch {
	case response.StatusCode >= 200 && response.StatusCode < 300:
		return generation.ProbeResult{Status: generation.ProbeStatusPassed}
	case response.StatusCode == http.StatusNotFound || response.StatusCode == http.StatusMethodNotAllowed || response.StatusCode == http.StatusNotImplemented:
		return generation.ProbeResult{Status: generation.ProbeStatusUnsupported}
	default:
		return generation.ProbeResult{Status: generation.ProbeStatusFailed}
	}
}

func (protocol *fakeLLMProtocol) Stream(ctx context.Context, conn generation.Connection, request generation.LLMRequest) iter.Seq2[generation.StreamEvent, error] {
	return func(yield func(generation.StreamEvent, error) bool) {
		messages := make([]map[string]any, 0, len(request.Messages))
		for _, message := range request.Messages {
			images := make([]map[string]any, 0, len(message.Images))
			for _, image := range message.Images {
				images = append(images, map[string]any{
					"mime_type": image.MIMEType, "data": base64.StdEncoding.EncodeToString(image.Data),
				})
			}
			messages = append(messages, map[string]any{"role": message.Role, "text": message.Text, "images": images})
		}
		payload := map[string]any{"model": request.ModelID, "messages": messages}
		if request.ReasoningEnabled {
			payload["reasoning"] = map[string]any{"effort": string(request.ReasoningEffort)}
		} else if protocol.behavior.reasoningLeak {
			payload["reasoning"] = map[string]any{"effort": "none"}
		}
		if request.MaxOutputTokens > 0 {
			payload["max_output_tokens"] = request.MaxOutputTokens
		}
		if protocol.behavior.forbiddenKeys {
			payload["temperature"] = 0.7
			payload["top_p"] = 0.9
		}
		if protocol.behavior.legacyBudgetKey {
			payload["thinking"] = map[string]any{"type": "enabled", "budget_tokens": 4096}
		}
		encoded, err := json.Marshal(payload)
		if err != nil {
			yield(generation.StreamEvent{}, err)
			return
		}
		httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(conn.BaseURL, "/")+"/v1/chat", bytes.NewReader(encoded))
		if err != nil {
			yield(generation.StreamEvent{}, err)
			return
		}
		httpRequest.Header.Set("Content-Type", "application/json")
		httpRequest.Header.Set("Authorization", "Bearer "+conn.APIKey)
		response, err := protocol.clientFor(conn).Do(httpRequest)
		if err != nil {
			yield(generation.StreamEvent{}, err)
			return
		}
		defer response.Body.Close()
		if response.StatusCode == http.StatusTooManyRequests {
			var envelope struct {
				Error struct {
					Type string `json:"type"`
				} `json:"error"`
			}
			_ = json.NewDecoder(response.Body).Decode(&envelope)
			if envelope.Error.Type == "insufficient_quota" {
				yield(generation.StreamEvent{}, &generation.TaskError{
					Code: "insufficient_balance", Retryable: false, Disposition: generation.FailureRejected,
				})
				return
			}
			yield(generation.StreamEvent{}, &generation.TaskError{
				Code: "rate_limited", Retryable: true, RetryAfter: time.Second,
			})
			return
		}
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			code := "text_http_error"
			retryable := false
			if response.StatusCode >= 500 {
				code = "remote_server_error"
				retryable = true
			}
			yield(generation.StreamEvent{}, &generation.TaskError{Code: code, Retryable: retryable})
			return
		}
		if strings.Contains(response.Header.Get("Content-Type"), "application/json") {
			yield(generation.StreamEvent{}, &generation.TaskError{Code: "text_api_error", Retryable: false, Disposition: generation.FailureRejected})
			return
		}
		scanner := bufio.NewScanner(response.Body)
		event := ""
		data := ""
		sawDone := false
		flush := func() (bool, bool) {
			if event == "" {
				return true, false
			}
			currentEvent, currentData := event, data
			event, data = "", ""
			switch currentEvent {
			case "text":
				return yield(generation.StreamEvent{Kind: generation.EventTextDelta, Text: currentData}, nil), false
			case "reasoning":
				return yield(generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: currentData}, nil), false
			case "keepalive":
				return yield(generation.StreamEvent{Kind: generation.EventKeepalive}, nil), false
			case "done":
				sawDone = true
				return yield(generation.StreamEvent{
					Kind: generation.EventDone, FinishReason: fakeFinishReason(currentData),
					Usage: &generation.TokenUsage{InputTokens: 1, OutputTokens: 2},
				}, nil), false
			default:
				return true, false
			}
		}
		for scanner.Scan() {
			line := scanner.Text()
			if line == "" {
				keepGoing, stop := flush()
				if stop || !keepGoing {
					return
				}
				continue
			}
			if strings.HasPrefix(line, "event: ") {
				event = strings.TrimSpace(strings.TrimPrefix(line, "event: "))
			} else if strings.HasPrefix(line, "data: ") {
				data = strings.TrimPrefix(line, "data: ")
			}
		}
		if !sawDone {
			yield(generation.StreamEvent{}, &generation.TaskError{Code: "stream_truncated", Retryable: false})
		}
	}
}

func fakeFinishReason(value string) generation.FinishReason {
	switch strings.TrimSpace(value) {
	case "stop":
		return generation.FinishReasonStop
	case "length":
		return generation.FinishReasonLength
	case "content_filter":
		return generation.FinishReasonContentFilter
	case "tool_calls":
		return generation.FinishReasonToolCalls
	default:
		return generation.FinishReasonOther
	}
}

func fakeLLMHandler() http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/v1/models" {
			if !strings.HasPrefix(request.Header.Get("Authorization"), "Bearer ") {
				writer.WriteHeader(http.StatusUnauthorized)
				return
			}
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(writer, `{"data":[]}`)
			return
		}
		if request.Method != http.MethodPost || request.URL.Path != "/v1/chat" {
			writer.WriteHeader(http.StatusNotFound)
			return
		}
		if !strings.HasPrefix(request.Header.Get("Authorization"), "Bearer ") {
			writer.WriteHeader(http.StatusUnauthorized)
			return
		}
		var body struct {
			Model string `json:"model"`
		}
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		switch body.Model {
		case "text-ok":
			writer.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(writer, "event: text\ndata: hello\n\nevent: keepalive\ndata: \n\nevent: done\ndata: stop\n\n")
		case "reason-images":
			writer.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(writer, "event: reasoning\ndata: think\n\nevent: text\ndata: see\n\nevent: done\ndata: stop\n\n")
		case "truncate":
			writer.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(writer, "event: text\ndata: partial\n\n")
		case "quota":
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(writer, `{"error":{"type":"insufficient_quota"}}`)
		case "rate-limit":
			writer.Header().Set("Content-Type", "application/json")
			writer.Header().Set("Retry-After", "3")
			writer.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(writer, `{"error":{"type":"rate_limit_exceeded"}}`)
		default:
			writer.WriteHeader(http.StatusNotFound)
		}
	})
}

func checkLLMStreamError(code string, retryable bool) func(conformance.LLMCaseResult) error {
	return func(result conformance.LLMCaseResult) error {
		var taskErr *generation.TaskError
		if !errors.As(result.Err, &taskErr) {
			return fmt.Errorf("err = %v, want *TaskError", result.Err)
		}
		if taskErr.Code != code || taskErr.Retryable != retryable {
			return fmt.Errorf("TaskError = %+v, want code %s retryable=%v", taskErr, code, retryable)
		}
		return nil
	}
}

func fakeLLMCases() []conformance.LLMProtocolCase {
	return []conformance.LLMProtocolCase{
		{
			Name: "text zero max tokens",
			Request: generation.LLMRequest{
				ModelID: "text-ok", Messages: []generation.LLMMessage{{Role: "user", Text: "hi"}},
				ReasoningEnabled: false, MaxOutputTokens: 0,
			},
		},
		{
			Name: "reasoning off images",
			Request: generation.LLMRequest{
				ModelID: "reason-images", Messages: []generation.LLMMessage{{
					Role: "user", Text: "look", Images: []generation.TextImageAttachment{{MIMEType: "image/png", Data: []byte("pngdata")}},
				}},
				ReasoningEnabled: true, ReasoningEffort: generation.ReasoningEffortOff, MaxOutputTokens: 256,
			},
		},
		{
			Name: "truncated stream",
			Request: generation.LLMRequest{
				ModelID: "truncate", Messages: []generation.LLMMessage{{Role: "user", Text: "cut"}},
				ReasoningEnabled: false, MaxOutputTokens: 64,
			},
			Check: checkLLMStreamError("stream_truncated", false),
		},
		{
			Name: "quota exhausted",
			Request: generation.LLMRequest{
				ModelID: "quota", Messages: []generation.LLMMessage{{Role: "user", Text: "pay"}},
				ReasoningEnabled: false, MaxOutputTokens: 64,
			},
			Check: checkLLMStreamError("insufficient_balance", false),
		},
		{
			Name: "rate limited",
			Request: generation.LLMRequest{
				ModelID: "rate-limit", Messages: []generation.LLMMessage{{Role: "user", Text: "wait"}},
				ReasoningEnabled: false, MaxOutputTokens: 64,
			},
			Check: checkLLMStreamError("rate_limited", true),
		},
	}
}

func fakeLLMConfig() conformance.LLMSuiteConfig {
	return conformance.LLMSuiteConfig{
		Handler: fakeLLMHandler(),
		ProtocolChecks: map[string][]conformance.LLMProtocolCase{
			"llm/fake_chat": fakeLLMCases(),
		},
	}
}

type fakeTextLookup map[string]generation.TextModelMetadata

func (lookup fakeTextLookup) LookupTextModel(modelID string) (generation.TextModelMetadata, bool) {
	metadata, ok := lookup[modelID]
	return metadata, ok
}

func (lookup fakeTextLookup) LookupExactTextModel(canonicalID string) (generation.TextModelMetadata, generation.TextCatalogSource, bool) {
	metadata, ok := lookup[canonicalID]
	return metadata, generation.TextCatalogSourceEmbedded, ok
}

func (lookup fakeTextLookup) ListTextModelReferences() []generation.TextModelReference {
	references := make([]generation.TextModelReference, 0, len(lookup))
	for id, metadata := range lookup {
		references = append(references, generation.TextModelReference{ID: id, Name: metadata.DisplayName})
	}
	return references
}

func newFakeLLMRegistry(t *testing.T, behavior fakeLLMBehavior, lookup map[string]generation.TextModelMetadata) *generation.Registry {
	t.Helper()
	reg := generation.NewRegistry()
	protocol := &fakeLLMProtocol{
		spec:     generation.LLMProtocolSpec{ProtocolID: "fake_chat", DisplayName: "Fake Chat"},
		behavior: behavior,
	}
	if err := reg.RegisterLLMProtocol(protocol); err != nil {
		t.Fatalf("register llm protocol: %v", err)
	}
	if lookup != nil {
		if err := reg.RegisterTextMetadataLookup(fakeTextLookup(lookup)); err != nil {
			t.Fatalf("register lookup: %v", err)
		}
	}
	return reg
}

func runFakeLLM(t *testing.T, behavior fakeLLMBehavior, lookup map[string]generation.TextModelMetadata, mutate func(*conformance.LLMSuiteConfig)) string {
	t.Helper()
	reg := newFakeLLMRegistry(t, behavior, lookup)
	cfg := fakeLLMConfig()
	if mutate != nil {
		mutate(&cfg)
	}
	reporter := &spyReporter{}
	conformance.RunLLMSuite(reporter, reg, cfg)
	return reporter.join()
}

func TestLLMSuitePassesCompleteFakeProtocol(t *testing.T) {
	t.Parallel()
	lookup := map[string]generation.TextModelMetadata{
		"fake-model": {
			DisplayName:      "Fake Model",
			Vision:           true,
			Reasoning:        true,
			SupportedEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh, generation.ReasoningEffortMax},
			DefaultEffort:    generation.ReasoningEffortHigh,
			MaxOutputTokens:  4096,
		},
	}
	messages := runFakeLLM(t, fakeLLMBehavior{}, lookup, func(cfg *conformance.LLMSuiteConfig) {
		cfg.MetadataChecks = []conformance.TextMetadataCase{
			{Name: "found", ModelID: "fake-model", WantFound: true, WantMetadata: lookup["fake-model"]},
			{Name: "missing", ModelID: "unknown-model", WantFound: false},
		}
	})
	if strings.TrimSpace(messages) != "" {
		t.Fatalf("complete fake LLM failed conformance:\n%s", messages)
	}
}

func TestLLMSuiteBlocksMissingFixtureRegistration(t *testing.T) {
	t.Parallel()
	messages := runFakeLLM(t, fakeLLMBehavior{}, nil, func(cfg *conformance.LLMSuiteConfig) {
		cfg.ProtocolChecks = map[string][]conformance.LLMProtocolCase{}
	})
	requireFailure(t, messages, "missing LLM ProtocolChecks fixture registration for llm/fake_chat")
}

func TestLLMSuiteBlocksMissingCoverage(t *testing.T) {
	t.Parallel()
	messages := runFakeLLM(t, fakeLLMBehavior{}, nil, func(cfg *conformance.LLMSuiteConfig) {
		cases := fakeLLMCases()
		kept := make([]conformance.LLMProtocolCase, 0, len(cases))
		for _, protocolCase := range cases {
			if protocolCase.Name != "truncated stream" {
				kept = append(kept, protocolCase)
			}
		}
		cfg.ProtocolChecks["llm/fake_chat"] = kept
	})
	requireFailure(t, messages, "missing stream_truncated fixture coverage")
}

func TestLLMSuiteBlocksForbiddenSamplingFields(t *testing.T) {
	t.Parallel()
	messages := runFakeLLM(t, fakeLLMBehavior{forbiddenKeys: true}, nil, nil)
	requireFailure(t, messages, "forbidden field", "temperature", "top_p")
}

func TestLLMSuiteBlocksLegacyReasoningBudgetField(t *testing.T) {
	t.Parallel()
	messages := runFakeLLM(t, fakeLLMBehavior{legacyBudgetKey: true}, nil, nil)
	requireFailure(t, messages, "forbidden field", "budget_tokens")
}

func TestLLMSuiteBlocksReasoningFieldWhenDisabled(t *testing.T) {
	t.Parallel()
	messages := runFakeLLM(t, fakeLLMBehavior{reasoningLeak: true}, nil, nil)
	requireFailure(t, messages, "ReasoningEnabled=false outbound request contains reasoning field", "reasoning")
}

func TestLLMSuiteBlocksCredentialLeakOnRedirect(t *testing.T) {
	t.Parallel()
	messages := runFakeLLM(t, fakeLLMBehavior{rawClient: true}, nil, nil)
	requireFailure(t, messages, "credential header", "leaked to")
}

func TestLLMSuiteBlocksNonReadOnlyProber(t *testing.T) {
	t.Parallel()
	messages := runFakeLLM(t, fakeLLMBehavior{probePost: true}, nil, nil)
	requireFailure(t, messages, "Prober used non-read-only method POST")
}

func TestLLMSuiteBlocksMetadataMismatch(t *testing.T) {
	t.Parallel()
	lookup := map[string]generation.TextModelMetadata{
		"fake-model": {
			DisplayName:      "Fake Model",
			Vision:           true,
			Reasoning:        true,
			SupportedEfforts: []generation.ReasoningEffort{generation.ReasoningEffortLow, generation.ReasoningEffortHigh},
		},
	}
	messages := runFakeLLM(t, fakeLLMBehavior{}, lookup, func(cfg *conformance.LLMSuiteConfig) {
		cfg.MetadataChecks = []conformance.TextMetadataCase{{
			Name: "wrong metadata", ModelID: "fake-model", WantFound: true,
			WantMetadata: generation.TextModelMetadata{
				DisplayName:      "Fake Model",
				Vision:           true,
				Reasoning:        true,
				SupportedEfforts: []generation.ReasoningEffort{generation.ReasoningEffortOff, generation.ReasoningEffortLow},
			},
		}}
	})
	requireFailure(t, messages, "TextMetadataCase wrong metadata", "LookupTextModel")
}
