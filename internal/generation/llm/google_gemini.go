package llm

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"iter"
	"net/url"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

type googleGeminiProtocol struct {
	config streamConfig
}

func newGoogleGeminiProtocol(config streamConfig) *googleGeminiProtocol {
	return &googleGeminiProtocol{config: config}
}

func (protocol *googleGeminiProtocol) Spec() generation.LLMProtocolSpec {
	return generation.LLMProtocolSpec{ProtocolID: generation.ProtocolGoogleGemini, DisplayName: "Google Gemini"}
}

func (protocol *googleGeminiProtocol) ProbeSpec() generation.ProbeSpec {
	return generation.ProbeSpec{ProbeKey: "llm:google_gemini_models", Label: "Google Gemini Models"}
}

func (protocol *googleGeminiProtocol) Ping(ctx context.Context, conn generation.Connection) generation.ProbeResult {
	base := geminiEndpointBase(conn.BaseURL)
	if base == "" {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: errors.New("llm: base URL missing")}
	}
	return runProbe(ctx, conn, base+"/models", googleGeminiAuthHeaders(conn.APIKey), protocol.config)
}

func (protocol *googleGeminiProtocol) Stream(
	ctx context.Context,
	conn generation.Connection,
	request generation.LLMRequest,
) iter.Seq2[generation.StreamEvent, error] {
	return func(yield func(generation.StreamEvent, error) bool) {
		endpoint, err := googleGeminiStreamEndpoint(conn, request.ModelID)
		if err != nil {
			yield(generation.StreamEvent{}, err)
			return
		}
		payload := googleGeminiPayload(request)
		stream, err := protocol.config.openStream(ctx, conn, endpoint, googleGeminiAuthHeaders(conn.APIKey), payload)
		if err != nil {
			yield(generation.StreamEvent{}, err)
			return
		}
		defer stream.close()
		if err := parseGoogleGeminiSSE(stream, conn.APIKey, yield); err != nil {
			if errors.Is(err, errConsumerStopped) {
				return
			}
			yield(generation.StreamEvent{}, mapStreamFailure(ctx, stream.ctx, err))
		}
	}
}

func googleGeminiStreamEndpoint(conn generation.Connection, modelID string) (string, error) {
	base := geminiEndpointBase(conn.BaseURL)
	if base == "" {
		return "", newFailureTaskError("text_base_url_missing")
	}
	trimmed := strings.TrimPrefix(strings.TrimSpace(modelID), "models/")
	if trimmed == "" {
		return "", newFailureTaskError("gemini_model_id_empty")
	}
	return base + "/models/" + url.PathEscape(trimmed) + ":streamGenerateContent?alt=sse", nil
}

func googleGeminiPayload(request generation.LLMRequest) map[string]any {
	systemParts := make([]string, 0, 1)
	contents := make([]any, 0, len(request.Messages))
	for _, message := range request.Messages {
		if strings.EqualFold(strings.TrimSpace(message.Role), "system") {
			if message.Text != "" {
				systemParts = append(systemParts, message.Text)
			}
			continue
		}
		role := message.Role
		if strings.EqualFold(role, "assistant") {
			role = "model"
		}
		parts := make([]any, 0, len(message.Images)+1)
		if message.Text != "" {
			parts = append(parts, map[string]any{"text": message.Text})
		}
		for _, image := range message.Images {
			parts = append(parts, map[string]any{
				"inlineData": map[string]any{
					"mimeType": image.MIMEType,
					"data":     base64.StdEncoding.EncodeToString(image.Data),
				},
			})
		}
		contents = append(contents, map[string]any{"role": role, "parts": parts})
	}
	payload := map[string]any{"contents": contents}
	if len(systemParts) > 0 {
		payload["systemInstruction"] = map[string]any{
			"parts": []any{map[string]any{"text": strings.Join(systemParts, "\n\n")}},
		}
	}
	generationConfig := map[string]any{}
	if request.MaxOutputTokens > 0 {
		generationConfig["maxOutputTokens"] = request.MaxOutputTokens
	}
	if request.ReasoningEnabled && request.ReasoningEffort != generation.ReasoningEffortOff {
		generationConfig["thinkingConfig"] = map[string]any{
			"includeThoughts": true,
			"thinkingLevel":   geminiThinkingLevel(request.ReasoningEffort),
		}
	}
	if len(generationConfig) > 0 {
		payload["generationConfig"] = generationConfig
	}
	return payload
}

// geminiThinkingLevel 映射至 GenerateContent REST 规范的 ThinkingLevel 大写枚举值
func geminiThinkingLevel(effort generation.ReasoningEffort) string {
	switch effort {
	case generation.ReasoningEffortMinimal:
		return "MINIMAL"
	case generation.ReasoningEffortLow:
		return "LOW"
	case generation.ReasoningEffortMedium:
		return "MEDIUM"
	case generation.ReasoningEffortHigh:
		return "HIGH"
	case generation.ReasoningEffortXHigh:
		return "XHIGH"
	case generation.ReasoningEffortMax:
		return "MAX"
	default:
		return "MEDIUM"
	}
}

type geminiChunk struct {
	Error      json.RawMessage `json:"error"`
	Candidates []struct {
		Content struct {
			Parts []struct {
				Text    string `json:"text"`
				Thought bool   `json:"thought"`
			} `json:"parts"`
		} `json:"content"`
		FinishReason string `json:"finishReason"`
	} `json:"candidates"`
	PromptFeedback *struct {
		BlockReason string `json:"blockReason"`
	} `json:"promptFeedback"`
	UsageMetadata *struct {
		PromptTokenCount     int `json:"promptTokenCount"`
		CandidatesTokenCount int `json:"candidatesTokenCount"`
		ThoughtsTokenCount   int `json:"thoughtsTokenCount"`
	} `json:"usageMetadata"`
}

func parseGoogleGeminiSSE(
	stream *liveStream,
	apiKey string,
	yield func(generation.StreamEvent, error) bool,
) error {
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
		var chunk geminiChunk
		if err := json.Unmarshal([]byte(frame.Data), &chunk); err != nil {
			return false, newRejectedTaskError("stream_protocol")
		}
		if raw := bytes.TrimSpace(chunk.Error); len(raw) > 0 && string(raw) != "null" {
			return false, textStreamError([]byte(frame.Data), apiKey)
		}
		if chunk.UsageMetadata != nil {
			usage = &generation.TokenUsage{
				InputTokens:     chunk.UsageMetadata.PromptTokenCount,
				OutputTokens:    chunk.UsageMetadata.CandidatesTokenCount,
				ReasoningTokens: chunk.UsageMetadata.ThoughtsTokenCount,
			}
		}
		if chunk.PromptFeedback != nil && strings.TrimSpace(chunk.PromptFeedback.BlockReason) != "" {
			completed = true
			event := generation.StreamEvent{
				Kind:         generation.EventDone,
				FinishReason: generation.FinishReasonContentFilter,
				Usage:        usage,
			}
			if err := yieldStreamEvent(yield, event); err != nil {
				return false, err
			}
			return false, nil
		}
		if len(chunk.Candidates) == 0 {
			return true, nil
		}
		candidate := chunk.Candidates[0]
		for _, part := range candidate.Content.Parts {
			if part.Text == "" {
				continue
			}
			if part.Thought {
				if err := yieldStreamEvent(yield, generation.StreamEvent{
					Kind: generation.EventReasoningDelta, Reasoning: part.Text,
				}); err != nil {
					return false, err
				}
				continue
			}
			if err := yieldStreamEvent(yield, generation.StreamEvent{
				Kind: generation.EventTextDelta, Text: part.Text,
			}); err != nil {
				return false, err
			}
		}
		if strings.TrimSpace(candidate.FinishReason) != "" {
			completed = true
			event := generation.StreamEvent{
				Kind:         generation.EventDone,
				FinishReason: geminiFinishReason(candidate.FinishReason),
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

func geminiFinishReason(reason string) generation.FinishReason {
	switch strings.ToUpper(strings.TrimSpace(reason)) {
	case "STOP":
		return generation.FinishReasonStop
	case "MAX_TOKENS":
		return generation.FinishReasonLength
	case "SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY":
		return generation.FinishReasonContentFilter
	default:
		return generation.FinishReasonOther
	}
}
