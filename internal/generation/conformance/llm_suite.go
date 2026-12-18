package conformance

import (
	"context"
	"errors"
	"net/http"
	"reflect"
	"slices"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

var forbiddenLLMRequestKeys = map[string]bool{
	"temperature": true, "top_p": true,
	"budget_tokens": true, "thinkingBudget": true,
}

var forbiddenReasoningPayloadKeys = map[string]bool{
	"reasoning": true, "reasoning_effort": true, "reasoningEffort": true,
	"thinking": true, "thinkingConfig": true, "enable_thinking": true, "enableThinking": true,
	"output_config": true,
}

type llmCoverage struct {
	kinds             map[generation.StreamEventKind]bool
	truncated         bool
	zeroMaxTokens     bool
	reasoningDisabled bool
	reasoningOff      bool
	images            bool
	quotaExhausted    bool
	rateLimited       bool
}

func checkLLMProtocol(t Reporter, harness *loopbackHarness, protocol generation.LLMProtocol, cfg LLMSuiteConfig) {
	binding := generation.LLMBinding(protocol.Spec().ProtocolID).String()
	cases := cfg.ProtocolChecks[binding]
	if len(cases) == 0 {
		return
	}
	coverage := llmCoverage{kinds: map[generation.StreamEventKind]bool{}}
	ctx := context.Background()
	for index, protocolCase := range cases {
		label := ensureLabel(binding+" case", protocolCase.Name, index)
		for _, message := range protocolCase.Request.Messages {
			for _, image := range message.Images {
				if strings.TrimSpace(image.MIMEType) == "" || len(image.Data) == 0 {
					t.Errorf("conformance: %s: image attachment requires MIMEType and Data", label)
				}
			}
		}
		harness.setMode(harnessNormal)
		harness.reset()
		var events []generation.StreamEvent
		var streamErr error
		for event, err := range protocol.Stream(ctx, harness.connection(), protocolCase.Request) {
			if err != nil {
				streamErr = err
				break
			}
			events = append(events, event)
		}
		requests := harness.originRequests()
		result := LLMCaseResult{Events: events, Err: streamErr, Requests: requests}
		hasDone := false
		for _, event := range events {
			if !validStreamEventKind(event.Kind) {
				t.Errorf("conformance: %s: unknown stream event kind %q", label, event.Kind)
				continue
			}
			coverage.kinds[event.Kind] = true
			if event.Kind == generation.EventDone {
				hasDone = true
				if !validFinishReason(event.FinishReason) {
					t.Errorf("conformance: %s: invalid FinishReason %q", label, event.FinishReason)
				}
			}
		}
		for _, request := range requests {
			for _, key := range findForbiddenJSONKeys(request.Body, forbiddenLLMRequestKeys) {
				t.Errorf("conformance: %s: outbound request contains forbidden field %q", label, key)
			}
			if !protocolCase.Request.ReasoningEnabled {
				for _, key := range findForbiddenJSONKeys(request.Body, forbiddenReasoningPayloadKeys) {
					t.Errorf("conformance: %s: ReasoningEnabled=false outbound request contains reasoning field %q", label, key)
				}
			}
		}
		if protocolCase.Request.ReasoningEnabled {
			if protocolCase.Request.ReasoningEffort == generation.ReasoningEffortOff {
				coverage.reasoningOff = true
			}
		} else {
			coverage.reasoningDisabled = true
		}
		if protocolCase.Request.MaxOutputTokens <= 0 && streamErr == nil {
			coverage.zeroMaxTokens = true
		}
		if requestHasImages(protocolCase.Request) && len(requests) > 0 && streamErr == nil {
			coverage.images = true
		}
		if taskErr := taskErrorFrom(streamErr); taskErr != nil {
			switch {
			case taskErr.Code == "stream_truncated" && !taskErr.Retryable:
				coverage.truncated = true
			case taskErr.Code == "insufficient_balance" && !taskErr.Retryable:
				coverage.quotaExhausted = true
			case taskErr.Code == "rate_limited" && taskErr.Retryable:
				coverage.rateLimited = true
			}
		}
		if protocolCase.Check == nil {
			if streamErr != nil {
				t.Errorf("conformance: %s: Stream failed: %v", label, streamErr)
			} else if !hasDone {
				t.Errorf("conformance: %s: stream ended without EventDone", label)
			}
		} else if err := protocolCase.Check(result); err != nil {
			t.Errorf("conformance: %s: case assertion failed: %v", label, err)
		}
	}

	for _, kind := range []generation.StreamEventKind{
		generation.EventTextDelta, generation.EventReasoningDelta, generation.EventKeepalive, generation.EventDone,
	} {
		if !coverage.kinds[kind] {
			t.Errorf("conformance: %s: missing stream event coverage for %s", binding, kind)
		}
	}
	if !coverage.truncated {
		t.Errorf("conformance: %s: missing stream_truncated fixture coverage", binding)
	}
	if !coverage.zeroMaxTokens {
		t.Errorf("conformance: %s: missing MaxOutputTokens<=0 fallback coverage", binding)
	}
	if !coverage.reasoningDisabled {
		t.Errorf("conformance: %s: missing ReasoningEnabled=false coverage", binding)
	}
	if !coverage.reasoningOff {
		t.Errorf("conformance: %s: missing ReasoningEnabled=true ReasoningEffort=off coverage", binding)
	}
	if !coverage.images {
		t.Errorf("conformance: %s: missing multimodal image fixture coverage", binding)
	}
	if !coverage.quotaExhausted {
		t.Errorf("conformance: %s: missing 429 insufficient_balance classification coverage", binding)
	}
	if !coverage.rateLimited {
		t.Errorf("conformance: %s: missing 429 rate_limited classification coverage", binding)
	}

	if prober, ok := protocol.(generation.Prober); ok {
		probeSpec := prober.ProbeSpec()
		if strings.TrimSpace(probeSpec.ProbeKey) == "" {
			t.Errorf("conformance: %s: Prober ProbeKey is empty", binding)
		}
		harness.setMode(harnessNormal)
		harness.reset()
		probeResult := prober.Ping(ctx, harness.connection())
		switch probeResult.Status {
		case generation.ProbeStatusPassed, generation.ProbeStatusFailed, generation.ProbeStatusUnsupported:
		default:
			t.Errorf("conformance: %s: invalid probe status %q", binding, probeResult.Status)
		}
		probeRequests := harness.originRequests()
		if len(probeRequests) == 0 {
			t.Errorf("conformance: %s: Prober emitted no read-only HTTP request", binding)
		}
		for _, request := range probeRequests {
			if request.Method != http.MethodGet && request.Method != http.MethodHead {
				t.Errorf("conformance: %s: Prober used non-read-only method %s", binding, request.Method)
			}
			if len(request.Body) != 0 {
				t.Errorf("conformance: %s: Prober emitted request body", binding)
			}
		}
	}

	firstCase := cases[0]
	verifyRedirectGuard(t, harness, binding+" credential guard", func(conn generation.Connection) {
		for _, err := range protocol.Stream(ctx, conn, firstCase.Request) {
			if err != nil {
				break
			}
		}
	})
}

func taskErrorFrom(err error) *generation.TaskError {
	if err == nil {
		return nil
	}
	var taskErr *generation.TaskError
	if errors.As(err, &taskErr) {
		return taskErr
	}
	return nil
}

func validStreamEventKind(kind generation.StreamEventKind) bool {
	return slices.Contains([]generation.StreamEventKind{
		generation.EventTextDelta, generation.EventReasoningDelta, generation.EventKeepalive, generation.EventDone,
	}, kind)
}

func validFinishReason(reason generation.FinishReason) bool {
	return slices.Contains([]generation.FinishReason{
		generation.FinishReasonStop, generation.FinishReasonLength, generation.FinishReasonContentFilter,
		generation.FinishReasonToolCalls, generation.FinishReasonOther,
	}, reason)
}

func requestHasImages(request generation.LLMRequest) bool {
	for _, message := range request.Messages {
		if len(message.Images) > 0 {
			return true
		}
	}
	return false
}

func checkTextMetadataCases(t Reporter, reg *generation.Registry, cases []TextMetadataCase) {
	for index, metadataCase := range cases {
		label := ensureLabel("TextMetadataCase", metadataCase.Name, index)
		if strings.TrimSpace(metadataCase.ModelID) == "" {
			t.Errorf("conformance: %s: ModelID is required", label)
			continue
		}
		metadata, found := reg.LookupTextModel(metadataCase.ModelID)
		if found != metadataCase.WantFound {
			t.Errorf("conformance: %s: LookupTextModel(%q) found=%v, want %v", label, metadataCase.ModelID, found, metadataCase.WantFound)
			continue
		}
		if metadataCase.WantFound && !reflect.DeepEqual(metadata, metadataCase.WantMetadata) {
			t.Errorf("conformance: %s: LookupTextModel(%q) = %+v, want %+v", label, metadataCase.ModelID, metadata, metadataCase.WantMetadata)
		}
	}
}
