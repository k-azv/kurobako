package mediajob

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	OperationVideoTrim            = "video_trim"
	minVideoTrimDurationMS        = 100
	minVideoTrimDurationTolerance = 50
	maxVideoTrimDurationTolerance = 250
	videoTrimOutputFile           = "output.mp4"
	evenDimensionPadFilter        = "pad=ceil(iw/2)*2:ceil(ih/2)*2:0:0:black"
)

type VideoTrimParams struct {
	StartMS          int64 `json:"start_ms"`
	EndMS            int64 `json:"end_ms"`
	SourceDurationMS int64 `json:"source_duration_ms"`
}

type VideoTrimOutputParams struct {
	StartMS          int64 `json:"start_ms"`
	EndMS            int64 `json:"end_ms"`
	ClipDurationMS   int64 `json:"clip_duration_ms"`
	SourceDurationMS int64 `json:"source_duration_ms"`
	SourceWidth      int   `json:"source_width"`
	SourceHeight     int   `json:"source_height"`
	OutputWidth      int   `json:"output_width"`
	OutputHeight     int   `json:"output_height"`
	HasAudio         bool  `json:"has_audio"`
}

type videoTrimState struct {
	params       VideoTrimParams
	sourceWidth  int
	sourceHeight int
	sourceFPS    float64
	hasAudio     bool
}

func VideoTrimExecutor() Executor {
	return Executor{
		ID:         OperationVideoTrim,
		OutputKind: "video",
		Validate:   validateVideoTrim,
		BuildPlan:  buildVideoTrimPlan,
		Finalize:   finalizeVideoTrim,
	}
}

func validateVideoTrim(inputs []InputRef, rawParams any) (OperationPlan, error) {
	var params VideoTrimParams
	switch raw := rawParams.(type) {
	case VideoTrimParams:
		params = raw
	case *VideoTrimParams:
		if raw == nil {
			return OperationPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
		}
		params = *raw
	default:
		return OperationPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	plan, canonical, err := validateVideoTrimParams(inputs, params)
	if err != nil {
		return OperationPlan{}, err
	}
	encoded, err := marshalParamsJSON(OperationVideoTrim, canonical)
	if err != nil {
		return OperationPlan{}, err
	}
	plan.ParamsJSON = encoded
	return plan, nil
}

func validateVideoTrimParams(inputs []InputRef, params VideoTrimParams) (OperationPlan, VideoTrimParams, error) {
	if len(inputs) != 1 || inputs[0].Kind != "video" || inputs[0].Role != "source" {
		return OperationPlan{}, VideoTrimParams{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if params.SourceDurationMS <= 0 {
		return OperationPlan{}, VideoTrimParams{}, platform.NewAppError(CodeVideoTrimInvalidRange, nil)
	}
	if params.SourceDurationMS <= minVideoTrimDurationMS {
		return OperationPlan{}, VideoTrimParams{}, platform.NewAppError(CodeVideoTrimTooShort, nil)
	}
	if params.StartMS < 0 || params.EndMS <= params.StartMS || params.EndMS > params.SourceDurationMS {
		return OperationPlan{}, VideoTrimParams{}, platform.NewAppError(CodeVideoTrimInvalidRange, nil)
	}
	if params.StartMS == 0 && params.EndMS == params.SourceDurationMS {
		return OperationPlan{}, VideoTrimParams{}, platform.NewAppError(CodeVideoTrimFullRangeUnchanged, nil)
	}
	clipDurationMS := params.EndMS - params.StartMS
	if clipDurationMS < minVideoTrimDurationMS {
		return OperationPlan{}, VideoTrimParams{}, platform.NewAppError(CodeVideoTrimTooShort, nil)
	}

	return OperationPlan{
		ExpectedDurationUS: clipDurationMS * 1000,
		OutputKind:         "video",
		OutputFileName:     videoTrimOutputFile,
		ArchiveSuffix:      formatVideoTrimArchiveSuffix(params.StartMS, params.EndMS),
	}, params, nil
}

func buildVideoTrimPlan(ctx context.Context, req PlanRequest) (ExecutionPlan, error) {
	if strings.TrimSpace(req.WorkDir) == "" {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	refs, err := frozenInputRefs(req.Inputs)
	if err != nil {
		return ExecutionPlan{}, err
	}
	params, err := decodeParams[VideoTrimParams](req.ParamsJSON)
	if err != nil {
		return ExecutionPlan{}, err
	}
	opPlan, canonical, err := validateVideoTrimParams(refs, params)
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

	state := videoTrimState{
		params:       canonical,
		sourceWidth:  streams.displayWidth,
		sourceHeight: streams.displayHeight,
		sourceFPS:    streams.fps,
		hasAudio:     streams.audioIndex >= 0,
	}
	outputPath := filepath.Join(req.WorkDir, videoTrimOutputFile)
	clipDurationMS := canonical.EndMS - canonical.StartMS

	args := []string{
		"-loglevel", "error",
		// -xerror 在解码遇损坏包时立即以非零码退出，避免末尾缺帧但未超 duration 容差的损坏源被静默放行
		"-xerror",
		"-ss", formatMillisSeconds(canonical.StartMS),
		"-i", sourcePath,
		"-t", formatMillisSeconds(clipDurationMS),
		"-map", "0:" + strconv.Itoa(streams.videoIndex),
	}
	if streams.audioIndex >= 0 {
		args = append(args, "-map", "0:"+strconv.Itoa(streams.audioIndex), "-c:a", "aac", "-b:a", "128k")
	} else {
		args = append(args, "-an")
	}
	// FFmpeg 自动旋转先于 -vf 执行，因此奇数尺寸补边置于 -vf 可同时覆盖旋转后宽/高为奇数的情形；
	// 移除补边后 libx264 + yuv420p 会对奇数分辨率源（如 321x241）直接编码失败；
	// 守卫测试：TestVideoTrimRealFFmpegCases/webm_odd_dimensions_321x241_padded_to_even、mp4_rotated_90、mp4_rotated_270
	args = append(args,
		"-vf", evenDimensionPadFilter,
		"-c:v", "libx264",
		"-pix_fmt", "yuv420p",
		"-movflags", "+faststart",
		"-f", "mp4",
		outputPath,
	)

	return ExecutionPlan{
		Args:               args,
		OutputPath:         outputPath,
		ExpectedDurationUS: clipDurationMS * 1000,
		OutputKind:         opPlan.OutputKind,
		ArchiveSuffix:      opPlan.ArchiveSuffix,
		State:              state,
	}, nil
}

func finalizeVideoTrim(
	ctx context.Context,
	ffprobePath string,
	plan ExecutionPlan,
	prepared *asset.PreparedMedia,
) (OutputSpec, error) {
	if prepared == nil || prepared.Blob.Kind != "video" {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	state, ok := plan.State.(videoTrimState)
	if !ok {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	outStreams, err := probeMediaStreams(ctx, ffprobePath, plan.OutputPath)
	if err != nil {
		return OutputSpec{}, err
	}
	expectedDurationMS := state.params.EndMS - state.params.StartMS
	fps := state.sourceFPS
	if fps <= 0 {
		fps = outStreams.fps
	}
	if fps <= 0 {
		fps = prepared.Asset.FPS
	}
	if prepared.Asset.DurationMS <= 0 || expectedDurationMS-prepared.Asset.DurationMS > videoTrimDurationToleranceMS(fps, expectedDurationMS) {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	payload := VideoTrimOutputParams{
		StartMS:          state.params.StartMS,
		EndMS:            state.params.EndMS,
		ClipDurationMS:   expectedDurationMS,
		SourceDurationMS: state.params.SourceDurationMS,
		SourceWidth:      state.sourceWidth,
		SourceHeight:     state.sourceHeight,
		OutputWidth:      prepared.Blob.Width,
		OutputHeight:     prepared.Blob.Height,
		HasAudio:         outStreams.audioIndex >= 0,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return OutputSpec{}, fmt.Errorf("mediajob: marshal video_trim params: %w", err)
	}
	return OutputSpec{
		OutputKind:    "video",
		ArchiveSuffix: plan.ArchiveSuffix,
		ParamsJSON:    string(encoded),
	}, nil
}

// ProbeVideoAudio probes stream presence and square-pixel display dimensions
// for a local media file without requiring queue state.
func ProbeVideoAudio(ctx context.Context, ffprobePath, path string) (VideoAudioProbe, error) {
	streams, err := probeMediaStreams(ctx, ffprobePath, path)
	if err != nil {
		return VideoAudioProbe{}, err
	}
	displayW, displayH, _ := squarePixelDimensions(
		streams.displayWidth,
		streams.displayHeight,
		streams.sarNum,
		streams.sarDen,
	)
	return VideoAudioProbe{
		HasVideo:      streams.videoIndex >= 0,
		HasAudio:      streams.audioIndex >= 0,
		DisplayWidth:  displayW,
		DisplayHeight: displayH,
	}, nil
}

type probedStreams struct {
	videoIndex          int
	audioIndex          int
	audioCodec          string
	displayWidth        int
	displayHeight       int
	sarNum              int
	sarDen              int
	fps                 float64
	videoStartMS        int64
	audioStartMS        int64
	videoDurationMS     int64
	audioDurationMS     int64
	containerDurationMS int64
}

func probeMediaStreams(ctx context.Context, ffprobePath, path string) (probedStreams, error) {
	if strings.TrimSpace(ffprobePath) == "" {
		ffprobePath = "ffprobe"
	}
	cmd := exec.CommandContext(ctx, ffprobePath, "-v", "error", "-show_streams", "-show_format", "-of", "json", path)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return probedStreams{}, ctxErr
		}
		if isExecutableMissing(err) {
			return probedStreams{}, platform.WrapAppError(CodeFFmpegNotFound, nil, err)
		}
		return probedStreams{}, platform.WrapAppError(CodeLocalTranscodeFailed, nil, fmt.Errorf("mediajob: ffprobe failed: %w", err))
	}
	var parsed struct {
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
		Streams []struct {
			Index             int    `json:"index"`
			CodecType         string `json:"codec_type"`
			CodecName         string `json:"codec_name"`
			Width             int    `json:"width"`
			Height            int    `json:"height"`
			SampleAspectRatio string `json:"sample_aspect_ratio"`
			StartTime         string `json:"start_time"`
			Duration          string `json:"duration"`
			AvgFrameRate      string `json:"avg_frame_rate"`
			RFrameRate        string `json:"r_frame_rate"`
			Disposition       struct {
				AttachedPic int `json:"attached_pic"`
			} `json:"disposition"`
			SideData []struct {
				Rotation *float64 `json:"rotation"`
			} `json:"side_data_list"`
			Tags map[string]string `json:"tags"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(output, &parsed); err != nil {
		return probedStreams{}, platform.WrapAppError(CodeLocalTranscodeFailed, nil, fmt.Errorf("mediajob: parse ffprobe output: %w", err))
	}
	result := probedStreams{
		videoIndex:          -1,
		audioIndex:          -1,
		sarNum:              1,
		sarDen:              1,
		containerDurationMS: parseProbeDurationMS(parsed.Format.Duration),
	}
	for _, stream := range parsed.Streams {
		if stream.Disposition.AttachedPic == 1 {
			continue
		}
		if stream.CodecType == "video" && stream.Width > 0 && stream.Height > 0 && result.videoIndex < 0 {
			result.videoIndex = stream.Index
			result.displayWidth = stream.Width
			result.displayHeight = stream.Height
			result.sarNum, result.sarDen = parseProbeSAR(stream.SampleAspectRatio)
			result.videoStartMS = asset.ParseProbeSignedTimeMS(stream.StartTime)
			result.videoDurationMS = asset.ParseProbeStreamDurationMS(stream.Duration, stream.StartTime, stream.Tags)
			rotation, _ := strconv.ParseFloat(lookupProbeTag(stream.Tags, "rotate"), 64)
			for _, sideData := range stream.SideData {
				if sideData.Rotation != nil {
					rotation = *sideData.Rotation
				}
			}
			if rotation == 90 || rotation == -90 || rotation == 270 || rotation == -270 {
				result.displayWidth, result.displayHeight = result.displayHeight, result.displayWidth
				result.sarNum, result.sarDen = result.sarDen, result.sarNum
			}
			result.fps = parseProbeFrameRate(stream.AvgFrameRate)
			if result.fps <= 0 {
				result.fps = parseProbeFrameRate(stream.RFrameRate)
			}
		}
		if stream.CodecType == "audio" && result.audioIndex < 0 {
			result.audioIndex = stream.Index
			result.audioCodec = strings.ToLower(strings.TrimSpace(stream.CodecName))
			result.audioStartMS = asset.ParseProbeSignedTimeMS(stream.StartTime)
			result.audioDurationMS = asset.ParseProbeStreamDurationMS(stream.Duration, stream.StartTime, stream.Tags)
		}
	}
	return result, nil
}

func parseProbeSAR(raw string) (int, int) {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "N/A" {
		return 1, 1
	}
	numStr, denStr, ok := strings.Cut(raw, ":")
	if !ok {
		return 1, 1
	}
	num, errNum := strconv.Atoi(strings.TrimSpace(numStr))
	den, errDen := strconv.Atoi(strings.TrimSpace(denStr))
	if errNum != nil || errDen != nil || num <= 0 || den <= 0 {
		return 1, 1
	}
	return num, den
}

func parseProbeDurationMS(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "N/A" {
		return 0
	}
	seconds, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds <= 0 {
		return 0
	}
	return int64(math.Round(seconds * 1000))
}

func lookupProbeTag(tags map[string]string, key string) string {
	for k, v := range tags {
		if strings.EqualFold(k, key) {
			return v
		}
	}
	return ""
}

func parseProbeFrameRate(raw string) float64 {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0
	}
	numStr, denStr, hasSlash := strings.Cut(raw, "/")
	if !hasSlash {
		value, err := strconv.ParseFloat(raw, 64)
		if err != nil || math.IsNaN(value) || math.IsInf(value, 0) || value <= 0 {
			return 0
		}
		return value
	}
	num, errNum := strconv.ParseFloat(numStr, 64)
	den, errDen := strconv.ParseFloat(denStr, 64)
	if errNum != nil || errDen != nil || den <= 0 || num <= 0 {
		return 0
	}
	value := num / den
	if math.IsNaN(value) || math.IsInf(value, 0) || value <= 0 {
		return 0
	}
	return value
}

func videoTrimDurationToleranceMS(fps float64, expectedDurationMS int64) int64 {
	tolerance := int64(maxVideoTrimDurationTolerance)
	if fps > 0 && !math.IsNaN(fps) && !math.IsInf(fps, 0) {
		tolerance = int64(math.Ceil(2000.0 / fps))
		if tolerance < minVideoTrimDurationTolerance {
			tolerance = minVideoTrimDurationTolerance
		}
		if tolerance > maxVideoTrimDurationTolerance {
			tolerance = maxVideoTrimDurationTolerance
		}
	}
	if maxByDuration := expectedDurationMS / 2; tolerance > maxByDuration {
		tolerance = maxByDuration
	}
	return tolerance
}

func formatMillisSeconds(ms int64) string {
	return fmt.Sprintf("%.3f", float64(ms)/1000.0)
}

func formatVideoTrimArchiveSuffix(startMS, endMS int64) string {
	return fmt.Sprintf("-trim-%s-%s", formatDurationToken(startMS), formatDurationToken(endMS))
}

func formatDurationToken(ms int64) string {
	minutes := ms / 60000
	seconds := (ms % 60000) / 1000
	millis := ms % 1000
	return fmt.Sprintf("%02dm%02ds%03dms", minutes, seconds, millis)
}
