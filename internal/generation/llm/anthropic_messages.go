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

const anthropicDefaultMaxTokens = 16384

type anthropicMessagesProtocol struct {
	config streamConfig
}

func newAnthropicMessagesProtocol(config streamConfig) *anthropicMessagesProtocol {
	return &anthropicMessagesProtocol{config: config}
}

func (protocol *anthropicMessagesProtocol) Spec() generation.LLMProtocolSpec {
	return generation.LLMProtocolSpec{ProtocolID: generation.ProtocolAnthropicMessages, DisplayName: "Anthropic Messages"}
}

func (protocol *anthropicMessagesProtocol) ProbeSpec() generation.ProbeSpec {
	return generation.ProbeSpec{ProbeKey: "llm:anthropic_models", Label: "Anthropic Models"}
}

func (protocol *anthropicMessagesProtocol) Ping(ctx context.Context, conn generation.Connection) generation.ProbeResult {
	base := anthropicEndpointBase(conn.BaseURL)
	if base == "" {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: errors.New("llm: base URL missing")}
	}
	return runProbe(ctx, conn, base+"/models", anthropicAuthHeaders(conn.APIKey), protocol.config)
}

func (protocol *anthropicMessagesProtocol) Stream(
	ctx context.Context,
	conn generation.Connection,
	request generation.LLMRequest,
) iter.Seq2[generation.StreamEvent, error] {
	return func(yield func(generation.StreamEvent, error) bool) {
		base := anthropicEndpointBase(conn.BaseURL)
		if base == "" {
			yield(generation.StreamEvent{}, newFailureTaskError("text_base_url_missing"))
			return
		}
		payload := anthropicMessagesPayload(request)
		stream, err := protocol.config.openStream(ctx, conn, base+"/messages", anthropicAuthHeaders(conn.APIKey), payload)
		if err != nil {
			yield(generation.StreamEvent{}, err)
			return
		}
		defer stream.close()
		if err := parseAnthropicMessagesSSE(stream, conn.APIKey, yield); err != nil {
			if errors.Is(err, errConsumerStopped) {
				return
			}
			yield(generation.StreamEvent{}, mapStreamFailure(ctx, stream.ctx, err))
		}
	}
}

func anthropicMessagesPayload(request generation.LLMRequest) map[string]any {
	systemParts := make([]string, 0, 1)
	messages := make([]any, 0, len(request.Messages))
	for _, message := range request.Messages {
		if strings.EqualFold(strings.TrimSpace(message.Role), "system") {
			if message.Text != "" {
				systemParts = append(systemParts, message.Text)
			}
			continue
		}
		content := make([]any, 0, len(message.Images)+1)
		if message.Text != "" {
			content = append(content, map[string]any{"type": "text", "text": message.Text})
		}
		for _, image := range message.Images {
			content = append(content, map[string]any{
				"type": "image",
				"source": map[string]any{
					"type":       "base64",
					"media_type": image.MIMEType,
					"data":       base64.StdEncoding.EncodeToString(image.Data),
				},
			})
		}
		messages = append(messages, map[string]any{"role": message.Role, "content": content})
	}
	maxTokens := request.MaxOutputTokens
	if maxTokens <= 0 {
		maxTokens = anthropicDefaultMaxTokens
	}
	payload := map[string]any{
		"model":      request.ModelID,
		"stream":     true,
		"messages":   messages,
		"max_tokens": maxTokens,
	}
	if len(systemParts) > 0 {
		payload["system"] = strings.Join(systemParts, "\n\n")
	}
	if request.ReasoningEnabled {
		if request.ReasoningEffort == generation.ReasoningEffortOff {
			payload["thinking"] = map[string]any{"type": "disabled"}
		} else {
			budget := anthropicThinkingBudget(request.ReasoningEffort)
			if maxTokens <= budget {
				if request.MaxOutputTokens > 0 {
					if maxTokens <= 1024 {
						payload["thinking"] = map[string]any{"type": "disabled"}
					} else {
						limit := maxTokens - 1024
						if limit < 1024 {
							limit = 1024
						}
						if limit >= maxTokens {
							limit = maxTokens - 1
						}
						if budget > limit {
							budget = limit
						}
					}
				} else {
					maxTokens = budget + 1024
					payload["max_tokens"] = maxTokens
				}
			}
			if _, disabled := payload["thinking"]; !disabled {
				payload["thinking"] = map[string]any{"type": "enabled", "budget_tokens": budget}
			}
		}
	}
	return payload
}

func anthropicThinkingBudget(effort generation.ReasoningEffort) int {
	switch effort {
	case generation.ReasoningEffortLow:
		return 2048
	case generation.ReasoningEffortHigh:
		return 16384
	default:
		return 8192
	}
}

type anthropicChunk struct {
	Type    string          `json:"type"`
	Error   json.RawMessage `json:"error"`
	Message struct {
		Usage *struct {
			InputTokens  int `json:"input_tokens"`
			OutputTokens int `json:"output_tokens"`
		} `json:"usage"`
	} `json:"message"`
	Delta struct {
		Type       string `json:"type"`
		Text       string `json:"text"`
		Thinking   string `json:"thinking"`
		StopReason string `json:"stop_reason"`
	} `json:"delta"`
	Usage *struct {
		InputTokens  int `json:"input_tokens"`
		OutputTokens int `json:"output_tokens"`
	} `json:"usage"`
}

func parseAnthropicMessagesSSE(
	stream *liveStream,
	apiKey string,
	yield func(generation.StreamEvent, error) bool,
) error {
	stopReason := ""
	inputTokens := 0
	outputTokens := 0
	usageSeen := false
	completed := false
	parseErr := readSSE(stream.ctx, stream.body, func(frame sseFrame) (bool, error) {
		if frame.Keepalive {
			return true, yieldStreamEvent(yield, generation.StreamEvent{Kind: generation.EventKeepalive})
		}
		data := strings.TrimSpace(frame.Data)
		if data == "" {
			return true, nil
		}
		var chunk anthropicChunk
		if err := json.Unmarshal([]byte(frame.Data), &chunk); err != nil {
			return false, newRejectedTaskError("stream_protocol")
		}
		eventType := chunk.Type
		if eventType == "" {
			eventType = frame.Event
		}
		if eventType == "error" || frame.Event == "error" {
			return false, textStreamError([]byte(frame.Data), apiKey)
		}
		if raw := bytes.TrimSpace(chunk.Error); len(raw) > 0 && string(raw) != "null" {
			return false, textStreamError([]byte(frame.Data), apiKey)
		}
		switch eventType {
		case "ping":
			return true, yieldStreamEvent(yield, generation.StreamEvent{Kind: generation.EventKeepalive})
		case "message_start":
			if chunk.Message.Usage != nil {
				usageSeen = true
				inputTokens = chunk.Message.Usage.InputTokens
				if chunk.Message.Usage.OutputTokens > 0 {
					outputTokens = chunk.Message.Usage.OutputTokens
				}
			}
		case "content_block_delta":
			switch chunk.Delta.Type {
			case "thinking_delta":
				if chunk.Delta.Thinking != "" {
					if err := yieldStreamEvent(yield, generation.StreamEvent{
						Kind: generation.EventReasoningDelta, Reasoning: chunk.Delta.Thinking,
					}); err != nil {
						return false, err
					}
				}
			case "text_delta":
				if chunk.Delta.Text != "" {
					if err := yieldStreamEvent(yield, generation.StreamEvent{
						Kind: generation.EventTextDelta, Text: chunk.Delta.Text,
					}); err != nil {
						return false, err
					}
				}
			}
		case "message_delta":
			if chunk.Delta.StopReason != "" {
				stopReason = chunk.Delta.StopReason
			}
			if chunk.Usage != nil {
				usageSeen = true
				if chunk.Usage.InputTokens > 0 {
					inputTokens = chunk.Usage.InputTokens
				}
				if chunk.Usage.OutputTokens > 0 {
					outputTokens = chunk.Usage.OutputTokens
				}
			}
		case "message_stop":
			completed = true
			var usage *generation.TokenUsage
			if usageSeen {
				usage = &generation.TokenUsage{InputTokens: inputTokens, OutputTokens: outputTokens}
			}
			event := generation.StreamEvent{
				Kind:         generation.EventDone,
				FinishReason: anthropicFinishReason(stopReason),
				Usage:        usage,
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

func anthropicFinishReason(reason string) generation.FinishReason {
	switch strings.TrimSpace(reason) {
	case "", "end_turn", "stop_sequence":
		return generation.FinishReasonStop
	case "max_tokens":
		return generation.FinishReasonLength
	case "refusal":
		return generation.FinishReasonContentFilter
	case "tool_use":
		return generation.FinishReasonToolCalls
	default:
		return generation.FinishReasonOther
	}
}
