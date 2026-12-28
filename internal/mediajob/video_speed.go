package mediajob

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	OperationVideoSpeed             = "video_speed"
	VideoSpeedModeNormal            = "normal"
	VideoSpeedModeReverse           = "reverse"
	VideoSpeedModePingPong          = "ping_pong"
	VideoSpeedAudioModeSync         = "sync"
	VideoSpeedAudioModeMute         = "mute"
	VideoSpeedMinPercent            = 25
	VideoSpeedMaxPercent            = 400
	VideoSpeedMaxReverseDurationMS  = 60_000
	VideoSpeedMinOutputDurationMS   = 100
	videoSpeedMaxReverseBufferBytes = int64(2) * 1024 * 1024 * 1024
	videoSpeedDefaultFPS            = 30.0
	videoSpeedMinFPS                = 1.0
	videoSpeedMaxFPS                = 120.0
	videoSpeedMinToleranceMS        = int64(80)
	videoSpeedMaxToleranceMS        = int64(300)
	videoSpeedOutputFile            = "output.mp4"
)

type VideoSpeedParams struct {
	Mode             string `json:"mode"`
	SpeedPercent     int    `json:"speed_percent"`
	AudioMode        string `json:"audio_mode"`
	SourceDurationMS int64  `json:"source_duration_ms"`
}

type VideoSpeedOutputParams struct {
	Mode             string `json:"mode"`
	SpeedPercent     int    `json:"speed_percent"`
	AudioMode        string `json:"audio_mode"`
	HasAudio         bool   `json:"has_audio"`
	SourceDurationMS int64  `json:"source_duration_ms"`
	OutputDurationMS int64  `json:"output_duration_ms"`
	SourceWidth      int    `json:"source_width"`
	SourceHeight     int    `json:"source_height"`
	OutputWidth      int    `json:"output_width"`
	OutputHeight     int    `json:"output_height"`
}

type videoSpeedState struct {
	params                   VideoSpeedParams
	effectiveVideoDurationMS int64
	expectedOutputMS         int64
	targetFPS                float64
	sourceWidth              int
	sourceHeight             int
}

func VideoSpeedExecutor() Executor {
	return Executor{
		ID:         OperationVideoSpeed,
		OutputKind: "video",
		Validate:   validateVideoSpeed,
		BuildPlan:  buildVideoSpeedPlan,
		Finalize:   finalizeVideoSpeed,
	}
}

func (p VideoSpeedParams) usesReverseBuffer() bool {
	return p.Mode == VideoSpeedModeReverse || p.Mode == VideoSpeedModePingPong
}

func isValidVideoSpeedMode(mode string) bool {
	switch mode {
	case VideoSpeedModeNormal, VideoSpeedModeReverse, VideoSpeedModePingPong:
		return true
	default:
		return false
	}
}

func isValidVideoSpeedAudioMode(mode string) bool {
	switch mode {
	case VideoSpeedAudioModeSync, VideoSpeedAudioModeMute:
		return true
	default:
		return false
	}
}

func expectedVideoSpeedOutputMS(mode string, speedPercent int, durationMS int64) int64 {
	multiplier := int64(1)
	if mode == VideoSpeedModePingPong {
		multiplier = 2
	}
	return int64(math.Round((float64(multiplier) * float64(durationMS) * 100.0) / float64(speedPercent)))
}

func validateVideoSpeed(inputs []InputRef, rawParams any) (OperationPlan, error) {
	var params VideoSpeedParams
	switch raw := rawParams.(type) {
	case VideoSpeedParams:
		params = raw
	case *VideoSpeedParams:
		if raw == nil {
			return OperationPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
		}
		params = *raw
	default:
		return OperationPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	plan, canonical, err := validateVideoSpeedParams(inputs, params)
	if err != nil {
		return OperationPlan{}, err
	}
	encoded, err := marshalParamsJSON(OperationVideoSpeed, canonical)
	if err != nil {
		return OperationPlan{}, err
	}
	plan.ParamsJSON = encoded
	return plan, nil
}

func validateVideoSpeedParams(inputs []InputRef, params VideoSpeedParams) (OperationPlan, VideoSpeedParams, error) {
	if len(inputs) != 1 || inputs[0].Kind != "video" || inputs[0].Role != "source" {
		return OperationPlan{}, VideoSpeedParams{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if !isValidVideoSpeedMode(params.Mode) ||
		!isValidVideoSpeedAudioMode(params.AudioMode) ||
		params.SpeedPercent < VideoSpeedMinPercent ||
		params.SpeedPercent > VideoSpeedMaxPercent ||
		params.SourceDurationMS <= 0 {
		return OperationPlan{}, VideoSpeedParams{}, platform.NewAppError(CodeVideoSpeedInvalidParams, nil)
	}
	if params.Mode == VideoSpeedModeNormal && params.SpeedPercent == 100 {
		return OperationPlan{}, VideoSpeedParams{}, platform.NewAppError(CodeVideoSpeedUnchanged, nil)
	}
	if params.usesReverseBuffer() && params.SourceDurationMS > VideoSpeedMaxReverseDurationMS {
		return OperationPlan{}, VideoSpeedParams{}, platform.NewAppError(CodeVideoSpeedReverseTooLong, nil)
	}
	expectedOutputMS := expectedVideoSpeedOutputMS(params.Mode, params.SpeedPercent, params.SourceDurationMS)
	if expectedOutputMS < VideoSpeedMinOutputDurationMS {
		return OperationPlan{}, VideoSpeedParams{}, platform.NewAppError(CodeVideoSpeedOutputTooShort, nil)
	}

	return OperationPlan{
		ExpectedDurationUS: expectedOutputMS * 1000,
		OutputKind:         "video",
		OutputFileName:     videoSpeedOutputFile,
		ArchiveSuffix:      formatVideoSpeedArchiveSuffix(params.Mode, params.SpeedPercent),
	}, params, nil
}

func buildVideoSpeedPlan(ctx context.Context, req PlanRequest) (ExecutionPlan, error) {
	if strings.TrimSpace(req.WorkDir) == "" {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	refs, err := frozenInputRefs(req.Inputs)
	if err != nil {
		return ExecutionPlan{}, err
	}
	params, err := decodeParams[VideoSpeedParams](req.ParamsJSON)
	if err != nil {
		return ExecutionPlan{}, err
	}
	opPlan, canonical, err := validateVideoSpeedParams(refs, params)
	if err != nil {
		return ExecutionPlan{}, err
	}
	sourcePath := req.Inputs[0].Path
	streams, err := probeMediaStreams(ctx, req.FFprobePath, sourcePath)
	if err != nil {
		return ExecutionPlan{}, err
	}
	if streams.videoIndex < 0 {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}

	effectiveVideoDurationMS := streams.videoDurationMS
	if effectiveVideoDurationMS <= 0 {
		effectiveVideoDurationMS = streams.containerDurationMS
	}
	if effectiveVideoDurationMS <= 0 {
		effectiveVideoDurationMS = canonical.SourceDurationMS
	}
	if canonical.usesReverseBuffer() && effectiveVideoDurationMS > VideoSpeedMaxReverseDurationMS {
		return ExecutionPlan{}, platform.NewAppError(CodeVideoSpeedReverseTooLong, nil)
	}
	expectedOutputMS := expectedVideoSpeedOutputMS(canonical.Mode, canonical.SpeedPercent, effectiveVideoDurationMS)
	if expectedOutputMS < VideoSpeedMinOutputDurationMS {
		return ExecutionPlan{}, platform.NewAppError(CodeVideoSpeedOutputTooShort, nil)
	}

	targetFPS := clampVideoSpeedFPS(streams.fps)
	if canonical.usesReverseBuffer() {
		estimatedBytes := float64(streams.displayWidth) * float64(streams.displayHeight) * 1.5 * targetFPS * (float64(effectiveVideoDurationMS) / 1000.0)
		if math.IsNaN(estimatedBytes) || math.IsInf(estimatedBytes, 0) || estimatedBytes > float64(videoSpeedMaxReverseBufferBytes) {
			return ExecutionPlan{}, platform.NewAppError(CodeVideoSpeedReverseMemoryLimit, nil)
		}
	}

	syncAudio := canonical.AudioMode == VideoSpeedAudioModeSync && streams.audioIndex >= 0
	filterGraph := buildVideoSpeedFilterGraph(canonical, streams, effectiveVideoDurationMS, targetFPS, syncAudio)
	outputPath := filepath.Join(req.WorkDir, videoSpeedOutputFile)

	args := []string{
		"-loglevel", "error",
		// -xerror 在解码遇损坏包时立即以非零码退出，避免提前 EOF 的损坏源被静默放行
		"-xerror",
		"-i", sourcePath,
		"-filter_complex", filterGraph,
		"-map", "[vout]",
	}
	if syncAudio {
		args = append(args, "-map", "[aout]", "-c:a", "aac", "-b:a", "128k")
	} else {
		args = append(args, "-an")
	}
	args = append(args,
		"-c:v", "libx264",
		"-pix_fmt", "yuv420p",
		"-movflags", "+faststart",
		"-f", "mp4",
		outputPath,
	)

	state := videoSpeedState{
		params:                   canonical,
		effectiveVideoDurationMS: effectiveVideoDurationMS,
		expectedOutputMS:         expectedOutputMS,
		targetFPS:                targetFPS,
		sourceWidth:              streams.displayWidth,
		sourceHeight:             streams.displayHeight,
	}
	return ExecutionPlan{
		Args:               args,
		OutputPath:         outputPath,
		ExpectedDurationUS: expectedOutputMS * 1000,
		OutputKind:         opPlan.OutputKind,
		ArchiveSuffix:      opPlan.ArchiveSuffix,
		State:              state,
	}, nil
}

func finalizeVideoSpeed(
	ctx context.Context,
	ffprobePath string,
	plan ExecutionPlan,
	prepared *asset.PreparedMedia,
) (OutputSpec, error) {
	if prepared == nil || prepared.Blob.Kind != "video" || prepared.Asset.DurationMS <= 0 {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	state, ok := plan.State.(videoSpeedState)
	if !ok || state.effectiveVideoDurationMS <= 0 || state.expectedOutputMS <= 0 || state.targetFPS <= 0 {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	outStreams, err := probeMediaStreams(ctx, ffprobePath, plan.OutputPath)
	if err != nil {
		return OutputSpec{}, err
	}
	if outStreams.videoIndex < 0 {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if state.params.AudioMode == VideoSpeedAudioModeMute && outStreams.audioIndex >= 0 {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if !videoSpeedDurationWithinTolerance(prepared.Asset.DurationMS, state.expectedOutputMS, state.targetFPS) {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if outStreams.videoDurationMS > 0 &&
		!videoSpeedDurationWithinTolerance(outStreams.videoDurationMS, state.expectedOutputMS, state.targetFPS) {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}

	payload := VideoSpeedOutputParams{
		Mode:             state.params.Mode,
		SpeedPercent:     state.params.SpeedPercent,
		AudioMode:        state.params.AudioMode,
		HasAudio:         outStreams.audioIndex >= 0,
		SourceDurationMS: state.effectiveVideoDurationMS,
		OutputDurationMS: prepared.Asset.DurationMS,
		SourceWidth:      state.sourceWidth,
		SourceHeight:     state.sourceHeight,
		OutputWidth:      prepared.Blob.Width,
		OutputHeight:     prepared.Blob.Height,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return OutputSpec{}, fmt.Errorf("mediajob: marshal video_speed params: %w", err)
	}
	return OutputSpec{
		OutputKind:    "video",
		ArchiveSuffix: plan.ArchiveSuffix,
		ParamsJSON:    string(encoded),
	}, nil
}

func clampVideoSpeedFPS(fps float64) float64 {
	if fps <= 0 || math.IsNaN(fps) || math.IsInf(fps, 0) {
		return videoSpeedDefaultFPS
	}
	if fps < videoSpeedMinFPS {
		return videoSpeedMinFPS
	}
	if fps > videoSpeedMaxFPS {
		return videoSpeedMaxFPS
	}
	return fps
}

func buildVideoSpeedFilterGraph(
	params VideoSpeedParams,
	streams probedStreams,
	effectiveVideoDurationMS int64,
	targetFPS float64,
	syncAudio bool,
) string {
	speedExpr := formatTrimmedFloat(float64(params.SpeedPercent) / 100.0)
	fpsExpr := formatTrimmedFloat(targetFPS)
	videoInput := "[0:" + strconv.Itoa(streams.videoIndex) + "]"

	var parts []string
	switch params.Mode {
	case VideoSpeedModeNormal:
		// FFmpeg 自动旋转先于 -filter_complex 执行；移除 evenDimensionPadFilter 会导致奇数宽高或 90°/270° 旋转奇数源经 libx264 编码失败
		// （守卫：TestVideoSpeedRealFFmpegCases/silent_source_sync_and_odd_webm_and_rotation_and_cover）
		parts = append(parts, fmt.Sprintf("%ssetpts=(PTS-STARTPTS)/%s,fps=%s,%s[vout]",
			videoInput, speedExpr, fpsExpr, evenDimensionPadFilter))
	case VideoSpeedModeReverse:
		pre := reverseBufferPreFilter(fpsExpr)
		parts = append(parts, fmt.Sprintf("%s%s,reverse,setpts=(PTS-STARTPTS)/%s,fps=%s[vout]",
			videoInput, pre, speedExpr, fpsExpr))
	case VideoSpeedModePingPong:
		pre := reverseBufferPreFilter(fpsExpr)
		parts = append(parts,
			fmt.Sprintf("%s%s,split=2[vf0][vr0]", videoInput, pre),
			fmt.Sprintf("[vf0]setpts=PTS/%s,fps=%s[vf]", speedExpr, fpsExpr),
			fmt.Sprintf("[vr0]reverse,setpts=(PTS-STARTPTS)/%s,fps=%s[vr]", speedExpr, fpsExpr),
		)
		if !syncAudio {
			parts = append(parts, "[vf][vr]concat=n=2:v=1:a=0[vout]")
		}
	}

	if syncAudio {
		audioInput := "[0:" + strconv.Itoa(streams.audioIndex) + "]"
		alignChain := buildAudioAlignmentFilter(streams.audioStartMS-streams.videoStartMS, effectiveVideoDurationMS)
		atempoFilters := buildAtempoFilters(params.SpeedPercent)
		switch params.Mode {
		case VideoSpeedModeNormal:
			chain := append(append([]string{alignChain}, atempoFilters...), "asetpts=PTS-STARTPTS")
			parts = append(parts, fmt.Sprintf("%s%s[aout]", audioInput, strings.Join(chain, ",")))
		case VideoSpeedModeReverse:
			chain := append([]string{alignChain, "areverse"}, atempoFilters...)
			chain = append(chain, "asetpts=PTS-STARTPTS")
			parts = append(parts, fmt.Sprintf("%s%s[aout]", audioInput, strings.Join(chain, ",")))
		case VideoSpeedModePingPong:
			fwd := append(slices.Clone(atempoFilters), "asetpts=PTS-STARTPTS")
			rev := append(append([]string{"areverse"}, atempoFilters...), "asetpts=PTS-STARTPTS")
			parts = append(parts,
				fmt.Sprintf("%s%s,asplit=2[af0][ar0]", audioInput, alignChain),
				fmt.Sprintf("[af0]%s[af]", strings.Join(fwd, ",")),
				fmt.Sprintf("[ar0]%s[ar]", strings.Join(rev, ",")),
				"[vf][af][vr][ar]concat=n=2:v=1:a=1[vout][aout]",
			)
		}
	}

	return strings.Join(parts, ";")
}

// 在 reverse（及 ping_pong 的 split）前于 1× 原始时间轴执行归一化，使缓冲内容与 2 GiB 预算公式一致：
//   - fps=<targetFPS>：移除后，<=120fps VFR 源经 reverse 倒序帧内容时会复用正向不均匀 PTS 间隔导致音画错位，
//     且 >120fps 源会突破 2 GiB 帧缓冲预算（守卫：TestVideoSpeedRealFFmpegCases/vfr_reverse_and_ping_pong_keep_av_sync 及 silent_source_sync_and_odd_webm_and_rotation_and_cover 中的 hi-fps 用例）
//   - format=yuv420p：移除后，高色深或非 4:2:0 源（如 yuv422p、yuv444p、10bit）会突破 2 GiB 预算公式的 1.5 B/px 假设（尚无高色深独立守卫测试）
//   - evenDimensionPadFilter：FFmpeg 自动旋转先于 -filter_complex 执行；移除后，奇数宽高或 90°/270° 旋转奇数源会使 libx264 编码失败
//     （守卫：TestVideoSpeedRealFFmpegCases/silent_source_sync_and_odd_webm_and_rotation_and_cover）
func reverseBufferPreFilter(fpsExpr string) string {
	return strings.Join([]string{
		"setpts=PTS-STARTPTS",
		"fps=" + fpsExpr,
		"format=yuv420p",
		evenDimensionPadFilter,
	}, ",")
}

func buildAudioAlignmentFilter(deltaMS, effectiveVideoDurationMS int64) string {
	filters := []string{"asetpts=PTS-STARTPTS"}
	if deltaMS > 0 {
		filters = append(filters, fmt.Sprintf("adelay=%d:all=1", deltaMS))
	} else if deltaMS < 0 {
		filters = append(filters, fmt.Sprintf("atrim=start=%s", formatMillisSeconds(-deltaMS)), "asetpts=PTS-STARTPTS")
	}
	filters = append(filters,
		"apad",
		fmt.Sprintf("atrim=0:%s", formatMillisSeconds(effectiveVideoDurationMS)),
		"asetpts=PTS-STARTPTS",
	)
	return strings.Join(filters, ",")
}

func buildAtempoFilters(speedPercent int) []string {
	if speedPercent == 100 {
		return nil
	}
	remaining := float64(speedPercent) / 100.0
	filters := make([]string, 0, 2)
	for remaining < 0.5-1e-9 {
		filters = append(filters, "atempo=0.5")
		remaining /= 0.5
	}
	for remaining > 2.0+1e-9 {
		filters = append(filters, "atempo=2")
		remaining /= 2.0
	}
	if math.Abs(remaining-1.0) > 1e-6 {
		filters = append(filters, "atempo="+formatTrimmedFloat(remaining))
	}
	return filters
}

func videoSpeedDurationWithinTolerance(actualMS, expectedMS int64, targetFPS float64) bool {
	frameTolMS := int64(math.Ceil(3000.0 / targetFPS))
	if frameTolMS < videoSpeedMinToleranceMS {
		frameTolMS = videoSpeedMinToleranceMS
	}
	if frameTolMS > videoSpeedMaxToleranceMS {
		frameTolMS = videoSpeedMaxToleranceMS
	}
	lowerTol := min(frameTolMS, expectedMS/2)
	upperTol := max(frameTolMS, expectedMS/2)
	if expectedMS-actualMS > lowerTol {
		return false
	}
	if actualMS-expectedMS > upperTol {
		return false
	}
	return true
}

func formatTrimmedFloat(value float64) string {
	formatted := strconv.FormatFloat(value, 'f', 6, 64)
	if strings.ContainsRune(formatted, '.') {
		formatted = strings.TrimRight(formatted, "0")
		formatted = strings.TrimRight(formatted, ".")
	}
	return formatted
}

func formatVideoSpeedArchiveSuffix(mode string, speedPercent int) string {
	switch mode {
	case VideoSpeedModeReverse:
		return fmt.Sprintf("-reverse-%dpct", speedPercent)
	case VideoSpeedModePingPong:
		return fmt.Sprintf("-pingpong-%dpct", speedPercent)
	default:
		return fmt.Sprintf("-speed-%dpct", speedPercent)
	}
}
