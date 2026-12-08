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
	io.ReadCloser
	timeout time.Duration
	cancel  context.CancelCauseFunc
}

func (body *textIdleBody) Read(buffer []byte) (int, error) {
	// 按每次阻塞 Read 刷新空闲超时（含不产生事件的 SSE 注释和分片），超时后取消 ctx 打断 Read
	expire := func() { body.cancel(context.DeadlineExceeded) }
	timer := time.AfterFunc(body.timeout, expire)
	n, err := body.ReadCloser.Read(buffer)
	if !timer.Stop() {
		// Ensure the cause is set even if the expired callback has yet to run.
		expire()
	}
	return n, err
}
