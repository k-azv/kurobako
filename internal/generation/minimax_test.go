package generation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestMiniMaxBaseURLResolution(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ input, wantV1, wantV2 string }{
		{"https://api.minimaxi.com", "https://api.minimaxi.com/v1", "https://api.minimaxi.com/v2"},
		{"https://api.minimaxi.com/", "https://api.minimaxi.com/v1", "https://api.minimaxi.com/v2"},
		{"https://api.minimaxi.com/v1", "https://api.minimaxi.com/v1", "https://api.minimaxi.com/v2"},
		{"https://api.minimaxi.com/v2/", "https://api.minimaxi.com/v1", "https://api.minimaxi.com/v2"},
		{"http://127.0.0.1:8080/proxy/v2", "http://127.0.0.1:8080/proxy/v1", "http://127.0.0.1:8080/proxy/v2"},
		{"http://127.0.0.1:8080/proxy/v1/", "http://127.0.0.1:8080/proxy/v1", "http://127.0.0.1:8080/proxy/v2"},
	} {
		if miniMaxV1Base(tc.input) != tc.wantV1 || miniMaxV2Base(tc.input) != tc.wantV2 {
			t.Fatalf("base(%q) = %q / %q", tc.input, miniMaxV1Base(tc.input), miniMaxV2Base(tc.input))
		}
	}
}

func TestMiniMaxFileUploadAndRetrieveContentError(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("upload preserves large int64 file_id", func(t *testing.T) {
		t.Parallel()
		const wantID = "9007199254740993123"
		var gotPurpose, gotAuth string
		var gotBytes []byte
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotAuth = r.Header.Get("Authorization")
			if err := r.ParseMultipartForm(4 << 20); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			gotPurpose = r.FormValue("purpose")
			file, _, err := r.FormFile("file")
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			defer file.Close()
			gotBytes, _ = io.ReadAll(file)
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"file":{"file_id":%s},"base_resp":{"status_code":0,"status_msg":"success"}}`, wantID)
		}))
		t.Cleanup(srv.Close)

		payload := []byte("\x89PNG\r\n\x1a\nfake-png-body")
		conn := Connection{BaseURL: srv.URL, APIKey: "secret-upload-key", Client: platform.NewLoopbackHTTPClient(5 * time.Second)}
		uri, err := uploadMiniMaxFile(ctx, conn, ExecutionInput{
			Kind: NodeKindImage, Name: "ref.png",
			Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(payload)), nil },
		}, "video_generation_input", maxMiniMaxV2VideoImageBytes)
		if err != nil || uri != "mm_file://"+wantID || gotAuth != "Bearer secret-upload-key" ||
			gotPurpose != "video_generation_input" || !bytes.Equal(gotBytes, payload) {
			t.Fatalf("upload uri=%q err=%v auth=%q purpose=%q", uri, err, gotAuth, gotPurpose)
		}
	})

	t.Run("retrieve_content JSON error redacts key", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetFault("/v1/files/retrieve", testkit.MiniMaxFault{Status: http.StatusOK, Body: `{"file":{"download_url":""},"base_resp":{"status_code":0,"status_msg":"success"}}`})
		fake.SetFault("/v1/files/retrieve_content", testkit.MiniMaxFault{
			Status: http.StatusOK, ContentType: "application/json; charset=utf-8",
			Body: `{"base_resp":{"status_code":2049,"status_msg":"invalid api key secret-key-leak-check"}}`,
		})
		conn := Connection{BaseURL: fake.URL(), APIKey: "secret-key-leak-check", Client: platform.NewLoopbackHTTPClient(5 * time.Second)}
		out, err := resolveFileDownloadURL(ctx, conn, "123456")
		closeMediaOutput(out)
		var taskErr *TaskError
		if out != nil || !errors.As(err, &taskErr) || taskErr.Code != "auth_failed" || taskErr.Retryable || strings.Contains(err.Error(), "secret-key-leak-check") {
			t.Fatalf("out=%#v err=%#v", out, err)
		}
	})
}

func TestDownloadMediaURLMIMETruncatedAndRedirects(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("mime passthrough and truncated stream", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/empty-mime":
				w.Header()["Content-Type"] = nil
			case "/generic-octet":
				w.Header().Set("Content-Type", "application/octet-stream")
			case "/binary-octet":
				w.Header().Set("Content-Type", "binary/octet-stream")
			case "/explicit-png":
				w.Header().Set("Content-Type", "image/png; charset=binary")
			case "/truncated":
				w.Header().Set("Content-Type", "image/png")
				w.Header().Set("Content-Length", "1024")
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, "short")
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
				if hj, ok := w.(http.Hijacker); ok {
					if c, _, err := hj.Hijack(); err == nil {
						_ = c.Close()
					}
				}
				return
			}
			_, _ = io.WriteString(w, "PNGDATA")
		}))
		t.Cleanup(srv.Close)
		conn := Connection{BaseURL: srv.URL, APIKey: "test-key", Client: platform.NewLoopbackHTTPClient(5 * time.Second)}
		for _, tc := range []struct{ path, wantMIME string }{
			{"/empty-mime", ""}, {"/generic-octet", ""}, {"/binary-octet", ""}, {"/explicit-png", "image/png"},
		} {
			out, err := downloadMediaURL(ctx, conn, srv.URL+tc.path, "asset.bin", true)
			mustOK(t, err)
			data, readErr := io.ReadAll(out.Body)
			_ = out.Body.Close()
			if out.MIMEType != tc.wantMIME || readErr != nil || string(data) != "PNGDATA" {
				t.Fatalf("%s mime=%q data=%q err=%v", tc.path, out.MIMEType, data, readErr)
			}
		}
		trunc, err := downloadMediaURL(ctx, conn, srv.URL+"/truncated", "broken.png", true)
		mustOK(t, err)
		_, readErr := io.ReadAll(trunc.Body)
		_ = trunc.Body.Close()
		if readErr == nil {
			t.Fatal("expected error reading interrupted stream")
		}
	})

	t.Run("redirects strip auth and enforce loopback", func(t *testing.T) {
		t.Parallel()
		var secondAuth, firstAuth atomic.Value
		second := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			secondAuth.Store(r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "image/png")
			_, _ = io.WriteString(w, "OK")
		}))
		first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			firstAuth.Store(r.Header.Get("Authorization"))
			switch r.URL.Path {
			case "/redirect-loopback":
				http.Redirect(w, r, second.URL+"/file.png", http.StatusFound)
			case "/redirect-external":
				http.Redirect(w, r, "https://example.com/a.png", http.StatusFound)
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(second.Close)
		t.Cleanup(first.Close)
		conn := Connection{BaseURL: first.URL, APIKey: "redirect-secret-token", Client: platform.NewLoopbackHTTPClient(5 * time.Second)}

		out, err := downloadMediaURL(ctx, conn, first.URL+"/redirect-loopback", "a.png", true)
		mustOK(t, err)
		_ = out.Body.Close()
		if firstAuth.Load() != "Bearer redirect-secret-token" || secondAuth.Load() != "" {
			t.Fatalf("redirect auth first=%v second=%v", firstAuth.Load(), secondAuth.Load())
		}
		secondAuth.Store("sentinel")
		cross, err := downloadMediaURL(ctx, conn, second.URL+"/file.png", "b.png", true)
		mustOK(t, err)
		_ = cross.Body.Close()
		if secondAuth.Load() != "" {
			t.Fatalf("direct cross-origin leaked auth = %v", secondAuth.Load())
		}
		blocked, err := downloadMediaURL(ctx, conn, first.URL+"/redirect-external", "c.png", true)
		closeMediaOutput(blocked)
		var taskErr *TaskError
		if !errors.Is(err, platform.ErrLoopbackOnly) || !errors.As(err, &taskErr) || taskErr.Code != "loopback_blocked" || taskErr.Retryable {
			t.Fatalf("blocked err = %#v", err)
		}
	})
}

func TestMiniMaxErrorClassificationAndRedaction(t *testing.T) {
	t.Parallel()
	const apiKey = "sk-minimax-top-secret-123456"
	for _, tc := range []struct {
		name, stageStr, body, wantCode string
		wantParams                     map[string]string
		stage                          miniMaxStage
		status                         int
		scope                          miniMaxErrorScope
		wantRetry                      bool
	}{
		{"v1 auth 1004", "", `{"base_resp":{"status_code":1004,"status_msg":"bad key ` + apiKey + `"}}`, "auth_failed", nil, miniMaxStageSubmit, 200, miniMaxScopeDefault, false},
		{"v2 oai auth 2049", "", `{"error":{"message":"invalid key","type":"auth_error","code":"2049"}}`, "auth_failed", nil, miniMaxStageSubmit, 401, miniMaxScopeDefault, false},
		{"plan mismatch 2057", "", `{"base_resp":{"status_code":2057,"status_msg":"mismatch"}}`, "credential_plan_mismatch", nil, miniMaxStageSubmit, 400, miniMaxScopeDefault, false},
		{"balance 1008", "", `{"base_resp":{"status_code":1008,"status_msg":"no balance"}}`, "insufficient_balance", nil, miniMaxStageSubmit, 402, miniMaxScopeDefault, false},
		{"voice param 20132", "", `{"base_resp":{"status_code":20132,"status_msg":"bad voice"}}`, "invalid_voice_param", nil, miniMaxStageSubmit, 200, miniMaxScopeDefault, false},
		{"voice unavailable 2042", "", `{"base_resp":{"status_code":2042,"status_msg":"voice forbidden"}}`, "voice_unavailable", nil, miniMaxStageSubmit, 200, miniMaxScopeDefault, false},
		{"safety 1027", "", `{"base_resp":{"status_code":1027,"status_msg":"unsafe"}}`, "content_safety_rejected", nil, miniMaxStageSubmit, 422, miniMaxScopeDefault, false},
		{"music perm 2022", "", `{"base_resp":{"status_code":2022,"status_msg":"no music access"}}`, "music_permission_denied", nil, miniMaxStageSubmit, 403, miniMaxScopeMusic, false},
		{"401 with music 2022", "", `{"base_resp":{"status_code":2022,"status_msg":"music permission denied"}}`, "music_permission_denied", nil, miniMaxStageSubmit, 401, miniMaxScopeMusic, false},
		{"rate limit 1002", "", `{"base_resp":{"status_code":1002,"status_msg":"rate limit"}}`, "rate_limited", nil, miniMaxStageSubmit, 429, miniMaxScopeDefault, false},
		{"transient 1001 with detail", "", `{"base_resp":{"status_code":1001,"status_msg":"busy"}}`, "transient_error_code_detail", map[string]string{"code": "1001", "detail": "busy"}, miniMaxStageSubmit, 200, miniMaxScopeDefault, true},
		{"transient 1001 without detail", "", `{"base_resp":{"status_code":1001,"status_msg":""}}`, "transient_error_code", map[string]string{"code": "1001"}, miniMaxStageSubmit, 200, miniMaxScopeDefault, true},
		{"invalid request 2013 with detail", "", `{"base_resp":{"status_code":2013,"status_msg":"duration is out of range"}}`, "invalid_request_code_detail", map[string]string{"code": "2013", "detail": "duration is out of range"}, miniMaxStageSubmit, 200, miniMaxScopeDefault, false},
		{"invalid request 2013 without detail", "", `{"base_resp":{"status_code":2013,"status_msg":""}}`, "invalid_request_code", map[string]string{"code": "2013"}, miniMaxStageSubmit, 200, miniMaxScopeDefault, false},
		{"remote business 2099 with detail", "", `{"base_resp":{"status_code":2099,"status_msg":"unsupported operation"}}`, "remote_business_error_code_detail", map[string]string{"code": "2099", "detail": "unsupported operation"}, miniMaxStageSubmit, 200, miniMaxScopeDefault, false},
		{"remote business 2099 without detail", "", `{"base_resp":{"status_code":2099,"status_msg":""}}`, "remote_business_error_code", map[string]string{"code": "2099"}, miniMaxStageSubmit, 200, miniMaxScopeDefault, false},
		{"remote business detail only", "", `{"error":"unexpected operation"}`, "remote_business_error_detail", map[string]string{"detail": "unexpected operation"}, miniMaxStageSubmit, 200, miniMaxScopeDefault, false},
		{"http 401 auth", "", `unauthorized`, "auth_failed", nil, miniMaxStageSubmit, 401, miniMaxScopeDefault, false},
		{"http 400 rejected detail", "", `invalid parameter ` + apiKey, "remote_rejected_request_detail", map[string]string{"status": "400", "detail": "invalid parameter [REDACTED]"}, miniMaxStageSubmit, 400, miniMaxScopeDefault, false},
		{"http 400 rejected bare", "", ``, "remote_rejected_request", map[string]string{"status": "400"}, miniMaxStageSubmit, 400, miniMaxScopeDefault, false},
		{"http 400 proxy html", "", `<html><body>400 Bad Request</body></html>`, "remote_rejected_request", map[string]string{"status": "400"}, miniMaxStageSubmit, 400, miniMaxScopeDefault, false},
		{"http 404 rejected without detail", "", `not found ` + apiKey, "remote_rejected_request", map[string]string{"status": "404"}, miniMaxStageSubmit, 404, miniMaxScopeDefault, false},
		{"http 408 submit timeout", "", `request timeout`, "request_timeout", nil, miniMaxStageSubmit, 408, miniMaxScopeDefault, true},
		{"http 408 pre-submit timeout", "", `request timeout`, "request_timeout", nil, miniMaxStagePreSubmit, 408, miniMaxScopeDefault, false},
		{"submit http 503", "", `service unavailable`, "remote_server_error", map[string]string{"status": "503"}, miniMaxStageSubmit, 503, miniMaxScopeDefault, true},
		{"pre-submit http 503", "", `upload unavailable`, "remote_server_error", map[string]string{"status": "503"}, miniMaxStagePreSubmit, 503, miniMaxScopeDefault, false},
		{"redacted detail keeps key out of params", "", `{"base_resp":{"status_code":1001,"status_msg":"busy ` + apiKey + `"}}`, "transient_error_code_detail", map[string]string{"code": "1001", "detail": "busy [REDACTED]"}, miniMaxStageSubmit, 200, miniMaxScopeDefault, true},
	} {
		_ = tc.stageStr
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := checkMiniMaxErrorPayload(tc.stage, tc.status, []byte(tc.body), apiKey, tc.scope)
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Code != tc.wantCode || taskErr.Retryable != tc.wantRetry ||
				!maps.Equal(taskErr.Params, tc.wantParams) || strings.Contains(err.Error(), apiKey) ||
				strings.Contains(fmt.Sprint(taskErr.Params), apiKey) {
				t.Fatalf("err = %#v, want code=%s params=%v", err, tc.wantCode, tc.wantParams)
			}
		})
	}
	t.Run("remote business bare", func(t *testing.T) {
		t.Parallel()
		err := mapMiniMaxError(miniMaxStageSubmit, http.StatusOK, 0, "", "", nil, apiKey, miniMaxScopeDefault)
		var taskErr *TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "remote_business_error" || taskErr.Params != nil || taskErr.Retryable {
			t.Fatalf("err = %#v", err)
		}
	})
}

func TestDecodeMediaAndJSONResponseLimits(t *testing.T) {
	t.Parallel()
	b64, err := decodeBase64Media("data:image/png;base64, a G V s \n b G 8 = ")
	hexBytes, hexErr := decodeHexMedia("0x 68 65\n6c6c6f")
	if err != nil || string(b64) != "hello" || hexErr != nil || string(hexBytes) != "hello" {
		t.Fatalf("decode b64=%q(%v) hex=%q(%v)", b64, err, hexBytes, hexErr)
	}
	for _, tc := range []struct {
		kind, name string
		head       []byte
		wantMIME   string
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
			t.Fatalf("sniffMediaMIME(%q) = %q", tc.wantMIME, got)
		}
		if tc.kind == NodeKindImage {
			uri, err := encodeInputDataURI(context.Background(), ExecutionInput{
				Kind: tc.kind, Name: tc.name,
				Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(tc.head)), nil },
			}, maxMiniMaxV1ImageBytes)
			if err != nil || !strings.HasPrefix(uri, "data:"+tc.wantMIME+";base64,") {
				t.Fatalf("encodeInputDataURI(%s) = %q, err=%v", tc.wantMIME, uri, err)
			}
		}
	}

	// 5 MiB 音频载荷超过默认 4 MiB 上限，必须走内联 64 MiB 上限解析
	largeHex := strings.Repeat("a0", (5<<20)/2)
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetFault("/v1/t2a_v2", testkit.MiniMaxFault{
		Status: http.StatusOK,
		Body:   fmt.Sprintf(`{"base_resp":{"status_code":0,"status_msg":"success"},"data":{"audio":%q}}`, largeHex),
	})
	conn := Connection{BaseURL: fake.URL(), APIKey: "test-limit-key", Client: platform.NewLoopbackHTTPClient(10 * time.Second)}
	var parsed struct {
		Data *struct{ Audio string }
	}
	if err := doMiniMaxJSONRequestWithLimit(context.Background(), conn, miniMaxStageSubmit, http.MethodPost, fake.URL()+"/v1/t2a_v2", map[string]any{"text": "hi"}, miniMaxScopeDefault, miniMaxInlineMediaResponseLimit, &parsed); err != nil || parsed.Data == nil || len(parsed.Data.Audio) != len(largeHex) {
		t.Fatalf("doMiniMaxJSONRequestWithLimit err=%v", err)
	}
	var taskErr *TaskError
	if err := doMiniMaxJSONRequest(context.Background(), conn, miniMaxStageSubmit, http.MethodPost, fake.URL()+"/v1/t2a_v2", map[string]any{"text": "hi"}, miniMaxScopeDefault, &parsed); !errors.As(err, &taskErr) || taskErr.Code != "response_too_large" || taskErr.Retryable {
		t.Fatalf("default limit err = %#v", err)
	}
}

func TestMiniMaxDriverRegistrationAndConflictOrder(t *testing.T) {
	t.Parallel()
	service := New(nil, nil, "")
	mustOK(t, RegisterMiniMaxMediaDrivers(service))
	provider := Provider{ID: "p1", Track: TrackMedia, PresetID: PresetMiniMax, SiteID: "cn"}
	for _, id := range MiniMaxMediaModelIDs() {
		_, okV := service.tasks.driverFor(provider, NodeKindVideo, id)
		_, okI := service.tasks.driverFor(provider, NodeKindImage, id)
		_, okA := service.tasks.driverFor(provider, NodeKindAudio, id)
		if !okV && !okI && !okA {
			t.Fatalf("model %q not registered", id)
		}
	}
	if len(service.tasks.mediaDrivers) != 20 {
		t.Fatalf("registered media drivers = %d, want 20", len(service.tasks.mediaDrivers))
	}

	conflictSvc := New(nil, nil, "")
	for _, id := range []string{"speech-2.8-turbo", "music-3.0"} {
		mustOK(t, conflictSvc.RegisterMediaDriver(PresetMiniMax, id, miniMaxTTSDriver{}))
	}
	err := RegisterMiniMaxMediaDrivers(conflictSvc)
	if !errors.Is(err, ErrDriverConflict) || !strings.Contains(err.Error(), "speech-2.8-turbo") || strings.Contains(err.Error(), "music-3.0") {
		t.Fatalf("conflict err = %v", err)
	}
	for _, id := range []string{"image-01", "image-01-live", "MiniMax-H3-Image"} {
		if _, ok := conflictSvc.tasks.driverFor(provider, NodeKindImage, id); !ok {
			t.Fatalf("prefix model %q lost", id)
		}
	}
	if _, ok := conflictSvc.tasks.driverFor(provider, NodeKindAudio, "speech-2.8-hd"); ok {
		t.Fatal("registration continued past first conflict")
	}
}

func TestMiniMaxVideoDownloadRecoveryAndV2Cancel(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(nil, nil, []byte("MP4BYTES"))
	fake.SetInitialV1Status("Success")
	fake.SetWrapV2Query(true)
	conn := Connection{BaseURL: fake.URL(), APIKey: "recovery-key", ModelID: "MiniMax-Hailuo-02", Client: platform.NewLoopbackHTTPClient(5 * time.Second)}
	v1, v2 := miniMaxV1VideoDriver{}, miniMaxH3VideoDriver{}
	v1Sub, err := v1.Submit(ctx, conn, ExecutionRequest{ModelID: "MiniMax-Hailuo-02", InputMode: "text-to-video", Prompt: archivedTextPrompt("v1")})
	mustOK(t, err)
	v2Sub, err := v2.Submit(ctx, Connection{BaseURL: fake.URL(), APIKey: "recovery-key", ModelID: "MiniMax-H3", Client: conn.Client},
		ExecutionRequest{ModelID: "MiniMax-H3", InputMode: "text-to-video", Prompt: archivedTextPrompt("v2"), Params: map[string]string{"duration": "5", "resolution": "768P", "aspect_ratio": "16:9"}})
	mustOK(t, err)

	for _, tc := range []struct {
		name     string
		driver   Driver
		taskID   string
		setup    func()
		wantOK   bool
		retry    bool
		wantCode string
	}{
		{"v1 success", v1, v1Sub.RemoteTaskID, func() { fake.SetTaskStatus(v1Sub.RemoteTaskID, "Success") }, true, false, ""},
		{"v1 pending", v1, v1Sub.RemoteTaskID, func() { fake.SetTaskStatus(v1Sub.RemoteTaskID, "Processing") }, false, true, "remote_task_pending"},
		{"v1 transient 503", v1, v1Sub.RemoteTaskID, func() {
			fake.SetFault("/v1/query/video_generation", testkit.MiniMaxFault{Status: 503, ContentType: "text/plain", Body: "service unavailable", Remaining: 1})
		}, false, true, "remote_server_error"},
		{"v1 expired", v1, v1Sub.RemoteTaskID, func() { fake.SetTaskStatus(v1Sub.RemoteTaskID, "expired") }, false, false, "task_expired_or_not_found"},
		{"v2 success", v2, v2Sub.RemoteTaskID, func() { fake.SetTaskStatus(v2Sub.RemoteTaskID, "succeeded") }, true, false, ""},
		{"v2 running", v2, v2Sub.RemoteTaskID, func() { fake.SetTaskStatus(v2Sub.RemoteTaskID, "running") }, false, true, "remote_task_pending"},
		{"v2 expired", v2, v2Sub.RemoteTaskID, func() { fake.SetTaskStatus(v2Sub.RemoteTaskID, "expired") }, false, false, "task_expired_or_not_found"},
		{"v2 cancelled", v2, v2Sub.RemoteTaskID, func() { fake.SetTaskStatus(v2Sub.RemoteTaskID, "cancelled") }, false, false, "remote_cancelled"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.setup()
			out, err := tc.driver.Download(ctx, conn, tc.taskID, nil)
			if tc.wantOK {
				mustOK(t, err)
				data, _ := io.ReadAll(out.Body)
				_ = out.Body.Close()
				if string(data) != "MP4BYTES" {
					t.Fatalf("body = %q", data)
				}
				return
			}
			closeMediaOutput(out)
			var taskErr *TaskError
			if !errors.As(err, &taskErr) || taskErr.Retryable != tc.retry ||
				(tc.wantCode != "" && taskErr.Code != tc.wantCode) {
				t.Fatalf("err = %#v, want retryable=%v code=%q", err, tc.retry, tc.wantCode)
			}
		})
	}

	// V2 取消分支：已删除(not_found)、409 冲突重查(running)、503(返回错误交由引擎置 uncertain)
	var deleteMode, queryStatus atomic.Value
	deleteMode.Store("deleted")
	queryStatus.Store("queued")
	var deleteCalls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v2/query/video_generation/t-cancel" {
			_ = json.NewEncoder(w).Encode(map[string]any{"task_id": "t-cancel", "status": queryStatus.Load().(string)})
			return
		}
		deleteCalls.Add(1)
		switch deleteMode.Load().(string) {
		case "deleted":
			_, _ = io.WriteString(w, `{"task_id":"t-cancel","status":"deleted","action":"deleted"}`)
		case "conflict_running":
			queryStatus.Store("running")
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"error":{"message":"cannot cancel running task"}}`)
		case "server_503":
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `unavailable`)
		}
	}))
	t.Cleanup(srv.Close)
	cancelConn := Connection{BaseURL: srv.URL, APIKey: "cancel-key", Client: platform.NewLoopbackHTTPClient(5 * time.Second)}
	resDel, err := v2.Cancel(ctx, cancelConn, "t-cancel")
	if err != nil || resDel.Accepted || resDel.Status != RemoteStatusNotFound || resDel.Error == nil || resDel.Error.Code != "remote_deleted" || resDel.Error.Retryable {
		t.Fatalf("deleted cancel = %#v, err=%v", resDel, err)
	}
	deleteMode.Store("conflict_running")
	if res, err := v2.Cancel(ctx, cancelConn, "t-cancel"); err != nil || res.Accepted || res.Status != RemoteStatusRunning {
		t.Fatalf("conflict cancel = %#v, err=%v", res, err)
	}
	queryStatus.Store("queued")
	deleteMode.Store("server_503")
	if _, err := v2.Cancel(ctx, cancelConn, "t-cancel"); err == nil || deleteCalls.Load() != 3 {
		t.Fatalf("503 cancel err=%v calls=%d", err, deleteCalls.Load())
	}
}

func TestMiniMaxV2SubmitPreUploadLimits(t *testing.T) {
	t.Parallel()
	var uploadHits atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		uploadHits.Add(1)
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	conn := Connection{BaseURL: srv.URL, APIKey: "limit-key", ModelID: "MiniMax-H3", Client: platform.NewLoopbackHTTPClient(5 * time.Second)}
	makeIn := func(kind string) ExecutionInput {
		return ExecutionInput{Kind: kind, Role: "reference", Name: "sample", Open: func(context.Context) (io.ReadCloser, error) {
			return io.NopCloser(strings.NewReader("dummy")), nil
		}}
	}
	mixed := append(slices.Repeat([]ExecutionInput{makeIn(NodeKindImage)}, 8),
		append(slices.Repeat([]ExecutionInput{makeIn(NodeKindVideo)}, 3), slices.Repeat([]ExecutionInput{makeIn(NodeKindAudio)}, 2)...)...)
	for _, tc := range []struct {
		name, aspect string
		inputs       []ExecutionInput
	}{
		{">9 images", "16:9", slices.Repeat([]ExecutionInput{makeIn(NodeKindImage)}, 10)},
		{">12 mixed media", "16:9", mixed},
		{"text-only adaptive", "adaptive", []ExecutionInput{{Kind: NodeKindText, Role: "reference", Text: "extra"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := (miniMaxH3VideoDriver{}).Submit(context.Background(), conn, ExecutionRequest{
				ModelID: "MiniMax-H3", InputMode: "omni-reference", Prompt: archivedTextPrompt("test"),
				Params: map[string]string{"duration": "5", "resolution": "768P", "aspect_ratio": tc.aspect}, Inputs: tc.inputs,
			}); err == nil {
				t.Fatal("expected pre-upload rejection")
			}
		})
	}
	if uploadHits.Load() != 0 {
		t.Fatalf("pre-upload hit server %d times", uploadHits.Load())
	}
}
