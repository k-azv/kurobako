package generation

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
)

var errTextStreamComplete = errors.New("generation: text stream complete")

// runTextSSEStream requires a terminal signal before reporting success.
// Returning completed without an error records the terminal signal but keeps
// reading, so later error events still fail the stream. Returning
// errTextStreamComplete stops reading immediately.
func runTextSSEStream(
	ctx context.Context,
	body io.Reader,
	parse func(event, data string) (completed bool, err error),
) error {
	complete := false
	err := readSSEEvents(ctx, body, func(event, data string) error {
		completed, err := parse(event, data)
		if completed {
			complete = true
		}
		return err
	})
	if errors.Is(err, errTextStreamComplete) {
		return nil
	}
	if err != nil {
		return err
	}
	if !complete {
		return &TaskError{Code: "stream_truncated", Message: "文本流在完成信号前中断"}
	}
	return nil
}

func streamOpenAIChat(ctx context.Context, apiKey string, body io.Reader, emit func(string) error) error {
	return runTextSSEStream(ctx, body, func(event, data string) (bool, error) {
		if event == "error" {
			return false, textStreamError(data, apiKey)
		}
		if data == "[DONE]" {
			return true, errTextStreamComplete
		}
		var payload struct {
			Error   json.RawMessage `json:"error"`
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
				FinishReason string `json:"finish_reason"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(data), &payload); err != nil {
			return false, &TaskError{Code: "stream_protocol", Message: "服务商返回无效的流事件"}
		}
		if len(payload.Error) > 0 && string(payload.Error) != "null" {
			return false, textStreamError(data, apiKey)
		}
		if len(payload.Choices) == 0 {
			return false, nil
		}
		choice := payload.Choices[0]
		if choice.Delta.Content != "" {
			if err := emit(choice.Delta.Content); err != nil {
				return false, err
			}
		}
		if choice.FinishReason != "" {
			if choice.FinishReason == "content_filter" {
				return false, &TaskError{
					Code:      "content_filtered",
					Message:   "模型因内容过滤中断输出",
					Retryable: false,
				}
			}
			return true, nil
		}
		return false, nil
	})
}

func streamOpenAIResponses(ctx context.Context, apiKey string, body io.Reader, emit func(string) error) error {
	return runTextSSEStream(ctx, body, func(event, data string) (bool, error) {
		if event == "error" {
			return false, textStreamError(data, apiKey)
		}
		var payload struct {
			Type  string          `json:"type"`
			Delta string          `json:"delta"`
			Error json.RawMessage `json:"error"`
		}
		if err := json.Unmarshal([]byte(data), &payload); err != nil {
			return false, &TaskError{Code: "stream_protocol", Message: "服务商返回无效的流事件"}
		}
		if event == "error" || payload.Type == "error" || payload.Type == "response.failed" ||
			payload.Type == "response.incomplete" {
			message := textErrorMessage([]byte(data))
			if message == "" {
				message = "OpenAI Responses 流未完成"
			}
			return false, &TaskError{Code: "stream_error", Message: sanitizeTextError(message, apiKey)}
		}
		if len(payload.Error) > 0 && string(payload.Error) != "null" {
			return false, textStreamError(data, apiKey)
		}
		if payload.Type == "response.output_text.delta" && payload.Delta != "" {
			if err := emit(payload.Delta); err != nil {
				return false, err
			}
		}
		if event == "response.completed" || event == "response.done" ||
			payload.Type == "response.completed" || payload.Type == "response.done" {
			return true, errTextStreamComplete
		}
		return false, nil
	})
}

func streamAnthropicMessages(ctx context.Context, apiKey string, body io.Reader, emit func(string) error) error {
	return runTextSSEStream(ctx, body, func(event, data string) (bool, error) {
		if event == "error" {
			return false, textStreamError(data, apiKey)
		}
		var payload struct {
			Type  string          `json:"type"`
			Error json.RawMessage `json:"error"`
			Delta struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"delta"`
		}
		if err := json.Unmarshal([]byte(data), &payload); err != nil {
			return false, &TaskError{Code: "stream_protocol", Message: "服务商返回无效的流事件"}
		}
		if payload.Type == "error" || len(payload.Error) > 0 && string(payload.Error) != "null" {
			return false, textStreamError(data, apiKey)
		}
		if payload.Type == "content_block_delta" &&
			payload.Delta.Type == "text_delta" && payload.Delta.Text != "" {
			if err := emit(payload.Delta.Text); err != nil {
				return false, err
			}
		}
		if payload.Type == "message_stop" {
			return true, errTextStreamComplete
		}
		return false, nil
	})
}

func streamGoogleGemini(ctx context.Context, apiKey string, body io.Reader, emit func(string) error) error {
	return runTextSSEStream(ctx, body, func(event, data string) (bool, error) {
		if event == "error" {
			return false, textStreamError(data, apiKey)
		}
		var payload struct {
			Error      json.RawMessage `json:"error"`
			Candidates []struct {
				Content struct {
					Parts []struct {
						Text string `json:"text"`
					} `json:"parts"`
				} `json:"content"`
				FinishReason string `json:"finishReason"`
			} `json:"candidates"`
		}
		if err := json.Unmarshal([]byte(data), &payload); err != nil {
			return false, &TaskError{Code: "stream_protocol", Message: "服务商返回无效的流事件"}
		}
		if len(payload.Error) > 0 && string(payload.Error) != "null" {
			return false, textStreamError(data, apiKey)
		}
		if len(payload.Candidates) == 0 {
			return false, nil
		}
		candidate := payload.Candidates[0]
		for _, part := range candidate.Content.Parts {
			if part.Text == "" {
				continue
			}
			if err := emit(part.Text); err != nil {
				return false, err
			}
		}
		if candidate.FinishReason == "" {
			return false, nil
		}
		if geminiBlockedFinishReason(candidate.FinishReason) {
			return false, &TaskError{
				Code:      "content_blocked",
				Message:   "Gemini 因内容安全策略未返回文本",
				Retryable: false,
			}
		}
		return true, errTextStreamComplete
	})
}

func geminiBlockedFinishReason(reason string) bool {
	switch reason {
	case "SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII",
		"IMAGE_SAFETY", "OTHER":
		return true
	default:
		return false
	}
}

func textStreamError(data, apiKey string) error {
	message := textErrorMessage([]byte(data))
	if message == "" {
		message = "服务商返回流错误"
	}
	return &TaskError{
		Code:      "stream_error",
		Message:   sanitizeTextError(message, apiKey),
		Retryable: false,
	}
}

func readSSEEvents(ctx context.Context, body io.Reader, handle func(event, data string) error) error {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64*1024), maxResponseBytes)
	event := ""
	dataLines := []string{}
	dispatch := func() error {
		if len(dataLines) == 0 {
			event = ""
			return nil
		}
		data := strings.Join(dataLines, "\n")
		eventName := event
		event = ""
		dataLines = dataLines[:0]
		return handle(eventName, data)
	}
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		line := strings.TrimSuffix(scanner.Text(), "\r")
		if line == "" {
			if err := dispatch(); err != nil {
				return err
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		field, value, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		if strings.HasPrefix(value, " ") {
			value = value[1:]
		}
		switch field {
		case "event":
			event = value
		case "data":
			dataLines = append(dataLines, value)
		}
	}
	if err := scanner.Err(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(dataLines) > 0 {
		return dispatch()
	}
	return nil
}
