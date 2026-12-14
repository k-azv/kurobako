package generation

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

func mustOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// serial: TestTextResponseHeaderTimeout 调用 t.Setenv 修改进程环境变量，必须串行执行
func TestTextResponseHeaderTimeout(t *testing.T) {
	t.Setenv("KUROBAKO_LOOPBACK_ONLY", "1")
	client := platform.NewHTTPClientWithResponseHeaderTimeout(150 * time.Millisecond)
	t.Cleanup(client.CloseIdleConnections)
	disconnected, release := make(chan struct{}), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		_, _ = io.Copy(io.Discard, req.Body)
		select {
		case <-req.Context().Done():
			close(disconnected)
		case <-release:
		}
	}))
	t.Cleanup(srv.Close)
	defer close(release)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err := (textHTTPDriver{}).StreamText(ctx, Connection{Protocol: ProtocolOpenAIChat, BaseURL: srv.URL, Client: client},
		ExecutionRequest{ModelID: "model", Prompt: archivedTextPrompt("test")}, func(string) error { return nil })
	if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
		t.Fatalf("err=%v parent=%v", err, ctx.Err())
	}
	select {
	case <-disconnected:
	case <-ctx.Done():
		t.Fatal("server did not observe response header timeout")
	}
}

func TestTextReadIdleTimeoutAndHeartbeats(t *testing.T) {
	t.Parallel()
	t.Run("stalled stream aborts on idle", func(t *testing.T) {
		t.Parallel()
		srv, entered, disconnected := newBlockingSSEServer(t)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		err := (textHTTPDriver{readIdleTimeout: 150 * time.Millisecond}).StreamText(ctx,
			Connection{Protocol: ProtocolOpenAIChat, BaseURL: srv.URL, Client: platform.NewLoopbackHTTPClient(0)},
			ExecutionRequest{ModelID: "model", Prompt: archivedTextPrompt("test")}, func(string) error { return nil })
		if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			t.Fatalf("err=%v parent=%v", err, ctx.Err())
		}
		select {
		case <-entered:
		default:
			t.Fatal("stream did not start")
		}
		select {
		case <-disconnected:
		case <-ctx.Done():
			t.Fatal("server did not observe read idle timeout")
		}
	})

	t.Run("heartbeats keep reads active", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			ticker := time.NewTicker(60 * time.Millisecond)
			defer ticker.Stop()
			for range 8 {
				fmt.Fprint(w, ": keep-alive\n\n")
				w.(http.Flusher).Flush()
				select {
				case <-ticker.C:
				case <-req.Context().Done():
					return
				}
			}
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"正文\"}}]}\n\ndata: [DONE]\n\n")
		}))
		t.Cleanup(srv.Close)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		var body strings.Builder
		err := (textHTTPDriver{readIdleTimeout: 300 * time.Millisecond}).StreamText(ctx,
			Connection{Protocol: ProtocolOpenAIChat, BaseURL: srv.URL, Client: platform.NewLoopbackHTTPClient(0)},
			ExecutionRequest{ModelID: "model", Prompt: archivedTextPrompt("test")}, func(d string) error { body.WriteString(d); return nil })
		if err != nil || body.String() != "正文" {
			t.Fatalf("body=%q err=%v", body.String(), err)
		}
	})
}

func TestTaskErrorFromClassifiesAndRedactsAssetErrors(t *testing.T) {
	t.Parallel()
	const path = "/home/private/media/input.png"
	for _, tc := range []struct {
		name     string
		err      error
		wantCode string
	}{
		{"io error", fmt.Errorf("asset: inspect media %q: %w", path, os.ErrPermission), "request_failed"},
		{"invalid media", fmt.Errorf("asset: archive media %q: %w", path, asset.ErrInvalidMedia), "invalid_output_media"},
		{"deadline", context.DeadlineExceeded, "request_timeout"},
		{"canceled", context.Canceled, "canceled"},
		{"driver unavailable", ErrDriverUnavailable, "driver_unavailable"},
		{"provider unavailable", ErrProviderNotFound, "provider_unavailable"},
		{"structured", &TaskError{Code: "remote_server_error", Params: map[string]string{"status": "502"}}, "remote_server_error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			code, params := taskErrorFrom(tc.err)
			if code != tc.wantCode || strings.Contains(code, path) || strings.Contains(fmt.Sprint(params), path) {
				t.Fatalf("error = %q %v, want %q", code, params, tc.wantCode)
			}
		})
	}
}

func TestTaskErrorFromPreservesTaskErrorParams(t *testing.T) {
	t.Parallel()
	params := map[string]string{"code": "1001", "detail": "busy"}
	code, got := taskErrorFrom(&TaskError{Code: "transient_error_code_detail", Params: params, Retryable: true})
	if code != "transient_error_code_detail" || !maps.Equal(got, params) {
		t.Fatalf("task error = %q %v", code, got)
	}
	got["detail"] = "mutated"
	if params["detail"] != "busy" {
		t.Fatal("task error params were not cloned")
	}
}
