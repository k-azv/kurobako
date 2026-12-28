package mediajob

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	OperationVideoOverlayText       = "video_overlay_text"
	videoOverlayTextOutputFile      = "output.mp4"
	videoOverlayTextArchiveSuffix   = "-text"
	videoOverlayTextScriptFile      = "overlay.ass"
	videoOverlayTextProbeFile       = "probe.ass"
	videoOverlayTextMinDurationMS   = 100
	videoOverlayTextMaxItems        = 50
	videoOverlayTextMaxTextRunes    = 500
	videoOverlayTextMaxFontRunes    = 200
	videoOverlayTextMinFontSizePct  = 2
	videoOverlayTextMaxFontSizePct  = 15
	videoOverlayTextMinOpacityPct   = 20
	videoOverlayTextMaxOpacityPct   = 100
	videoOverlayTextSafeMarginRatio = 0.06
	videoOverlayTextPreviewRunes    = 60
	videoOverlayTextShadowAlpha     = 0.72
)

type VideoOverlayTextPosition string

const (
	OverlayPosTopLeft      VideoOverlayTextPosition = "top_left"
	OverlayPosTopCenter    VideoOverlayTextPosition = "top_center"
	OverlayPosTopRight     VideoOverlayTextPosition = "top_right"
	OverlayPosMiddleLeft   VideoOverlayTextPosition = "middle_left"
	OverlayPosMiddleCenter VideoOverlayTextPosition = "middle_center"
	OverlayPosMiddleRight  VideoOverlayTextPosition = "middle_right"
	OverlayPosBottomLeft   VideoOverlayTextPosition = "bottom_left"
	OverlayPosBottomCenter VideoOverlayTextPosition = "bottom_center"
	OverlayPosBottomRight  VideoOverlayTextPosition = "bottom_right"
)

type VideoOverlayTextWeight string

const (
	OverlayWeightNormal VideoOverlayTextWeight = "normal"
	OverlayWeightBold   VideoOverlayTextWeight = "bold"
)

type VideoOverlayTextColor string

const (
	OverlayColorWhite VideoOverlayTextColor = "white"
	OverlayColorAmber VideoOverlayTextColor = "amber"
	OverlayColorBlack VideoOverlayTextColor = "black"
	OverlayColorRed   VideoOverlayTextColor = "red"
	OverlayColorGreen VideoOverlayTextColor = "green"
	OverlayColorBlue  VideoOverlayTextColor = "blue"
)

type VideoOverlayTextBackdrop string

const (
	OverlayBackdropOutline VideoOverlayTextBackdrop = "outline"
	OverlayBackdropBox     VideoOverlayTextBackdrop = "box"
	OverlayBackdropNone    VideoOverlayTextBackdrop = "none"
)

type VideoOverlayTextItem struct {
	Text        string                   `json:"text"`
	StartMS     int64                    `json:"start_ms"`
	EndMS       int64                    `json:"end_ms"`
	Position    VideoOverlayTextPosition `json:"position"`
	FontFamily  string                   `json:"font_family"`
	FontSizePct int                      `json:"font_size_pct"`
	FontWeight  VideoOverlayTextWeight   `json:"font_weight"`
	Color       VideoOverlayTextColor    `json:"color"`
	Backdrop    VideoOverlayTextBackdrop `json:"backdrop"`
	OpacityPct  int                      `json:"opacity_pct"`
}

type VideoOverlayTextParams struct {
	Items            []VideoOverlayTextItem `json:"items"`
	SourceDurationMS int64                  `json:"source_duration_ms"`
	SourceVideoMIME  string                 `json:"source_video_mime"`
}

type VideoOverlayTextOutputParams struct {
	ItemCount        int      `json:"item_count"`
	FontFamilies     []string `json:"font_families"`
	PreviewText      string   `json:"preview_text"`
	SourceDurationMS int64    `json:"source_duration_ms"`
	OutputDurationMS int64    `json:"output_duration_ms"`
	SourceWidth      int      `json:"source_width"`
	SourceHeight     int      `json:"source_height"`
	OutputWidth      int      `json:"output_width"`
	OutputHeight     int      `json:"output_height"`
	HasAudio         bool     `json:"has_audio"`
}

type rgbColor struct {
	r, g, b uint8
}

type overlayBackdropColor struct {
	rgb   rgbColor
	alpha float64
}

// 与 src/styles/tokens.css :root 中 --annotate-ink-* 与 --annotate-text-bg-* 严格同步，
// 由 TestOverlayPaletteMatchesTokensCSS 直接解析 tokens.css 校验防漂移
var (
	overlayColorTable = map[VideoOverlayTextColor]rgbColor{
		OverlayColorWhite: {0xf8, 0xfa, 0xfc},
		OverlayColorAmber: {0xf5, 0x9e, 0x0b},
		OverlayColorBlack: {0x11, 0x13, 0x18},
		OverlayColorRed:   {0xef, 0x44, 0x44},
		OverlayColorGreen: {0x22, 0xc5, 0x5e},
		OverlayColorBlue:  {0x38, 0xbd, 0xf8},
	}
	overlayBackdropDark  = overlayBackdropColor{rgb: rgbColor{12, 14, 18}, alpha: 0.82}
	overlayBackdropLight = overlayBackdropColor{rgb: rgbColor{248, 250, 252}, alpha: 0.9}
)

var overlayPositionAlignment = map[VideoOverlayTextPosition]int{
	OverlayPosBottomLeft:   1,
	OverlayPosBottomCenter: 2,
	OverlayPosBottomRight:  3,
	OverlayPosMiddleLeft:   4,
	OverlayPosMiddleCenter: 5,
	OverlayPosMiddleRight:  6,
	OverlayPosTopLeft:      7,
	OverlayPosTopCenter:    8,
	OverlayPosTopRight:     9,
}

type videoOverlayTextState struct {
	params       VideoOverlayTextParams
	fontFamilies []string
	sourceWidth  int
	sourceHeight int
	sourceFPS    float64
	hasAudio     bool
}

func VideoOverlayTextExecutor() Executor {
	return Executor{
		ID:         OperationVideoOverlayText,
		OutputKind: "video",
		Validate:   validateVideoOverlayText,
		BuildPlan:  buildVideoOverlayTextPlan,
		Finalize:   finalizeVideoOverlayText,
	}
}

func validateVideoOverlayText(inputs []InputRef, rawParams any) (OperationPlan, error) {
	var params VideoOverlayTextParams
	switch raw := rawParams.(type) {
	case VideoOverlayTextParams:
		params = raw
	case *VideoOverlayTextParams:
		if raw == nil {
			return OperationPlan{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
		}
		params = *raw
	default:
		return OperationPlan{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
	}
	plan, canonical, err := validateVideoOverlayTextParams(inputs, params)
	if err != nil {
		return OperationPlan{}, err
	}
	encoded, err := marshalParamsJSON(OperationVideoOverlayText, canonical)
	if err != nil {
		return OperationPlan{}, err
	}
	plan.ParamsJSON = encoded
	return plan, nil
}

func validateVideoOverlayTextParams(inputs []InputRef, params VideoOverlayTextParams) (OperationPlan, VideoOverlayTextParams, error) {
	if len(inputs) != 1 ||
		inputs[0].SlotIndex != 0 ||
		inputs[0].Role != "source" ||
		inputs[0].Kind != "video" {
		return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
	}
	if params.SourceDurationMS < videoOverlayTextMinDurationMS {
		return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidRange, nil)
	}
	if len(params.Items) < 1 || len(params.Items) > videoOverlayTextMaxItems {
		return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
	}

	cloned := make([]VideoOverlayTextItem, len(params.Items))
	for i, item := range params.Items {
		if strings.TrimSpace(item.Text) == "" {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextEmptyText, nil)
		}
		if utf8.RuneCountInString(item.Text) > videoOverlayTextMaxTextRunes {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
		}
		if item.StartMS < 0 || item.EndMS <= item.StartMS ||
			item.EndMS > params.SourceDurationMS ||
			item.EndMS-item.StartMS < videoOverlayTextMinDurationMS {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidRange, nil)
		}
		if _, ok := overlayPositionAlignment[item.Position]; !ok {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
		}
		if item.FontWeight != OverlayWeightNormal && item.FontWeight != OverlayWeightBold {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
		}
		if _, ok := overlayColorTable[item.Color]; !ok {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
		}
		if item.Backdrop != OverlayBackdropOutline &&
			item.Backdrop != OverlayBackdropBox &&
			item.Backdrop != OverlayBackdropNone {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
		}
		if item.FontSizePct < videoOverlayTextMinFontSizePct || item.FontSizePct > videoOverlayTextMaxFontSizePct {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
		}
		if item.OpacityPct < videoOverlayTextMinOpacityPct || item.OpacityPct > videoOverlayTextMaxOpacityPct {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
		}
		if utf8.RuneCountInString(item.FontFamily) > videoOverlayTextMaxFontRunes || hasControlChar(item.FontFamily) {
			return OperationPlan{}, VideoOverlayTextParams{}, platform.NewAppError(CodeVideoOverlayTextInvalidParams, nil)
		}
		item.FontFamily = strings.TrimSpace(item.FontFamily)
		cloned[i] = item
	}

	params.Items = cloned
	params.SourceVideoMIME = strings.ToLower(strings.TrimSpace(params.SourceVideoMIME))
	return OperationPlan{
		ExpectedDurationUS: params.SourceDurationMS * 1000,
		OutputKind:         "video",
		OutputFileName:     videoOverlayTextOutputFile,
		ArchiveSuffix:      videoOverlayTextArchiveSuffix,
	}, params, nil
}

func hasControlChar(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func buildVideoOverlayTextPlan(ctx context.Context, req PlanRequest) (ExecutionPlan, error) {
	if strings.TrimSpace(req.WorkDir) == "" {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	refs, err := frozenInputRefs(req.Inputs)
	if err != nil {
		return ExecutionPlan{}, err
	}
	params, err := decodeParams[VideoOverlayTextParams](req.ParamsJSON)
	if err != nil {
		return ExecutionPlan{}, err
	}
	opPlan, canonical, err := validateVideoOverlayTextParams(refs, params)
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

	if err := probeSubtitlesWrapUnicode(ctx, req.FFmpegPath, req.WorkDir); err != nil {
		return ExecutionPlan{}, err
	}

	type fontCacheKey struct {
		family string
		isBold bool
	}
	fontCache := make(map[fontCacheKey]resolvedOverlayFont)
	resolved := make([]resolvedOverlayFont, len(canonical.Items))
	seenFamilies := make(map[string]bool)
	var uniqueFamilies []string
	for i, item := range canonical.Items {
		key := fontCacheKey{family: item.FontFamily, isBold: item.FontWeight == OverlayWeightBold}
		rf, ok := fontCache[key]
		if !ok {
			rf, err = resolveOverlayFont(ctx, item.FontFamily, key.isBold)
			if err != nil {
				return ExecutionPlan{}, err
			}
			fontCache[key] = rf
		}
		resolved[i] = rf
		famKey := strings.ToLower(rf.canonicalFamily)
		if !seenFamilies[famKey] {
			seenFamilies[famKey] = true
			uniqueFamilies = append(uniqueFamilies, rf.canonicalFamily)
		}
	}

	outW := ((streams.displayWidth + 1) / 2) * 2
	outH := ((streams.displayHeight + 1) / 2) * 2
	assContent := buildOverlayASSScript(outW, outH, canonical.Items, resolved)
	assPath := filepath.Join(req.WorkDir, videoOverlayTextScriptFile)
	if err := os.WriteFile(assPath, []byte(assContent), 0o600); err != nil {
		return ExecutionPlan{}, fmt.Errorf("mediajob: write overlay ASS script: %w", err)
	}

	state := videoOverlayTextState{
		params:       canonical,
		fontFamilies: uniqueFamilies,
		sourceWidth:  streams.displayWidth,
		sourceHeight: streams.displayHeight,
		sourceFPS:    streams.fps,
		hasAudio:     streams.audioIndex >= 0,
	}

	outputPath := filepath.Join(req.WorkDir, videoOverlayTextOutputFile)
	filter := fmt.Sprintf("%s,subtitles=filename=%s:wrap_unicode=true", evenDimensionPadFilter, escapeFFmpegFilterPath(assPath))
	args := []string{
		"-loglevel", "error",
		"-xerror",
		"-i", sourcePath,
		"-map", "0:" + strconv.Itoa(streams.videoIndex),
	}
	if streams.audioIndex >= 0 {
		args = append(args, "-map", "0:"+strconv.Itoa(streams.audioIndex))
		if canonical.SourceVideoMIME == "video/mp4" && streams.audioCodec == "aac" {
			args = append(args, "-c:a", "copy")
		} else {
			args = append(args, "-c:a", "aac", "-b:a", "128k")
		}
	} else {
		args = append(args, "-an")
	}
	args = append(args,
		"-vf", filter,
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

func finalizeVideoOverlayText(
	ctx context.Context,
	ffprobePath string,
	plan ExecutionPlan,
	prepared *asset.PreparedMedia,
) (OutputSpec, error) {
	if prepared == nil || prepared.Blob.Kind != "video" {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	state, ok := plan.State.(videoOverlayTextState)
	if !ok {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	outStreams, err := probeMediaStreams(ctx, ffprobePath, plan.OutputPath)
	if err != nil {
		return OutputSpec{}, err
	}
	if outStreams.videoIndex < 0 || (outStreams.audioIndex >= 0) != state.hasAudio {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	fps := state.sourceFPS
	if fps <= 0 {
		fps = outStreams.fps
	}
	if fps <= 0 {
		fps = prepared.Asset.FPS
	}
	tolerance := videoTrimDurationToleranceMS(fps, state.params.SourceDurationMS)
	if prepared.Asset.DurationMS <= 0 || absInt64(prepared.Asset.DurationMS-state.params.SourceDurationMS) > tolerance {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}

	preview := formatOverlayPreviewText(state.params.Items[0].Text)
	payload := VideoOverlayTextOutputParams{
		ItemCount:        len(state.params.Items),
		FontFamilies:     state.fontFamilies,
		PreviewText:      preview,
		SourceDurationMS: state.params.SourceDurationMS,
		OutputDurationMS: prepared.Asset.DurationMS,
		SourceWidth:      state.sourceWidth,
		SourceHeight:     state.sourceHeight,
		OutputWidth:      prepared.Blob.Width,
		OutputHeight:     prepared.Blob.Height,
		HasAudio:         outStreams.audioIndex >= 0,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return OutputSpec{}, fmt.Errorf("mediajob: marshal video_overlay_text params: %w", err)
	}
	return OutputSpec{
		OutputKind:    "video",
		ArchiveSuffix: plan.ArchiveSuffix,
		ParamsJSON:    string(encoded),
	}, nil
}

// 仅查 ffmpeg -h filter=subtitles 存在假阳性（部分构建列出 wrap_unicode 但运行时 libass 仅输出警告），
// 因此在每次 Prepare 内实跑 1 帧 lavfi 探针并按 -v warning 捕获不支持警告，避免引入全局可变缓存
func probeSubtitlesWrapUnicode(ctx context.Context, ffmpegPath, workDir string) error {
	if strings.TrimSpace(ffmpegPath) == "" {
		ffmpegPath = "ffmpeg"
	}
	probeASS := "[Script Info]\nScriptType: v4.00+\nPlayResX: 64\nPlayResY: 64\nWrapStyle: 0\n\n" +
		"[V4+ Styles]\n" +
		"Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n" +
		"Style: P,sans-serif,12,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,2,2,2,1\n\n" +
		"[Events]\n" +
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
		"Dialogue: 5,0:00:00.00,0:00:00.50,P,,0,0,0,,a\n"
	probePath := filepath.Join(workDir, videoOverlayTextProbeFile)
	if err := os.WriteFile(probePath, []byte(probeASS), 0o600); err != nil {
		return fmt.Errorf("mediajob: write subtitles probe ASS: %w", err)
	}
	defer func() { _ = os.Remove(probePath) }()

	filter := fmt.Sprintf("subtitles=filename=%s:wrap_unicode=true", escapeFFmpegFilterPath(probePath))
	cmd := exec.Command(
		ffmpegPath,
		"-v", "warning",
		"-nostdin",
		"-f", "lavfi",
		"-i", "color=c=black:s=64x64:r=1:d=0.1",
		"-vf", filter,
		"-frames:v", "1",
		"-f", "null",
		"-",
	)
	stderr := newCappedBuffer(maxCapturedStderrBytes)
	cmd.Stderr = stderr
	err := runCommandWithProcessTree(ctx, cmd, defaultTermGrace)
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	if err != nil && isExecutableMissing(err) {
		return platform.WrapAppError(CodeFFmpegNotFound, nil, err)
	}
	if hasUnsupportedSubtitlesWarning(stderr.String()) || err != nil {
		return platform.WrapAppError(CodeVideoOverlayTextFilterUnavailable, nil, err)
	}
	return nil
}

func hasUnsupportedSubtitlesWarning(stderr string) bool {
	lower := strings.ToLower(stderr)
	if strings.Contains(lower, "wrap_unicode") ||
		strings.Contains(lower, "no such filter") ||
		strings.Contains(lower, "filter not found") ||
		strings.Contains(lower, "option not found") ||
		strings.Contains(lower, "unknown option") {
		return true
	}
	if strings.Contains(lower, "libass") {
		for _, kw := range []string{"unsupported", "without", "not compiled", "missing", "unavailable", "disabled"} {
			if strings.Contains(lower, kw) {
				return true
			}
		}
	}
	return false
}

func buildOverlayASSScript(outW, outH int, items []VideoOverlayTextItem, fonts []resolvedOverlayFont) string {
	marginLR := max(1, int(math.Round(float64(outW)*videoOverlayTextSafeMarginRatio)))
	marginV := max(1, int(math.Round(float64(outH)*videoOverlayTextSafeMarginRatio)))

	var b strings.Builder
	fmt.Fprintf(&b, "[Script Info]\nScriptType: v4.00+\nPlayResX: %d\nPlayResY: %d\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n", outW, outH)
	b.WriteString("[V4+ Styles]\n")
	b.WriteString("Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n")

	type quantizedEvent struct {
		itemIdx   int
		alignment int
		startCS   int64
		endCS     int64
		styleName string
		text      string
	}
	byLayer := make(map[int][]quantizedEvent)

	for i, item := range items {
		styleName := fmt.Sprintf("S%d", i)
		alignment := overlayPositionAlignment[item.Position]
		baseCSSSize := float64(outH) * float64(item.FontSizePct) / 100.0
		assFontSize := baseCSSSize * fonts[i].metrics.metricRatio
		itemOpacity := float64(item.OpacityPct) / 100.0
		primary := formatASSColor(overlayColorTable[item.Color], itemOpacity)

		contrast := overlayBackdropDark
		if item.Color == OverlayColorBlack {
			contrast = overlayBackdropLight
		}
		borderStyle := 1
		outlineColour := "&HFF000000"
		backColour := "&HFF000000"
		outlineWidth := 0.0
		shadowDepth := 0.0
		switch item.Backdrop {
		case OverlayBackdropOutline:
			borderStyle = 1
			outlineColour = formatASSColor(contrast.rgb, contrast.alpha*itemOpacity)
			backColour = formatASSColor(contrast.rgb, videoOverlayTextShadowAlpha*itemOpacity)
			outlineWidth = math.Max(1.0, baseCSSSize*0.06)
			shadowDepth = math.Max(1.0, baseCSSSize*0.04)
		case OverlayBackdropBox:
			// ASS BorderStyle=3 使用 OutlineColour 绘制背景底框，Outline 控制内边距
			borderStyle = 3
			outlineColour = formatASSColor(contrast.rgb, contrast.alpha*itemOpacity)
			backColour = "&HFF000000"
			outlineWidth = math.Max(2.0, baseCSSSize*0.20)
			shadowDepth = 0.0
		case OverlayBackdropNone:
			borderStyle = 1
		}

		styleMarginLR := marginLR
		availW := math.Max(1.0, float64(outW-2*marginLR)-2*outlineWidth)
		if item.Backdrop == OverlayBackdropBox {
			// BorderStyle=3 在文本排版框外再扩 outlineWidth 绘制底框；计入左右边距并钳制使
			// 2*styleMarginLR < outW，让底框外沿贴齐 6% 安全区且对齐 libass 实际排版宽度
			styleMarginLR = min(marginLR+int(math.Round(outlineWidth)), max(0, (outW-1)/2))
			availW = math.Max(1.0, float64(outW-2*styleMarginLR))
		}

		boldFlag := 0
		if item.FontWeight == OverlayWeightBold {
			boldFlag = -1
		}
		fmt.Fprintf(
			&b,
			"Style: %s,%s,%.2f,%s,%s,%s,%s,%d,0,0,0,100,100,0,0,%d,%.2f,%.2f,%d,%d,%d,%d,1\n",
			styleName, fonts[i].canonicalFamily, assFontSize,
			primary, primary, outlineColour, backColour,
			boldFlag, borderStyle, outlineWidth, shadowDepth,
			alignment, styleMarginLR, styleMarginLR, marginV,
		)

		startCS, endCS := quantizeIntervalCS(item.StartMS, item.EndMS)
		wrappedText := wrapOverwideOverlayText(item.Text, availW, baseCSSSize, item.FontWeight == OverlayWeightBold, fonts[i].metrics)
		byLayer[alignment] = append(byLayer[alignment], quantizedEvent{
			itemIdx:   i,
			alignment: alignment,
			startCS:   startCS,
			endCS:     endCS,
			styleName: styleName,
			text:      escapeASSText(wrappedText),
		})
	}

	b.WriteString("\n[Events]\n")
	b.WriteString("Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n")

	// 九宫格各自独立 Layer 1..9 避免跨锚点水平相交错行；同锚点按厘秒断点切分原子区间，
	// 使重叠期间按固定顺序自动堆叠，重叠结束后存活条目立即回落首行
	for layer := 1; layer <= 9; layer++ {
		events := byLayer[layer]
		if len(events) == 0 {
			continue
		}
		points := make([]int64, 0, len(events)*2)
		for _, ev := range events {
			points = append(points, ev.startCS, ev.endCS)
		}
		sort.Slice(points, func(i, j int) bool { return points[i] < points[j] })
		points = slices.Compact(points)

		for pIdx := 0; pIdx+1 < len(points); pIdx++ {
			t0, t1 := points[pIdx], points[pIdx+1]
			if t1 <= t0 {
				continue
			}
			for _, ev := range events {
				if ev.startCS <= t0 && ev.endCS >= t1 {
					fmt.Fprintf(
						&b,
						"Dialogue: %d,%s,%s,%s,,0,0,0,,%s\n",
						layer, formatASSTimestamp(t0), formatASSTimestamp(t1), ev.styleName, ev.text,
					)
				}
			}
		}
	}

	return b.String()
}

func quantizeIntervalCS(startMS, endMS int64) (startCS, endCS int64) {
	startCS = (startMS + 5) / 10
	endCS = (endMS + 5) / 10
	if endCS <= startCS {
		endCS = startCS + 1
	}
	return startCS, endCS
}

func formatASSColor(c rgbColor, opacity float64) string {
	if opacity < 0 {
		opacity = 0
	}
	if opacity > 1 {
		opacity = 1
	}
	alpha := uint8(math.Round((1.0 - opacity) * 255.0))
	return fmt.Sprintf("&H%02X%02X%02X%02X", alpha, c.b, c.g, c.r)
}

func formatASSTimestamp(cs int64) string {
	hours := cs / 360000
	mins := (cs % 360000) / 6000
	secs := (cs % 6000) / 100
	centis := cs % 100
	return fmt.Sprintf("%d:%02d:%02d.%02d", hours, mins, secs, centis)
}

// 在 libass 中插入 U+2060 可阻断 \N/\n/\h 等反斜杠控制序列并保留原始反斜杠字形，
// 配合 \{ 和 \} 阻断花括号 override 标签解析；单趟 Replacer 避免二次转义
var assTextReplacer = strings.NewReplacer(
	"\r\n", "\\N",
	"\r", "\\N",
	"\n", "\\N",
	"\\", "\\\u2060",
	"{", "\\{",
	"}", "\\}",
)

func escapeASSText(raw string) string {
	return assTextReplacer.Replace(raw)
}

// libass wrap_unicode 对连续拉丁长串无断行机会，仅在按真实字体度量（缺失字形时回退估算）
// 超出安全区时插入 U+200B，保持单行放得下的英文单词整词折行且避免破坏组合附加符/ZWJ 序列
func wrapOverwideOverlayText(raw string, availWidth, baseCSSSize float64, isBold bool, metrics overlayFontMetrics) string {
	if raw == "" || baseCSSSize <= 0 {
		return raw
	}
	var out strings.Builder
	out.Grow(len(raw))
	var token []rune
	tokenWidth := 0.0
	flush := func() {
		if len(token) == 0 {
			return
		}
		if len(token) > 1 && tokenWidth > availWidth {
			for i, r := range token {
				if i > 0 && !isNonSpacingOrJoinRune(r) {
					prev := token[i-1]
					if prev != '\u200d' && !unicode.Is(unicode.Cf, prev) {
						out.WriteRune('\u200b')
					}
				}
				out.WriteRune(r)
			}
		} else {
			for _, r := range token {
				out.WriteRune(r)
			}
		}
		token = token[:0]
		tokenWidth = 0
	}

	for _, r := range raw {
		if r == '\r' || r == '\n' || r == '\u200b' || (unicode.IsSpace(r) && r != '\u00a0') || isBreakableCJKRune(r) ||
			r == '-' || r == '/' || r == '\u2010' || r == '\u2013' || r == '\u2014' {
			flush()
			out.WriteRune(r)
			continue
		}
		token = append(token, r)
		tokenWidth += overlayRuneWidth(r, baseCSSSize, isBold, metrics)
	}
	flush()
	return out.String()
}

func overlayRuneWidth(r rune, baseCSSSize float64, isBold bool, metrics overlayFontMetrics) float64 {
	if isNonSpacingOrJoinRune(r) {
		return 0
	}
	if adv, ok := metrics.advanceWidth(r); ok {
		width := float64(adv) / float64(metrics.unitsPerEm) * baseCSSSize
		if metrics.syntheticBold {
			width *= syntheticBoldWidthScale
		}
		return width
	}
	return estimateOverlayRuneWidth(r, baseCSSSize, isBold)
}

func isBreakableCJKRune(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul) ||
		(r >= 0x3000 && r <= 0x303F) ||
		(r >= 0xFF00 && r <= 0xFFEF)
}

func isNonSpacingOrJoinRune(r rune) bool {
	return unicode.Is(unicode.Mn, r) ||
		unicode.Is(unicode.Me, r) ||
		unicode.Is(unicode.Cf, r) ||
		r == '\uFE0E' ||
		r == '\uFE0F'
}

func estimateOverlayRuneWidth(r rune, baseCSSSize float64, isBold bool) float64 {
	if isNonSpacingOrJoinRune(r) {
		return 0
	}
	// 以 baseCSSSize（而非乘 metricRatio 后的 assFontSize）为基准，实测主流拉丁/CJK 字体水平步进一致
	factor := 0.65
	switch r {
	case 'i', 'l', 'I', 'j', 't', 'f', 'r', '.', ',', ':', ';', '!', '|', '\'', '`':
		factor = 0.28
	case 'M', 'W':
		factor = 0.88
	case 'm', 'w':
		factor = 0.80
	default:
		switch {
		case r >= 'A' && r <= 'Z':
			factor = 0.68
		case r >= 'a' && r <= 'z':
			factor = 0.56
		case r >= '0' && r <= '9':
			factor = 0.58
		}
	}
	if isBold {
		factor *= 1.08
	}
	return factor * baseCSSSize
}

// FFmpeg subtitles 滤镜路径历经 AVOption 与滤镜图两层 av_get_token 解析：
// 第一层转义 \、' 与 :，第二层包裹单引号并将内嵌 ' 编码为 '\”
var ffmpegOptionReplacer = strings.NewReplacer(
	"\\", "\\\\",
	"'", "\\'",
	":", "\\:",
)

func escapeFFmpegFilterPath(path string) string {
	escaped := ffmpegOptionReplacer.Replace(path)
	return "'" + strings.ReplaceAll(escaped, "'", "'\\''") + "'"
}

func formatOverlayPreviewText(raw string) string {
	normalized := strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(raw)
	singleLine := strings.Join(strings.Fields(normalized), " ")
	runes := []rune(singleLine)
	if len(runes) > videoOverlayTextPreviewRunes {
		return string(runes[:videoOverlayTextPreviewRunes])
	}
	return singleLine
}
