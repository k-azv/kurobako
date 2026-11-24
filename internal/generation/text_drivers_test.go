package generation

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type capturedTextRequest struct {
	Method string
	Path   string
	Header http.Header
	Body   []byte
}

func textDriverForProtocol(test *testing.T, protocol string) Driver {
	test.Helper()
	service := New(nil, nil, "")
	if err := RegisterTextDrivers(service); err != nil {
		test.Fatal(err)
	}
	driver, ok := service.tasks.driverFor(Provider{Track: TrackText, Protocol: protocol}, NodeKindText, "test-model")
	if !ok {
		test.Fatalf("no text driver registered for %s", protocol)
	}
	return driver
}

func testPNG(test *testing.T) []byte {
	test.Helper()
	var output bytes.Buffer
	if err := png.Encode(&output, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		test.Fatal(err)
	}
	return output.Bytes()
}

func TestOpenAIChatStreamsTextAndImagesWithTemperature(test *testing.T) {
	key := "sk-chat-private-7037865456"
	imageBytes := testPNG(test)
	imageURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(imageBytes)
	requests := make(chan capturedTextRequest, 1)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		requests <- capturedTextRequest{
			Method: request.Method,
			Path:   request.URL.Path,
			Header: request.Header.Clone(),
			Body:   body,
		}
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, ": keepalive\n\n")
		_, _ = io.WriteString(response, "event: message\ndata: {\"choices\":[{\"delta\":\ndata: {\"content\":\"第一段\"}}]}\n\n")
		_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"第二段\"}}]}\n\n")
		_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"完成\"}}]}\n\n")
		_, _ = io.WriteString(response, "data: [DONE]\n\n")
	}))
	test.Cleanup(server.Close)

	var emitted strings.Builder
	var chunks []string
	driver := textDriverForProtocol(test, ProtocolOpenAIChat)
	err := driver.StreamText(context.Background(), Connection{
		Protocol: ProtocolOpenAIChat,
		BaseURL:  server.URL,
		APIKey:   key,
		ModelID:  "vision-chat",
		Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
	}, ExecutionRequest{
		ModelID: "vision-chat",
		Prompt:  "请续写",
		Params:  map[string]string{"temperature": "0.4"},
		Inputs: []ExecutionInput{
			{Kind: NodeKindText, Text: "第一段参考"},
			{Kind: NodeKindImage, Open: func(context.Context) (io.ReadCloser, error) {
				return io.NopCloser(bytes.NewReader(imageBytes)), nil
			}},
			{Kind: NodeKindText, Text: "第二段参考"},
		},
	}, func(delta string) error {
		chunks = append(chunks, delta)
		emitted.WriteString(delta)
		return nil
	})
	if err != nil {
		test.Fatal(err)
	}
	if emitted.String() != "第一段第二段完成" || len(chunks) != 3 {
		test.Fatalf("streamed chunks = %#v, body = %q", chunks, emitted.String())
	}

	var captured capturedTextRequest
	select {
	case captured = <-requests:
	default:
		test.Fatal("server did not receive a request")
	}
	if captured.Method != http.MethodPost || captured.Path != "/chat/completions" {
		test.Fatalf("request = %s %s", captured.Method, captured.Path)
	}
	if captured.Header.Get("Authorization") != "Bearer "+key {
		test.Fatalf("authorization = %q", captured.Header.Get("Authorization"))
	}
	if captured.Header.Get("Accept") != "text/event-stream" ||
		captured.Header.Get("Content-Type") != "application/json" {
		test.Fatalf("request headers = %#v", captured.Header)
	}

	var payload struct {
		Model       string  `json:"model"`
		Stream      bool    `json:"stream"`
		Temperature float64 `json:"temperature"`
		Messages    []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(captured.Body, &payload); err != nil {
		test.Fatal(err)
	}
	if payload.Model != "vision-chat" || !payload.Stream || payload.Temperature != 0.4 ||
		len(payload.Messages) != 1 || payload.Messages[0].Role != "user" {
		test.Fatalf("payload = %#v, body = %s", payload, captured.Body)
	}
	var content []struct {
		Type     string `json:"type"`
		Text     string `json:"text"`
		ImageURL struct {
			URL string `json:"url"`
		} `json:"image_url"`
	}
	if err := json.Unmarshal(payload.Messages[0].Content, &content); err != nil {
		test.Fatal(err)
	}
	if len(content) != 2 ||
		content[0].Type != "text" ||
		content[0].Text != "第一段参考\n\n第二段参考\n\n请续写" ||
		content[1].Type != "image_url" ||
		content[1].ImageURL.URL != imageURL {
		test.Fatalf("message content = %#v", content)
	}
}

func TestOpenAIChatMiniMaxPresetUsesVersionedEndpoint(test *testing.T) {
	for _, modelID := range []string{"MiniMax-M3.1-Flash", "MiniMax-M3"} {
		modelID := modelID
		test.Run(modelID, func(test *testing.T) {
			requests := make(chan capturedTextRequest, 1)
			server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
				body, _ := io.ReadAll(request.Body)
				requests <- capturedTextRequest{
					Path:   request.URL.Path,
					Header: request.Header.Clone(),
					Body:   body,
				}
				response.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"MiniMax 输出\"},\"finish_reason\":\"stop\"}]}\n\n")
			}))
			test.Cleanup(server.Close)

			var output strings.Builder
			driver := textDriverForProtocol(test, ProtocolOpenAIChat)
			err := driver.StreamText(context.Background(), Connection{
				PresetID: "minimax",
				SiteID:   "cn",
				Protocol: ProtocolOpenAIChat,
				BaseURL:  server.URL,
				APIKey:   "minimax-key",
				ModelID:  modelID,
				Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
			}, ExecutionRequest{
				ModelID: modelID,
				Prompt:  "生成旁白",
			}, func(delta string) error {
				output.WriteString(delta)
				return nil
			})
			if err != nil {
				test.Fatal(err)
			}
			if output.String() != "MiniMax 输出" {
				test.Fatalf("output = %q", output.String())
			}
			captured := <-requests
			if captured.Path != "/v1/chat/completions" {
				test.Fatalf("path = %q", captured.Path)
			}
			if captured.Header.Get("Authorization") != "Bearer minimax-key" {
				test.Fatalf("authorization = %q", captured.Header.Get("Authorization"))
			}
			var payload struct {
				Model    string `json:"model"`
				Messages []struct {
					Content string `json:"content"`
				} `json:"messages"`
			}
			if err := json.Unmarshal(captured.Body, &payload); err != nil {
				test.Fatal(err)
			}
			if payload.Model != modelID || len(payload.Messages) != 1 ||
				payload.Messages[0].Content != "生成旁白" {
				test.Fatalf("payload = %#v", payload)
			}
		})
	}
}

func TestOpenAIChatLiveMiniMaxStreamTextCapsMaxTokens(test *testing.T) {
	test.Setenv("KUROBAKO_LIVE_MINIMAX", "1")
	ctx := context.Background()
	service := New(nil, nil, test.TempDir())
	provider, err := service.CreateProvider(ctx, CreateProviderInput{
		Name:     "MiniMax Live 文本",
		Track:    TrackText,
		PresetID: presetMiniMax,
		SiteID:   "cn",
		Protocol: ProtocolOpenAIChat,
		APIKey:   "live-smoke-key",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := service.ResolveProviderModel(ctx, provider.ID, "MiniMax-M3.1-Flash", NodeKindText)
	if err != nil {
		test.Fatal(err)
	}
	params := EffectiveParams(model, "script", map[string]string{"temperature": "0.7", "max_tokens": "512"})
	if _, leaked := params["max_tokens"]; leaked {
		test.Fatalf("EffectiveParams 不应接纳未声明的 max_tokens: %#v", params)
	}
	validation, err := service.ValidateDraft(ctx, ValidationRequest{
		ProviderID: provider.ID,
		ModelID:    model.ID,
		NodeKind:   NodeKindText,
		InputMode:  "script",
		Prompt:     "请直接输出：修订完成",
		Params:     params,
		ForSubmit:  true,
	})
	if err != nil {
		test.Fatal(err)
	}
	if len(validation.Errors) != 0 {
		test.Fatalf("ValidateDraft errors = %#v", validation.Errors)
	}
	invalidParams := EffectiveParams(model, "script", nil)
	invalidParams["max_tokens"] = "512"
	validation, err = service.ValidateDraft(ctx, ValidationRequest{
		ProviderID: provider.ID,
		ModelID:    model.ID,
		NodeKind:   NodeKindText,
		InputMode:  "script",
		Prompt:     "请直接输出：修订完成",
		Params:     invalidParams,
		ForSubmit:  true,
	})
	if err != nil {
		test.Fatal(err)
	}
	if validation.Valid {
		test.Fatalf("未声明的 max_tokens 不应通过校验: %#v", validation)
	}
	hasUnknownParameter := false
	for _, issue := range validation.Errors {
		if issue.Code == "parameter_unknown" {
			hasUnknownParameter = true
			break
		}
	}
	if !hasUnknownParameter {
		test.Fatalf("未声明的 max_tokens 错误码 = %#v", validation.Errors)
	}

	requests := make(chan capturedTextRequest, 2)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		requests <- capturedTextRequest{
			Method: request.Method,
			Path:   request.URL.Path,
			Header: request.Header.Clone(),
			Body:   body,
		}
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"修订完成\"},\"finish_reason\":\"stop\"}]}\n\n")
	}))
	test.Cleanup(server.Close)

	var output strings.Builder
	err = textDriverForProtocol(test, ProtocolOpenAIChat).StreamText(
		context.Background(),
		Connection{
			Protocol: ProtocolOpenAIChat,
			BaseURL:  server.URL,
			APIKey:   "live-smoke-key",
			ModelID:  model.ID,
			Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
		},
		ExecutionRequest{ModelID: model.ID, Prompt: "请直接输出：修订完成", Params: params},
		func(delta string) error {
			output.WriteString(delta)
			return nil
		},
	)
	if err != nil {
		test.Fatal(err)
	}
	if output.String() != "修订完成" {
		test.Fatalf("output = %q", output.String())
	}
	captured := <-requests
	if captured.Method != http.MethodPost || captured.Path != "/chat/completions" {
		test.Fatalf("request = %s %s", captured.Method, captured.Path)
	}
	var payload struct {
		MaxTokens int `json:"max_tokens"`
	}
	if err := json.Unmarshal(captured.Body, &payload); err != nil {
		test.Fatal(err)
	}
	if payload.MaxTokens != 64 {
		test.Fatalf("request max_tokens = %d, body = %s", payload.MaxTokens, captured.Body)
	}

	var nonMiniMaxOutput strings.Builder
	err = textDriverForProtocol(test, ProtocolOpenAIChat).StreamText(
		context.Background(),
		Connection{
			Protocol: ProtocolOpenAIChat,
			BaseURL:  server.URL,
			APIKey:   "live-smoke-key",
			ModelID:  "gpt-4o-mini",
			Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
		},
		ExecutionRequest{ModelID: "gpt-4o-mini", Prompt: "请直接输出：修订完成"},
		func(delta string) error {
			nonMiniMaxOutput.WriteString(delta)
			return nil
		},
	)
	if err != nil {
		test.Fatal(err)
	}
	if nonMiniMaxOutput.String() != "修订完成" {
		test.Fatalf("non-MiniMax output = %q", nonMiniMaxOutput.String())
	}
	captured = <-requests
	var nonMiniMaxPayload struct {
		MaxTokens *int `json:"max_tokens"`
	}
	if err := json.Unmarshal(captured.Body, &nonMiniMaxPayload); err != nil {
		test.Fatal(err)
	}
	if nonMiniMaxPayload.MaxTokens != nil {
		test.Fatalf("非 MiniMax 请求不应注入 max_tokens: %s", captured.Body)
	}
}

func TestTextLiveMaxTokensRequiresOptInAndMiniMaxModel(test *testing.T) {
	test.Setenv("KUROBAKO_LIVE_MINIMAX", "")
	for _, modelID := range []string{"MiniMax-M3", "MiniMax-M3.1-Flash", "gpt-4o-mini"} {
		if got := textLiveMaxTokens(modelID); got != nil {
			test.Fatalf("textLiveMaxTokens(%q) = %d, want nil", modelID, *got)
		}
	}
	test.Setenv("KUROBAKO_LIVE_MINIMAX", "1")
	for _, modelID := range []string{"MiniMax-M3", "MiniMax-M3.1-Flash"} {
		got := textLiveMaxTokens(modelID)
		if got == nil || *got != 64 {
			test.Fatalf("textLiveMaxTokens(%q) = %v, want 64", modelID, got)
		}
	}
	if got := textLiveMaxTokens("gpt-4o-mini"); got != nil {
		test.Fatalf("textLiveMaxTokens(gpt-4o-mini) = %d, want nil", *got)
	}
}

func TestTextRequestPayloadWritesMaxTokensForEveryProtocol(test *testing.T) {
	maxTokens := 48
	for _, protocol := range []string{
		ProtocolOpenAIChat,
		ProtocolOpenAIResponses,
		ProtocolAnthropicMessages,
		ProtocolGoogleGemini,
	} {
		protocol := protocol
		test.Run(protocol, func(test *testing.T) {
			payload, err := textRequestPayload(protocol, "test-model", "hi", nil, nil, &maxTokens)
			if err != nil {
				test.Fatal(err)
			}
			switch protocol {
			case ProtocolOpenAIChat, ProtocolAnthropicMessages:
				if payload["max_tokens"] != maxTokens {
					test.Fatalf("%s max_tokens = %#v", protocol, payload["max_tokens"])
				}
			case ProtocolOpenAIResponses:
				if payload["max_output_tokens"] != maxTokens {
					test.Fatalf("%s max_output_tokens = %#v", protocol, payload["max_output_tokens"])
				}
			case ProtocolGoogleGemini:
				config, ok := payload["generationConfig"].(map[string]any)
				if !ok || config["maxOutputTokens"] != maxTokens {
					test.Fatalf("%s generationConfig = %#v", protocol, payload["generationConfig"])
				}
			}
		})
	}
}

func TestOpenAIChatContentFilterFailsAfterPartialOutput(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"部分正文\"}}]}\n\n")
		_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"content_filter\"}]}\n\n")
		_, _ = io.WriteString(response, "data: [DONE]\n\n")
	}))
	test.Cleanup(server.Close)

	var output strings.Builder
	err := textDriverForProtocol(test, ProtocolOpenAIChat).StreamText(
		context.Background(),
		Connection{
			Protocol: ProtocolOpenAIChat,
			BaseURL:  server.URL,
			ModelID:  "test-model",
			Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
		},
		ExecutionRequest{ModelID: "test-model", Prompt: "hi"},
		func(delta string) error {
			output.WriteString(delta)
			return nil
		},
	)
	var taskErr *TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "content_filtered" || taskErr.Retryable {
		test.Fatalf("error = %#v", err)
	}
	if taskErr.Message != "模型因内容过滤中断输出" {
		test.Fatalf("message = %q", taskErr.Message)
	}
	if output.String() != "部分正文" {
		test.Fatalf("partial output = %q", output.String())
	}
}

func TestOpenAIChatKeepsReadingAfterFinishReason(test *testing.T) {
	cases := []struct {
		name     string
		tail     string
		wantErr  bool
		wantCode string
	}{
		{
			name:     "error after stop",
			tail:     "event: error\ndata: {\"error\":{\"message\":\"after stop\"}}\n\n",
			wantErr:  true,
			wantCode: "stream_error",
		},
		{name: "done after stop", tail: "data: [DONE]\n\n"},
		{name: "eof after stop"},
	}
	for _, current := range cases {
		current := current
		test.Run(current.name, func(test *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"完成\"},\"finish_reason\":\"stop\"}]}\n\n")
				_, _ = io.WriteString(response, current.tail)
			}))
			test.Cleanup(server.Close)

			var output strings.Builder
			err := textDriverForProtocol(test, ProtocolOpenAIChat).StreamText(
				context.Background(),
				Connection{
					Protocol: ProtocolOpenAIChat,
					BaseURL:  server.URL,
					ModelID:  "test-model",
					Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
				},
				ExecutionRequest{ModelID: "test-model", Prompt: "hi"},
				func(delta string) error {
					output.WriteString(delta)
					return nil
				},
			)
			if current.wantErr {
				var taskErr *TaskError
				if !errors.As(err, &taskErr) || taskErr.Code != current.wantCode {
					test.Fatalf("error = %#v, want %s", err, current.wantCode)
				}
				return
			}
			if err != nil {
				test.Fatal(err)
			}
			if output.String() != "完成" {
				test.Fatalf("output = %q", output.String())
			}
		})
	}
}

func TestOpenAIResponsesStreamsTextAndImages(test *testing.T) {
	key := "sk-bfgc-wvvwgnj-3674916049"
	imageBytes := testPNG(test)
	imageURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(imageBytes)
	requests := make(chan capturedTextRequest, 1)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		requests <- capturedTextRequest{
			Method: request.Method,
			Path:   request.URL.Path,
			Header: request.Header.Clone(),
			Body:   body,
		}
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Responses \"}\n\n")
		_, _ = io.WriteString(response, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"完成\"}\n\n")
		_, _ = io.WriteString(response, "event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n")
		_, _ = io.WriteString(response, "data: [DONE]\n\n")
	}))
	test.Cleanup(server.Close)

	var chunks []string
	driver := textDriverForProtocol(test, ProtocolOpenAIResponses)
	err := driver.StreamText(context.Background(), Connection{
		Protocol: ProtocolOpenAIResponses,
		BaseURL:  server.URL + "/v1",
		APIKey:   key,
		ModelID:  "responses-vision",
		Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
	}, ExecutionRequest{
		ModelID: "responses-vision",
		Prompt:  "解释画面",
		Params:  map[string]string{"temperature": "0.2"},
		Inputs: []ExecutionInput{
			{Kind: NodeKindText, Text: "上游文本"},
			{Kind: NodeKindImage, Open: func(context.Context) (io.ReadCloser, error) {
				return io.NopCloser(bytes.NewReader(imageBytes)), nil
			}},
		},
	}, func(delta string) error {
		chunks = append(chunks, delta)
		return nil
	})
	if err != nil {
		test.Fatal(err)
	}
	if strings.Join(chunks, "") != "Responses 完成" {
		test.Fatalf("chunks = %#v", chunks)
	}

	captured := <-requests
	if captured.Method != http.MethodPost || captured.Path != "/v1/responses" {
		test.Fatalf("request = %s %s", captured.Method, captured.Path)
	}
	if captured.Header.Get("Authorization") != "Bearer "+key {
		test.Fatalf("authorization = %q", captured.Header.Get("Authorization"))
	}
	var payload struct {
		Model       string  `json:"model"`
		Stream      bool    `json:"stream"`
		Temperature float64 `json:"temperature"`
		Input       []struct {
			Role    string `json:"role"`
			Content []struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				ImageURL string `json:"image_url"`
			} `json:"content"`
		} `json:"input"`
	}
	if err := json.Unmarshal(captured.Body, &payload); err != nil {
		test.Fatal(err)
	}
	if payload.Model != "responses-vision" || !payload.Stream || payload.Temperature != 0.2 ||
		len(payload.Input) != 1 || payload.Input[0].Role != "user" ||
		len(payload.Input[0].Content) != 2 {
		test.Fatalf("payload = %#v, body = %s", payload, captured.Body)
	}
	content := payload.Input[0].Content
	if content[0].Type != "input_text" || content[0].Text != "上游文本\n\n解释画面" ||
		content[1].Type != "input_image" || content[1].ImageURL != imageURL {
		test.Fatalf("content = %#v", content)
	}
}

func TestAnthropicMessagesStreamsTextAndImages(test *testing.T) {
	key := "sk-ant-api03-jfznwovh-6503934227"
	imageBytes := testPNG(test)
	imageData := base64.StdEncoding.EncodeToString(imageBytes)
	requests := make(chan capturedTextRequest, 1)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		requests <- capturedTextRequest{
			Method: request.Method,
			Path:   request.URL.Path,
			Header: request.Header.Clone(),
			Body:   body,
		}
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Anthropic \"}}\n\n")
		_, _ = io.WriteString(response, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"完成\"}}\n\n")
		_, _ = io.WriteString(response, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
	}))
	test.Cleanup(server.Close)

	var chunks []string
	driver := textDriverForProtocol(test, ProtocolAnthropicMessages)
	err := driver.StreamText(context.Background(), Connection{
		Protocol: ProtocolAnthropicMessages,
		BaseURL:  server.URL,
		APIKey:   key,
		ModelID:  "claude-test",
		Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
	}, ExecutionRequest{
		ModelID: "claude-test",
		Prompt:  "分析图片",
		Params:  map[string]string{"temperature": "0.1"},
		Inputs: []ExecutionInput{
			{Kind: NodeKindText, Text: "剧本参考"},
			{Kind: NodeKindImage, Open: func(context.Context) (io.ReadCloser, error) {
				return io.NopCloser(bytes.NewReader(imageBytes)), nil
			}},
		},
	}, func(delta string) error {
		chunks = append(chunks, delta)
		return nil
	})
	if err != nil {
		test.Fatal(err)
	}
	if strings.Join(chunks, "") != "Anthropic 完成" {
		test.Fatalf("chunks = %#v", chunks)
	}

	captured := <-requests
	if captured.Method != http.MethodPost || captured.Path != "/v1/messages" {
		test.Fatalf("request = %s %s", captured.Method, captured.Path)
	}
	if captured.Header.Get("x-api-key") != key ||
		captured.Header.Get("anthropic-version") != "2023-06-01" ||
		captured.Header.Get("Authorization") != "" {
		test.Fatalf("headers = %#v", captured.Header)
	}
	var payload struct {
		Model       string  `json:"model"`
		Stream      bool    `json:"stream"`
		MaxTokens   int     `json:"max_tokens"`
		Temperature float64 `json:"temperature"`
		Messages    []struct {
			Role    string `json:"role"`
			Content []struct {
				Type   string `json:"type"`
				Text   string `json:"text"`
				Source struct {
					Type      string `json:"type"`
					MediaType string `json:"media_type"`
					Data      string `json:"data"`
				} `json:"source"`
			} `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(captured.Body, &payload); err != nil {
		test.Fatal(err)
	}
	if payload.Model != "claude-test" || !payload.Stream || payload.MaxTokens != 4096 ||
		payload.Temperature != 0.1 || len(payload.Messages) != 1 ||
		payload.Messages[0].Role != "user" || len(payload.Messages[0].Content) != 2 {
		test.Fatalf("payload = %#v, body = %s", payload, captured.Body)
	}
	content := payload.Messages[0].Content
	if content[0].Type != "text" || content[0].Text != "剧本参考\n\n分析图片" ||
		content[1].Type != "image" ||
		content[1].Source.Type != "base64" ||
		content[1].Source.MediaType != "image/png" ||
		content[1].Source.Data != imageData {
		test.Fatalf("content = %#v", content)
	}
}

func TestGoogleGeminiStreamsTextAndImages(test *testing.T) {
	key := "gemini-key-jvmjiqv-3059468192"
	imageBytes := testPNG(test)
	imageData := base64.StdEncoding.EncodeToString(imageBytes)
	requests := make(chan capturedTextRequest, 1)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		requests <- capturedTextRequest{
			Method: request.Method,
			Path:   request.URL.Path,
			Header: request.Header.Clone(),
			Body:   body,
		}
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Gemini \"}]}}]}\n\n")
		_, _ = io.WriteString(response, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"完成\"}]},\"finishReason\":\"STOP\"}]}\n\n")
	}))
	test.Cleanup(server.Close)

	var chunks []string
	driver := textDriverForProtocol(test, ProtocolGoogleGemini)
	err := driver.StreamText(context.Background(), Connection{
		Protocol: ProtocolGoogleGemini,
		BaseURL:  server.URL,
		APIKey:   key,
		ModelID:  "models/gemini-test",
		Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
	}, ExecutionRequest{
		ModelID: "models/gemini-test",
		Prompt:  "描述画面",
		Params:  map[string]string{"temperature": "0.9"},
		Inputs: []ExecutionInput{
			{Kind: NodeKindText, Text: "画面说明"},
			{Kind: NodeKindImage, Open: func(context.Context) (io.ReadCloser, error) {
				return io.NopCloser(bytes.NewReader(imageBytes)), nil
			}},
		},
	}, func(delta string) error {
		chunks = append(chunks, delta)
		return nil
	})
	if err != nil {
		test.Fatal(err)
	}
	if strings.Join(chunks, "") != "Gemini 完成" {
		test.Fatalf("chunks = %#v", chunks)
	}

	var captured capturedTextRequest
	select {
	case captured = <-requests:
	default:
		test.Fatal("server did not receive a request")
	}
	if captured.Method != http.MethodPost ||
		captured.Path != "/v1beta/models/gemini-test:streamGenerateContent" {
		test.Fatalf("request = %s %s", captured.Method, captured.Path)
	}
	if captured.Header.Get("x-goog-api-key") != key ||
		captured.Header.Get("Authorization") != "" {
		test.Fatalf("headers = %#v", captured.Header)
	}
	var payload struct {
		Contents []struct {
			Role  string `json:"role"`
			Parts []struct {
				Text       string `json:"text"`
				InlineData struct {
					MIMEType string `json:"mimeType"`
					Data     string `json:"data"`
				} `json:"inlineData"`
			} `json:"parts"`
		} `json:"contents"`
		GenerationConfig struct {
			Temperature float64 `json:"temperature"`
		} `json:"generationConfig"`
	}
	if err := json.Unmarshal(captured.Body, &payload); err != nil {
		test.Fatal(err)
	}
	if len(payload.Contents) != 1 || payload.Contents[0].Role != "user" ||
		len(payload.Contents[0].Parts) != 2 ||
		payload.GenerationConfig.Temperature != 0.9 {
		test.Fatalf("payload = %#v, body = %s", payload, captured.Body)
	}
	parts := payload.Contents[0].Parts
	if parts[0].Text != "画面说明\n\n描述画面" ||
		parts[1].InlineData.MIMEType != "image/png" ||
		parts[1].InlineData.Data != imageData {
		test.Fatalf("parts = %#v", parts)
	}
}

func TestGoogleGeminiBlockedFinishReasonWithoutTextIsFailure(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "data: {\"candidates\":[{\"finishReason\":\"SAFETY\"}]}\n\n")
	}))
	test.Cleanup(server.Close)
	driver := textDriverForProtocol(test, ProtocolGoogleGemini)
	err := driver.StreamText(context.Background(), Connection{
		Protocol: ProtocolGoogleGemini, BaseURL: server.URL, APIKey: "key", ModelID: "gemini-test",
		Client: platform.NewLoopbackHTTPClient(2 * time.Second),
	}, ExecutionRequest{ModelID: "gemini-test", Prompt: "test"}, func(string) error { return nil })
	var taskErr *TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "content_blocked" || taskErr.Retryable {
		test.Fatalf("error = %#v", err)
	}
}

func TestGoogleGeminiBlockedFinishReasonAfterTextIsFailure(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"部分正文\"}]}}]}\n\n")
		_, _ = io.WriteString(response, "data: {\"candidates\":[{\"finishReason\":\"SAFETY\"}]}\n\n")
	}))
	test.Cleanup(server.Close)

	var output strings.Builder
	err := textDriverForProtocol(test, ProtocolGoogleGemini).StreamText(
		context.Background(),
		Connection{
			Protocol: ProtocolGoogleGemini, BaseURL: server.URL, APIKey: "key", ModelID: "gemini-test",
			Client: platform.NewLoopbackHTTPClient(2 * time.Second),
		},
		ExecutionRequest{ModelID: "gemini-test", Prompt: "test"},
		func(delta string) error {
			output.WriteString(delta)
			return nil
		},
	)
	var taskErr *TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "content_blocked" || taskErr.Retryable {
		test.Fatalf("error = %#v", err)
	}
	if output.String() != "部分正文" {
		test.Fatalf("partial output = %q", output.String())
	}
}

type emptyTextStreamDriver struct {
	textHTTPDriver
}

func (emptyTextStreamDriver) StreamText(_ context.Context, _ Connection, _ ExecutionRequest, emit func(string) error) error {
	for _, chunk := range []string{"  ", "\n\t"} {
		if err := emit(chunk); err != nil {
			return err
		}
	}
	return nil
}

type recordingTextOutcomeBuilder struct {
	calls int
}

func (builder *recordingTextOutcomeBuilder) BuildMediaOutcomeStatements(context.Context, MediaOutcome) (MediaOutcomePlan, error) {
	builder.calls++
	return MediaOutcomePlan{}, errors.New("unexpected media outcome")
}

func (builder *recordingTextOutcomeBuilder) BuildTextOutcomeStatements(context.Context, TextOutcome) (TextOutcomePlan, error) {
	builder.calls++
	return TextOutcomePlan{OutputAssetID: "unexpected-text-output"}, nil
}

func TestTextRunRejectsWhitespaceOnlyOutputWithoutArchiving(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, ":memory:")
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	migrations := append(asset.Migrations(), Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	service := New(store, nil, "")
	service.tasks.options = normalizeTaskEngineOptions(TaskEngineOptions{RequestTimeout: time.Second})
	builder := &recordingTextOutcomeBuilder{}
	service.AttachOutcomeStatementBuilder(builder)
	provider, err := service.CreateProvider(ctx, CreateProviderInput{
		Name: "空输出账号", Track: TrackText, Protocol: ProtocolOpenAIChat,
		BaseURL: "http://127.0.0.1:1", APIKey: "empty-output-key",
		ManualModels: []string{"empty-output-model"},
	})
	if err != nil {
		test.Fatal(err)
	}
	if err := service.RegisterTextDriver(ProtocolOpenAIChat, emptyTextStreamDriver{}); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			prompt,params_json,supports_cancel,progress,error_message,created_at,updated_at
		) VALUES('empty-output-task','project','node','text','submitting',?,'empty-output-model',
			'script','','{}',0,0,'',1,1)`,
		Args: []any{provider.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	task, err := service.loadTaskRecord(ctx, "empty-output-task")
	if err != nil {
		test.Fatal(err)
	}
	service.runText(&taskJob{id: task.ID, ctx: ctx}, task, ExecutionRequest{})
	finished, err := service.GetTask(ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if finished.Status != TaskStatusFailed {
		test.Fatalf("task = %#v", finished)
	}
	if finished.ErrorMessage != "服务商未返回文本内容" {
		test.Fatalf("error message = %q", finished.ErrorMessage)
	}
	if builder.calls != 0 {
		test.Fatalf("text outcome builder called %d times", builder.calls)
	}
}

type nonEmptyTextStreamDriver struct {
	textHTTPDriver
}

func (nonEmptyTextStreamDriver) StreamText(_ context.Context, _ Connection, _ ExecutionRequest, emit func(string) error) error {
	return emit("有效正文")
}

type emptyOutputTextOutcomeBuilder struct {
	calls int
}

func (builder *emptyOutputTextOutcomeBuilder) BuildMediaOutcomeStatements(context.Context, MediaOutcome) (MediaOutcomePlan, error) {
	return MediaOutcomePlan{}, errors.New("unexpected media outcome")
}

func (builder *emptyOutputTextOutcomeBuilder) BuildTextOutcomeStatements(_ context.Context, outcome TextOutcome) (TextOutcomePlan, error) {
	builder.calls++
	if outcome.Body == "" {
		return TextOutcomePlan{}, errors.New("unexpected empty text body")
	}
	return TextOutcomePlan{
		Statements: []sqlite.Statement{{
			SQL: "INSERT INTO archive_rejection_sentinel(marker) VALUES('unexpected-text-statements')",
		}},
	}, nil
}

func TestTextArchiveRejectsEmptyOutputAssetWithoutPersistingStatements(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, ":memory:")
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	migrations := append(asset.Migrations(), Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: "CREATE TABLE archive_rejection_sentinel(marker TEXT NOT NULL)",
	}}); err != nil {
		test.Fatal(err)
	}
	service := New(store, nil, "")
	service.tasks.options = normalizeTaskEngineOptions(TaskEngineOptions{RequestTimeout: time.Second})
	builder := &emptyOutputTextOutcomeBuilder{}
	service.AttachOutcomeStatementBuilder(builder)
	provider, err := service.CreateProvider(ctx, CreateProviderInput{
		Name: "空产物账号", Track: TrackText, Protocol: ProtocolOpenAIChat,
		BaseURL: "http://127.0.0.1:1", APIKey: "empty-output-key",
		ManualModels: []string{"empty-output-model"},
	})
	if err != nil {
		test.Fatal(err)
	}
	if err := service.RegisterTextDriver(ProtocolOpenAIChat, nonEmptyTextStreamDriver{}); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			prompt,params_json,supports_cancel,progress,error_message,created_at,updated_at
		) VALUES('empty-asset-task','project','node','text','submitting',?,'empty-output-model',
			'script','','{}',0,0,'',1,1)`,
		Args: []any{provider.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	task, err := service.loadTaskRecord(ctx, "empty-asset-task")
	if err != nil {
		test.Fatal(err)
	}
	service.runText(&taskJob{id: task.ID, ctx: ctx}, task, ExecutionRequest{})
	finished, err := service.GetTask(ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if finished.Status != TaskStatusFailed {
		test.Fatalf("task = %#v", finished)
	}
	if finished.ErrorMessage != "生成服务请求失败" {
		test.Fatalf("error message = %q", finished.ErrorMessage)
	}
	if builder.calls != 1 {
		test.Fatalf("text outcome builder called %d times", builder.calls)
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM archive_rejection_sentinel")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("rejected outcome statements were persisted: %#v", rows.Values)
	}
}

func TestTextDriverClassifiesHTTPErrorsAndRedactsAPIKey(test *testing.T) {
	key := "sk-redact-http-1834430230"
	for _, scenario := range []struct {
		status    int
		retryable bool
	}{
		{status: http.StatusBadRequest},
		{status: http.StatusUnauthorized},
		{status: http.StatusForbidden},
		{status: http.StatusNotFound},
		{status: http.StatusUnprocessableEntity},
		{status: http.StatusTooManyRequests, retryable: true},
		{status: http.StatusInternalServerError, retryable: true},
	} {
		scenario := scenario
		test.Run(http.StatusText(scenario.status), func(test *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", "application/json")
				response.WriteHeader(scenario.status)
				_, _ = io.WriteString(response, `{"error":{"message":"rejected `+key+`"}}`)
			}))
			test.Cleanup(server.Close)

			driver := textDriverForProtocol(test, ProtocolOpenAIChat)
			err := driver.StreamText(context.Background(), Connection{
				Protocol: ProtocolOpenAIChat, BaseURL: server.URL, APIKey: key, ModelID: "model",
				Client: platform.NewLoopbackHTTPClient(2 * time.Second),
			}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
			var taskErr *TaskError
			if !errors.As(err, &taskErr) {
				test.Fatalf("error = %v, want TaskError", err)
			}
			if taskErr.Retryable != scenario.retryable {
				test.Fatalf("retryable = %v, want %v", taskErr.Retryable, scenario.retryable)
			}
			if strings.Contains(taskErr.Message, key) || !strings.Contains(taskErr.Message, "[REDACTED]") {
				test.Fatalf("message = %q", taskErr.Message)
			}
		})
	}
}

func TestTextDriverRejectsStreamErrorEventsAndRedactsAPIKey(test *testing.T) {
	key := "stream-redact-1903992245"
	cases := []struct {
		name     string
		protocol string
		response string
	}{
		{
			name: "openai chat", protocol: ProtocolOpenAIChat,
			response: "event: error\ndata: {\"error\":{\"message\":\"chat failed " + key + "\"}}\n\n",
		},
		{
			name: "openai responses", protocol: ProtocolOpenAIResponses,
			response: "event: response.failed\ndata: {\"type\":\"response.failed\",\"error\":{\"message\":\"responses failed " + key + "\"}}\n\n",
		},
		{
			name: "anthropic", protocol: ProtocolAnthropicMessages,
			response: "event: error\ndata: {\"type\":\"error\",\"error\":{\"message\":\"anthropic failed " + key + "\"}}\n\n",
		},
		{
			name: "gemini", protocol: ProtocolGoogleGemini,
			response: "data: {\"error\":{\"message\":\"gemini failed " + key + "\"}}\n\n",
		},
	}
	for _, current := range cases {
		current := current
		test.Run(current.name, func(test *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(response, current.response)
			}))
			test.Cleanup(server.Close)
			driver := textDriverForProtocol(test, current.protocol)
			err := driver.StreamText(context.Background(), Connection{
				Protocol: current.protocol, BaseURL: server.URL, APIKey: key, ModelID: "model",
				Client: platform.NewLoopbackHTTPClient(2 * time.Second),
			}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Retryable {
				test.Fatalf("error = %#v", err)
			}
			if strings.Contains(taskErr.Message, key) {
				test.Fatalf("stream error exposed API key: %q", taskErr.Message)
			}
		})
	}
}

func TestTextDriverRejectsEOFBeforeCompletionSignal(test *testing.T) {
	cases := []struct {
		name     string
		protocol string
		response string
	}{
		{
			name: "openai chat", protocol: ProtocolOpenAIChat,
			response: "data: {\"choices\":[{\"delta\":{\"content\":\"半截\"}}]}\n\n",
		},
		{
			name: "openai responses", protocol: ProtocolOpenAIResponses,
			response: "data: {\"type\":\"response.output_text.delta\",\"delta\":\"半截\"}\n\n",
		},
		{
			name: "anthropic", protocol: ProtocolAnthropicMessages,
			response: "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"半截\"}}\n\n",
		},
		{
			name: "gemini", protocol: ProtocolGoogleGemini,
			response: "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"半截\"}]}}]}\n\n",
		},
	}
	for _, current := range cases {
		current := current
		test.Run(current.name, func(test *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(response, current.response)
			}))
			test.Cleanup(server.Close)
			var output strings.Builder
			driver := textDriverForProtocol(test, current.protocol)
			err := driver.StreamText(context.Background(), Connection{
				Protocol: current.protocol, BaseURL: server.URL, APIKey: "key", ModelID: "model",
				Client: platform.NewLoopbackHTTPClient(2 * time.Second),
			}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(delta string) error {
				output.WriteString(delta)
				return nil
			})
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Code != "stream_truncated" || taskErr.Retryable {
				test.Fatalf("error = %#v", err)
			}
			if output.String() != "半截" {
				test.Fatalf("partial output = %q", output.String())
			}
		})
	}
}

func TestTextDriverValidatesInputsBeforeRequest(test *testing.T) {
	oversized := bytes.Repeat([]byte{0}, maxTextImageBytes+1)
	cases := []struct {
		name    string
		request ExecutionRequest
		code    string
	}{
		{
			name: "empty text and images",
			request: ExecutionRequest{
				Prompt: " \n ", Inputs: []ExecutionInput{{Kind: NodeKindText, Text: "\t"}},
			},
			code: "empty_input",
		},
		{
			name:    "invalid temperature",
			request: ExecutionRequest{Prompt: "test", Params: map[string]string{"temperature": "warm"}},
			code:    "invalid_temperature",
		},
		{
			name: "unsupported image",
			request: ExecutionRequest{Inputs: []ExecutionInput{{
				Kind: NodeKindImage,
				Open: func(context.Context) (io.ReadCloser, error) {
					return io.NopCloser(strings.NewReader("not an image")), nil
				},
			}}},
			code: "invalid_input",
		},
		{
			name: "oversized image",
			request: ExecutionRequest{Inputs: []ExecutionInput{{
				Kind: NodeKindImage,
				Open: func(context.Context) (io.ReadCloser, error) {
					return io.NopCloser(bytes.NewReader(oversized)), nil
				},
			}}},
			code: "invalid_input",
		},
	}
	for _, current := range cases {
		current := current
		test.Run(current.name, func(test *testing.T) {
			driver := textDriverForProtocol(test, ProtocolOpenAIChat)
			err := driver.StreamText(context.Background(), Connection{
				Protocol: ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:1", APIKey: "key", ModelID: "model",
			}, current.request, func(string) error { return nil })
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Code != current.code || taskErr.Retryable {
				test.Fatalf("error = %#v, want non-retryable %s", err, current.code)
			}
		})
	}
}

func TestTextDriverStopsAtFirstEmitError(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"第一段\"}}]}\n\n")
		_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"第二段\"},\"finish_reason\":\"stop\"}]}\n\n")
	}))
	test.Cleanup(server.Close)
	stop := errors.New("stop streaming")
	calls := 0
	driver := textDriverForProtocol(test, ProtocolOpenAIChat)
	err := driver.StreamText(context.Background(), Connection{
		Protocol: ProtocolOpenAIChat, BaseURL: server.URL, APIKey: "key", ModelID: "model",
		Client: platform.NewLoopbackHTTPClient(2 * time.Second),
	}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error {
		calls++
		return stop
	})
	if !errors.Is(err, stop) || calls != 1 {
		test.Fatalf("error = %v, emit calls = %d", err, calls)
	}
}

func TestTextDriverHonorsLoopbackGuardForDirectAndRedirectRequests(test *testing.T) {
	key := "guard-key-4022249460"
	driver := textDriverForProtocol(test, ProtocolOpenAIChat)

	test.Run("direct non-loopback", func(test *testing.T) {
		err := driver.StreamText(context.Background(), Connection{
			Protocol: ProtocolOpenAIChat, BaseURL: "https://example.com", APIKey: key, ModelID: "model",
			Client: platform.NewLoopbackHTTPClient(2 * time.Second),
		}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
		if !errors.Is(err, platform.ErrLoopbackOnly) {
			test.Fatalf("error = %v, want ErrLoopbackOnly", err)
		}
	})

	test.Run("fallback guarded client", func(test *testing.T) {
		err := driver.StreamText(context.Background(), Connection{
			Protocol: ProtocolOpenAIChat, BaseURL: "https://example.com", APIKey: key, ModelID: "model",
		}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
		if !errors.Is(err, platform.ErrLoopbackOnly) {
			test.Fatalf("error = %v, want ErrLoopbackOnly", err)
		}
	})

	test.Run("redirect leaves loopback", func(test *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
			http.Redirect(response, request, "https://example.com/elsewhere", http.StatusFound)
		}))
		test.Cleanup(server.Close)
		err := driver.StreamText(context.Background(), Connection{
			Protocol: ProtocolOpenAIChat, BaseURL: server.URL, APIKey: key, ModelID: "model",
			Client: platform.NewLoopbackHTTPClient(2 * time.Second),
		}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
		if !errors.Is(err, platform.ErrLoopbackOnly) {
			test.Fatalf("error = %v, want ErrLoopbackOnly", err)
		}
	})
}

func newBlockingSSEServer(test *testing.T) (*httptest.Server, <-chan struct{}, <-chan struct{}) {
	test.Helper()
	entered := make(chan struct{}, 1)
	canceled := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		response.Header().Set("Content-Type", "text/event-stream")
		response.WriteHeader(http.StatusOK)
		if flusher, ok := response.(http.Flusher); ok {
			flusher.Flush()
		}
		entered <- struct{}{}
		<-request.Context().Done()
		close(canceled)
	}))
	test.Cleanup(server.Close)
	return server, entered, canceled
}

func TestTextDriverPropagatesContextCancellationAndDeadline(test *testing.T) {
	driver := textDriverForProtocol(test, ProtocolOpenAIChat)
	test.Run("cancel", func(test *testing.T) {
		server, entered, canceled := newBlockingSSEServer(test)
		ctx, cancel := context.WithCancel(context.Background())
		result := make(chan error, 1)
		go func() {
			result <- driver.StreamText(ctx, Connection{
				Protocol: ProtocolOpenAIChat, BaseURL: server.URL, APIKey: "key", ModelID: "model",
				Client: platform.NewLoopbackHTTPClient(2 * time.Second),
			}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
		}()
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			test.Fatal("stream did not reach the server")
		}
		cancel()
		select {
		case err := <-result:
			if !errors.Is(err, context.Canceled) {
				test.Fatalf("error = %v, want context.Canceled", err)
			}
		case <-time.After(2 * time.Second):
			test.Fatal("stream did not stop after cancellation")
		}
		select {
		case <-canceled:
		case <-time.After(2 * time.Second):
			test.Fatal("server did not observe request cancellation")
		}
	})

	test.Run("deadline", func(test *testing.T) {
		server, entered, _ := newBlockingSSEServer(test)
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		err := driver.StreamText(ctx, Connection{
			Protocol: ProtocolOpenAIChat, BaseURL: server.URL, APIKey: "key", ModelID: "model",
			Client: platform.NewLoopbackHTTPClient(2 * time.Second),
		}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			test.Fatal("stream did not reach the server")
		}
		if !errors.Is(err, context.DeadlineExceeded) {
			test.Fatalf("error = %v, want context.DeadlineExceeded", err)
		}
	})
}

func TestAbandonTaskCancelsTextStreamRequest(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, ":memory:")
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	migrations := append(asset.Migrations(), Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	test.Cleanup(changes.Close)
	media, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = media.Close() })
	assets := asset.New(store, changes, media)
	service := New(store, changes, "")
	test.Cleanup(func() { _ = service.Close() })
	service.AttachAssets(assets)
	if err := RegisterTextDrivers(service); err != nil {
		test.Fatal(err)
	}
	if err := service.Start(ctx, TaskEngineOptions{RequestTimeout: 5 * time.Second}); err != nil {
		test.Fatal(err)
	}
	server, entered, canceled := newBlockingSSEServer(test)
	provider, err := service.CreateProvider(ctx, CreateProviderInput{
		Name: "放弃文本账号", Track: TrackText, Protocol: ProtocolOpenAIChat,
		BaseURL: server.URL, APIKey: "abandon-key", ManualModels: []string{"abandon-model"},
	})
	if err != nil {
		test.Fatal(err)
	}
	task, commit, err := service.SubmitTask(ctx, TaskSubmission{
		ProjectID: "project", NodeID: "text-node", NodeKind: NodeKindText,
		ProviderID: provider.ID, ModelID: "abandon-model", InputMode: "script", Prompt: "开始生成",
	})
	if err != nil {
		test.Fatal(err)
	}
	commit()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		test.Fatal("text stream did not reach the server")
	}
	abandoned, err := service.AbandonTask(ctx, task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if abandoned.Status != TaskStatusAbandoned {
		test.Fatalf("abandoned task = %#v", abandoned)
	}
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		test.Fatal("server did not observe cancellation after AbandonTask")
	}
	current, err := service.GetTask(ctx, task.ID)
	if err != nil || current.Status != TaskStatusAbandoned {
		test.Fatalf("persisted task = %#v, err = %v", current, err)
	}
}

func TestRegisterTextDriversRegistersAllProtocols(test *testing.T) {
	service := New(nil, nil, "")
	if err := RegisterTextDrivers(service); err != nil {
		test.Fatal(err)
	}
	for _, protocol := range []string{
		ProtocolOpenAIChat,
		ProtocolOpenAIResponses,
		ProtocolAnthropicMessages,
		ProtocolGoogleGemini,
	} {
		driver, ok := service.tasks.driverFor(Provider{Track: TrackText, Protocol: protocol}, NodeKindText, "model")
		if !ok {
			test.Fatalf("protocol %s was not registered", protocol)
		}
		result, err := driver.Submit(context.Background(), Connection{Protocol: protocol}, ExecutionRequest{})
		if err != nil || result.Mode != SubmitModeText {
			test.Fatalf("%s submit = %#v, %v", protocol, result, err)
		}
		if _, err := driver.GetTask(context.Background(), Connection{}, "remote"); !isUnsupportedTextError(err) {
			test.Fatalf("%s GetTask error = %v", protocol, err)
		}
		if _, err := driver.Download(context.Background(), Connection{}, "remote", nil); !isUnsupportedTextError(err) {
			test.Fatalf("%s Download error = %v", protocol, err)
		}
		if _, err := driver.Cancel(context.Background(), Connection{}, "remote"); !isUnsupportedTextError(err) {
			test.Fatalf("%s Cancel error = %v", protocol, err)
		}
	}
}

func TestRegisterTextDriversStopsAtFirstConflictAndKeepsPrefix(test *testing.T) {
	service := New(nil, nil, "")
	protocols := []string{
		ProtocolOpenAIChat,
		ProtocolOpenAIResponses,
		ProtocolAnthropicMessages,
		ProtocolGoogleGemini,
	}
	for _, protocol := range protocols[2:] {
		if err := service.RegisterTextDriver(protocol, textHTTPDriver{}); err != nil {
			test.Fatal(err)
		}
	}

	err := RegisterTextDrivers(service)
	if !errors.Is(err, ErrDriverConflict) {
		test.Fatalf("registration error = %v, want ErrDriverConflict", err)
	}
	if !strings.Contains(err.Error(), protocols[2]) || strings.Contains(err.Error(), protocols[3]) {
		test.Fatalf("first conflict error = %q, want only %q", err, protocols[2])
	}
	for _, protocol := range protocols[:2] {
		driver, ok := service.tasks.driverFor(Provider{Track: TrackText, Protocol: protocol}, NodeKindText, "model")
		if !ok || driver == nil {
			test.Fatalf("registered prefix protocol %q was not preserved", protocol)
		}
	}
}

func isUnsupportedTextError(err error) bool {
	var taskErr *TaskError
	return errors.As(err, &taskErr) && taskErr.Code == "unsupported" && !taskErr.Retryable
}

func TestTextDriverRejectsJSONBusinessErrorWithoutStreaming(test *testing.T) {
	key := "mm-biz-redact-2450565760"
	for _, body := range []string{
		`{"error":{"message":"business ` + key + `"}}`,
		`{"base_resp":{"status_code":1004,"status_msg":"business ` + key + `"}}`,
	} {
		body := body
		test.Run(body[:12], func(test *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", "application/json; charset=utf-8")
				_, _ = io.WriteString(response, body)
			}))
			test.Cleanup(server.Close)

			driver := textDriverForProtocol(test, ProtocolOpenAIChat)
			err := driver.StreamText(context.Background(), Connection{
				Protocol: ProtocolOpenAIChat, BaseURL: server.URL, APIKey: key, ModelID: "model",
				Client: platform.NewLoopbackHTTPClient(2 * time.Second),
			}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Retryable {
				test.Fatalf("error = %#v", err)
			}
			if strings.Contains(taskErr.Message, key) || !strings.Contains(taskErr.Message, "[REDACTED]") {
				test.Fatalf("message = %q", taskErr.Message)
			}
		})
	}
}
