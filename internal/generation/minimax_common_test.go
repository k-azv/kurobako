package generation

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

func TestMiniMaxBaseURLResolution(test *testing.T) {
	cases := []struct {
		input  string
		wantV1 string
		wantV2 string
	}{
		{"https://api.minimaxi.com", "https://api.minimaxi.com/v1", "https://api.minimaxi.com/v2"},
		{"https://api.minimaxi.com/", "https://api.minimaxi.com/v1", "https://api.minimaxi.com/v2"},
		{"https://api.minimaxi.com/v1", "https://api.minimaxi.com/v1", "https://api.minimaxi.com/v2"},
		{"https://api.minimaxi.com/v2/", "https://api.minimaxi.com/v1", "https://api.minimaxi.com/v2"},
		{"http://127.0.0.1:8080/proxy/v2", "http://127.0.0.1:8080/proxy/v1", "http://127.0.0.1:8080/proxy/v2"},
		{"http://127.0.0.1:8080/proxy/v1/", "http://127.0.0.1:8080/proxy/v1", "http://127.0.0.1:8080/proxy/v2"},
	}
	for _, current := range cases {
		if got := miniMaxV1Base(current.input); got != current.wantV1 {
			test.Fatalf("miniMaxV1Base(%q) = %q, want %q", current.input, got, current.wantV1)
		}
		if got := miniMaxV2Base(current.input); got != current.wantV2 {
			test.Fatalf("miniMaxV2Base(%q) = %q, want %q", current.input, got, current.wantV2)
		}
	}
}

func TestUploadMiniMaxFilePreservesLargeInt64FileID(test *testing.T) {
	const wantID = "9007199254740993123"
	var gotPurpose string
	var gotAuth string
	var gotBytes []byte
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/v1/files/upload" {
			http.NotFound(writer, request)
			return
		}
		gotAuth = request.Header.Get("Authorization")
		if err := request.ParseMultipartForm(4 << 20); err != nil {
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		gotPurpose = request.FormValue("purpose")
		file, _, err := request.FormFile("file")
		if err != nil {
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		defer file.Close()
		gotBytes, _ = io.ReadAll(file)
		writer.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(writer, `{"file":{"file_id":%s},"base_resp":{"status_code":0,"status_msg":"success"}}`, wantID)
	}))
	defer server.Close()

	payload := []byte("\x89PNG\r\n\x1a\nfake-png-body")
	conn := Connection{
		BaseURL: server.URL,
		APIKey:  "secret-upload-key",
		Client:  platform.NewLoopbackHTTPClient(5 * time.Second),
	}
	input := ExecutionInput{
		Kind: NodeKindImage,
		Name: "ref.png",
		Open: func(context.Context) (io.ReadCloser, error) {
			return io.NopCloser(bytes.NewReader(payload)), nil
		},
	}
	fileURI, err := uploadMiniMaxFile(context.Background(), conn, input, "video_generation_input", maxMiniMaxV2VideoImageBytes)
	if err != nil {
		test.Fatalf("uploadMiniMaxFile failed: %v", err)
	}
	if fileURI != "mm_file://"+wantID {
		test.Fatalf("fileURI = %q, want %q", fileURI, "mm_file://"+wantID)
	}
	if gotAuth != "Bearer secret-upload-key" || gotPurpose != "video_generation_input" || !bytes.Equal(gotBytes, payload) {
		test.Fatalf("upload request mismatch: auth=%q purpose=%q len=%d", gotAuth, gotPurpose, len(gotBytes))
	}
}

func TestRetrieveContentRejectsJSONErrorPayload(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/files/retrieve":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"file":{"download_url":""},"base_resp":{"status_code":0,"status_msg":"success"}}`)
		case "/v1/files/retrieve_content":
			writer.Header().Set("Content-Type", "application/json; charset=utf-8")
			_, _ = io.WriteString(writer, `{"base_resp":{"status_code":2049,"status_msg":"invalid api key secret-key-leak-check"}}`)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	conn := Connection{
		BaseURL: server.URL,
		APIKey:  "secret-key-leak-check",
		Client:  platform.NewLoopbackHTTPClient(5 * time.Second),
	}
	output, err := resolveFileDownloadURL(context.Background(), conn, "123456")
	if err == nil {
		closeMediaOutput(output)
		test.Fatal("expected retrieve_content JSON error to fail")
	}
	if output != nil {
		closeMediaOutput(output)
		test.Fatalf("expected nil MediaOutput on JSON error, got %#v", output)
	}
	var taskErr *TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "auth_failed" || taskErr.Retryable {
		test.Fatalf("error = %#v, want non-retryable auth_failed", err)
	}
	if strings.Contains(err.Error(), "secret-key-leak-check") {
		test.Fatalf("error leaked APIKey: %v", err)
	}
}

func TestDownloadMediaURLMIMEPassthroughAndStreamLifecycle(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/empty-mime":
			writer.Header()["Content-Type"] = nil
			_, _ = io.WriteString(writer, "PNGDATA")
		case "/generic-octet":
			writer.Header().Set("Content-Type", "application/octet-stream")
			_, _ = io.WriteString(writer, "PNGDATA")
		case "/binary-octet":
			writer.Header().Set("Content-Type", "binary/octet-stream")
			_, _ = io.WriteString(writer, "PNGDATA")
		case "/explicit-png":
			writer.Header().Set("Content-Type", "image/png; charset=binary")
			_, _ = io.WriteString(writer, "PNGDATA")
		case "/truncated":
			writer.Header().Set("Content-Type", "image/png")
			writer.Header().Set("Content-Length", "1024")
			writer.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(writer, "short")
			if flusher, ok := writer.(http.Flusher); ok {
				flusher.Flush()
			}
			if hijacker, ok := writer.(http.Hijacker); ok {
				conn, _, err := hijacker.Hijack()
				if err == nil {
					_ = conn.Close()
				}
			}
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	conn := Connection{
		BaseURL: server.URL,
		APIKey:  "test-key",
		Client:  platform.NewLoopbackHTTPClient(5 * time.Second),
	}

	for _, tc := range []struct {
		path     string
		wantMIME string
	}{
		{"/empty-mime", ""},
		{"/generic-octet", ""},
		{"/binary-octet", ""},
		{"/explicit-png", "image/png"},
	} {
		output, err := downloadMediaURL(context.Background(), conn, server.URL+tc.path, "asset.bin", true)
		if err != nil {
			test.Fatalf("%s download error = %v", tc.path, err)
		}
		if output.MIMEType != tc.wantMIME {
			_ = output.Body.Close()
			test.Fatalf("%s MIMEType = %q, want %q", tc.path, output.MIMEType, tc.wantMIME)
		}
		data, readErr := io.ReadAll(output.Body)
		_ = output.Body.Close()
		if readErr != nil || string(data) != "PNGDATA" {
			test.Fatalf("%s body = %q, err = %v", tc.path, string(data), readErr)
		}
	}

	truncated, err := downloadMediaURL(context.Background(), conn, server.URL+"/truncated", "broken.png", true)
	if err != nil {
		test.Fatalf("truncated header phase failed: %v", err)
	}
	_, readErr := io.ReadAll(truncated.Body)
	_ = truncated.Body.Close()
	if readErr == nil {
		test.Fatal("expected error reading interrupted stream")
	}
}

func TestDownloadMediaURLRedirectsAndAuthStripping(test *testing.T) {
	var secondAuth atomic.Value
	second := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		secondAuth.Store(request.Header.Get("Authorization"))
		writer.Header().Set("Content-Type", "image/png")
		_, _ = io.WriteString(writer, "OK")
	}))
	defer second.Close()

	var firstAuth atomic.Value
	first := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		firstAuth.Store(request.Header.Get("Authorization"))
		switch request.URL.Path {
		case "/redirect-loopback":
			http.Redirect(writer, request, second.URL+"/file.png", http.StatusFound)
		case "/redirect-external":
			http.Redirect(writer, request, "https://example.com/a.png", http.StatusFound)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer first.Close()

	conn := Connection{
		BaseURL: first.URL,
		APIKey:  "redirect-secret-token",
		Client:  platform.NewLoopbackHTTPClient(5 * time.Second),
	}

	output, err := downloadMediaURL(context.Background(), conn, first.URL+"/redirect-loopback", "a.png", true)
	if err != nil {
		test.Fatalf("redirect loopback failed: %v", err)
	}
	_ = output.Body.Close()
	if firstAuth.Load() != "Bearer redirect-secret-token" {
		test.Fatalf("first origin auth = %v", firstAuth.Load())
	}
	if secondAuth.Load() != "" {
		test.Fatalf("cross-origin redirect leaked Authorization = %v", secondAuth.Load())
	}

	// Direct cross-origin URL must not receive Authorization even on first hop.
	secondAuth.Store("sentinel")
	crossOut, err := downloadMediaURL(context.Background(), conn, second.URL+"/file.png", "b.png", true)
	if err != nil {
		test.Fatalf("direct cross-origin download failed: %v", err)
	}
	_ = crossOut.Body.Close()
	if secondAuth.Load() != "" {
		test.Fatalf("direct cross-origin request leaked Authorization = %v", secondAuth.Load())
	}

	// Redirect to non-loopback must be blocked by ErrLoopbackOnly and non-retryable TaskError.
	blockedOut, err := downloadMediaURL(context.Background(), conn, first.URL+"/redirect-external", "c.png", true)
	if err == nil {
		closeMediaOutput(blockedOut)
		test.Fatal("expected non-loopback redirect to be blocked")
	}
	if !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("blocked err = %v, want ErrLoopbackOnly", err)
	}
	var taskErr *TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "loopback_blocked" || taskErr.Retryable {
		test.Fatalf("blocked taskErr = %#v", err)
	}
}

func TestMiniMaxErrorClassificationAndRedaction(test *testing.T) {
	apiKey := "sk-minimax-top-secret-123456"

	cases := []struct {
		name      string
		stage     miniMaxStage
		status    int
		body      string
		scope     miniMaxErrorScope
		wantCode  string
		wantRetry bool
		wantMsg   string
	}{
		{
			name:      "v1 auth 1004",
			stage:     miniMaxStageSubmit,
			status:    200,
			body:      `{"base_resp":{"status_code":1004,"status_msg":"bad key ` + apiKey + `"}}`,
			wantCode:  "auth_failed",
			wantRetry: false,
			wantMsg:   "鉴权失败或 API Key 无效",
		},
		{
			name:      "v2 oai auth 2049",
			stage:     miniMaxStageSubmit,
			status:    401,
			body:      `{"error":{"message":"invalid key","type":"auth_error","code":"2049"}}`,
			wantCode:  "auth_failed",
			wantRetry: false,
		},
		{
			name:      "plan mismatch 2057",
			stage:     miniMaxStageSubmit,
			status:    400,
			body:      `{"base_resp":{"status_code":2057,"status_msg":"mismatch"}}`,
			wantCode:  "credential_plan_mismatch",
			wantRetry: false,
		},
		{
			name:      "balance 1008",
			stage:     miniMaxStageSubmit,
			status:    402,
			body:      `{"base_resp":{"status_code":1008,"status_msg":"no balance"}}`,
			wantCode:  "insufficient_balance",
			wantRetry: false,
		},
		{
			name:      "voice param 20132",
			stage:     miniMaxStageSubmit,
			status:    200,
			body:      `{"base_resp":{"status_code":20132,"status_msg":"bad voice"}}`,
			wantCode:  "invalid_voice_param",
			wantRetry: false,
		},
		{
			name:      "voice unavailable 2042",
			stage:     miniMaxStageSubmit,
			status:    200,
			body:      `{"base_resp":{"status_code":2042,"status_msg":"voice forbidden"}}`,
			wantCode:  "voice_unavailable",
			wantRetry: false,
		},
		{
			name:      "safety 1027",
			stage:     miniMaxStageSubmit,
			status:    422,
			body:      `{"base_resp":{"status_code":1027,"status_msg":"unsafe"}}`,
			wantCode:  "content_safety_rejected",
			wantRetry: false,
		},
		{
			name:      "music permission 2022",
			stage:     miniMaxStageSubmit,
			status:    403,
			body:      `{"base_resp":{"status_code":2022,"status_msg":"no music access"}}`,
			scope:     miniMaxScopeMusic,
			wantCode:  "permission_denied",
			wantRetry: false,
			wantMsg:   "2026-08-20",
		},
		{
			name:      "http 401 with music permission biz code 2022",
			stage:     miniMaxStageSubmit,
			status:    http.StatusUnauthorized,
			body:      `{"base_resp":{"status_code":2022,"status_msg":"music permission denied"}}`,
			scope:     miniMaxScopeMusic,
			wantCode:  "permission_denied",
			wantRetry: false,
			wantMsg:   "2026-08-20",
		},
		{
			name:      "submit rate limit 1002 non-retryable",
			stage:     miniMaxStageSubmit,
			status:    429,
			body:      `{"base_resp":{"status_code":1002,"status_msg":"rate limit"}}`,
			wantCode:  "rate_limited",
			wantRetry: false,
		},
		{
			name:      "submit transient 1001 retryable",
			stage:     miniMaxStageSubmit,
			status:    200,
			body:      `{"base_resp":{"status_code":1001,"status_msg":"busy"}}`,
			wantCode:  "transient_error",
			wantRetry: true,
		},
		{
			name:      "submit http 503 retryable",
			stage:     miniMaxStageSubmit,
			status:    503,
			body:      `service unavailable`,
			wantCode:  "remote_server_error",
			wantRetry: true,
		},
		{
			name:      "pre-submit http 503 non-retryable",
			stage:     miniMaxStagePreSubmit,
			status:    503,
			body:      `upload unavailable`,
			wantCode:  "remote_server_error",
			wantRetry: false,
		},
	}

	for _, tc := range cases {
		test.Run(tc.name, func(test *testing.T) {
			err := checkMiniMaxErrorPayload(tc.stage, tc.status, []byte(tc.body), apiKey, tc.scope)
			if err == nil {
				test.Fatal("expected error")
			}
			var taskErr *TaskError
			if !errors.As(err, &taskErr) {
				test.Fatalf("err = %T (%v), want *TaskError", err, err)
			}
			if taskErr.Code != tc.wantCode || taskErr.Retryable != tc.wantRetry {
				test.Fatalf("got code=%q retry=%v, want code=%q retry=%v (msg=%q)",
					taskErr.Code, taskErr.Retryable, tc.wantCode, tc.wantRetry, taskErr.Message)
			}
			if tc.wantMsg != "" && !strings.Contains(taskErr.Message, tc.wantMsg) {
				test.Fatalf("message %q does not contain %q", taskErr.Message, tc.wantMsg)
			}
			if strings.Contains(err.Error(), apiKey) {
				test.Fatalf("error leaked APIKey: %s", err.Error())
			}
		})
	}
}

func TestDecodeBase64AndHexAndDataURISniffing(test *testing.T) {
	b64, err := decodeBase64Media("data:image/png;base64, a G V s \n b G 8 = ")
	if err != nil || string(b64) != "hello" {
		test.Fatalf("decodeBase64Media(data URI) = %q, %v", string(b64), err)
	}
	hexBytes, err := decodeHexMedia("0x 68 65\n6c6c6f")
	if err != nil || string(hexBytes) != "hello" {
		test.Fatalf("decodeHexMedia = %q, %v", string(hexBytes), err)
	}

	for _, tc := range []struct {
		kind     string
		name     string
		head     []byte
		wantMIME string
	}{
		{NodeKindImage, "x.bin", []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0}, "image/png"},
		{NodeKindImage, "x.bin", []byte{0xff, 0xd8, 0xff, 0xe0}, "image/jpeg"},
		{NodeKindImage, "x.bin", []byte("RIFF\x00\x00\x00\x00WEBP"), "image/webp"},
		{NodeKindAudio, "x.bin", []byte("fLaC\x00\x00\x00\x22"), "audio/flac"},
		{NodeKindAudio, "x.bin", []byte("RIFF\x00\x00\x00\x00WAVE"), "audio/wav"},
		{NodeKindAudio, "x.bin", []byte("ID3\x03\x00"), "audio/mpeg"},
		{NodeKindAudio, "x.bin", []byte("OggS\x00"), "audio/ogg"},
		{NodeKindVideo, "x.bin", []byte("\x00\x00\x00\x18ftypisom"), "video/mp4"},
	} {
		if got := sniffMediaMIME(tc.head, tc.name); got != tc.wantMIME {
			test.Fatalf("sniffMediaMIME(%q) = %q, want %q", tc.wantMIME, got, tc.wantMIME)
		}
		if tc.kind == NodeKindImage {
			uri, err := encodeInputDataURI(context.Background(), ExecutionInput{
				Kind: tc.kind,
				Name: tc.name,
				Open: func(context.Context) (io.ReadCloser, error) {
					return io.NopCloser(bytes.NewReader(tc.head)), nil
				},
			}, maxMiniMaxV1ImageBytes)
			if err != nil || !strings.HasPrefix(uri, "data:"+tc.wantMIME+";base64,") {
				test.Fatalf("encodeInputDataURI(%s) = %q, err=%v", tc.wantMIME, uri, err)
			}
		}
	}
}

func TestMiniMaxJSONResponseLimitAndInlineMediaParsing(test *testing.T) {
	// 5 MiB hex audio payload (> 4 MiB maxResponseBytes, < 64 MiB miniMaxInlineMediaResponseLimit)
	largeHex := strings.Repeat("a0", (5<<20)/2)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/v1/t2a_v2":
			_, _ = fmt.Fprintf(writer, `{"base_resp":{"status_code":0,"status_msg":"success"},"data":{"audio":"%s"}}`, largeHex)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	conn := Connection{
		BaseURL: server.URL,
		APIKey:  "test-limit-key",
		Client:  platform.NewLoopbackHTTPClient(10 * time.Second),
	}

	var parsed struct {
		Data *struct {
			Audio string `json:"audio"`
		} `json:"data"`
	}
	if err := doMiniMaxJSONRequestWithLimit(context.Background(), conn, miniMaxStageSubmit, http.MethodPost, server.URL+"/v1/t2a_v2", map[string]any{"text": "hi"}, miniMaxScopeDefault, miniMaxInlineMediaResponseLimit, &parsed); err != nil {
		test.Fatalf("doMiniMaxJSONRequestWithLimit(>4 MiB) failed: %v", err)
	}
	if parsed.Data == nil || len(parsed.Data.Audio) != len(largeHex) {
		test.Fatalf("parsed audio len = %d, want %d", func() int {
			if parsed.Data == nil {
				return 0
			}
			return len(parsed.Data.Audio)
		}(), len(largeHex))
	}

	// Default 4 MiB limit must reject > 4 MiB response with response_too_large instead of truncated JSON error.
	var truncated struct {
		Data *struct {
			Audio string `json:"audio"`
		} `json:"data"`
	}
	err := doMiniMaxJSONRequest(context.Background(), conn, miniMaxStageSubmit, http.MethodPost, server.URL+"/v1/t2a_v2", map[string]any{"text": "hi"}, miniMaxScopeDefault, &truncated)
	if err == nil {
		test.Fatal("expected response_too_large error")
	}
	var taskErr *TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "response_too_large" || taskErr.Retryable {
		test.Fatalf("err = %#v, want non-retryable response_too_large", err)
	}
}
