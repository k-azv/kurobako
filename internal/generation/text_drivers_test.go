package generation

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type capturedTextRequest struct {
	Method, Path string
	Header       http.Header
	Body         []byte
}

func textDriverForProtocol(t *testing.T, protocol string) Driver {
	t.Helper()
	service := New(nil, nil, "")
	mustOK(t, RegisterTextDrivers(service))
	driver, ok := service.tasks.driverFor(Provider{Track: TrackText, Protocol: protocol}, NodeKindText, "test-model")
	if !ok {
		t.Fatalf("no text driver for %s", protocol)
	}
	return driver
}

func newSSEServer(t *testing.T, status int, contentType string, chunks ...string) (*httptest.Server, <-chan capturedTextRequest) {
	t.Helper()
	reqs := make(chan capturedTextRequest, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		reqs <- capturedTextRequest{r.Method, r.URL.Path, r.Header.Clone(), body}
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		if status != 0 && status != http.StatusOK {
			w.WriteHeader(status)
		}
		for _, c := range chunks {
			_, _ = io.WriteString(w, c)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, reqs
}

func textConn(protocol, baseURL, apiKey, modelID string) Connection {
	return Connection{Protocol: protocol, BaseURL: baseURL, APIKey: apiKey, ModelID: modelID, Client: platform.NewLoopbackHTTPClient(2 * time.Second)}
}

func newBlockingSSEServer(t *testing.T) (*httptest.Server, <-chan struct{}, <-chan struct{}) {
	t.Helper()
	entered, canceled := make(chan struct{}, 1), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		entered <- struct{}{}
		<-r.Context().Done()
		close(canceled)
	}))
	t.Cleanup(srv.Close)
	return srv, entered, canceled
}

func mustJSONMap(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var m map[string]any
	mustOK(t, json.Unmarshal(raw, &m))
	return m
}

func TestTextProtocolsStreamTextAndImages(t *testing.T) {
	t.Parallel()
	imgBytes := testkit.PNG(1, 1)
	imgB64 := base64.StdEncoding.EncodeToString(imgBytes)
	imgURL := "data:image/png;base64," + imgB64
	imgIn := func() ExecutionInput {
		return ExecutionInput{Kind: NodeKindImage, Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(imgBytes)), nil }}
	}

	for _, tc := range []struct {
		name, protocol, baseSuffix, apiKey, modelID, temp, prompt string
		inputs                                                    []ExecutionInput
		sse                                                       []string
		wantOut                                                   string
		wantChunks                                                int
		wantPath, wantAuthHdr, wantAuthVal                        string
		forbidAuth                                                bool
		check                                                     func(*testing.T, map[string]any)
	}{
		{
			name: "openai chat", protocol: ProtocolOpenAIChat, apiKey: "sk-chat-private-7037865456", modelID: "vision-chat", temp: "0.4", prompt: "请续写",
			inputs: []ExecutionInput{{Kind: NodeKindText, Text: "第一段参考"}, imgIn(), {Kind: NodeKindText, Text: "第二段参考"}},
			sse: []string{
				": keepalive\n\n",
				"event: message\ndata: {\"choices\":[{\"delta\":\ndata: {\"content\":\"第一段\"}}]}\n\n",
				"data: {\"choices\":[{\"delta\":{\"content\":\"第二段\"}}]}\n\n",
				"data: {\"choices\":[{\"delta\":{\"content\":\"完成\"}}]}\n\n",
				"data: [DONE]\n\n",
			},
			wantOut: "第一段第二段完成", wantChunks: 3, wantPath: "/chat/completions", wantAuthHdr: "Authorization", wantAuthVal: "Bearer sk-chat-private-7037865456",
			check: func(t *testing.T, p map[string]any) {
				msgs := p["messages"].([]any)
				msg := msgs[0].(map[string]any)
				c := msg["content"].([]any)
				c0, c1 := c[0].(map[string]any), c[1].(map[string]any)
				if p["model"] != "vision-chat" || p["stream"] != true || p["temperature"] != 0.4 ||
					msg["role"] != "user" || len(c) != 2 || c0["text"] != "第一段参考\n\n第二段参考\n\n请续写" ||
					c1["image_url"].(map[string]any)["url"] != imgURL {
					t.Fatalf("chat payload = %#v", p)
				}
			},
		},
		{
			name: "openai responses", protocol: ProtocolOpenAIResponses, baseSuffix: "/v1", apiKey: "sk-bfgc-wvvwgnj-3674916049", modelID: "responses-vision", temp: "0.2", prompt: "解释画面",
			inputs: []ExecutionInput{{Kind: NodeKindText, Text: "上游文本"}, imgIn()},
			sse: []string{
				"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Responses \"}\n\n",
				"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"完成\"}\n\n",
				"event: response.completed\ndata: {\"type\":\"response.completed\"}\n\ndata: [DONE]\n\n",
			},
			wantOut: "Responses 完成", wantChunks: 2, wantPath: "/v1/responses", wantAuthHdr: "Authorization", wantAuthVal: "Bearer sk-bfgc-wvvwgnj-3674916049",
			check: func(t *testing.T, p map[string]any) {
				in := p["input"].([]any)[0].(map[string]any)
				c := in["content"].([]any)
				c0, c1 := c[0].(map[string]any), c[1].(map[string]any)
				if p["model"] != "responses-vision" || p["stream"] != true || p["temperature"] != 0.2 ||
					in["role"] != "user" || len(c) != 2 || c0["type"] != "input_text" || c0["text"] != "上游文本\n\n解释画面" ||
					c1["type"] != "input_image" || c1["image_url"] != imgURL {
					t.Fatalf("responses payload = %#v", p)
				}
			},
		},
		{
			name: "anthropic", protocol: ProtocolAnthropicMessages, apiKey: "sk-ant-api03-jfznwovh-6503934227", modelID: "claude-test", temp: "0.1", prompt: "分析图片",
			inputs: []ExecutionInput{{Kind: NodeKindText, Text: "剧本参考"}, imgIn()},
			sse: []string{
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Anthropic \"}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"完成\"}}\n\n",
				"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
			},
			wantOut: "Anthropic 完成", wantChunks: 2, wantPath: "/v1/messages", wantAuthHdr: "x-api-key", wantAuthVal: "sk-ant-api03-jfznwovh-6503934227", forbidAuth: true,
			check: func(t *testing.T, p map[string]any) {
				msg := p["messages"].([]any)[0].(map[string]any)
				c := msg["content"].([]any)
				c0, src := c[0].(map[string]any), c[1].(map[string]any)["source"].(map[string]any)
				if p["model"] != "claude-test" || p["stream"] != true || p["max_tokens"] != float64(4096) || p["temperature"] != 0.1 ||
					len(c) != 2 || c0["text"] != "剧本参考\n\n分析图片" || src["media_type"] != "image/png" || src["data"] != imgB64 {
					t.Fatalf("anthropic payload = %#v", p)
				}
			},
		},
		{
			name: "gemini", protocol: ProtocolGoogleGemini, apiKey: "gemini-key-jvmjiqv-3059468192", modelID: "models/gemini-test", temp: "0.9", prompt: "描述画面",
			inputs: []ExecutionInput{{Kind: NodeKindText, Text: "画面说明"}, imgIn()},
			sse: []string{
				"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Gemini \"}]}}]}\n\n",
				"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"完成\"}]},\"finishReason\":\"STOP\"}]}\n\n",
			},
			wantOut: "Gemini 完成", wantChunks: 2, wantPath: "/v1beta/models/gemini-test:streamGenerateContent", wantAuthHdr: "x-goog-api-key", wantAuthVal: "gemini-key-jvmjiqv-3059468192", forbidAuth: true,
			check: func(t *testing.T, p map[string]any) {
				cnt := p["contents"].([]any)[0].(map[string]any)
				parts := cnt["parts"].([]any)
				p0, inl := parts[0].(map[string]any), parts[1].(map[string]any)["inlineData"].(map[string]any)
				if cnt["role"] != "user" || len(parts) != 2 || p["generationConfig"].(map[string]any)["temperature"] != 0.9 ||
					p0["text"] != "画面说明\n\n描述画面" || inl["mimeType"] != "image/png" || inl["data"] != imgB64 {
					t.Fatalf("gemini payload = %#v", p)
				}
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, reqs := newSSEServer(t, http.StatusOK, "text/event-stream", tc.sse...)
			var chunks []string
			err := textDriverForProtocol(t, tc.protocol).StreamText(
				context.Background(), textConn(tc.protocol, srv.URL+tc.baseSuffix, tc.apiKey, tc.modelID),
				ExecutionRequest{ModelID: tc.modelID, Prompt: archivedTextPrompt(tc.prompt), Params: map[string]string{"temperature": tc.temp}, Inputs: tc.inputs},
				func(d string) error { chunks = append(chunks, d); return nil },
			)
			if err != nil || strings.Join(chunks, "") != tc.wantOut || len(chunks) != tc.wantChunks {
				t.Fatalf("chunks=%#v err=%v", chunks, err)
			}
			req := <-reqs
			if req.Method != http.MethodPost || req.Path != tc.wantPath || req.Header.Get(tc.wantAuthHdr) != tc.wantAuthVal ||
				req.Header.Get("Accept") != "text/event-stream" || req.Header.Get("Content-Type") != "application/json" ||
				(tc.forbidAuth && req.Header.Get("Authorization") != "") ||
				(tc.protocol == ProtocolAnthropicMessages && req.Header.Get("anthropic-version") != "2023-06-01") {
				t.Fatalf("req = %s %s headers=%#v", req.Method, req.Path, req.Header)
			}
			tc.check(t, mustJSONMap(t, req.Body))
		})
	}
}

func TestOpenAIChatMiniMaxPresetAndMaxTokens(t *testing.T) {
	// serial: 修改全局环境变量 KUROBAKO_LIVE_MINIMAX，必须串行执行
	t.Run("minimax preset versioned endpoint", func(t *testing.T) {
		for _, id := range []string{"MiniMax-M3.1-Flash", "MiniMax-M3"} {
			srv, reqs := newSSEServer(t, http.StatusOK, "text/event-stream",
				"data: {\"choices\":[{\"delta\":{\"content\":\"MiniMax 输出\"},\"finish_reason\":\"stop\"}]}\n\n")
			var out strings.Builder
			conn := textConn(ProtocolOpenAIChat, srv.URL, "minimax-key", id)
			conn.PresetID, conn.SiteID = "minimax", "cn"
			mustOK(t, textDriverForProtocol(t, ProtocolOpenAIChat).StreamText(
				context.Background(), conn, ExecutionRequest{ModelID: id, Prompt: archivedTextPrompt("生成旁白")},
				func(d string) error { out.WriteString(d); return nil },
			))
			req := <-reqs
			if out.String() != "MiniMax 输出" || req.Path != "/v1/chat/completions" || req.Header.Get("Authorization") != "Bearer minimax-key" {
				t.Fatalf("%s out=%q req=%s", id, out.String(), req.Path)
			}
		}
	})

	t.Setenv("KUROBAKO_LIVE_MINIMAX", "")
	for _, id := range []string{"MiniMax-M3", "MiniMax-M3.1-Flash", "gpt-4o-mini"} {
		if textLiveMaxTokens(id) != nil {
			t.Fatalf("expected nil live max tokens for %s", id)
		}
	}
	t.Setenv("KUROBAKO_LIVE_MINIMAX", "1")
	if *textLiveMaxTokens("MiniMax-M3") != 64 || *textLiveMaxTokens("MiniMax-M3.1-Flash") != 64 || textLiveMaxTokens("gpt-4o-mini") != nil {
		t.Fatal("unexpected textLiveMaxTokens values")
	}

	ctx := context.Background()
	service := New(nil, nil, t.TempDir())
	p, err := service.CreateProvider(ctx, CreateProviderInput{
		Name: "MiniMax Live 文本", Track: TrackText, PresetID: PresetMiniMax, SiteID: "cn", Protocol: ProtocolOpenAIChat, APIKey: "live-smoke-key",
	})
	mustOK(t, err)
	model, err := service.ResolveProviderModel(ctx, p.ID, "MiniMax-M3.1-Flash", NodeKindText)
	mustOK(t, err)
	params := EffectiveParams(model, "script", map[string]string{"temperature": "0.7", "max_tokens": "512"})
	if _, leaked := params["max_tokens"]; leaked {
		t.Fatalf("EffectiveParams leaked max_tokens: %#v", params)
	}
	if v, err := service.ValidateConfig(ctx, ValidationRequest{
		ProviderID: p.ID, ModelID: model.ID, NodeKind: NodeKindText, InputMode: "script", Prompt: PromptTokensFromText("请直接输出：修订完成"), Params: params, ForSubmit: true,
	}); err != nil || len(v.Errors) != 0 {
		t.Fatalf("ValidateConfig = %#v, %v", v, err)
	}
	bad := EffectiveParams(model, "script", nil)
	bad["max_tokens"] = "512"
	if v, err := service.ValidateConfig(ctx, ValidationRequest{
		ProviderID: p.ID, ModelID: model.ID, NodeKind: NodeKindText, InputMode: "script", Prompt: PromptTokensFromText("请直接输出：修订完成"), Params: bad, ForSubmit: true,
	}); err != nil || v.Valid {
		t.Fatalf("undeclared max_tokens passed: %#v, %v", v, err)
	}

	srv, reqs := newSSEServer(t, http.StatusOK, "text/event-stream",
		"data: {\"choices\":[{\"delta\":{\"content\":\"修订完成\"},\"finish_reason\":\"stop\"}]}\n\n")
	for _, tc := range []struct {
		id     string
		params map[string]string
		want   float64
	}{
		{model.ID, params, 64},
		{"gpt-4o-mini", nil, 0},
	} {
		var out strings.Builder
		mustOK(t, textDriverForProtocol(t, ProtocolOpenAIChat).StreamText(
			ctx, textConn(ProtocolOpenAIChat, srv.URL, "live-smoke-key", tc.id),
			ExecutionRequest{ModelID: tc.id, Prompt: archivedTextPrompt("请直接输出：修订完成"), Params: tc.params},
			func(d string) error { out.WriteString(d); return nil },
		))
		m := mustJSONMap(t, (<-reqs).Body)
		if out.String() != "修订完成" || (tc.want == 0 && m["max_tokens"] != nil) || (tc.want > 0 && m["max_tokens"] != tc.want) {
			t.Fatalf("%s out=%q payload=%#v", tc.id, out.String(), m)
		}
	}

	n := 48
	for _, proto := range TextProtocols() {
		payload, err := textRequestPayload(proto, "test-model", "hi", nil, nil, &n)
		mustOK(t, err)
		got := payload["max_tokens"]
		if proto == ProtocolOpenAIResponses {
			got = payload["max_output_tokens"]
		} else if proto == ProtocolGoogleGemini {
			got = payload["generationConfig"].(map[string]any)["maxOutputTokens"]
		}
		if got != n {
			t.Fatalf("%s maxTokens = %#v", proto, got)
		}
	}
}

func TestTextDriverSSEEdgeCasesAndErrorMatrix(t *testing.T) {
	t.Parallel()
	const redactKey = "stream-redact-1903992245"
	for _, tc := range []struct {
		name, protocol, sse, wantCode, wantDetail, wantPartial string
		wantErr                                                bool
	}{
		{"chat content_filter", ProtocolOpenAIChat, "data: {\"choices\":[{\"delta\":{\"content\":\"部分正文\"}}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"content_filter\"}]}\n\ndata: [DONE]\n\n", "content_filtered", "", "部分正文", true},
		{"chat error after stop", ProtocolOpenAIChat, "data: {\"choices\":[{\"delta\":{\"content\":\"完成\"},\"finish_reason\":\"stop\"}]}\n\nevent: error\ndata: {\"error\":{\"message\":\"after stop\"}}\n\n", "text_stream_error_detail", "after stop", "完成", true},
		{"chat done after stop", ProtocolOpenAIChat, "data: {\"choices\":[{\"delta\":{\"content\":\"完成\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", "", "", "完成", false},
		{"chat eof after stop", ProtocolOpenAIChat, "data: {\"choices\":[{\"delta\":{\"content\":\"完成\"},\"finish_reason\":\"stop\"}]}\n\n", "", "", "完成", false},
		{"chat pending eof", ProtocolOpenAIChat, "data: {\"choices\":[{\"delta\":{\"content\":\"结尾\"}}]}\n\ndata: [DONE]", "", "", "结尾", false},
		{"gemini blocked empty", ProtocolGoogleGemini, "data: {\"candidates\":[{\"finishReason\":\"SAFETY\"}]}\n\n", "content_blocked", "", "", true},
		{"gemini blocked partial", ProtocolGoogleGemini, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"部分正文\"}]}}]}\n\ndata: {\"candidates\":[{\"finishReason\":\"SAFETY\"}]}\n\n", "content_blocked", "", "部分正文", true},
		{"err chat", ProtocolOpenAIChat, "event: error\ndata: {\"error\":{\"message\":\"failed " + redactKey + "\"}}\n\n", "text_stream_error_detail", "failed [REDACTED]", "", true},
		{"err responses", ProtocolOpenAIResponses, "event: response.failed\ndata: {\"type\":\"response.failed\",\"error\":{\"message\":\"failed " + redactKey + "\"}}\n\n", "text_stream_error_detail", "failed [REDACTED]", "", true},
		{"err anthropic", ProtocolAnthropicMessages, "event: error\ndata: {\"type\":\"error\",\"error\":{\"message\":\"failed " + redactKey + "\"}}\n\n", "text_stream_error_detail", "failed [REDACTED]", "", true},
		{"err gemini", ProtocolGoogleGemini, "data: {\"error\":{\"message\":\"failed " + redactKey + "\"}}\n\n", "text_stream_error_detail", "failed [REDACTED]", "", true},
		{"eof chat", ProtocolOpenAIChat, "data: {\"choices\":[{\"delta\":{\"content\":\"半截\"}}]}\n\n", "stream_truncated", "", "半截", true},
		{"eof responses", ProtocolOpenAIResponses, "data: {\"type\":\"response.output_text.delta\",\"delta\":\"半截\"}\n\n", "stream_truncated", "", "半截", true},
		{"eof anthropic", ProtocolAnthropicMessages, "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"半截\"}}\n\n", "stream_truncated", "", "半截", true},
		{"eof gemini", ProtocolGoogleGemini, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"半截\"}]}}]}\n\n", "stream_truncated", "", "半截", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, _ := newSSEServer(t, http.StatusOK, "text/event-stream", tc.sse)
			var out strings.Builder
			err := textDriverForProtocol(t, tc.protocol).StreamText(
				context.Background(), textConn(tc.protocol, srv.URL, redactKey, "model"),
				ExecutionRequest{ModelID: "model", Prompt: archivedTextPrompt("test")},
				func(d string) error { out.WriteString(d); return nil },
			)
			if out.String() != tc.wantPartial {
				t.Fatalf("partial = %q, want %q", out.String(), tc.wantPartial)
			}
			if !tc.wantErr {
				mustOK(t, err)
				return
			}
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Code != tc.wantCode || taskErr.Retryable ||
				taskErr.Params["detail"] != tc.wantDetail || strings.Contains(fmt.Sprint(taskErr.Params), redactKey) {
				t.Fatalf("err = %#v, want code=%s detail=%q", err, tc.wantCode, tc.wantDetail)
			}
		})
	}

	t.Run("stops at first emit error", func(t *testing.T) {
		t.Parallel()
		srv, _ := newSSEServer(t, http.StatusOK, "text/event-stream",
			"data: {\"choices\":[{\"delta\":{\"content\":\"第一段\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"第二段\"},\"finish_reason\":\"stop\"}]}\n\n")
		stop, calls := errors.New("stop streaming"), 0
		err := textDriverForProtocol(t, ProtocolOpenAIChat).StreamText(
			context.Background(), textConn(ProtocolOpenAIChat, srv.URL, "key", "model"),
			ExecutionRequest{ModelID: "model", Prompt: archivedTextPrompt("test")}, func(string) error { calls++; return stop },
		)
		if !errors.Is(err, stop) || calls != 1 {
			t.Fatalf("err=%v calls=%d", err, calls)
		}
	})
}

func TestTextDriverHTTPErrorsJSONAndInputValidation(t *testing.T) {
	t.Parallel()
	const key = "sk-redact-1834430230"

	for _, tc := range []struct {
		name, body, wantCode string
		wantParams           map[string]string
		status               int
		retryable            bool
	}{
		{"400", `{"error":{"message":"rejected ` + key + `"}}`, "text_http_error_detail", map[string]string{"status": "400", "detail": "rejected [REDACTED]"}, http.StatusBadRequest, false},
		{"400 bare", `{}`, "text_http_error", map[string]string{"status": "400"}, http.StatusBadRequest, false},
		{"400 minimax auth", `{"base_resp":{"status_code":1004,"status_msg":"business ` + key + `"}}`, "auth_failed", nil, http.StatusBadRequest, false},
		{"401", `{"error":{"message":"rejected ` + key + `"}}`, "auth_failed", nil, http.StatusUnauthorized, false},
		{"402", `{"error":{"message":"rejected ` + key + `"}}`, "insufficient_balance", nil, http.StatusPaymentRequired, false},
		{"403", `{"error":{"message":"rejected ` + key + `"}}`, "permission_denied", nil, http.StatusForbidden, false},
		{"404", `{"error":{"message":"rejected ` + key + `"}}`, "text_http_error", map[string]string{"status": "404"}, http.StatusNotFound, false},
		{"408", `{"error":{"message":"rejected ` + key + `"}}`, "request_timeout", nil, http.StatusRequestTimeout, true},
		{"422", `{"error":{"message":"rejected ` + key + `"}}`, "text_http_error_detail", map[string]string{"status": "422", "detail": "rejected [REDACTED]"}, http.StatusUnprocessableEntity, false},
		{"429", `{"error":{"message":"rejected ` + key + `"}}`, "rate_limited", nil, http.StatusTooManyRequests, true},
		{"500", `{"error":{"message":"rejected ` + key + `"}}`, "remote_server_error", map[string]string{"status": "500"}, http.StatusInternalServerError, true},
		{"oai json error", `{"error":{"message":"business ` + key + `"}}`, "text_api_error_detail", map[string]string{"detail": "business [REDACTED]"}, http.StatusOK, false},
		{"minimax json error", `{"base_resp":{"status_code":1004,"status_msg":"business ` + key + `"}}`, "auth_failed", nil, http.StatusOK, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, _ := newSSEServer(t, tc.status, "application/json; charset=utf-8", tc.body)
			err := textDriverForProtocol(t, ProtocolOpenAIChat).StreamText(
				context.Background(), textConn(ProtocolOpenAIChat, srv.URL, key, "model"),
				ExecutionRequest{ModelID: "model", Prompt: archivedTextPrompt("test")}, func(string) error { return nil },
			)
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Code != tc.wantCode || taskErr.Retryable != tc.retryable ||
				!maps.Equal(taskErr.Params, tc.wantParams) || strings.Contains(fmt.Sprint(taskErr.Params), key) {
				t.Fatalf("err = %#v, want code=%s params=%v", err, tc.wantCode, tc.wantParams)
			}
		})
	}

	oversized := bytes.Repeat([]byte{0}, maxTextImageBytes+1)
	for _, tc := range []struct {
		name   string
		req    ExecutionRequest
		code   string
		params map[string]string
	}{
		{"empty input", ExecutionRequest{Prompt: archivedTextPrompt(" \n "), Inputs: []ExecutionInput{{Kind: NodeKindText, Text: "\t"}}}, "empty_input", nil},
		{"invalid temperature", ExecutionRequest{Prompt: archivedTextPrompt("test"), Params: map[string]string{"temperature": "warm"}}, "invalid_temperature", nil},
		{"unsupported image", ExecutionRequest{Inputs: []ExecutionInput{{Kind: NodeKindImage, Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(strings.NewReader("bad")), nil }}}}, "input_format_unsupported", nil},
		{"oversized image", ExecutionRequest{Inputs: []ExecutionInput{{Kind: NodeKindImage, Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(oversized)), nil }}}}, "input_too_large", map[string]string{"maxMiB": "32"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := textDriverForProtocol(t, ProtocolOpenAIChat).StreamText(
				context.Background(), Connection{Protocol: ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:1", APIKey: "k", ModelID: "m"},
				tc.req, func(string) error { return nil },
			)
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Code != tc.code || taskErr.Retryable || !maps.Equal(taskErr.Params, tc.params) {
				t.Fatalf("err = %#v, want %s %v", err, tc.code, tc.params)
			}
		})
	}

	t.Run("temperature blank vs non-finite", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int64
		bodies := make(chan []byte, 4)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			b, _ := io.ReadAll(r.Body)
			bodies <- b
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n")
		}))
		t.Cleanup(srv.Close)
		driver := textDriverForProtocol(t, ProtocolOpenAIChat)
		conn := textConn(ProtocolOpenAIChat, srv.URL, "", "test-model")
		for _, tc := range []struct {
			raw     string
			wantErr bool
		}{{"", false}, {"   ", false}, {"NaN", true}, {"Inf", true}, {"-Inf", true}} {
			before := calls.Load()
			err := driver.StreamText(context.Background(), conn, ExecutionRequest{
				ModelID: "test-model", Prompt: archivedTextPrompt("hi"), Params: map[string]string{"temperature": tc.raw},
			}, func(string) error { return nil })
			if tc.wantErr {
				var opErr *TaskError
				if !errors.As(err, &opErr) || opErr.Code != "invalid_temperature" || calls.Load() != before {
					t.Fatalf("temp %q err=%v calls=%d/%d", tc.raw, err, calls.Load(), before)
				}
				continue
			}
			if err != nil || calls.Load() != before+1 || strings.Contains(string(<-bodies), `"temperature"`) {
				t.Fatalf("temp %q err=%v", tc.raw, err)
			}
		}
	})
}

type stubTextDriver struct {
	textHTTPDriver
	chunks []string
}

func (d stubTextDriver) StreamText(_ context.Context, _ Connection, _ ExecutionRequest, emit func(string) error) error {
	for _, c := range d.chunks {
		if err := emit(c); err != nil {
			return err
		}
	}
	return nil
}

type stubTextOutcomeBuilder struct {
	calls                   int
	rejectEmpty             bool
	sentinelSQL, assetOutID string
}

func (b *stubTextOutcomeBuilder) BuildMediaOutcomeStatements(context.Context, MediaOutcome) (MediaOutcomePlan, error) {
	b.calls++
	return MediaOutcomePlan{}, errors.New("unexpected media outcome")
}

func (b *stubTextOutcomeBuilder) BuildTextOutcomeStatements(_ context.Context, outcome TextOutcome) (TextOutcomePlan, error) {
	b.calls++
	if b.rejectEmpty && outcome.Body == "" {
		return TextOutcomePlan{}, errors.New("unexpected empty text body")
	}
	if b.sentinelSQL != "" {
		return TextOutcomePlan{Statements: []sqlite.Statement{{SQL: b.sentinelSQL}}}, nil
	}
	return TextOutcomePlan{OutputAssetID: b.assetOutID}, nil
}

func TestTextRunRejectsWhitespaceAndEmptyOutcomeWithoutArchiving(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, wantCode string
		chunks         []string
		wantBuilder    int
		checkSQLZero   bool
	}{
		{"whitespace-only output", "empty_text_output", []string{"  ", "\n\t"}, 0, false},
		{"empty output asset id", "request_failed", []string{"有效正文"}, 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			store := testkit.OpenStore(t, append(asset.Migrations(), Migrations()...)...)
			if tc.checkSQLZero {
				_, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "CREATE TABLE archive_rejection_sentinel(marker TEXT NOT NULL)"}})
				mustOK(t, err)
			}
			service := New(store, nil, "")
			service.tasks.options = normalizeTaskEngineOptions(TaskEngineOptions{RequestTimeout: time.Second})
			builder := &stubTextOutcomeBuilder{rejectEmpty: tc.checkSQLZero, assetOutID: "unexpected-text-output"}
			if tc.checkSQLZero {
				builder.sentinelSQL = "INSERT INTO archive_rejection_sentinel(marker) VALUES('unexpected')"
			}
			service.AttachOutcomeStatementBuilder(builder)
			p, err := service.CreateProvider(ctx, CreateProviderInput{
				Name: tc.name, Track: TrackText, Protocol: ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:1", APIKey: "k", ManualModels: []string{"m"},
			})
			mustOK(t, err)
			mustOK(t, service.RegisterTextDriver(ProtocolOpenAIChat, stubTextDriver{chunks: tc.chunks}))
			_, err = store.Transaction(ctx, []sqlite.Statement{{
				SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,supports_cancel,progress,error_code,error_params,created_at,updated_at) VALUES('t1','project','node','text','submitting',?,'m','script','','{}',0,0,'','{}',1,1)`,
				Args: []any{p.ID},
			}})
			mustOK(t, err)
			task, err := service.loadTaskRecord(ctx, "t1")
			mustOK(t, err)
			service.runText(&taskJob{id: task.ID, ctx: ctx}, task, ExecutionRequest{})
			finished, err := service.GetTask(ctx, task.ID)
			if err != nil || finished.Status != TaskStatusFailed || finished.ErrorCode != tc.wantCode || builder.calls != tc.wantBuilder {
				t.Fatalf("finished=%#v err=%v builderCalls=%d", finished, err, builder.calls)
			}
			if tc.checkSQLZero && testkit.RowCount(t, store, "SELECT COUNT(*) FROM archive_rejection_sentinel") != 0 {
				t.Fatal("rejected outcome statements were persisted")
			}
		})
	}
}

func TestTextDriverLoopbackCancelAndAbandon(t *testing.T) {
	t.Parallel()
	driver := textDriverForProtocol(t, ProtocolOpenAIChat)
	t.Run("loopback guard", func(t *testing.T) {
		t.Parallel()
		redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://example.com/elsewhere", http.StatusFound)
		}))
		t.Cleanup(redirectSrv.Close)
		for _, conn := range []Connection{
			textConn(ProtocolOpenAIChat, "https://example.com", "k", "model"),
			{Protocol: ProtocolOpenAIChat, BaseURL: "https://example.com", APIKey: "k", ModelID: "model"},
			textConn(ProtocolOpenAIChat, redirectSrv.URL, "k", "model"),
		} {
			if err := driver.StreamText(context.Background(), conn, ExecutionRequest{ModelID: "model", Prompt: archivedTextPrompt("test")}, func(string) error { return nil }); !errors.Is(err, platform.ErrLoopbackOnly) {
				t.Fatalf("conn %s err = %v", conn.BaseURL, err)
			}
		}
	})
	t.Run("context cancel and deadline", func(t *testing.T) {
		t.Parallel()
		srv, entered, canceled := newBlockingSSEServer(t)
		ctx, cancel := context.WithCancel(context.Background())
		res := make(chan error, 1)
		go func() {
			res <- driver.StreamText(ctx, textConn(ProtocolOpenAIChat, srv.URL, "k", "model"), ExecutionRequest{ModelID: "model", Prompt: archivedTextPrompt("test")}, func(string) error { return nil })
		}()
		<-entered
		cancel()
		if err := <-res; !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v", err)
		}
		<-canceled
		srv2, entered2, _ := newBlockingSSEServer(t)
		ctx2, cancel2 := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel2()
		err := driver.StreamText(ctx2, textConn(ProtocolOpenAIChat, srv2.URL, "k", "model"), ExecutionRequest{ModelID: "model", Prompt: archivedTextPrompt("test")}, func(string) error { return nil })
		<-entered2
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("abandon cancels stream", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store := testkit.OpenStore(t, append(asset.Migrations(), Migrations()...)...)
		changes := testkit.NewChanges(t)
		service := New(store, changes, "")
		t.Cleanup(func() { _ = service.Close() })
		service.AttachAssets(asset.New(store, changes, testkit.NewMediaServer(t)))
		mustOK(t, RegisterTextDrivers(service))
		mustOK(t, service.Start(ctx, TaskEngineOptions{RequestTimeout: 5 * time.Second}))
		srv, entered, canceled := newBlockingSSEServer(t)
		p, err := service.CreateProvider(ctx, CreateProviderInput{Name: "放弃文本账号", Track: TrackText, Protocol: ProtocolOpenAIChat, BaseURL: srv.URL, APIKey: "abandon-key", ManualModels: []string{"abandon-model"}})
		mustOK(t, err)
		task, commit, err := service.SubmitTask(ctx, TaskSubmission{ProjectID: "project", NodeID: "text-node", NodeKind: NodeKindText, ProviderID: p.ID, ModelID: "abandon-model", InputMode: "script", Prompt: asset.ArchivedPromptTokensFromText("开始生成")})
		mustOK(t, err)
		commit()
		<-entered
		if abandoned, err := service.AbandonTask(ctx, task.ID); err != nil || abandoned.Status != TaskStatusAbandoned {
			t.Fatalf("abandoned = %#v, %v", abandoned, err)
		}
		<-canceled
		if cur, err := service.GetTask(ctx, task.ID); err != nil || cur.Status != TaskStatusAbandoned {
			t.Fatalf("persisted = %#v, %v", cur, err)
		}
	})
}

func TestRegisterTextDriversAndConflictOrder(t *testing.T) {
	t.Parallel()
	service := New(nil, nil, "")
	mustOK(t, RegisterTextDrivers(service))
	isUnsupported := func(err error, code string) bool {
		var taskErr *TaskError
		return errors.As(err, &taskErr) && taskErr.Code == code && !taskErr.Retryable
	}
	for _, proto := range TextProtocols() {
		drv, ok := service.tasks.driverFor(Provider{Track: TrackText, Protocol: proto}, NodeKindText, "model")
		if !ok {
			t.Fatalf("protocol %s not registered", proto)
		}
		if res, err := drv.Submit(context.Background(), Connection{Protocol: proto}, ExecutionRequest{}); err != nil || res.Mode != SubmitModeText {
			t.Fatalf("%s submit = %#v, %v", proto, res, err)
		}
		if _, err := drv.GetTask(context.Background(), Connection{}, "r"); !isUnsupported(err, "unsupported_text_get_task") {
			t.Fatalf("%s GetTask = %v", proto, err)
		}
		if _, err := drv.Download(context.Background(), Connection{}, "r", nil); !isUnsupported(err, "unsupported_text_download") {
			t.Fatalf("%s Download = %v", proto, err)
		}
		if _, err := drv.Cancel(context.Background(), Connection{}, "r"); !isUnsupported(err, "unsupported_text_cancel") {
			t.Fatalf("%s Cancel = %v", proto, err)
		}
	}
	conflictSvc := New(nil, nil, "")
	protocols := TextProtocols()
	for _, p := range protocols[2:] {
		mustOK(t, conflictSvc.RegisterTextDriver(p, textHTTPDriver{}))
	}
	if err := RegisterTextDrivers(conflictSvc); !errors.Is(err, ErrDriverConflict) || !strings.Contains(err.Error(), protocols[2]) || strings.Contains(err.Error(), protocols[3]) {
		t.Fatalf("conflict err = %v", err)
	}
	for _, p := range protocols[:2] {
		if _, ok := conflictSvc.tasks.driverFor(Provider{Track: TrackText, Protocol: p}, NodeKindText, "model"); !ok {
			t.Fatalf("prefix protocol %q lost", p)
		}
	}
}
