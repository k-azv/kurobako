package llm

import (
	"bufio"
	"context"
	"errors"
	"io"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

var errConsumerStopped = errors.New("llm: consumer stopped")

type sseFrame struct {
	Event     string
	Data      string
	Keepalive bool
}

func yieldStreamEvent(yield func(generation.StreamEvent, error) bool, event generation.StreamEvent) error {
	if !yield(event, nil) {
		return errConsumerStopped
	}
	return nil
}

// readSSE 解析标准 SSE 帧；注释行、空心跳帧与 event: ping 产出 Keepalive 帧
// emit 返回 false 表示消费方提前停止读取，返回 nil 不视为错误
func readSSE(ctx context.Context, body io.Reader, emit func(sseFrame) (bool, error)) error {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64*1024), maxResponseBytes)
	event := ""
	dataLines := []string{}
	frameBytes := 0
	suppressBlankKeepalive := false
	clear := func() {
		event = ""
		dataLines = dataLines[:0]
	}
	dispatch := func() (bool, error) {
		if event == "" && len(dataLines) == 0 {
			return emit(sseFrame{Keepalive: true})
		}
		if event == "ping" {
			clear()
			return emit(sseFrame{Keepalive: true})
		}
		data := strings.Join(dataLines, "\n")
		eventName := event
		clear()
		return emit(sseFrame{Event: eventName, Data: data})
	}
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		line := strings.TrimSuffix(scanner.Text(), "\r")
		if line == "" {
			frameBytes = 0
			if event == "" && len(dataLines) == 0 && suppressBlankKeepalive {
				suppressBlankKeepalive = false
				continue
			}
			suppressBlankKeepalive = false
			keepGoing, err := dispatch()
			if err != nil || !keepGoing {
				return err
			}
			continue
		}
		frameBytes += len(line)
		if frameBytes > maxResponseBytes {
			return newRejectedTaskError("stream_protocol")
		}
		if strings.HasPrefix(line, ":") {
			suppressBlankKeepalive = true
			keepGoing, err := emit(sseFrame{Keepalive: true})
			if err != nil || !keepGoing {
				return err
			}
			continue
		}
		suppressBlankKeepalive = false
		field, value, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		if strings.HasPrefix(value, " ") {
			value = value[1:]
		}
		switch field {
		case "event":
			event = value
		case "data":
			dataLines = append(dataLines, value)
		}
	}
	if err := scanner.Err(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, bufio.ErrTooLong) {
			return newRejectedTaskError("stream_protocol")
		}
		return err
	}
	return ctx.Err()
}
