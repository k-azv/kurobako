package asset

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

const (
	videoFrameExtractTimeout = 15 * time.Second
	videoFrameLastWindow     = 1.0
	videoFrameMaxOutputBytes = 64 << 20
)

type VideoFrameMode string

const (
	VideoFrameModeFirst   VideoFrameMode = "first"
	VideoFrameModeCurrent VideoFrameMode = "current"
	VideoFrameModeLast    VideoFrameMode = "last"
)

type VideoFrameExtractResult struct {
	TimestampMS int64
}

func (mode VideoFrameMode) valid() bool {
	switch mode {
	case VideoFrameModeFirst, VideoFrameModeCurrent, VideoFrameModeLast:
		return true
	default:
		return false
	}
}

var errFrameNotSelected = errors.New("asset: no matching video frame")

// 尽力从容器帧/包时间戳推导目标帧；所用 FFmpeg 命令统一带 -copyts，随后扣除流或容器起始偏移得到相对播放起点时间
func (service *Service) PrepareVideoFrameMedia(
	ctx context.Context,
	projectID, sourceBlobID string,
	mode VideoFrameMode,
	timestampMS, sourceDurationMS int64,
) (*PreparedMedia, VideoFrameExtractResult, error) {
	if !mode.valid() {
		return nil, VideoFrameExtractResult{}, platform.NewAppError("invalid_video_frame_mode", nil)
	}
	if timestampMS < 0 {
		return nil, VideoFrameExtractResult{}, platform.NewAppError("invalid_video_frame_timestamp", nil)
	}
	if sourceDurationMS < 1 {
		return nil, VideoFrameExtractResult{}, invalidMediaError("invalid_media_duration", nil, nil)
	}
	if err := ctx.Err(); err != nil {
		return nil, VideoFrameExtractResult{}, frameContextError(err)
	}
	if err := service.ensureProjectExists(ctx, projectID); err != nil {
		return nil, VideoFrameExtractResult{}, frameContextError(err)
	}
	blob, err := service.GetBlob(ctx, sourceBlobID)
	if err != nil {
		return nil, VideoFrameExtractResult{}, err
	}
	if blob.Kind != "video" {
		return nil, VideoFrameExtractResult{}, invalidMediaError("invalid_media_kind", nil, nil)
	}
	sourcePath, err := service.managedBlobPath(blob.RelativePath)
	if err != nil {
		return nil, VideoFrameExtractResult{}, err
	}

	extractCtx, cancel := context.WithTimeout(ctx, videoFrameExtractTimeout)
	defer cancel()
	workDir, err := os.MkdirTemp("", "kurobako-frame-")
	if err != nil {
		return nil, VideoFrameExtractResult{}, fmt.Errorf("asset: create frame workdir: %w", err)
	}
	defer func() { _ = os.RemoveAll(workDir) }()

	track, err := probeVideoTrack(extractCtx, sourcePath)
	if err != nil {
		return nil, VideoFrameExtractResult{}, frameContextError(err)
	}
	var (
		frameBytes []byte
		resultMS   int64
	)
	switch mode {
	case VideoFrameModeFirst:
		frameBytes, err = extractFirstFrame(extractCtx, sourcePath)
		resultMS = 0
	case VideoFrameModeCurrent:
		frameBytes, resultMS, err = extractCurrentFrame(
			extractCtx, sourcePath, track, timestampMS, sourceDurationMS, workDir,
		)
	case VideoFrameModeLast:
		frameBytes, resultMS, err = extractLastFrame(
			extractCtx, sourcePath, track, sourceDurationMS, workDir,
		)
	}
	if err != nil {
		if extractCtx.Err() != nil {
			return nil, VideoFrameExtractResult{}, frameContextError(extractCtx.Err())
		}
		return nil, VideoFrameExtractResult{}, frameContextError(err)
	}
	prepared, err := service.PrepareMedia(
		extractCtx, projectID, "frame.png", "image/png", bytes.NewReader(frameBytes), "image",
	)
	if err != nil {
		if extractCtx.Err() != nil {
			return nil, VideoFrameExtractResult{}, frameContextError(extractCtx.Err())
		}
		return nil, VideoFrameExtractResult{}, err
	}
	return prepared, VideoFrameExtractResult{TimestampMS: resultMS}, nil
}

func frameContextError(err error) error {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return platform.WrapAppError("video_frame_extract_timeout", nil, context.DeadlineExceeded)
	case errors.Is(err, context.Canceled):
		return platform.WrapAppError("video_frame_extract_canceled", nil, context.Canceled)
	default:
		return err
	}
}

type videoTrack struct {
	streamIndex int
	timeBaseNum int64
	timeBaseDen int64
	// 始终非空：优先由整数 start_pts * time_base 精确构造，仅缺失时解析十进制 start_time
	startSec *big.Rat
}

type videoPacket struct {
	pts int64
	key bool
}

type probeStream struct {
	Index       int             `json:"index"`
	CodecType   string          `json:"codec_type"`
	Width       int             `json:"width"`
	Height      int             `json:"height"`
	TimeBase    string          `json:"time_base"`
	StartPTS    json.RawMessage `json:"start_pts"`
	StartTime   string          `json:"start_time"`
	Disposition struct {
		AttachedPic int `json:"attached_pic"`
	} `json:"disposition"`
}

func newBigRatFromScaledInt(value, num, den int64) *big.Rat {
	product := new(big.Int).Mul(big.NewInt(value), big.NewInt(num))
	return new(big.Rat).SetFrac(product, big.NewInt(den))
}

func (track videoTrack) ptsSecRat(pts int64) *big.Rat {
	return newBigRatFromScaledInt(pts, track.timeBaseNum, track.timeBaseDen)
}

func (track videoTrack) relativeSecRat(pts int64) *big.Rat {
	return new(big.Rat).Sub(track.ptsSecRat(pts), track.startSec)
}

func (track videoTrack) relativeMSRat(pts int64) *big.Rat {
	ms := track.relativeSecRat(pts)
	return ms.Mul(ms, big.NewRat(1000, 1))
}

func (track videoTrack) relativeSeconds(pts int64) float64 {
	seconds, _ := track.relativeSecRat(pts).Float64()
	return seconds
}

func roundRatToInt64(value *big.Rat) int64 {
	num := new(big.Int).Set(value.Num())
	den := value.Denom()
	quot, rem := new(big.Int).QuoRem(num, den, new(big.Int))
	absRem := new(big.Int).Abs(rem)
	absRem.Lsh(absRem, 1)
	if absRem.Cmp(den) >= 0 {
		if num.Sign() < 0 {
			quot.Sub(quot, big.NewInt(1))
		} else {
			quot.Add(quot, big.NewInt(1))
		}
	}
	if !quot.IsInt64() {
		if quot.Sign() < 0 {
			return math.MinInt64
		}
		return math.MaxInt64
	}
	return quot.Int64()
}

func frameTimestampMS(seconds, startSeconds *big.Rat, durationMS int64) int64 {
	ms := new(big.Rat).Sub(seconds, startSeconds)
	ms.Mul(ms, big.NewRat(1000, 1))
	return clampFrameTimestampMS(roundRatToInt64(ms), durationMS)
}

func clampFrameTimestampMS(ms, durationMS int64) int64 {
	if ms < 0 {
		return 0
	}
	if ms > durationMS {
		return durationMS
	}
	return ms
}

func probeVideoTrack(ctx context.Context, path string) (videoTrack, error) {
	command := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path)
	var diagnostics bytes.Buffer
	command.Stderr = &diagnostics
	output, err := command.Output()
	if ctxErr := ctx.Err(); ctxErr != nil {
		return videoTrack{}, ctxErr
	}
	if err != nil {
		return videoTrack{}, classifyMediaToolFailure(ctx, "probe video frame", err, diagnostics.String())
	}
	var result struct {
		Streams []probeStream `json:"streams"`
		Format  struct {
			StartTime string `json:"start_time"`
		} `json:"format"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		return videoTrack{}, fmt.Errorf("asset: parse video probe output: %w", err)
	}
	found := false
	var stream probeStream
	for _, candidate := range result.Streams {
		if candidate.Disposition.AttachedPic == 1 {
			continue
		}
		if candidate.CodecType == "video" && candidate.Width > 0 && candidate.Height > 0 {
			stream, found = candidate, true
			break
		}
	}
	if !found {
		return videoTrack{}, invalidMediaError("media_no_playable_stream", nil, nil)
	}
	num, den, err := parseProbeRational(stream.TimeBase)
	if err != nil {
		return videoTrack{}, fmt.Errorf("asset: invalid video time base %q: %w", stream.TimeBase, err)
	}
	var startSec *big.Rat
	if startPTS, ok := parseProbeInt64(stream.StartPTS); ok {
		startSec = newBigRatFromScaledInt(startPTS, num, den)
	} else if parsed, ok := parseProbeRat(stream.StartTime); ok {
		startSec = parsed
	} else if parsed, ok := parseProbeRat(result.Format.StartTime); ok {
		startSec = parsed
	} else {
		startSec = new(big.Rat)
	}
	return videoTrack{
		streamIndex: stream.Index,
		timeBaseNum: num,
		timeBaseDen: den,
		startSec:    startSec,
	}, nil
}

func parseProbeRational(value string) (int64, int64, error) {
	numerator, denominator, isFraction := strings.Cut(strings.TrimSpace(value), "/")
	if !isFraction {
		return 0, 0, fmt.Errorf("missing fraction")
	}
	top, topErr := strconv.ParseInt(strings.TrimSpace(numerator), 10, 64)
	bottom, bottomErr := strconv.ParseInt(strings.TrimSpace(denominator), 10, 64)
	if topErr != nil || bottomErr != nil || top <= 0 || bottom <= 0 {
		return 0, 0, fmt.Errorf("invalid rational")
	}
	return top, bottom, nil
}

func parseProbeRat(value string) (*big.Rat, bool) {
	value = strings.TrimSpace(value)
	if value == "" || value == "N/A" {
		return nil, false
	}
	rat, ok := new(big.Rat).SetString(value)
	if !ok {
		return nil, false
	}
	return rat, true
}

func probeVideoPackets(ctx context.Context, path string, track videoTrack) ([]videoPacket, error) {
	command := exec.CommandContext(ctx, "ffprobe",
		"-v", "error", "-select_streams", strconv.Itoa(track.streamIndex),
		"-show_packets", "-show_entries", "packet=pts,flags", "-of", "json", path)
	var diagnostics bytes.Buffer
	command.Stderr = &diagnostics
	output, err := command.Output()
	if ctxErr := ctx.Err(); ctxErr != nil {
		return nil, ctxErr
	}
	if err != nil {
		return nil, classifyMediaToolFailure(ctx, "probe video frame timeline", err, diagnostics.String())
	}
	var result struct {
		Packets []struct {
			PTS   json.RawMessage `json:"pts"`
			Flags string          `json:"flags"`
		} `json:"packets"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		return nil, fmt.Errorf("asset: parse video packet timeline: %w", err)
	}
	packets := make([]videoPacket, 0, len(result.Packets))
	for _, packet := range result.Packets {
		pts, ok := parseProbeInt64(packet.PTS)
		if !ok {
			continue
		}
		packets = append(packets, videoPacket{pts: pts, key: strings.Contains(packet.Flags, "K")})
	}
	sort.SliceStable(packets, func(left, right int) bool {
		return packets[left].pts < packets[right].pts
	})
	return packets, nil
}

func parseProbeInt64(raw json.RawMessage) (int64, bool) {
	if len(raw) == 0 {
		return 0, false
	}
	var number int64
	if err := json.Unmarshal(raw, &number); err == nil {
		return number, true
	}
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		if value, parseErr := strconv.ParseInt(strings.TrimSpace(text), 10, 64); parseErr == nil {
			return value, true
		}
	}
	return 0, false
}

func extractFirstFrame(ctx context.Context, path string) ([]byte, error) {
	args := []string{
		"-v", "error", "-nostdin", "-copyts", "-i", path,
		"-map", "0:V:0", "-frames:v", "1", "-fps_mode", "passthrough",
		"-f", "image2pipe", "-vcodec", "png", "pipe:1",
	}
	data, _, err := runFFmpegFramePipe(ctx, args)
	return data, err
}

func extractCurrentFrame(
	ctx context.Context,
	path string,
	track videoTrack,
	timestampMS, durationMS int64,
	workDir string,
) ([]byte, int64, error) {
	clampedMS := clampFrameTimestampMS(timestampMS, durationMS)
	packets, err := probeVideoPackets(ctx, path, track)
	if err != nil {
		return nil, 0, err
	}
	if len(packets) == 0 {
		// 触发条件：ffprobe 未返回任何带整数 pts 的包；移除后此类容器抽取 current 会直接失败或无输出
		// 当前测试套件未单独构造无 PTS 合成容器，待支持或捕获此类样本时补守卫测试
		data, _, _, err := extractCurrentByTime(ctx, path, track, clampedMS, durationMS, workDir)
		if err != nil {
			return nil, 0, err
		}
		return data, clampedMS, nil
	}

	clampedRat := big.NewRat(clampedMS, 1)
	chosen := packets[0]
	for _, packet := range packets {
		if track.relativeMSRat(packet.pts).Cmp(clampedRat) <= 0 {
			chosen = packet
		} else {
			break
		}
	}
	fallbackMS := clampFrameTimestampMS(roundRatToInt64(track.relativeMSRat(chosen.pts)), durationMS)
	data, stderr, err := extractFrameByPTS(ctx, path, track, chosen.pts, packets)
	if errors.Is(err, errFrameNotSelected) {
		data, observedMS, hasObserved, timeErr := extractCurrentByTime(
			ctx, path, track, clampedMS, durationMS, workDir,
		)
		if timeErr != nil {
			return nil, 0, timeErr
		}
		if hasObserved {
			return data, observedMS, nil
		}
		return data, fallbackMS, nil
	}
	if err != nil {
		return nil, 0, err
	}
	timestampMSResult := fallbackMS
	if frames := parseShowInfoFrames(stderr); len(frames) > 0 {
		if observed, ok := timestampFromShowInfo(frames[len(frames)-1], track, durationMS); ok {
			timestampMSResult = observed
		}
	}
	return data, timestampMSResult, nil
}

func extractFrameByPTS(
	ctx context.Context,
	path string,
	track videoTrack,
	targetPTS int64,
	packets []videoPacket,
) ([]byte, string, error) {
	seekSeconds, useSeek := track.seekSecondsTo(targetPTS, packets)
	data, stderr, err := runFFmpegFramePipe(ctx, extractByPTSArgs(path, targetPTS, seekSeconds, useSeek))
	if errors.Is(err, errFrameNotSelected) && useSeek {
		// 触发条件：关键帧前置 -ss 快进后因异常时间轴/B 帧重排导致 eq(pts) 漏选目标帧；移除后抽取会误报无匹配帧
		// 常规关键帧偏移由 TestExtractVideoFrameModesAcrossContainers/long_offset_mp4_sseof_window_and_start_time 覆盖，异常时间轴退回路径暂无独立失败 seek 样本
		data, stderr, err = runFFmpegFramePipe(ctx, extractByPTSArgs(path, targetPTS, 0, false))
	}
	return data, stderr, err
}

func extractByPTSArgs(path string, targetPTS int64, seekSeconds float64, useSeek bool) []string {
	args := []string{"-v", "info", "-nostdin"}
	if useSeek {
		args = append(args, "-ss", strconv.FormatFloat(seekSeconds, 'f', 6, 64))
	}
	args = append(args,
		"-copyts", "-i", path,
		"-map", "0:V:0",
		"-vf", fmt.Sprintf("select='eq(pts,%d)',showinfo", targetPTS),
		"-fps_mode", "passthrough", "-frames:v", "1",
		"-f", "image2pipe", "-vcodec", "png", "pipe:1",
	)
	return args
}

func (track videoTrack) seekSecondsTo(targetPTS int64, packets []videoPacket) (float64, bool) {
	keyPTS := int64(0)
	found := false
	for _, packet := range packets {
		if packet.pts > targetPTS {
			break
		}
		if packet.key {
			keyPTS, found = packet.pts, true
		}
	}
	if !found {
		return 0, false
	}
	relative := track.relativeSeconds(keyPTS) - 0.002
	if relative <= 0 {
		return 0, false
	}
	return relative, true
}

func extractCurrentByTime(
	ctx context.Context,
	path string,
	track videoTrack,
	clampedMS, durationMS int64,
	workDir string,
) ([]byte, int64, bool, error) {
	targetSeconds, _ := new(big.Rat).Add(track.startSec, big.NewRat(clampedMS, 1000)).Float64()
	outputPath := filepath.Join(workDir, "current.png")
	filter := fmt.Sprintf("select='lte(t,%.6f)',showinfo", targetSeconds)
	args := []string{
		"-v", "info", "-nostdin", "-copyts", "-i", path,
		"-map", "0:V:0", "-vf", filter,
		"-fps_mode", "passthrough", "-update", "1", "-f", "image2", outputPath, "-y",
	}
	stderr, err := runFFmpegFileCommand(ctx, args)
	if err != nil {
		return nil, 0, false, err
	}
	data, readErr := readFrameFile(outputPath)
	if errors.Is(readErr, errFrameNotSelected) {
		// 触发条件：无 PTS 回退分支中首帧时间戳晚于请求时刻导致 lte(t,target) 零输出；移除后请求 0ms 或片头会失败而非返回首帧
		// 当前测试套件未单独构造无 PTS 且首帧晚于请求时刻的样本
		first, firstErr := extractFirstFrame(ctx, path)
		if firstErr != nil {
			return nil, 0, false, firstErr
		}
		return first, 0, false, nil
	}
	if readErr != nil {
		return nil, 0, false, readErr
	}
	frames := parseShowInfoFrames(stderr)
	if len(frames) > 0 {
		if observed, ok := timestampFromShowInfo(frames[len(frames)-1], track, durationMS); ok {
			return data, observed, true, nil
		}
	}
	return data, 0, false, nil
}

func extractLastFrame(
	ctx context.Context,
	path string,
	track videoTrack,
	durationMS int64,
	workDir string,
) ([]byte, int64, error) {
	windowPath := filepath.Join(workDir, "last-window.png")
	windowArgs := []string{
		"-v", "info", "-nostdin", "-sseof", strconv.FormatFloat(-videoFrameLastWindow, 'f', 1, 64),
		"-copyts", "-i", path,
		"-map", "0:V:0", "-vf", "showinfo",
		"-fps_mode", "passthrough", "-update", "1", "-f", "image2", windowPath, "-y",
	}
	stderr, err := runFFmpegFileCommand(ctx, windowArgs)
	if err == nil {
		data, readErr := readFrameFile(windowPath)
		if readErr == nil {
			return data, lastFrameTimestamp(stderr, track, durationMS), nil
		}
		err = readErr
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, 0, ctx.Err()
		}
		if appErr, ok := platform.AsAppError(err); ok && appErr.Code == "video_frame_output_too_large" {
			return nil, 0, err
		}
	}

	// 触发条件：-sseof -1.0 窗口在短视频、异常尾部索引或末段无关键帧时报错或零输出；移除后此类视频抽尾帧会失败
	// 短视频与长偏移尾部窗口由 TestExtractVideoFrameModesAcrossContainers/{short_single_frame_mp4,long_offset_mp4_sseof_window_and_start_time} 守卫
	fullPath := filepath.Join(workDir, "last-full.png")
	fullArgs := []string{
		"-v", "info", "-nostdin", "-copyts", "-i", path,
		"-map", "0:V:0", "-vf", "showinfo",
		"-fps_mode", "passthrough", "-update", "1", "-f", "image2", fullPath, "-y",
	}
	fullStderr, fullErr := runFFmpegFileCommand(ctx, fullArgs)
	if fullErr != nil {
		return nil, 0, fullErr
	}
	data, readErr := readFrameFile(fullPath)
	if readErr != nil {
		return nil, 0, readErr
	}
	return data, lastFrameTimestamp(fullStderr, track, durationMS), nil
}

func lastFrameTimestamp(stderr string, track videoTrack, durationMS int64) int64 {
	frames := parseShowInfoFrames(stderr)
	if len(frames) == 0 {
		return durationMS
	}
	if observed, ok := timestampFromShowInfo(frames[len(frames)-1], track, durationMS); ok {
		return observed
	}
	return durationMS
}

func runFFmpegFileCommand(ctx context.Context, args []string) (string, error) {
	command := exec.CommandContext(ctx, "ffmpeg", args...)
	var diagnostics bytes.Buffer
	command.Stderr = &diagnostics
	err := command.Run()
	if ctxErr := ctx.Err(); ctxErr != nil {
		return diagnostics.String(), ctxErr
	}
	if err != nil {
		return diagnostics.String(), classifyMediaToolFailure(ctx, "extract video frame", err, diagnostics.String())
	}
	return diagnostics.String(), nil
}

func runFFmpegFramePipe(ctx context.Context, args []string) ([]byte, string, error) {
	command := exec.CommandContext(ctx, "ffmpeg", args...)
	stdout, err := command.StdoutPipe()
	if err != nil {
		return nil, "", fmt.Errorf("asset: open ffmpeg frame pipe: %w", err)
	}
	var diagnostics bytes.Buffer
	command.Stderr = &diagnostics
	if err := command.Start(); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, "", ctxErr
		}
		return nil, "", fmt.Errorf("asset: start ffmpeg frame extraction: %w", err)
	}
	data, readErr := io.ReadAll(io.LimitReader(stdout, videoFrameMaxOutputBytes+1))
	if len(data) > videoFrameMaxOutputBytes {
		_ = command.Process.Kill()
		_ = command.Wait()
		return nil, diagnostics.String(), invalidMediaError("video_frame_output_too_large", nil, nil)
	}
	if readErr != nil {
		_ = command.Process.Kill()
		_ = command.Wait()
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, diagnostics.String(), ctxErr
		}
		return nil, diagnostics.String(), fmt.Errorf("asset: read extracted video frame: %w", readErr)
	}
	if err := command.Wait(); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, diagnostics.String(), ctxErr
		}
		return nil, diagnostics.String(), classifyMediaToolFailure(ctx, "extract video frame", err, diagnostics.String())
	}
	if len(data) == 0 {
		return nil, diagnostics.String(), errFrameNotSelected
	}
	return data, diagnostics.String(), nil
}

func readFrameFile(path string) ([]byte, error) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, errFrameNotSelected
		}
		return nil, fmt.Errorf("asset: inspect extracted frame: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("asset: extracted frame is not a regular file")
	}
	if info.Size() == 0 {
		return nil, errFrameNotSelected
	}
	if info.Size() > videoFrameMaxOutputBytes {
		return nil, invalidMediaError("video_frame_output_too_large", nil, nil)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("asset: read extracted frame: %w", err)
	}
	if len(data) == 0 {
		return nil, errFrameNotSelected
	}
	return data, nil
}

type showInfoFrame struct {
	pts        int64
	hasPTS     bool
	seconds    *big.Rat
	hasSeconds bool
}

func parseShowInfoFrames(stderr string) []showInfoFrame {
	frames := []showInfoFrame{}
	for _, line := range strings.Split(stderr, "\n") {
		if !strings.Contains(line, "Parsed_showinfo") {
			continue
		}
		bracket := strings.Index(line, "] ")
		if bracket < 0 {
			continue
		}
		fields := strings.Fields(line[bracket+2:])
		if len(fields) == 0 {
			continue
		}
		hasFrame := false
		frame := showInfoFrame{}
		for index, field := range fields {
			switch {
			case field == "n:":
				hasFrame = true
			case field == "pts:" && index+1 < len(fields):
				if value, err := strconv.ParseInt(fields[index+1], 10, 64); err == nil {
					frame.pts, frame.hasPTS = value, true
				}
			case strings.HasPrefix(field, "pts_time:"):
				if value, ok := parseProbeRat(strings.TrimPrefix(field, "pts_time:")); ok {
					frame.seconds, frame.hasSeconds = value, true
				}
			}
		}
		if hasFrame {
			frames = append(frames, frame)
		}
	}
	return frames
}

func timestampFromShowInfo(frame showInfoFrame, track videoTrack, durationMS int64) (int64, bool) {
	if frame.hasPTS {
		return frameTimestampMS(track.ptsSecRat(frame.pts), track.startSec, durationMS), true
	}
	if frame.hasSeconds {
		return frameTimestampMS(frame.seconds, track.startSec, durationMS), true
	}
	return 0, false
}
