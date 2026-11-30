package generation

import (
	"context"
	"io"
	"time"
)

const (
	textResponseHeaderTimeout = 60 * time.Second
	textReadIdleTimeout       = 45 * time.Second
)

type textIdleBody struct {
	// ReadCloser is the HTTP response body bound to the context canceled by cancel.
	io.ReadCloser
	timeout time.Duration
	cancel  context.CancelCauseFunc
}

func (body *textIdleBody) Read(buffer []byte) (int, error) {
	// Each blocking read gets a fresh interval, including SSE comments and
	// fragments that do not produce a parsed event. Canceling unblocks Read.
	expire := func() { body.cancel(context.DeadlineExceeded) }
	timer := time.AfterFunc(body.timeout, expire)
	n, err := body.ReadCloser.Read(buffer)
	if !timer.Stop() {
		// Ensure the cause is set even if the expired callback has yet to run.
		expire()
	}
	return n, err
}
