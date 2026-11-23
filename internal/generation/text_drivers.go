package generation

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

const maxTextImageBytes = 32 << 20

const (
	liveMiniMaxEnv       = "KUROBAKO_LIVE_MINIMAX"
	liveMiniMaxMaxTokens = 64
)

var errTextStreamComplete = errors.New("generation: text stream complete")

type textHTTPDriver struct{}

type textImageInput struct {
	MIMEType string
	Data     string
}

// RegisterTextDrivers registers the built-in HTTP implementations for every
// supported text protocol. Registration must happen before the task engine
// starts.
func RegisterTextDrivers(service *Service) error {
	for _, protocol := range []string{
		ProtocolOpenAIChat,
		ProtocolOpenAIResponses,
		ProtocolAnthropicMessages,
		ProtocolGoogleGemini,
	} {
		if err := service.RegisterTextDriver(protocol, textHTTPDriver{}); err != nil {
			return err
		}
	}
	return nil
}

func (textHTTPDriver) Submit(context.Context, Connection, ExecutionRequest) (SubmitResult, error) {
	return SubmitResult{Mode: SubmitModeText}, nil
}

func (textHTTPDriver) GetTask(context.Context, Connection, string) (RemoteTask, error) {
	return RemoteTask{}, unsupportedTextOperation("任务查询")
}

func (textHTTPDriver) Download(context.Context, Connection, string, *RemoteOutput) (*MediaOutput, error) {
	return nil, unsupportedTextOperation("文件下载")
}

func (textHTTPDriver) Cancel(context.Context, Connection, string) (CancelResult, error) {
	return CancelResult{}, unsupportedTextOperation("任务取消")
}

func unsupportedTextOperation(operation string) error {
	return &TaskError{
		Code:      "unsupported",
		Message:   "文本协议驱动不支持" + operation,
		Retryable: false,
	}
}

func (textHTTPDriver) StreamText(ctx context.Context, connection Connection, request ExecutionRequest, emit func(string) error) error {
	if emit == nil {
		return &TaskError{Code: "invalid_request", Message: "文本流缺少输出接收器"}
	}
	text, images, err := assembleTextInput(ctx, request)
	if err != nil {
		return err
	}
	temperature, err := textTemperature(request.Params)
	if err != nil {
		return err
	}
	maxTokens := textLiveMaxTokens(request.ModelID)
	endpoint, err := textStreamEndpoint(connection)
	if err != nil {
		return err
	}
	payload, err := textRequestPayload(connection.Protocol, request.ModelID, text, images, temperature, maxTokens)
	if err != nil {
		return err
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return &TaskError{Code: "invalid_request", Message: "无法编码文本请求"}
	}
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return &TaskError{Code: "invalid_request", Message: "无法构造文本请求"}
	}
	httpRequest.Header.Set("Accept", "text/event-stream")
	httpRequest.Header.Set("Content-Type", "application/json")
	httpRequest.Header.Set("User-Agent", "Kurobako/0.1")
	for name, value := range protocolAuthHeaders(connection.Protocol, connection.APIKey) {
		httpRequest.Header.Set(name, value)
	}
	client := connection.Client
	if client == nil {
		client = platform.NewHTTPClient(20 * time.Second)
	}
	response, err := client.Do(httpRequest)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("generation: text stream request: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return readTextHTTPError(response, connection.APIKey)
	}
	if responseIsJSON(response.Header.Get("Content-Type")) {
		return readTextBusinessError(response, connection.APIKey)
	}
	switch connection.Protocol {
	case ProtocolOpenAIChat:
		return streamOpenAIChat(ctx, connection.APIKey, response.Body, emit)
	case ProtocolOpenAIResponses:
		return streamOpenAIResponses(ctx, connection.APIKey, response.Body, emit)
	case ProtocolAnthropicMessages:
		return streamAnthropicMessages(ctx, connection.APIKey, response.Body, emit)
	case ProtocolGoogleGemini:
		return streamGoogleGemini(ctx, connection.APIKey, response.Body, emit)
	default:
		return &TaskError{Code: "unsupported", Message: "未知文本协议"}
	}
}

func assembleTextInput(ctx context.Context, request ExecutionRequest) (string, []textImageInput, error) {
	textParts := []string{}
	images := []textImageInput{}
	for _, input := range request.Inputs {
		switch input.Kind {
		case NodeKindText:
			if strings.TrimSpace(input.Text) != "" {
				textParts = append(textParts, input.Text)
			}
		case NodeKindImage:
			image, err := readTextImage(ctx, input)
			if err != nil {
				return "", nil, err
			}
			images = append(images, image)
		}
	}
	if strings.TrimSpace(request.Prompt) != "" {
		textParts = append(textParts, request.Prompt)
	}
	text := strings.Join(textParts, "\n\n")
	if text == "" && len(images) == 0 {
		return "", nil, &TaskError{Code: "empty_input", Message: "文本与图片输入均为空"}
	}
	return text, images, nil
}

func readTextImage(ctx context.Context, input ExecutionInput) (textImageInput, error) {
	if input.Open == nil {
		return textImageInput{}, &TaskError{Code: "invalid_input", Message: "图片输入不可读取"}
	}
	reader, err := input.Open(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return textImageInput{}, ctx.Err()
		}
		return textImageInput{}, &TaskError{Code: "invalid_input", Message: "无法读取图片输入"}
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, maxTextImageBytes+1))
	if err != nil {
		if ctx.Err() != nil {
			return textImageInput{}, ctx.Err()
		}
		return textImageInput{}, &TaskError{Code: "invalid_input", Message: "无法读取图片输入"}
	}
	if len(data) > maxTextImageBytes {
		return textImageInput{}, &TaskError{Code: "invalid_input", Message: "图片输入超过 32 MiB 上限"}
	}
	mimeType := http.DetectContentType(data)
	switch mimeType {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
	default:
		return textImageInput{}, &TaskError{Code: "invalid_input", Message: "图片输入格式不受支持"}
	}
	return textImageInput{
		MIMEType: mimeType,
		Data:     base64.StdEncoding.EncodeToString(data),
	}, nil
}

func textTemperature(params map[string]string) (*float64, error) {
	raw, ok := params["temperature"]
	if !ok {
		return nil, nil
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	value, err := strconv.ParseFloat(raw, 64)
	if err != nil {
		return nil, &TaskError{Code: "invalid_temperature", Message: "temperature 参数无效"}
	}
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return nil, &TaskError{Code: "invalid_temperature", Message: "temperature 参数无效"}
	}
	return &value, nil
}

// textLiveMaxTokens caps the MiniMax text models used by the Live smoke
// matrix at the outbound request boundary. Applying the cap here limits real
// request cost while leaving the model parameter whitelist and ValidateDraft
// contract unchanged.
func textLiveMaxTokens(modelID string) *int {
	if os.Getenv(liveMiniMaxEnv) != "1" {
		return nil
	}
	switch strings.TrimSpace(modelID) {
	case "MiniMax-M3", "MiniMax-M3.1-Flash":
		limit := liveMiniMaxMaxTokens
		return &limit
	default:
		return nil
	}
}

func textStreamEndpoint(connection Connection) (string, error) {
	base := protocolEndpointBase(connection.PresetID, connection.BaseURL)
	if base == "" {
		return "", &TaskError{Code: "invalid_request", Message: "未配置文本服务地址"}
	}
	switch connection.Protocol {
	case ProtocolOpenAIChat:
		return base + "/chat/completions", nil
	case ProtocolOpenAIResponses:
		return base + "/responses", nil
	case ProtocolAnthropicMessages:
		if strings.HasSuffix(base, "/v1") {
			return base + "/messages", nil
		}
		return base + "/v1/messages", nil
	case ProtocolGoogleGemini:
		modelID := strings.TrimPrefix(connection.ModelID, "models/")
		if strings.TrimSpace(modelID) == "" {
			return "", &TaskError{Code: "invalid_request", Message: "Gemini 模型标识不能为空"}
		}
		return versionedBase(base, "v1beta") + "/models/" + url.PathEscape(modelID) +
			":streamGenerateContent?alt=sse", nil
	default:
		return "", &TaskError{Code: "unsupported", Message: "未知文本协议"}
	}
}

func textRequestPayload(protocol, modelID, text string, images []textImageInput, temperature *float64, maxTokens *int) (map[string]any, error) {
	var payload map[string]any
	switch protocol {
	case ProtocolOpenAIChat:
		var content any = text
		if len(images) > 0 {
			parts := []any{}
			if text != "" {
				parts = append(parts, map[string]any{"type": "text", "text": text})
			}
			for _, image := range images {
				parts = append(parts, map[string]any{
					"type": "image_url",
					"image_url": map[string]string{
						"url": "data:" + image.MIMEType + ";base64," + image.Data,
					},
				})
			}
			content = parts
		}
		payload = map[string]any{
			"model":  modelID,
			"stream": true,
			"messages": []any{
				map[string]any{"role": "user", "content": content},
			},
		}
		if temperature != nil {
			payload["temperature"] = *temperature
		}
	case ProtocolOpenAIResponses:
		content := []any{}
		if text != "" {
			content = append(content, map[string]any{"type": "input_text", "text": text})
		}
		for _, image := range images {
			content = append(content, map[string]any{
				"type":      "input_image",
				"image_url": "data:" + image.MIMEType + ";base64," + image.Data,
			})
		}
		payload = map[string]any{
			"model":  modelID,
			"stream": true,
			"input": []any{
				map[string]any{"role": "user", "content": content},
			},
		}
		if temperature != nil {
			payload["temperature"] = *temperature
		}
	case ProtocolAnthropicMessages:
		content := []any{}
		if text != "" {
			content = append(content, map[string]any{"type": "text", "text": text})
		}
		for _, image := range images {
			content = append(content, map[string]any{
				"type": "image",
				"source": map[string]string{
					"type":       "base64",
					"media_type": image.MIMEType,
					"data":       image.Data,
				},
			})
		}
		payload = map[string]any{
			"model":      modelID,
			"stream":     true,
			"max_tokens": 4096,
			"messages": []any{
				map[string]any{"role": "user", "content": content},
			},
		}
		if temperature != nil {
			payload["temperature"] = *temperature
		}
	case ProtocolGoogleGemini:
		parts := []any{}
		if text != "" {
			parts = append(parts, map[string]any{"text": text})
		}
		for _, image := range images {
			parts = append(parts, map[string]any{
				"inlineData": map[string]string{
					"mimeType": image.MIMEType,
					"data":     image.Data,
				},
			})
		}
		payload = map[string]any{
			"contents": []any{
				map[string]any{"role": "user", "parts": parts},
			},
		}
		generationConfig := map[string]any{}
		if temperature != nil {
			generationConfig["temperature"] = *temperature
		}
		if len(generationConfig) > 0 {
			payload["generationConfig"] = generationConfig
		}
	default:
		return nil, &TaskError{Code: "unsupported", Message: "未知文本协议"}
	}
	applyTextMaxTokens(payload, protocol, maxTokens)
	return payload, nil
}

func applyTextMaxTokens(payload map[string]any, protocol string, maxTokens *int) {
	if maxTokens == nil {
		return
	}
	switch protocol {
	case ProtocolOpenAIChat, ProtocolAnthropicMessages:
		payload["max_tokens"] = *maxTokens
	case ProtocolOpenAIResponses:
		payload["max_output_tokens"] = *maxTokens
	case ProtocolGoogleGemini:
		generationConfig, _ := payload["generationConfig"].(map[string]any)
		if generationConfig == nil {
			generationConfig = map[string]any{}
		}
		generationConfig["maxOutputTokens"] = *maxTokens
		payload["generationConfig"] = generationConfig
	}
}

func responseIsJSON(contentType string) bool {
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err == nil {
		return mediaType == "application/json"
	}
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(contentType)), "application/json")
}

func readTextHTTPError(response *http.Response, apiKey string) error {
	body, _ := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
	message := textErrorMessage(body)
	if message == "" {
		message = "服务端返回错误"
	}
	message = sanitizeTextError(message, apiKey)
	return &TaskError{
		Code:      "http_error",
		Message:   fmt.Sprintf("文本流请求失败（HTTP %d）：%s", response.StatusCode, message),
		Retryable: response.StatusCode == http.StatusTooManyRequests || response.StatusCode >= 500,
	}
}

func readTextBusinessError(response *http.Response, apiKey string) error {
	body, _ := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
	message := textErrorMessage(body)
	if message == "" {
		message = "服务端返回 JSON 错误响应"
	}
	return &TaskError{
		Code:      "api_error",
		Message:   sanitizeTextError(message, apiKey),
		Retryable: false,
	}
}

func textErrorMessage(body []byte) string {
	var payload struct {
		Error    json.RawMessage  `json:"error"`
		BaseResp *miniMaxBaseResp `json:"base_resp"`
		Message  string           `json:"message"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return ""
	}
	if payload.BaseResp != nil && payload.BaseResp.StatusCode != 0 &&
		strings.TrimSpace(payload.BaseResp.StatusMsg) != "" {
		return payload.BaseResp.StatusMsg
	}
	if len(payload.Error) > 0 && string(payload.Error) != "null" {
		var object struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(payload.Error, &object) == nil && strings.TrimSpace(object.Message) != "" {
			return object.Message
		}
		var text string
		if json.Unmarshal(payload.Error, &text) == nil && strings.TrimSpace(text) != "" {
			return text
		}
	}
	return strings.TrimSpace(payload.Message)
}

func sanitizeTextError(message, apiKey string) string {
	message = strings.TrimSpace(message)
	if apiKey == "" {
		return message
	}
	return strings.ReplaceAll(message, apiKey, "[REDACTED]")
}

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
