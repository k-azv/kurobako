package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

const (
	defaultRetryWindow = 2500 * time.Millisecond
	defaultRetryDelay  = 25 * time.Millisecond
)

type APIError struct {
	Payload controlwire.APIError
	Data    json.RawMessage
}

func (e *APIError) Error() string {
	return e.Payload.Code
}

type Client struct {
	DataDir     string
	RetryWindow time.Duration
	RetryDelay  time.Duration
	DebugLog    func(format string, args ...any)
}

func (c *Client) debug(format string, args ...any) {
	if c.DebugLog != nil {
		c.DebugLog(format, args...)
	}
}

func (c *Client) Call(ctx context.Context, op string, reqBody any, respOut any, timeout time.Duration) ([]string, error) {
	payload, err := json.Marshal(reqBody)
	if err != nil {
		apiErr, _ := controlwire.ResolveError(controlwire.CodeInvalidArgs, nil, nil, err.Error(), "")
		return nil, &APIError{Payload: apiErr}
	}
	retryWindow := c.RetryWindow
	if retryWindow <= 0 {
		retryWindow = defaultRetryWindow
	}
	retryDelay := c.RetryDelay
	if retryDelay <= 0 {
		retryDelay = defaultRetryDelay
	}
	httpClient := controlwire.NewLoopbackClient(timeout)
	deadline := time.Now().Add(retryWindow)

	for {
		disc, readErr := controlwire.ReadDiscovery(c.DataDir)
		if readErr != nil {
			c.debug("read discovery failed: %v", readErr)
			if c.shouldRetryUnavailable(deadline) {
				if err := sleepWithContext(ctx, min(retryDelay, time.Until(deadline))); err != nil {
					return nil, interruptedError()
				}
				continue
			}
			c.lazyCleanupIfUnlocked()
			return nil, notRunningError()
		}

		url := "http://" + disc.Addr + controlwire.OpsPrefix + op
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
		if err != nil {
			apiErr, _ := controlwire.ResolveError(controlwire.CodeControlProtocolError, nil, nil, err.Error(), "")
			return nil, &APIError{Payload: apiErr}
		}
		req.Header.Set("Authorization", "Bearer "+disc.Token)
		req.Header.Set("Content-Type", "application/json")

		c.debug("POST %s", url)
		resp, err := httpClient.Do(req)
		if err != nil {
			if errors.Is(ctx.Err(), context.Canceled) {
				return nil, interruptedError()
			}
			if errors.Is(err, context.DeadlineExceeded) || isTimeoutError(err) {
				apiErr, _ := controlwire.ResolveError(controlwire.CodeTimeout, nil, nil, "", "")
				return nil, &APIError{Payload: apiErr}
			}
			if isDialError(err) {
				c.debug("control dial failed: %v", err)
				if c.shouldRetryUnavailable(deadline) {
					if sleepErr := sleepWithContext(ctx, min(retryDelay, time.Until(deadline))); sleepErr != nil {
						return nil, interruptedError()
					}
					continue
				}
				c.lazyCleanupIfUnlocked()
				return nil, notRunningError()
			}
			c.debug("control request interrupted: %v", err)
			apiErr, _ := controlwire.ResolveError(transportDropCode(op), nil, nil, "", "")
			return nil, &APIError{Payload: apiErr}
		}
		warnings, decodeErr := decodeControlResponse(op, resp, respOut)
		if decodeErr != nil && errors.Is(ctx.Err(), context.Canceled) {
			return nil, interruptedError()
		}
		return warnings, decodeErr
	}
}

func (c *Client) shouldRetryUnavailable(deadline time.Time) bool {
	if time.Now().After(deadline) {
		return false
	}
	held, err := controlwire.ProbeLockHeld(c.DataDir)
	if err != nil {
		c.debug("probe lock failed: %v", err)
		return false
	}
	c.debug("probe lock held=%v", held)
	return held
}

// 仅在确认无人持有 kurobako.lock 后懒清理残留的陈旧 control.json，避免误删启动中实例的发现文件
func (c *Client) lazyCleanupIfUnlocked() {
	held, err := controlwire.ProbeLockHeld(c.DataDir)
	if err != nil || held {
		return
	}
	if rmErr := os.Remove(controlwire.DiscoveryPath(c.DataDir)); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
		c.debug("remove stale discovery failed: %v", rmErr)
	}
}

func transportDropCode(op string) string {
	if op == controlwire.OpTaskWait {
		return controlwire.CodeDesktopShuttingDown
	}
	return controlwire.CodeControlConnectionBroken
}

func decodeControlResponse(op string, resp *http.Response, respOut any) ([]string, error) {
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		apiErr, _ := controlwire.ResolveError(transportDropCode(op), nil, nil, "", "")
		return nil, &APIError{Payload: apiErr}
	}
	var env struct {
		Schema   string                `json:"schema"`
		OK       bool                  `json:"ok"`
		Data     json.RawMessage       `json:"data"`
		Warnings []string              `json:"warnings"`
		Error    *controlwire.APIError `json:"error"`
	}
	if err := json.Unmarshal(raw, &env); err != nil || env.Schema != controlwire.EnvelopeSchema {
		code := controlwire.CodeControlProtocolError
		switch resp.StatusCode {
		case http.StatusUnauthorized:
			code = controlwire.CodeControlAuthFailed
		case http.StatusServiceUnavailable:
			code = controlwire.CodeDesktopShuttingDown
		}
		apiErr, _ := controlwire.ResolveError(code, nil, nil, "", "")
		return nil, &APIError{Payload: apiErr}
	}
	if !env.OK {
		var dataCopy json.RawMessage
		if len(bytes.TrimSpace(env.Data)) > 0 && string(bytes.TrimSpace(env.Data)) != "null" {
			dataCopy = bytes.Clone(env.Data)
		}
		if env.Error != nil && env.Error.Code != "" {
			apiErr, _ := controlwire.ResolveError(env.Error.Code, env.Error.Params, env.Error.Issues, env.Error.Message, env.Error.Hint)
			return nil, &APIError{Payload: apiErr, Data: dataCopy}
		}
		code := controlwire.CodeInternalError
		if resp.StatusCode == http.StatusUnauthorized {
			code = controlwire.CodeControlAuthFailed
		} else if resp.StatusCode == http.StatusServiceUnavailable {
			code = controlwire.CodeDesktopShuttingDown
		}
		apiErr, _ := controlwire.ResolveError(code, nil, nil, "", "")
		return nil, &APIError{Payload: apiErr, Data: dataCopy}
	}
	if respOut != nil && len(bytes.TrimSpace(env.Data)) > 0 {
		if err := json.Unmarshal(env.Data, respOut); err != nil {
			apiErr, _ := controlwire.ResolveError(controlwire.CodeControlProtocolError, nil, nil, fmt.Sprintf("Decode response data: %v", err), "")
			return nil, &APIError{Payload: apiErr}
		}
	}
	return env.Warnings, nil
}

func isDialError(err error) bool {
	var opErr *net.OpError
	return errors.As(err, &opErr) && opErr.Op == "dial"
}

func isTimeoutError(err error) bool {
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func notRunningError() *APIError {
	apiErr, _ := controlwire.ResolveError(controlwire.CodeDesktopNotRunning, nil, nil, "", "")
	return &APIError{Payload: apiErr}
}

func interruptedError() *APIError {
	apiErr, _ := controlwire.ResolveError(controlwire.CodeInterrupted, nil, nil, "", "")
	return &APIError{Payload: apiErr}
}
