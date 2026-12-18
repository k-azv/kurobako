package minimax_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

func uploadedVideoV2Request(t *testing.T, reg *generation.Registry, uploadedRef string) (generation.ResolvedMediaBinding, generation.SubmitRequest) {
	t.Helper()
	resolved := resolveMedia(t, reg, "model/minimax/MiniMax-H3")
	input := generation.MediaInput{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, Name: "ref.png"}
	if uploadedRef != "" {
		input.UploadedRef = uploadedRef
	} else {
		input.Open = func(context.Context) (io.ReadCloser, error) {
			return io.NopCloser(strings.NewReader(string(samplePNGBytes))), nil
		}
	}
	req := generation.SubmitRequest{
		ModelID: "MiniMax-H3", InputMode: "omni-reference",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("go")},
		Params: generation.NewParamReader(resolved.Capabilities, "omni-reference", nil),
		Inputs: []generation.MediaInput{input},
	}
	return resolved, req
}

func TestUploadedFileExpiredClassification(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	cases := []struct {
		name         string
		status       int
		contentType  string
		body         string
		wantCode     string
		wantDisposed generation.ErrorDisposition
		wantUploaded string
	}{
		{
			name: "http 400 plain file expired with concrete ref", status: http.StatusBadRequest,
			body: "file expired: mm_file://123", wantCode: "uploaded_file_expired",
			wantDisposed: generation.FailureFileExpired, wantUploaded: "mm_file://123",
		},
		{
			name: "http 200 base_resp file has expired", status: http.StatusOK, contentType: "application/json",
			body:     `{"base_resp":{"status_code":2013,"status_msg":"file has expired"}}`,
			wantCode: "uploaded_file_expired", wantDisposed: generation.FailureFileExpired,
		},
		{
			name: "http 400 file does not exist", status: http.StatusBadRequest,
			body: "File does not exist", wantCode: "uploaded_file_expired",
			wantDisposed: generation.FailureFileExpired,
		},
		{
			name: "http 400 file_id not found", status: http.StatusBadRequest,
			body: "file_id not found", wantCode: "uploaded_file_expired",
			wantDisposed: generation.FailureFileExpired,
		},
		{
			name: "http 400 mm_file not found", status: http.StatusBadRequest,
			body: "mm_file://123 not found", wantCode: "uploaded_file_expired",
			wantDisposed: generation.FailureFileExpired, wantUploaded: "mm_file://123",
		},
		{
			name: "http 200 business error invalid file_id format is rejected not expired", status: http.StatusOK, contentType: "application/json",
			body:     `{"base_resp":{"status_code":2013,"status_msg":"invalid file_id format"}}`,
			wantCode: "invalid_request_code_detail", wantDisposed: generation.FailureRejected,
		},
		{
			name: "http 400 invalid file is rejected not expired", status: http.StatusBadRequest,
			body: "invalid file", wantCode: "remote_rejected_request_detail", wantDisposed: generation.FailureRejected,
		},
		{
			name: "http 400 mm_file invalid format is rejected not expired", status: http.StatusBadRequest,
			body: "mm_file invalid format", wantCode: "remote_rejected_request_detail", wantDisposed: generation.FailureRejected,
		},
		{
			name: "http 400 mm_file longer ref does not prefix match", status: http.StatusBadRequest,
			body: "file expired: mm_file://1234", wantCode: "uploaded_file_expired",
			wantDisposed: generation.FailureFileExpired,
		},
		{
			name: "http 400 mm_file ref with trailing punctuation matches", status: http.StatusBadRequest,
			body: "file expired: mm_file://123.", wantCode: "uploaded_file_expired",
			wantDisposed: generation.FailureFileExpired, wantUploaded: "mm_file://123",
		},
	}
	for _, tc := range cases {
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			if tc.contentType != "" {
				writer.Header().Set("Content-Type", tc.contentType)
			}
			writer.WriteHeader(tc.status)
			_, _ = io.WriteString(writer, tc.body)
		})
		resolved, req := uploadedVideoV2Request(t, reg, "mm_file://123")
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != tc.wantCode || taskErr.Disposition != tc.wantDisposed || taskErr.Retryable {
			t.Fatalf("%s: err=%#v", tc.name, err)
		}
		if tc.wantUploaded != "" {
			if taskErr.Params["uploaded_ref"] != tc.wantUploaded {
				t.Fatalf("%s: params=%+v", tc.name, taskErr.Params)
			}
		} else if taskErr.Params != nil && taskErr.Params["uploaded_ref"] != "" {
			t.Fatalf("%s: unexpected uploaded_ref in %+v", tc.name, taskErr.Params)
		}
		if log.count() != 1 {
			t.Fatalf("%s: requests=%d", tc.name, log.count())
		}
	}

	t.Run("multiple uploaded refs in message cannot pick single ref", func(t *testing.T) {
		t.Parallel()
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(writer, "file expired: mm_file://123 and mm_file://456")
		})
		resolved, _ := uploadedVideoV2Request(t, reg, "mm_file://123")
		req := generation.SubmitRequest{
			ModelID: "MiniMax-H3", InputMode: "omni-reference",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("go")},
			Params: generation.NewParamReader(resolved.Capabilities, "omni-reference", nil),
			Inputs: []generation.MediaInput{
				{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, Name: "a.png", UploadedRef: "mm_file://123"},
				{SlotIndex: 1, Role: "reference", Kind: generation.NodeKindImage, Name: "b.png", UploadedRef: "mm_file://456"},
			},
		}
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "uploaded_file_expired" ||
			taskErr.Disposition != generation.FailureFileExpired || taskErr.Params["uploaded_ref"] != "" {
			t.Fatalf("ambiguous refs err=%#v params=%+v", err, taskErr)
		}
	})

	t.Run("without uploaded ref file expired is plain rejection", func(t *testing.T) {
		t.Parallel()
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(writer, "file expired")
		})
		resolved, req := uploadedVideoV2Request(t, reg, "")
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "remote_rejected_request_detail" ||
			taskErr.Disposition != generation.FailureRejected {
			t.Fatalf("err=%#v", err)
		}
	})
}

func TestSubmitErrorDispositionsRetryAfterAndRedaction(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	resolved := resolveMedia(t, reg, "model/minimax/MiniMax-H3")
	request := func() generation.SubmitRequest {
		return generation.SubmitRequest{
			ModelID: "MiniMax-H3", InputMode: "text-to-video",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("go")},
			Params: generation.NewParamReader(resolved.Capabilities, "text-to-video", nil),
		}
	}

	t.Run("local read failure is not sent", func(t *testing.T) {
		t.Parallel()
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.WriteHeader(http.StatusOK)
		})
		req := request()
		req.Inputs = []generation.MediaInput{{
			SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, Name: "ref.png",
			Open: func(context.Context) (io.ReadCloser, error) { return nil, errors.New("disk gone") },
		}}
		req.InputMode = "omni-reference"
		req.Params = generation.NewParamReader(resolved.Capabilities, "omni-reference", nil)
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "input_unreadable" ||
			taskErr.Disposition != generation.FailureNotSent || log.count() != 0 {
			t.Fatalf("err=%#v requests=%d", err, log.count())
		}
	})

	t.Run("5xx with business error code and expired wording stays unknown", func(t *testing.T) {
		t.Parallel()
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(writer, `{"base_resp":{"status_code":2013,"status_msg":"file has expired"}}`)
		})
		resolved, req := uploadedVideoV2Request(t, reg, "mm_file://123")
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "remote_server_error" || !taskErr.Retryable ||
			taskErr.Disposition != generation.FailureUnknown || taskErr.Params["status"] != "500" {
			t.Fatalf("5xx expired err=%#v", err)
		}
	})

	t.Run("408 submit with expired wording stays unknown", func(t *testing.T) {
		t.Parallel()
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.WriteHeader(http.StatusRequestTimeout)
			_, _ = io.WriteString(writer, "file expired: mm_file://123")
		})
		resolved, req := uploadedVideoV2Request(t, reg, "mm_file://123")
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "request_timeout" || !taskErr.Retryable ||
			taskErr.Disposition != generation.FailureUnknown {
			t.Fatalf("408 expired err=%#v", err)
		}
	})

	t.Run("5xx submit is unknown and retryable", func(t *testing.T) {
		t.Parallel()
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(writer, "service unavailable")
		})
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), request())
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "remote_server_error" || !taskErr.Retryable ||
			taskErr.Disposition != generation.FailureUnknown {
			t.Fatalf("err=%#v", err)
		}
	})

	t.Run("429 parses Retry-After and rejects", func(t *testing.T) {
		t.Parallel()
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.Header().Set("Retry-After", "2")
			writer.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(writer, `{"base_resp":{"status_code":1002,"status_msg":"rate limit"}}`)
		})
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), request())
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "rate_limited" || taskErr.RetryAfter != 2*time.Second ||
			taskErr.Disposition != generation.FailureRejected {
			t.Fatalf("err=%#v", err)
		}
	})

	t.Run("400 detail redacts api key", func(t *testing.T) {
		t.Parallel()
		const apiKey = "sk-very-secret-key"
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(writer, "invalid parameter "+apiKey)
		})
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, apiKey), request())
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "remote_rejected_request_detail" ||
			taskErr.Params["detail"] != "invalid parameter [REDACTED]" ||
			strings.Contains(taskErr.Params["detail"], apiKey) || strings.Contains(err.Error(), apiKey) {
			t.Fatalf("err=%#v", err)
		}
	})

	t.Run("400 detail redacts api key before truncation", func(t *testing.T) {
		t.Parallel()
		const apiKey = "sk-boundary-truncation-secret"
		body := strings.Repeat("x", 292) + apiKey + strings.Repeat("y", 120)
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writer.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(writer, body)
		})
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, apiKey), request())
		var taskErr *generation.TaskError
		wantDetail := strings.Repeat("x", 292) + "[REDACTE"
		if !errors.As(err, &taskErr) || taskErr.Code != "remote_rejected_request_detail" ||
			taskErr.Params["detail"] != wantDetail {
			t.Fatalf("boundary redaction err=%#v params=%+v", err, taskErr.Params)
		}
	})

	t.Run("business code string is redacted in params", func(t *testing.T) {
		t.Parallel()
		const apiKey = "sk-code-param-secret"
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writeJSON(writer, `{"error":{"code":"biz-`+apiKey+`","message":"bad request"}}`)
		})
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, apiKey), request())
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Params["code"] != "biz-[REDACTED]" ||
			strings.Contains(err.Error(), apiKey) {
			t.Fatalf("code redaction err=%#v params=%+v", err, taskErr.Params)
		}
	})

	t.Run("200 base_resp auth error is rejected", func(t *testing.T) {
		t.Parallel()
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writeJSON(writer, `{"base_resp":{"status_code":1004,"status_msg":"invalid key"}}`)
		})
		_, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), request())
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "auth_failed" || taskErr.Retryable ||
			taskErr.Disposition != generation.FailureRejected {
			t.Fatalf("err=%#v", err)
		}
	})
}
