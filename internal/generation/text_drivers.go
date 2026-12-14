package generation

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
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

type textHTTPDriver struct {
	readIdleTimeout time.Duration
}

type textImageInput struct {
	MIMEType string
	Data     string
}

// 必须在 taskEngine 启动前调用
func RegisterTextDrivers(service *Service) error {
	for _, protocol := range TextProtocols() {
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
	return RemoteTask{}, &TaskError{Code: "unsupported_text_get_task", Retryable: false}
}

func (textHTTPDriver) Download(context.Context, Connection, string, *RemoteOutput) (*MediaOutput, error) {
	return nil, &TaskError{Code: "unsupported_text_download", Retryable: false}
}

func (textHTTPDriver) Cancel(context.Context, Connection, string) (CancelResult, error) {
	return CancelResult{}, &TaskError{Code: "unsupported_text_cancel", Retryable: false}
}

func (driver textHTTPDriver) StreamText(ctx context.Context, connection Connection, request ExecutionRequest, emit func(string) error) error {
	if emit == nil {
		return &TaskError{Code: "text_stream_sink_missing", Retryable: false}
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
		return &TaskError{Code: "text_request_encode_failed", Retryable: false}
	}
	requestCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	httpRequest, err := http.NewRequestWithContext(requestCtx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return &TaskError{Code: "text_request_build_failed", Retryable: false}
	}
	httpRequest.Header.Set("Accept", "text/event-stream")
	httpRequest.Header.Set("Content-Type", "application/json")
	httpRequest.Header.Set("User-Agent", "Kurobako/0.1")
	for name, value := range protocolAuthHeaders(connection.Protocol, connection.APIKey) {
		httpRequest.Header.Set(name, value)
	}
	client := connection.Client
	if client == nil {
		client = platform.NewHTTPClientWithResponseHeaderTimeout(textResponseHeaderTimeout)
		defer client.CloseIdleConnections()
	}
	response, err := client.Do(httpRequest)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("generation: text stream request: %w", err)
	}
	defer response.Body.Close()
	timeout := driver.readIdleTimeout
	if timeout <= 0 {
		timeout = textReadIdleTimeout
	}
	response.Body = &textIdleBody{ReadCloser: response.Body, timeout: timeout, cancel: cancel}
	err = readTextResponse(requestCtx, connection, response, emit)
	if cause := context.Cause(requestCtx); cause != nil {
		return cause
	}
	return err
}

func readTextResponse(ctx context.Context, connection Connection, response *http.Response, emit func(string) error) error {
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
		return &TaskError{Code: "unknown_text_protocol", Retryable: false}
	}
}

func assembleTextInput(ctx context.Context, request ExecutionRequest) (string, []textImageInput, error) {
	imageLabels := textImageRefLabels(request.Inputs)
	compiled, referenced, err := compileExecutionPrompt(request.Prompt, request.Inputs, func(input ExecutionInput) (string, error) {
		label, ok := imageLabels[input.SlotIndex]
		if !ok {
			return "", executionPromptRefError("prompt_ref_unsupported_protocol", nil)
		}
		return label, nil
	})
	if err != nil {
		return "", nil, err
	}
	textParts := []string{}
	for _, input := range request.Inputs {
		if input.Kind != NodeKindText || referenced[input.SlotIndex] {
			continue
		}
		if strings.TrimSpace(input.Text) != "" {
			textParts = append(textParts, input.Text)
		}
	}
	if strings.TrimSpace(compiled) != "" {
		textParts = append(textParts, compiled)
	}
	text := strings.Join(textParts, "\n\n")
	images := []textImageInput{}
	for _, input := range request.Inputs {
		if input.Kind != NodeKindImage {
			continue
		}
		image, err := readTextImage(ctx, input)
		if err != nil {
			return "", nil, err
		}
		images = append(images, image)
	}
	if text == "" && len(images) == 0 {
		return "", nil, &TaskError{Code: "empty_input", Retryable: false}
	}
	return text, images, nil
}

// textImageRefLabels 按发送图片数组的 1-based 顺序预编译图片引用词
func textImageRefLabels(inputs []ExecutionInput) map[int]string {
	labels := make(map[int]string, len(inputs))
	count := 0
	for _, input := range inputs {
		if input.Kind != NodeKindImage {
			continue
		}
		count++
		labels[input.SlotIndex] = fmt.Sprintf("图片 %d", count)
	}
	return labels
}

func readTextImage(ctx context.Context, input ExecutionInput) (textImageInput, error) {
	if input.Open == nil {
		return textImageInput{}, &TaskError{Code: "input_unreadable", Retryable: false}
	}
	reader, err := input.Open(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return textImageInput{}, ctx.Err()
		}
		return textImageInput{}, &TaskError{Code: "input_unreadable", Retryable: false}
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, maxTextImageBytes+1))
	if err != nil {
		if ctx.Err() != nil {
			return textImageInput{}, ctx.Err()
		}
		return textImageInput{}, &TaskError{Code: "input_unreadable", Retryable: false}
	}
	if len(data) > maxTextImageBytes {
		return textImageInput{}, &TaskError{
			Code:      "input_too_large",
			Params:    map[string]string{"maxMiB": strconv.Itoa(maxTextImageBytes >> 20)},
			Retryable: false,
		}
	}
	mimeType := http.DetectContentType(data)
	switch mimeType {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
	default:
		return textImageInput{}, &TaskError{Code: "input_format_unsupported", Retryable: false}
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
		return nil, &TaskError{Code: "invalid_temperature", Retryable: false}
	}
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return nil, &TaskError{Code: "invalid_temperature", Retryable: false}
	}
	return &value, nil
}

// 仅在 Live 冒烟出站边界截断 max_tokens 以控制开销，不改动模型参数白名单与 ValidateConfig 契约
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
		return "", &TaskError{Code: "text_base_url_missing", Retryable: false}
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
			return "", &TaskError{Code: "gemini_model_id_empty", Retryable: false}
		}
		return versionedBase(base, "v1beta") + "/models/" + url.PathEscape(modelID) +
			":streamGenerateContent?alt=sse", nil
	default:
		return "", &TaskError{Code: "unknown_text_protocol", Retryable: false}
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
		return nil, &TaskError{Code: "unknown_text_protocol", Retryable: false}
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
	status := response.StatusCode
	switch status {
	case http.StatusUnauthorized:
		return &TaskError{Code: "auth_failed", Retryable: false}
	case http.StatusPaymentRequired:
		return &TaskError{Code: "insufficient_balance", Retryable: false}
	case http.StatusForbidden:
		return &TaskError{Code: "permission_denied", Retryable: false}
	case http.StatusRequestTimeout:
		return &TaskError{Code: "request_timeout", Retryable: true}
	case http.StatusTooManyRequests:
		return &TaskError{Code: "rate_limited", Retryable: true}
	}
	params := map[string]string{"status": strconv.Itoa(status)}
	if status >= http.StatusInternalServerError {
		return &TaskError{Code: "remote_server_error", Params: params, Retryable: true}
	}
	if status == http.StatusBadRequest || status == http.StatusUnprocessableEntity {
		body, _ := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
		if err := textKnownBaseRespError(body); err != nil {
			return err
		}
		detail := sanitizeTextError(textErrorMessage(body), apiKey)
		if detail != "" {
			params["detail"] = detail
			return &TaskError{Code: "text_http_error_detail", Params: params, Retryable: false}
		}
	}
	return &TaskError{Code: "text_http_error", Params: params, Retryable: false}
}

func readTextBusinessError(response *http.Response, apiKey string) error {
	body, _ := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
	if err := textKnownBaseRespError(body); err != nil {
		return err
	}
	detail := sanitizeTextError(textErrorMessage(body), apiKey)
	if detail == "" {
		return &TaskError{Code: "text_api_error", Retryable: false}
	}
	return &TaskError{
		Code:      "text_api_error_detail",
		Params:    map[string]string{"detail": detail},
		Retryable: false,
	}
}

func textKnownBaseRespError(body []byte) error {
	var payload struct {
		BaseResp *miniMaxBaseResp `json:"base_resp"`
	}
	if json.Unmarshal(body, &payload) != nil || payload.BaseResp == nil {
		return nil
	}
	code, ok := miniMaxKnownBizCode(payload.BaseResp.StatusCode)
	if !ok {
		return nil
	}
	return &TaskError{Code: code, Retryable: false}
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
