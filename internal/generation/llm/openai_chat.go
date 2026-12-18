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

const openAIProbeKey = "llm:openai_models"

type openAIChatProtocol struct {
	config streamConfig
}

func newOpenAIChatProtocol(config streamConfig) *openAIChatProtocol {
	return &openAIChatProtocol{config: config}
}

func (protocol *openAIChatProtocol) Spec() generation.LLMProtocolSpec {
	return generation.LLMProtocolSpec{ProtocolID: generation.ProtocolOpenAIChat, DisplayName: "OpenAI Chat"}
}

func (protocol *openAIChatProtocol) ProbeSpec() generation.ProbeSpec {
	return generation.ProbeSpec{ProbeKey: openAIProbeKey, Label: "OpenAI Models"}
}

func (protocol *openAIChatProtocol) Ping(ctx context.Context, conn generation.Connection) generation.ProbeResult {
	base := openAIEndpointBase(conn.BaseURL)
	if base == "" {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: errors.New("llm: base URL missing")}
	}
	return runProbe(ctx, conn, base+"/models", bearerAuthHeaders(conn.APIKey), protocol.config)
}

func (protocol *openAIChatProtocol) Stream(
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
		payload := openAIChatPayload(request)
		stream, err := protocol.config.openStream(ctx, conn, base+"/chat/completions", bearerAuthHeaders(conn.APIKey), payload)
		if err != nil {
			yield(generation.StreamEvent{}, err)
			return
		}
		defer stream.close()
		if err := parseOpenAIChatSSE(stream, conn.APIKey, yield); err != nil {
			if errors.Is(err, errConsumerStopped) {
				return
			}
			yield(generation.StreamEvent{}, mapStreamFailure(ctx, stream.ctx, err))
		}
	}
}

func openAIChatPayload(request generation.LLMRequest) map[string]any {
	messages := make([]any, 0, len(request.Messages))
	for _, message := range request.Messages {
		messages = append(messages, map[string]any{
			"role":    message.Role,
			"content": openAIChatMessageContent(message),
		})
	}
	payload := map[string]any{
		"model":          request.ModelID,
		"stream":         true,
		"stream_options": map[string]any{"include_usage": true},
		"messages":       messages,
	}
	if request.MaxOutputTokens > 0 {
		payload["max_completion_tokens"] = request.MaxOutputTokens
	}
	applyOpenAIChatReasoning(payload, request)
	return payload
}

func openAIChatMessageContent(message generation.LLMMessage) any {
	if len(message.Images) == 0 {
		return message.Text
	}
	parts := make([]any, 0, len(message.Images)+1)
	if message.Text != "" {
		parts = append(parts, map[string]any{"type": "text", "text": message.Text})
	}
	for _, image := range message.Images {
		parts = append(parts, map[string]any{
			"type": "image_url",
			"image_url": map[string]any{
				"url": "data:" + image.MIMEType + ";base64," + base64.StdEncoding.EncodeToString(image.Data),
			},
		})
	}
	return parts
}

func applyOpenAIChatReasoning(payload map[string]any, request generation.LLMRequest) {
	if !request.ReasoningEnabled {
		return
	}
	reasoningModelID := request.ReasoningModelID
	if strings.TrimSpace(reasoningModelID) == "" {
		reasoningModelID = request.ModelID
	}
	modelID := reasoningModelFamily(reasoningModelID)
	off := request.ReasoningEffort == generation.ReasoningEffortOff
	switch {
	case strings.HasPrefix(modelID, "deepseek-"),
		strings.HasPrefix(modelID, "glm-"):
		if off {
			payload["thinking"] = map[string]any{"type": "disabled"}
			return
		}
		payload["thinking"] = map[string]any{"type": "enabled"}
		payload["reasoning_effort"] = reasoningEffortValue(request.ReasoningEffort)
	case strings.HasPrefix(modelID, "qwen"):
		if off {
			payload["enable_thinking"] = false
			return
		}
		payload["enable_thinking"] = true
		payload["reasoning_effort"] = reasoningEffortValue(request.ReasoningEffort)
	default:
		payload["reasoning_effort"] = reasoningEffortValue(request.ReasoningEffort)
	}
}

func reasoningModelFamily(modelID string) string {
	family := strings.ToLower(strings.TrimSpace(modelID))
	if index := strings.LastIndexByte(family, '/'); index >= 0 && index+1 < len(family) {
		family = family[index+1:]
	}
	return family
}

func reasoningEffortValue(effort generation.ReasoningEffort) string {
	switch effort {
	case generation.ReasoningEffortOff:
		return "none"
	case generation.ReasoningEffortMinimal,
		generation.ReasoningEffortLow,
		generation.ReasoningEffortMedium,
		generation.ReasoningEffortHigh,
		generation.ReasoningEffortXHigh,
		generation.ReasoningEffortMax:
		return string(effort)
	default:
		return string(generation.ReasoningEffortMedium)
	}
}

type openAIChatChunk struct {
	Error   json.RawMessage `json:"error"`
	Choices []struct {
		Delta struct {
			Content          string `json:"content"`
			ReasoningContent string `json:"reasoning_content"`
			Reasoning        string `json:"reasoning"`
			ReasoningDetails []struct {
				Text string `json:"text"`
			} `json:"reasoning_details"`
		} `json:"delta"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage *struct {
		PromptTokens            int `json:"prompt_tokens"`
		CompletionTokens        int `json:"completion_tokens"`
		CompletionTokensDetails *struct {
			ReasoningTokens int `json:"reasoning_tokens"`
		} `json:"completion_tokens_details"`
	} `json:"usage"`
}

func parseOpenAIChatSSE(
	stream *liveStream,
	apiKey string,
	yield func(generation.StreamEvent, error) bool,
) error {
	finishReason := ""
	var usage *generation.TokenUsage
	completed := false
	parseErr := readSSE(stream.ctx, stream.body, func(frame sseFrame) (bool, error) {
		if frame.Keepalive {
			return true, yieldStreamEvent(yield, generation.StreamEvent{Kind: generation.EventKeepalive})
		}
		data := strings.TrimSpace(frame.Data)
		if data == "" {
			return true, nil
		}
		if frame.Event == "error" {
			return false, textStreamError([]byte(frame.Data), apiKey)
		}
		if data == "[DONE]" {
			completed = true
			event := generation.StreamEvent{
				Kind:         generation.EventDone,
				FinishReason: openAIFinishReason(finishReason),
				Usage:        usage,
			}
			if err := yieldStreamEvent(yield, event); err != nil {
				return false, err
			}
			return false, nil
		}
		var chunk openAIChatChunk
		if err := json.Unmarshal([]byte(frame.Data), &chunk); err != nil {
			return false, newRejectedTaskError("stream_protocol")
		}
		if len(bytes.TrimSpace(chunk.Error)) > 0 && string(bytes.TrimSpace(chunk.Error)) != "null" {
			return false, textStreamError([]byte(frame.Data), apiKey)
		}
		if chunk.Usage != nil {
			parsed := &generation.TokenUsage{
				InputTokens:  chunk.Usage.PromptTokens,
				OutputTokens: chunk.Usage.CompletionTokens,
			}
			if chunk.Usage.CompletionTokensDetails != nil {
				parsed.ReasoningTokens = chunk.Usage.CompletionTokensDetails.ReasoningTokens
			}
			usage = parsed
		}
		if len(chunk.Choices) == 0 {
			return true, nil
		}
		choice := chunk.Choices[0]
		if choice.Delta.ReasoningContent != "" {
			if err := yieldStreamEvent(yield, generation.StreamEvent{
				Kind: generation.EventReasoningDelta, Reasoning: choice.Delta.ReasoningContent,
			}); err != nil {
				return false, err
			}
		} else if choice.Delta.Reasoning != "" {
			if err := yieldStreamEvent(yield, generation.StreamEvent{
				Kind: generation.EventReasoningDelta, Reasoning: choice.Delta.Reasoning,
			}); err != nil {
				return false, err
			}
		} else if len(choice.Delta.ReasoningDetails) > 0 {
			var builder strings.Builder
			for _, detail := range choice.Delta.ReasoningDetails {
				builder.WriteString(detail.Text)
			}
			if builder.Len() > 0 {
				if err := yieldStreamEvent(yield, generation.StreamEvent{
					Kind: generation.EventReasoningDelta, Reasoning: builder.String(),
				}); err != nil {
					return false, err
				}
			}
		}
		if choice.Delta.Content != "" {
			if err := yieldStreamEvent(yield, generation.StreamEvent{
				Kind: generation.EventTextDelta, Text: choice.Delta.Content,
			}); err != nil {
				return false, err
			}
		}
		if choice.FinishReason != "" {
			finishReason = choice.FinishReason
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

func openAIFinishReason(reason string) generation.FinishReason {
	switch strings.TrimSpace(reason) {
	case "", "stop":
		return generation.FinishReasonStop
	case "length":
		return generation.FinishReasonLength
	case "content_filter":
		return generation.FinishReasonContentFilter
	case "tool_calls", "function_call":
		return generation.FinishReasonToolCalls
	default:
		return generation.FinishReasonOther
	}
}
