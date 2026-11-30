package generation

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

func TestTextResponseHeaderTimeout(t *testing.T) {
	t.Setenv("KUROBAKO_LOOPBACK_ONLY", "1")
	const timeout = 150 * time.Millisecond
	client := platform.NewHTTPClientWithResponseHeaderTimeout(timeout)
	t.Cleanup(client.CloseIdleConnections)
	disconnected := make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		_, _ = io.Copy(io.Discard, req.Body)
		select {
		case <-req.Context().Done():
			close(disconnected)
		case <-release:
		}
	}))
	t.Cleanup(server.Close)
	defer close(release)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err := (textHTTPDriver{}).StreamText(ctx, Connection{
		Protocol: ProtocolOpenAIChat, BaseURL: server.URL, Client: client,
	}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
	if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
		t.Fatalf("error = %v, parent = %v, want response header timeout", err, ctx.Err())
	}
	select {
	case <-disconnected:
	case <-ctx.Done():
		t.Fatal("server did not observe response header timeout")
	}
}

func TestTextReadIdleTimeoutAbortsStalledStream(t *testing.T) {
	server, entered, disconnected := newBlockingSSEServer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	driver := textHTTPDriver{readIdleTimeout: 150 * time.Millisecond}
	err := driver.StreamText(ctx, Connection{
		Protocol: ProtocolOpenAIChat, BaseURL: server.URL, Client: platform.NewLoopbackHTTPClient(0),
	}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(string) error { return nil })
	if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
		t.Fatalf("error = %v, parent = %v, want read idle timeout", err, ctx.Err())
	}
	select {
	case <-entered:
	default:
		t.Fatal("server did not start the stream")
	}
	select {
	case <-disconnected:
	case <-ctx.Done():
		t.Fatal("server did not observe read idle timeout")
	}
}

func TestTextStreamHeartbeatsKeepReadsActive(t *testing.T) {
	const idle = 300 * time.Millisecond
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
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
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var body strings.Builder
	driver := textHTTPDriver{readIdleTimeout: idle}
	err := driver.StreamText(ctx, Connection{
		Protocol: ProtocolOpenAIChat, BaseURL: server.URL, Client: platform.NewLoopbackHTTPClient(0),
	}, ExecutionRequest{ModelID: "model", Prompt: "test"}, func(delta string) error {
		body.WriteString(delta)
		return nil
	})
	if err != nil || body.String() != "正文" {
		t.Fatalf("stream body = %q, error = %v", body.String(), err)
	}
}
