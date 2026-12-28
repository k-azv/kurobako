package mediajob

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	OperationVideoOverlayWatermark = "video_overlay_watermark"
	minVideoWatermarkDurationMS    = 100
	minVideoWatermarkScalePct      = 5
	maxVideoWatermarkScalePct      = 100
	minVideoWatermarkOpacityPct    = 10
	maxVideoWatermarkOpacityPct    = 100
	maxVideoWatermarkPermille      = 1000
	videoWatermarkOutputFile       = "output.mp4"
	videoWatermarkArchiveSuffix    = "-watermark"
)

type VideoWatermarkParams struct {
	ScalePct          int    `json:"scale_pct"`
	OpacityPct        int    `json:"opacity_pct"`
	PositionXPermille int    `json:"position_x_permille"`
	PositionYPermille int    `json:"position_y_permille"`
	SourceDurationMS  int64  `json:"source_duration_ms"`
	SourceVideoMIME   string `json:"source_video_mime"`
	WatermarkWidth    int    `json:"watermark_width"`
	WatermarkHeight   int    `json:"watermark_height"`
	WatermarkMIME     string `json:"watermark_mime"`
}

type VideoWatermarkOutputParams struct {
	ScalePct          int   `json:"scale_pct"`
	OpacityPct        int   `json:"opacity_pct"`
	PositionXPermille int   `json:"position_x_permille"`
	PositionYPermille int   `json:"position_y_permille"`
	SourceDurationMS  int64 `json:"source_duration_ms"`
	OutputDurationMS  int64 `json:"output_duration_ms"`
	SourceWidth       int   `json:"source_width"`
	SourceHeight      int   `json:"source_height"`
	OutputWidth       int   `json:"output_width"`
	OutputHeight      int   `json:"output_height"`
	WatermarkWidth    int   `json:"watermark_width"`
	WatermarkHeight   int   `json:"watermark_height"`
	RenderedWidth     int   `json:"rendered_width"`
	RenderedHeight    int   `json:"rendered_height"`
	OffsetX           int   `json:"offset_x"`
	OffsetY           int   `json:"offset_y"`
	HasAudio          bool  `json:"has_audio"`
}

type videoWatermarkGeometry struct {
	outW    int
	outH    int
	wmW     int
	wmH     int
	offsetX int
	offsetY int
}

type videoWatermarkState struct {
	params         VideoWatermarkParams
	squareW        int
	squareH        int
	wmDisplayW     int
	wmDisplayH     int
	geom           videoWatermarkGeometry
	sourceFPS      float64
	sourceHasAudio bool
}

func VideoOverlayWatermarkExecutor() Executor {
	return Executor{
		ID:         OperationVideoOverlayWatermark,
		OutputKind: "video",
		Validate:   validateVideoOverlayWatermark,
		BuildPlan:  buildVideoOverlayWatermarkPlan,
		Finalize:   finalizeVideoOverlayWatermark,
	}
}

func isAllowedWatermarkMIME(mime string) bool {
	switch mime {
	case "image/png", "image/jpeg", "image/gif":
		return true
	default:
		return false
	}
}

func validateVideoOverlayWatermark(inputs []InputRef, rawParams any) (OperationPlan, error) {
	var params VideoWatermarkParams
	switch raw := rawParams.(type) {
	case VideoWatermarkParams:
		params = raw
	case *VideoWatermarkParams:
		if raw == nil {
			return OperationPlan{}, platform.NewAppError(CodeVideoWatermarkInvalidParams, nil)
		}
		params = *raw
	default:
		return OperationPlan{}, platform.NewAppError(CodeVideoWatermarkInvalidParams, nil)
	}
	plan, canonical, err := validateVideoOverlayWatermarkParams(inputs, params)
	if err != nil {
		return OperationPlan{}, err
	}
	encoded, err := marshalParamsJSON(OperationVideoOverlayWatermark, canonical)
	if err != nil {
		return OperationPlan{}, err
	}
	plan.ParamsJSON = encoded
	return plan, nil
}

func validateVideoOverlayWatermarkParams(inputs []InputRef, params VideoWatermarkParams) (OperationPlan, VideoWatermarkParams, error) {
	if len(inputs) != 2 ||
		inputs[0].SlotIndex != 0 || inputs[0].Role != "source" || inputs[0].Kind != "video" ||
		inputs[1].SlotIndex != 1 || inputs[1].Role != "watermark" || inputs[1].Kind != "image" {
		return OperationPlan{}, VideoWatermarkParams{}, platform.NewAppError(CodeVideoWatermarkInvalidParams, nil)
	}

	params.SourceVideoMIME = strings.ToLower(strings.TrimSpace(params.SourceVideoMIME))
	params.WatermarkMIME = strings.ToLower(strings.TrimSpace(params.WatermarkMIME))
	if params.SourceDurationMS < minVideoWatermarkDurationMS ||
		params.ScalePct < minVideoWatermarkScalePct || params.ScalePct > maxVideoWatermarkScalePct ||
		params.OpacityPct < minVideoWatermarkOpacityPct || params.OpacityPct > maxVideoWatermarkOpacityPct ||
		params.PositionXPermille < 0 || params.PositionXPermille > maxVideoWatermarkPermille ||
		params.PositionYPermille < 0 || params.PositionYPermille > maxVideoWatermarkPermille ||
		params.WatermarkWidth < 1 || params.WatermarkHeight < 1 ||
		!isAllowedWatermarkMIME(params.WatermarkMIME) {
		return OperationPlan{}, VideoWatermarkParams{}, platform.NewAppError(CodeVideoWatermarkInvalidParams, nil)
	}

	return OperationPlan{
		ExpectedDurationUS: params.SourceDurationMS * 1000,
		OutputKind:         "video",
		OutputFileName:     videoWatermarkOutputFile,
		ArchiveSuffix:      videoWatermarkArchiveSuffix,
	}, params, nil
}

func squarePixelDimensions(displayW, displayH, sarNum, sarDen int) (int, int, bool) {
	if sarNum <= 0 || sarDen <= 0 || sarNum == sarDen {
		return displayW, displayH, false
	}
	if sarNum > sarDen {
		return max(1, int(math.Round(float64(displayW)*float64(sarNum)/float64(sarDen)))), displayH, true
	}
	return displayW, max(1, int(math.Round(float64(displayH)*float64(sarDen)/float64(sarNum)))), true
}

func computeVideoWatermarkGeometry(
	squareW, squareH int,
	wmDisplayW, wmDisplayH int,
	scalePct, posXPermille, posYPermille int,
) videoWatermarkGeometry {
	outW := ((squareW + 1) / 2) * 2
	outH := ((squareH + 1) / 2) * 2
	scale := math.Min(
		(float64(outW)*float64(scalePct)/100.0)/float64(wmDisplayW),
		float64(outH)/float64(wmDisplayH),
	)
	wmW := min(outW, max(1, int(math.Round(float64(wmDisplayW)*scale))))
	wmH := min(outH, max(1, int(math.Round(float64(wmDisplayH)*scale))))
	offsetX := int(math.Round(float64(outW-wmW) * float64(posXPermille) / 1000.0))
	offsetY := int(math.Round(float64(outH-wmH) * float64(posYPermille) / 1000.0))
	return videoWatermarkGeometry{
		outW:    outW,
		outH:    outH,
		wmW:     wmW,
		wmH:     wmH,
		offsetX: offsetX,
		offsetY: offsetY,
	}
}

func buildVideoOverlayWatermarkPlan(ctx context.Context, req PlanRequest) (ExecutionPlan, error) {
	if strings.TrimSpace(req.WorkDir) == "" {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	refs, err := frozenInputRefs(req.Inputs)
	if err != nil {
		return ExecutionPlan{}, err
	}
	params, err := decodeParams[VideoWatermarkParams](req.ParamsJSON)
	if err != nil {
		return ExecutionPlan{}, err
	}
	opPlan, canonical, err := validateVideoOverlayWatermarkParams(refs, params)
	if err != nil {
		return ExecutionPlan{}, err
	}
	sourcePath := req.Inputs[0].Path
	watermarkPath := req.Inputs[1].Path
	videoStreams, err := probeMediaStreams(ctx, req.FFprobePath, sourcePath)
	if err != nil {
		return ExecutionPlan{}, err
	}
	if videoStreams.videoIndex < 0 {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}

	wmDisplayW := canonical.WatermarkWidth
	wmDisplayH := canonical.WatermarkHeight
	if canonical.WatermarkMIME == "image/jpeg" {
		// FFmpeg -filter_complex 会自动按 EXIF 旋转解码 JPEG，而数据库资产保存编码宽高；
		// 不交换 Orientation 5..8 的宽高会导致缩放比例与偏移按未旋转尺寸错算；
		// 守卫测试：TestVideoOverlayWatermarkRealFFmpegCases/exif_orientation_5_to_8_jpeg_watermark_auto_rotated
		file, err := os.Open(watermarkPath)
		if err != nil {
			return ExecutionPlan{}, err
		}
		orientation, hasOrientation := platform.ReadJPEGEXIFOrientation(file)
		_ = file.Close()
		if hasOrientation && orientation >= 5 && orientation <= 8 {
			wmDisplayW, wmDisplayH = wmDisplayH, wmDisplayW
		}
	}

	squareW, squareH, needsSquare := squarePixelDimensions(
		videoStreams.displayWidth,
		videoStreams.displayHeight,
		videoStreams.sarNum,
		videoStreams.sarDen,
	)
	geom := computeVideoWatermarkGeometry(
		squareW, squareH,
		wmDisplayW, wmDisplayH,
		canonical.ScalePct,
		canonical.PositionXPermille,
		canonical.PositionYPermille,
	)

	state := videoWatermarkState{
		params:         canonical,
		squareW:        squareW,
		squareH:        squareH,
		wmDisplayW:     wmDisplayW,
		wmDisplayH:     wmDisplayH,
		geom:           geom,
		sourceFPS:      videoStreams.fps,
		sourceHasAudio: videoStreams.audioIndex >= 0,
	}

	// 非方形像素源先归一化为 1:1 方形像素并 setsar=1，避免叠加后的水印随非方形像素拉伸；
	// 守卫测试：TestVideoOverlayWatermarkRealFFmpegCases/nonsquare_sar_wide_and_tall_preserve_square_watermark
	baseFilter := evenDimensionPadFilter
	if needsSquare {
		baseFilter = fmt.Sprintf("scale=%d:%d:flags=lanczos,setsar=1,%s", squareW, squareH, evenDimensionPadFilter)
	}
	// trim=end_frame=1 配合 eof_action=repeat 将多帧 GIF 固定为首帧静图；
	// premultiply -> scale -> unpremultiply 防止透明黑底 PNG 在 Lanczos 缩小边缘渗出暗边；
	// overlay format=yuv444 避免 yuv420p 将奇数像素偏移向下取偶；
	// 守卫测试：transparent_black_bg_white_png_no_dark_halo、presets_odd_offset_and_custom_coords_exact_bbox、animated_gif_uses_static_first_frame
	filterComplex := fmt.Sprintf(
		"[0:%d]%s[base];[1:v]trim=end_frame=1,format=rgba,premultiply=inplace=1,scale=%d:%d:flags=lanczos,unpremultiply=inplace=1,colorchannelmixer=aa=%.2f[wm];[base][wm]overlay=%d:%d:eof_action=repeat:format=yuv444[out]",
		videoStreams.videoIndex,
		baseFilter,
		geom.wmW,
		geom.wmH,
		float64(canonical.OpacityPct)/100.0,
		geom.offsetX,
		geom.offsetY,
	)

	outputPath := filepath.Join(req.WorkDir, videoWatermarkOutputFile)
	args := []string{
		"-loglevel", "error",
		"-xerror",
		"-i", sourcePath,
		"-i", watermarkPath,
		"-filter_complex", filterComplex,
		"-map", "[out]",
	}
	switch {
	case videoStreams.audioIndex < 0:
		args = append(args, "-an")
	case canonical.SourceVideoMIME == "video/mp4" && videoStreams.audioCodec == "aac":
		args = append(args, "-map", "0:"+strconv.Itoa(videoStreams.audioIndex), "-c:a", "copy")
	default:
		args = append(args, "-map", "0:"+strconv.Itoa(videoStreams.audioIndex), "-c:a", "aac", "-b:a", "128k")
	}
	args = append(args,
		"-c:v", "libx264",
		"-pix_fmt", "yuv420p",
		"-movflags", "+faststart",
		"-f", "mp4",
		outputPath,
	)

	return ExecutionPlan{
		Args:               args,
		OutputPath:         outputPath,
		ExpectedDurationUS: canonical.SourceDurationMS * 1000,
		OutputKind:         opPlan.OutputKind,
		ArchiveSuffix:      opPlan.ArchiveSuffix,
		State:              state,
	}, nil
}

func finalizeVideoOverlayWatermark(
	ctx context.Context,
	ffprobePath string,
	plan ExecutionPlan,
	prepared *asset.PreparedMedia,
) (OutputSpec, error) {
	if prepared == nil || prepared.Blob.Kind != "video" {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	state, ok := plan.State.(videoWatermarkState)
	if !ok {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if prepared.Blob.Width != state.geom.outW || prepared.Blob.Height != state.geom.outH {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	outStreams, err := probeMediaStreams(ctx, ffprobePath, plan.OutputPath)
	if err != nil {
		return OutputSpec{}, err
	}
	if outStreams.videoIndex < 0 || (outStreams.audioIndex >= 0) != state.sourceHasAudio {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	fps := state.sourceFPS
	if fps <= 0 {
		fps = outStreams.fps
	}
	if fps <= 0 {
		fps = prepared.Asset.FPS
	}
	if prepared.Asset.DurationMS <= 0 ||
		absInt64(prepared.Asset.DurationMS-state.params.SourceDurationMS) > videoTrimDurationToleranceMS(fps, state.params.SourceDurationMS) {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}

	payload := VideoWatermarkOutputParams{
		ScalePct:          state.params.ScalePct,
		OpacityPct:        state.params.OpacityPct,
		PositionXPermille: state.params.PositionXPermille,
		PositionYPermille: state.params.PositionYPermille,
		SourceDurationMS:  state.params.SourceDurationMS,
		OutputDurationMS:  prepared.Asset.DurationMS,
		SourceWidth:       state.squareW,
		SourceHeight:      state.squareH,
		OutputWidth:       prepared.Blob.Width,
		OutputHeight:      prepared.Blob.Height,
		WatermarkWidth:    state.wmDisplayW,
		WatermarkHeight:   state.wmDisplayH,
		RenderedWidth:     state.geom.wmW,
		RenderedHeight:    state.geom.wmH,
		OffsetX:           state.geom.offsetX,
		OffsetY:           state.geom.offsetY,
		HasAudio:          outStreams.audioIndex >= 0,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return OutputSpec{}, fmt.Errorf("mediajob: marshal video_overlay_watermark params: %w", err)
	}
	return OutputSpec{
		OutputKind:    "video",
		ArchiveSuffix: plan.ArchiveSuffix,
		ParamsJSON:    string(encoded),
	}, nil
}
