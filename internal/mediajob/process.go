package mediajob

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

const maxCapturedStderrBytes = 16 << 10

type cappedBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func newCappedBuffer(limit int) *cappedBuffer {
	if limit <= 0 {
		limit = maxCapturedStderrBytes
	}
	return &cappedBuffer{limit: limit}
}

func (buffer *cappedBuffer) Write(p []byte) (int, error) {
	buffer.mu.Lock()
	defer buffer.mu.Unlock()
	total := len(p)
	remaining := buffer.limit - buffer.buf.Len()
	if remaining <= 0 {
		buffer.truncated = true
		return total, nil
	}
	if len(p) > remaining {
		_, _ = buffer.buf.Write(p[:remaining])
		buffer.truncated = true
		return total, nil
	}
	_, _ = buffer.buf.Write(p)
	return total, nil
}

func (buffer *cappedBuffer) String() string {
	buffer.mu.Lock()
	defer buffer.mu.Unlock()
	return strings.TrimSpace(buffer.buf.String())
}

// progressWriter 解析 FFmpeg -progress pipe:1 输出：out_time_us 缺失时回退 out_time_ms
// （FFmpeg 协议中两者单位均为微秒），并按时间阈值或 >=1% 节流，封顶 0.99 直至原子落盘完成；
// 移除回退会导致仅输出 out_time_ms 的构建进度停滞在 0%，移除 0.99 封顶会在写库提交前误报 100%；
// 守卫测试：TestProgressFallbackThrottlingAndCap
type progressWriter struct {
	expectedUS int64
	throttle   time.Duration
	now        func() time.Time
	onProgress func(float64)

	lineBuf []byte
	hasUS   bool
	timeUS  int64
	hasMS   bool
	timeMS  int64

	lastReported float64
	lastEmitAt   time.Time
	emittedOnce  bool
}

func newProgressWriter(expectedUS int64, throttle time.Duration, onProgress func(float64)) *progressWriter {
	if throttle <= 0 {
		throttle = defaultProgressThrottle
	}
	return &progressWriter{
		expectedUS: expectedUS,
		throttle:   throttle,
		now:        time.Now,
		onProgress: onProgress,
	}
}

func (writer *progressWriter) Write(p []byte) (int, error) {
	writer.lineBuf = append(writer.lineBuf, p...)
	for {
		idx := bytes.IndexByte(writer.lineBuf, '\n')
		if idx < 0 {
			break
		}
		line := strings.TrimSpace(string(writer.lineBuf[:idx]))
		writer.lineBuf = writer.lineBuf[idx+1:]
		writer.handleLine(line)
	}
	return len(p), nil
}

func (writer *progressWriter) flush() {
	if len(writer.lineBuf) > 0 {
		line := strings.TrimSpace(string(writer.lineBuf))
		writer.lineBuf = nil
		writer.handleLine(line)
	}
}

func (writer *progressWriter) handleLine(line string) {
	if line == "" {
		return
	}
	key, value, ok := strings.Cut(line, "=")
	if !ok {
		return
	}
	key = strings.TrimSpace(key)
	value = strings.TrimSpace(value)
	switch key {
	case "out_time_us":
		if parsed, ok := parseNonNegativeInt64(value); ok {
			writer.hasUS = true
			writer.timeUS = parsed
		}
	case "out_time_ms":
		if parsed, ok := parseNonNegativeInt64(value); ok {
			writer.hasMS = true
			writer.timeMS = parsed
		}
	case "progress":
		if value == "continue" || value == "end" {
			writer.emitBlock()
			writer.hasUS = false
			writer.timeUS = 0
			writer.hasMS = false
			writer.timeMS = 0
		}
	}
}

func (writer *progressWriter) emitBlock() {
	if writer.onProgress == nil || writer.expectedUS <= 0 {
		return
	}
	var currentUS int64
	switch {
	case writer.hasUS:
		currentUS = writer.timeUS
	case writer.hasMS:
		currentUS = writer.timeMS
	default:
		return
	}
	ratio := float64(currentUS) / float64(writer.expectedUS)
	if ratio < 0 {
		ratio = 0
	}
	if ratio > 0.99 {
		ratio = 0.99
	}
	if ratio <= writer.lastReported {
		return
	}
	now := writer.now()
	if writer.emittedOnce && now.Sub(writer.lastEmitAt) < writer.throttle && ratio-writer.lastReported < 0.01 {
		return
	}
	writer.lastReported = ratio
	writer.lastEmitAt = now
	writer.emittedOnce = true
	writer.onProgress(ratio)
}

func parseNonNegativeInt64(raw string) (int64, bool) {
	if raw == "" || raw == "N/A" {
		return 0, false
	}
	parsed, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || parsed < 0 {
		return 0, false
	}
	return parsed, true
}

func isExecutableMissing(err error) bool {
	if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
		return true
	}
	var execErr *exec.Error
	if errors.As(err, &execErr) && errors.Is(execErr.Err, exec.ErrNotFound) {
		return true
	}
	return false
}

func runFFmpeg(
	ctx context.Context,
	ffmpegPath string,
	args []string,
	expectedDurationUS int64,
	throttle time.Duration,
	grace time.Duration,
	onProgress func(float64),
) (string, error) {
	if strings.TrimSpace(ffmpegPath) == "" {
		ffmpegPath = "ffmpeg"
	}
	fullArgs := make([]string, 0, len(args)+5)
	fullArgs = append(fullArgs, "-y", "-nostdin", "-progress", "pipe:1", "-nostats")
	fullArgs = append(fullArgs, args...)
	cmd := exec.Command(ffmpegPath, fullArgs...)
	progress := newProgressWriter(expectedDurationUS, throttle, onProgress)
	stderr := newCappedBuffer(maxCapturedStderrBytes)
	cmd.Stdout = progress
	cmd.Stderr = stderr
	err := runCommandWithProcessTree(ctx, cmd, grace)
	progress.flush()
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return stderr.String(), ctxErr
		}
		if isExecutableMissing(err) {
			return stderr.String(), platform.WrapAppError(CodeFFmpegNotFound, nil, err)
		}
		return stderr.String(), platform.WrapAppError(CodeLocalTranscodeFailed, nil, fmt.Errorf("mediajob: ffmpeg exited: %w", err))
	}
	return stderr.String(), nil
}
