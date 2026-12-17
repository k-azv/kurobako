package llm

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"iter"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

type openAIResponsesProtocol struct {
	config streamConfig
}

func newOpenAIResponsesProtocol(config streamConfig) *openAIResponsesProtocol {
	return &openAIResponsesProtocol{config: config}
}

func (protocol *openAIResponsesProtocol) Spec() generation.LLMProtocolSpec {
	return generation.LLMProtocolSpec{ProtocolID: generation.ProtocolOpenAIResponses, DisplayName: "OpenAI Responses"}
}

func (protocol *openAIResponsesProtocol) ProbeSpec() generation.ProbeSpec {
	return generation.ProbeSpec{ProbeKey: openAIProbeKey, Label: "OpenAI Models"}
}

func (protocol *openAIResponsesProtocol) Ping(ctx context.Context, conn generation.Connection) generation.ProbeResult {
	base := openAIEndpointBase(conn.BaseURL)
	if base == "" {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: errors.New("llm: base URL missing")}
	}
	return runProbe(ctx, conn, base+"/models", bearerAuthHeaders(conn.APIKey), protocol.config)
}

func (protocol *openAIResponsesProtocol) Stream(
	ctx context.Context,
	conn generation.Connection,
	request generation.LLMRequest,
) iter.Seq2[generation.StreamEvent, error] {
	return func(yield func(generation.StreamEvent, error) bool) {
		base := openAIEndpointBase(conn.BaseURL)
		if base == "" {
			yield(generation.StreamEvent{}, newFailureTaskError("text_base_url_missing"))
			return
		}
		payload := openAIResponsesPayload(request)
		stream, err := protocol.config.openStream(ctx, conn, base+"/responses", bearerAuthHeaders(conn.APIKey), payload)
		if err != nil {
			yield(generation.StreamEvent{}, err)
			return
		}
		defer stream.close()
		if err := parseOpenAIResponsesSSE(stream, conn.APIKey, yield); err != nil {
			if errors.Is(err, errConsumerStopped) {
				return
			}
			yield(generation.StreamEvent{}, mapStreamFailure(ctx, stream.ctx, err))
		}
	}
}

func openAIResponsesPayload(request generation.LLMRequest) map[string]any {
	input := make([]any, 0, len(request.Messages))
	for _, message := range request.Messages {
		content := make([]any, 0, len(message.Images)+1)
		if message.Text != "" {
			content = append(content, map[string]any{"type": "input_text", "text": message.Text})
		}
		for _, image := range message.Images {
			content = append(content, map[string]any{
				"type":      "input_image",
				"image_url": "data:" + image.MIMEType + ";base64," + base64.StdEncoding.EncodeToString(image.Data),
			})
		}
		input = append(input, map[string]any{"role": message.Role, "content": content})
	}
	payload := map[string]any{
		"model":  request.ModelID,
		"stream": true,
		"input":  input,
	}
	if request.MaxOutputTokens > 0 {
		payload["max_output_tokens"] = request.MaxOutputTokens
	}
	if request.ReasoningEnabled {
		if request.ReasoningEffort == generation.ReasoningEffortOff {
			payload["reasoning"] = map[string]any{"effort": "none"}
		} else {
			payload["reasoning"] = map[string]any{
				"effort":  reasoningEffortValue(request.ReasoningEffort),
				"summary": "auto",
			}
		}
	}
	return payload
}

type openAIResponsesChunk struct {
	Type     string          `json:"type"`
	Delta    string          `json:"delta"`
	Error    json.RawMessage `json:"error"`
	Response struct {
		Error             json.RawMessage `json:"error"`
		IncompleteDetails *struct {
			Reason string `json:"reason"`
		} `json:"incomplete_details"`
		Usage *struct {
			InputTokens         int `json:"input_tokens"`
			OutputTokens        int `json:"output_tokens"`
			OutputTokensDetails *struct {
				ReasoningTokens int `json:"reasoning_tokens"`
			} `json:"output_tokens_details"`
		} `json:"usage"`
	} `json:"response"`
}

func parseOpenAIResponsesSSE(
	stream *liveStream,
	apiKey string,
	yield func(generation.StreamEvent, error) bool,
) error {
	completed := false
	parseErr := readSSE(stream.ctx, stream.body, func(frame sseFrame) (bool, error) {
		if frame.Keepalive {
			return true, yieldStreamEvent(yield, generation.StreamEvent{Kind: generation.EventKeepalive})
		}
		data := strings.TrimSpace(frame.Data)
		if data == "" {
			return true, nil
		}
		var chunk openAIResponsesChunk
		if err := json.Unmarshal([]byte(frame.Data), &chunk); err != nil {
			return false, newRejectedTaskError("stream_protocol")
		}
		eventType := chunk.Type
		if eventType == "" {
			eventType = frame.Event
		}
		if eventType == "error" || frame.Event == "error" || eventType == "response.failed" {
			return false, openAIResponsesStreamError([]byte(frame.Data), chunk, apiKey)
		}
		if raw := bytes.TrimSpace(chunk.Error); len(raw) > 0 && string(raw) != "null" {
			return false, textStreamError([]byte(frame.Data), apiKey)
		}
		switch eventType {
		case "response.output_text.delta":
			if chunk.Delta != "" {
				if err := yieldStreamEvent(yield, generation.StreamEvent{
					Kind: generation.EventTextDelta, Text: chunk.Delta,
				}); err != nil {
					return false, err
				}
			}
		case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
			if chunk.Delta != "" {
				if err := yieldStreamEvent(yield, generation.StreamEvent{
					Kind: generation.EventReasoningDelta, Reasoning: chunk.Delta,
				}); err != nil {
					return false, err
				}
			}
		case "response.completed", "response.done":
			completed = true
			event := generation.StreamEvent{
				Kind:         generation.EventDone,
				FinishReason: generation.FinishReasonStop,
				Usage:        openAIResponsesUsage(chunk),
			}
			if err := yieldStreamEvent(yield, event); err != nil {
				return false, err
			}
			return false, nil
		case "response.incomplete":
			reason := ""
			if chunk.Response.IncompleteDetails != nil {
				reason = strings.TrimSpace(chunk.Response.IncompleteDetails.Reason)
			}
			var finishReason generation.FinishReason
			switch reason {
			case "max_output_tokens":
				finishReason = generation.FinishReasonLength
			case "content_filter":
				finishReason = generation.FinishReasonContentFilter
			default:
				return false, newRejectedTaskError("text_stream_incomplete")
			}
			completed = true
			event := generation.StreamEvent{
				Kind:         generation.EventDone,
				FinishReason: finishReason,
				Usage:        openAIResponsesUsage(chunk),
			}
			if err := yieldStreamEvent(yield, event); err != nil {
				return false, err
			}
			return false, nil
		}
		return true, nil
	})
	if parseErr != nil {
		return parseErr
	}
	if !completed {
		return newRejectedTaskError("stream_truncated")
	}
	return nil
}

func openAIResponsesStreamError(raw []byte, chunk openAIResponsesChunk, apiKey string) error {
	if nested := bytes.TrimSpace(chunk.Error); len(nested) > 0 && string(nested) != "null" {
		return textStreamError(nested, apiKey)
	}
	if nested := bytes.TrimSpace(chunk.Response.Error); len(nested) > 0 && string(nested) != "null" {
		return textStreamError(nested, apiKey)
	}
	return textStreamError(raw, apiKey)
}

func openAIResponsesUsage(chunk openAIResponsesChunk) *generation.TokenUsage {
	if chunk.Response.Usage == nil {
		return nil
	}
	usage := &generation.TokenUsage{
		InputTokens:  chunk.Response.Usage.InputTokens,
		OutputTokens: chunk.Response.Usage.OutputTokens,
	}
	if chunk.Response.Usage.OutputTokensDetails != nil {
		usage.ReasoningTokens = chunk.Response.Usage.OutputTokensDetails.ReasoningTokens
	}
	return usage
}
