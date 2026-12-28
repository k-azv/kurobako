package mediajob

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	OperationVideoMuxAudio   = "video_mux_audio"
	minVideoMuxDurationMS    = 100
	videoMuxOutputFile       = "output.mp4"
	videoMuxArchiveSuffix    = "-mux"
	videoMuxTargetSampleRate = 48000
)

type VideoMuxAudioMode string

const (
	VideoMuxModeReplace VideoMuxAudioMode = "replace"
	VideoMuxModeMix     VideoMuxAudioMode = "mix"
)

type VideoMuxDurationPolicy string

const (
	VideoMuxDurationMatchVideo VideoMuxDurationPolicy = "match_video"
	VideoMuxDurationLoopAudio  VideoMuxDurationPolicy = "loop_audio"
	VideoMuxDurationShortest   VideoMuxDurationPolicy = "shortest"
)

type VideoMuxAudioParams struct {
	Mode              VideoMuxAudioMode      `json:"mode"`
	OriginalVolumePct int                    `json:"original_volume_pct"`
	AudioVolumePct    int                    `json:"audio_volume_pct"`
	AudioOffsetMS     int64                  `json:"audio_offset_ms"`
	DurationPolicy    VideoMuxDurationPolicy `json:"duration_policy"`
	VideoDurationMS   int64                  `json:"video_duration_ms"`
	AudioDurationMS   int64                  `json:"audio_duration_ms"`
	SourceVideoMIME   string                 `json:"source_video_mime"`
}

type VideoMuxAudioOutputParams struct {
	Mode                  VideoMuxAudioMode      `json:"mode"`
	OriginalVolumePct     int                    `json:"original_volume_pct"`
	AudioVolumePct        int                    `json:"audio_volume_pct"`
	AudioOffsetMS         int64                  `json:"audio_offset_ms"`
	DurationPolicy        VideoMuxDurationPolicy `json:"duration_policy"`
	SourceVideoHasAudio   bool                   `json:"source_video_has_audio"`
	SourceVideoDurationMS int64                  `json:"source_video_duration_ms"`
	SourceAudioDurationMS int64                  `json:"source_audio_duration_ms"`
	OutputDurationMS      int64                  `json:"output_duration_ms"`
	SourceWidth           int                    `json:"source_width"`
	SourceHeight          int                    `json:"source_height"`
	OutputWidth           int                    `json:"output_width"`
	OutputHeight          int                    `json:"output_height"`
}

type videoMuxAudioState struct {
	params                      VideoMuxAudioParams
	expectedOutputMS            int64
	copyVideo                   bool
	needsVideoTruncate          bool
	sourceWidth                 int
	sourceHeight                int
	sourceFPS                   float64
	sourceHasAudio              bool
	sourceVideoStreamDurationMS int64
}

func VideoMuxAudioExecutor() Executor {
	return Executor{
		ID:         OperationVideoMuxAudio,
		OutputKind: "video",
		Validate:   validateVideoMuxAudio,
		BuildPlan:  buildVideoMuxAudioPlan,
		Finalize:   finalizeVideoMuxAudio,
	}
}

func validateVideoMuxAudio(inputs []InputRef, rawParams any) (OperationPlan, error) {
	var params VideoMuxAudioParams
	switch raw := rawParams.(type) {
	case VideoMuxAudioParams:
		params = raw
	case *VideoMuxAudioParams:
		if raw == nil {
			return OperationPlan{}, platform.NewAppError(CodeVideoMuxInvalidParams, nil)
		}
		params = *raw
	default:
		return OperationPlan{}, platform.NewAppError(CodeVideoMuxInvalidParams, nil)
	}
	plan, canonical, _, err := validateVideoMuxAudioParams(inputs, params)
	if err != nil {
		return OperationPlan{}, err
	}
	encoded, err := marshalParamsJSON(OperationVideoMuxAudio, canonical)
	if err != nil {
		return OperationPlan{}, err
	}
	plan.ParamsJSON = encoded
	return plan, nil
}

func validateVideoMuxAudioParams(inputs []InputRef, params VideoMuxAudioParams) (OperationPlan, VideoMuxAudioParams, int64, error) {
	if len(inputs) != 2 ||
		inputs[0].SlotIndex != 0 || inputs[0].Role != "source" || inputs[0].Kind != "video" ||
		inputs[1].SlotIndex != 1 || inputs[1].Role != "audio" || inputs[1].Kind != "audio" {
		return OperationPlan{}, VideoMuxAudioParams{}, 0, platform.NewAppError(CodeVideoMuxInvalidParams, nil)
	}
	if params.Mode != VideoMuxModeReplace && params.Mode != VideoMuxModeMix {
		return OperationPlan{}, VideoMuxAudioParams{}, 0, platform.NewAppError(CodeVideoMuxInvalidParams, nil)
	}
	if params.DurationPolicy != VideoMuxDurationMatchVideo &&
		params.DurationPolicy != VideoMuxDurationLoopAudio &&
		params.DurationPolicy != VideoMuxDurationShortest {
		return OperationPlan{}, VideoMuxAudioParams{}, 0, platform.NewAppError(CodeVideoMuxInvalidParams, nil)
	}
	if params.VideoDurationMS < minVideoMuxDurationMS || params.AudioDurationMS <= 0 {
		return OperationPlan{}, VideoMuxAudioParams{}, 0, platform.NewAppError(CodeVideoMuxInvalidParams, nil)
	}
	minRemainingMS := min(int64(minVideoMuxDurationMS), params.AudioDurationMS)
	maxOffsetMS := params.VideoDurationMS - minRemainingMS
	if params.AudioOffsetMS < 0 || params.AudioOffsetMS > maxOffsetMS {
		return OperationPlan{}, VideoMuxAudioParams{}, 0, platform.NewAppError(CodeVideoMuxInvalidOffset, nil)
	}

	expectedOutputMS := params.VideoDurationMS
	if params.DurationPolicy == VideoMuxDurationShortest {
		if params.AudioDurationMS < expectedOutputMS-params.AudioOffsetMS {
			expectedOutputMS = params.AudioOffsetMS + params.AudioDurationMS
		}
		if expectedOutputMS < minVideoMuxDurationMS {
			return OperationPlan{}, VideoMuxAudioParams{}, 0, platform.NewAppError(CodeVideoMuxOutputTooShort, nil)
		}
	}

	if params.OriginalVolumePct < 0 || params.OriginalVolumePct > 100 ||
		params.AudioVolumePct < 0 || params.AudioVolumePct > 100 {
		return OperationPlan{}, VideoMuxAudioParams{}, 0, platform.NewAppError(CodeVideoMuxInvalidParams, nil)
	}
	if params.Mode == VideoMuxModeReplace {
		params.OriginalVolumePct = 0
		if params.AudioVolumePct < 1 {
			return OperationPlan{}, VideoMuxAudioParams{}, 0, platform.NewAppError(CodeVideoMuxSilentOutput, nil)
		}
	} else if params.OriginalVolumePct+params.AudioVolumePct < 1 {
		return OperationPlan{}, VideoMuxAudioParams{}, 0, platform.NewAppError(CodeVideoMuxSilentOutput, nil)
	}

	params.SourceVideoMIME = strings.ToLower(strings.TrimSpace(params.SourceVideoMIME))
	return OperationPlan{
		ExpectedDurationUS: expectedOutputMS * 1000,
		OutputKind:         "video",
		OutputFileName:     videoMuxOutputFile,
		ArchiveSuffix:      videoMuxArchiveSuffix,
	}, params, expectedOutputMS, nil
}

func buildVideoMuxAudioPlan(ctx context.Context, req PlanRequest) (ExecutionPlan, error) {
	if strings.TrimSpace(req.WorkDir) == "" {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	refs, err := frozenInputRefs(req.Inputs)
	if err != nil {
		return ExecutionPlan{}, err
	}
	params, err := decodeParams[VideoMuxAudioParams](req.ParamsJSON)
	if err != nil {
		return ExecutionPlan{}, err
	}
	opPlan, canonical, expectedOutputMS, err := validateVideoMuxAudioParams(refs, params)
	if err != nil {
		return ExecutionPlan{}, err
	}
	sourcePath := req.Inputs[0].Path
	audioPath := req.Inputs[1].Path
	videoStreams, err := probeMediaStreams(ctx, req.FFprobePath, sourcePath)
	if err != nil {
		return ExecutionPlan{}, err
	}
	if videoStreams.videoIndex < 0 {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if canonical.Mode == VideoMuxModeMix && videoStreams.audioIndex < 0 {
		return ExecutionPlan{}, platform.NewAppError(CodeVideoMuxSourceNoAudio, nil)
	}
	audioStreams, err := probeMediaStreams(ctx, req.FFprobePath, audioPath)
	if err != nil {
		return ExecutionPlan{}, err
	}
	if audioStreams.audioIndex < 0 {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}

	needsVideoTruncate := canonical.DurationPolicy == VideoMuxDurationShortest &&
		expectedOutputMS < canonical.VideoDurationMS
	copyVideo := canonical.SourceVideoMIME == "video/mp4" && !needsVideoTruncate
	state := videoMuxAudioState{
		params:                      canonical,
		expectedOutputMS:            expectedOutputMS,
		copyVideo:                   copyVideo,
		needsVideoTruncate:          needsVideoTruncate,
		sourceWidth:                 videoStreams.displayWidth,
		sourceHeight:                videoStreams.displayHeight,
		sourceFPS:                   videoStreams.fps,
		sourceHasAudio:              videoStreams.audioIndex >= 0,
		sourceVideoStreamDurationMS: videoStreams.videoDurationMS,
	}

	loopAudio := canonical.DurationPolicy == VideoMuxDurationLoopAudio &&
		canonical.AudioDurationMS < expectedOutputMS-canonical.AudioOffsetMS
	remainingMS := expectedOutputMS - canonical.AudioOffsetMS
	outSec := formatMillisSeconds(expectedOutputMS)
	remainingSec := formatMillisSeconds(remainingMS)

	newAudioParts := []string{
		"aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo",
		// 按解码样本计数重建连续时间轴，防止 -stream_loop -1 循环压缩音频（MP3/OGG）时包时间戳间隙导致 atrim 提前截断
		"asetpts=N/SR/TB",
		fmt.Sprintf("atrim=0:%s", remainingSec),
		"asetpts=PTS-STARTPTS",
		fmt.Sprintf("volume=%s", formatLinearGain(canonical.AudioVolumePct)),
	}
	if canonical.AudioOffsetMS > 0 {
		newAudioParts = append(newAudioParts, fmt.Sprintf("adelay=%d:all=1", canonical.AudioOffsetMS))
	}
	newAudioParts = append(newAudioParts,
		fmt.Sprintf("apad=whole_dur=%s", outSec),
		fmt.Sprintf("atrim=0:%s", outSec),
		"asetpts=PTS-STARTPTS",
	)
	newAudioChain := fmt.Sprintf("[1:%d]%s[new_a]", audioStreams.audioIndex, strings.Join(newAudioParts, ","))

	filterComplex := newAudioChain
	audioMapLabel := "[new_a]"
	if canonical.Mode == VideoMuxModeMix {
		origAudioChain := fmt.Sprintf(
			// first_pts=0 保留原视频音轨相对 t=0 的既有起始偏移并补齐起始静音，避免 asetpts=PTS-STARTPTS 抹零原声延迟
			"[0:%d]aresample=async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=%s,apad=whole_dur=%s,atrim=0:%s,asetpts=PTS-STARTPTS[orig_a]",
			videoStreams.audioIndex, formatLinearGain(canonical.OriginalVolumePct), outSec, outSec,
		)
		// latency=1 补偿前瞻延迟避免尾部短音效被截断，level=0 关闭自动增益以保持线性音量比例
		mixChain := "[orig_a][new_a]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.98:attack=5:release=50:latency=1:level=0[mix_a]"
		filterComplex = origAudioChain + ";" + newAudioChain + ";" + mixChain
		audioMapLabel = "[mix_a]"
	}

	outputPath := filepath.Join(req.WorkDir, videoMuxOutputFile)
	args := []string{
		"-loglevel", "error",
		"-xerror",
		"-i", sourcePath,
	}
	if loopAudio {
		args = append(args, "-stream_loop", "-1")
	}
	args = append(args,
		"-i", audioPath,
		"-filter_complex", filterComplex,
		"-map", fmt.Sprintf("0:%d", videoStreams.videoIndex),
		"-map", audioMapLabel,
	)
	if copyVideo {
		args = append(args, "-c:v", "copy")
	} else {
		args = append(args,
			"-t", outSec,
			"-vf", evenDimensionPadFilter,
			"-c:v", "libx264",
			"-pix_fmt", "yuv420p",
		)
	}
	args = append(args,
		"-c:a", "aac",
		"-b:a", "192k",
		"-ar", strconv.Itoa(videoMuxTargetSampleRate),
		"-ac", "2",
		"-movflags", "+faststart",
		"-f", "mp4",
		outputPath,
	)

	return ExecutionPlan{
		Args:               args,
		OutputPath:         outputPath,
		ExpectedDurationUS: expectedOutputMS * 1000,
		OutputKind:         opPlan.OutputKind,
		ArchiveSuffix:      opPlan.ArchiveSuffix,
		State:              state,
	}, nil
}

func finalizeVideoMuxAudio(
	ctx context.Context,
	ffprobePath string,
	plan ExecutionPlan,
	prepared *asset.PreparedMedia,
) (OutputSpec, error) {
	if prepared == nil || prepared.Blob.Kind != "video" {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	state, ok := plan.State.(videoMuxAudioState)
	if !ok {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	outStreams, err := probeMediaStreams(ctx, ffprobePath, plan.OutputPath)
	if err != nil {
		return OutputSpec{}, err
	}
	if outStreams.videoIndex < 0 || outStreams.audioIndex < 0 ||
		prepared.Asset.DurationMS <= 0 || outStreams.videoDurationMS <= 0 || outStreams.audioDurationMS <= 0 {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	fps := state.sourceFPS
	if fps <= 0 {
		fps = outStreams.fps
	}
	if fps <= 0 {
		fps = prepared.Asset.FPS
	}
	tolerance := videoTrimDurationToleranceMS(fps, state.expectedOutputMS)
	if absInt64(prepared.Asset.DurationMS-state.expectedOutputMS) > tolerance ||
		absInt64(outStreams.audioDurationMS-state.expectedOutputMS) > tolerance {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	expectedVideoStreamMS := state.expectedOutputMS
	if state.copyVideo && state.sourceVideoStreamDurationMS > 0 {
		expectedVideoStreamMS = state.sourceVideoStreamDurationMS
	}
	videoTolerance := videoTrimDurationToleranceMS(fps, expectedVideoStreamMS)
	if expectedVideoStreamMS-outStreams.videoDurationMS > videoTolerance {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if state.needsVideoTruncate && outStreams.videoDurationMS-expectedVideoStreamMS > videoTolerance {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}

	payload := VideoMuxAudioOutputParams{
		Mode:                  state.params.Mode,
		OriginalVolumePct:     state.params.OriginalVolumePct,
		AudioVolumePct:        state.params.AudioVolumePct,
		AudioOffsetMS:         state.params.AudioOffsetMS,
		DurationPolicy:        state.params.DurationPolicy,
		SourceVideoHasAudio:   state.sourceHasAudio,
		SourceVideoDurationMS: state.params.VideoDurationMS,
		SourceAudioDurationMS: state.params.AudioDurationMS,
		OutputDurationMS:      prepared.Asset.DurationMS,
		SourceWidth:           state.sourceWidth,
		SourceHeight:          state.sourceHeight,
		OutputWidth:           prepared.Blob.Width,
		OutputHeight:          prepared.Blob.Height,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return OutputSpec{}, fmt.Errorf("mediajob: marshal video_mux_audio params: %w", err)
	}
	return OutputSpec{
		OutputKind:    "video",
		ArchiveSuffix: plan.ArchiveSuffix,
		ParamsJSON:    string(encoded),
	}, nil
}

func formatLinearGain(pct int) string {
	return fmt.Sprintf("%.2f", float64(pct)/100.0)
}

func absInt64(value int64) int64 {
	if value < 0 {
		return -value
	}
	return value
}
