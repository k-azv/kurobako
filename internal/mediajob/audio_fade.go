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
	OperationAudioFade            = "audio_fade"
	audioFadeCurveTri             = "tri"
	minAudioFadeDurationMS        = 100
	minAudioFadeDurationTolerance = 50
	maxAudioFadeDurationTolerance = 250
	audioFadeWAVOutputFile        = "output.wav"
)

type AudioFadeParams struct {
	FadeInMS         int64 `json:"fade_in_ms"`
	FadeOutMS        int64 `json:"fade_out_ms"`
	SourceDurationMS int64 `json:"source_duration_ms"`
}

type AudioFadeOutputParams struct {
	FadeInMS         int64  `json:"fade_in_ms"`
	FadeOutMS        int64  `json:"fade_out_ms"`
	Curve            string `json:"curve"`
	SourceDurationMS int64  `json:"source_duration_ms"`
	OutputDurationMS int64  `json:"output_duration_ms"`
	OutputFormat     string `json:"output_format"`
}

type audioFadeState struct {
	params              AudioFadeParams
	effectiveDurationMS int64
	outputFormat        string
}

func AudioFadeExecutor() Executor {
	return Executor{
		ID:         OperationAudioFade,
		OutputKind: "audio",
		Validate:   validateAudioFade,
		BuildPlan:  buildAudioFadePlan,
		Finalize:   finalizeAudioFade,
	}
}

func validateAudioFade(inputs []InputRef, rawParams any) (OperationPlan, error) {
	var params AudioFadeParams
	switch raw := rawParams.(type) {
	case AudioFadeParams:
		params = raw
	case *AudioFadeParams:
		if raw == nil {
			return OperationPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
		}
		params = *raw
	default:
		return OperationPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	plan, canonical, err := validateAudioFadeParams(inputs, params)
	if err != nil {
		return OperationPlan{}, err
	}
	encoded, err := marshalParamsJSON(OperationAudioFade, canonical)
	if err != nil {
		return OperationPlan{}, err
	}
	plan.ParamsJSON = encoded
	return plan, nil
}

func validateAudioFadeParams(inputs []InputRef, params AudioFadeParams) (OperationPlan, AudioFadeParams, error) {
	if len(inputs) != 1 || inputs[0].Kind != "audio" || inputs[0].Role != "source" {
		return OperationPlan{}, AudioFadeParams{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	if params.SourceDurationMS <= 0 {
		return OperationPlan{}, AudioFadeParams{}, platform.NewAppError(CodeAudioFadeInvalidParams, nil)
	}
	if params.SourceDurationMS < minAudioFadeDurationMS {
		return OperationPlan{}, AudioFadeParams{}, platform.NewAppError(CodeAudioFadeSourceTooShort, nil)
	}
	if params.FadeInMS < 0 || params.FadeOutMS < 0 {
		return OperationPlan{}, AudioFadeParams{}, platform.NewAppError(CodeAudioFadeInvalidParams, nil)
	}
	if params.FadeInMS == 0 && params.FadeOutMS == 0 {
		return OperationPlan{}, AudioFadeParams{}, platform.NewAppError(CodeAudioFadeUnchanged, nil)
	}
	if (params.FadeInMS > 0 && params.FadeInMS < minAudioFadeDurationMS) ||
		(params.FadeOutMS > 0 && params.FadeOutMS < minAudioFadeDurationMS) {
		return OperationPlan{}, AudioFadeParams{}, platform.NewAppError(CodeAudioFadeTooShort, nil)
	}
	if params.FadeInMS > params.SourceDurationMS-params.FadeOutMS {
		return OperationPlan{}, AudioFadeParams{}, platform.NewAppError(CodeAudioFadeOverlap, nil)
	}

	return OperationPlan{
		ExpectedDurationUS: params.SourceDurationMS * 1000,
		OutputKind:         "audio",
		// 占位非空文件名；BuildPlan 探测源容器后再确定实际输出扩展名
		OutputFileName: audioFadeWAVOutputFile,
		ArchiveSuffix:  formatAudioFadeArchiveSuffix(params.FadeInMS, params.FadeOutMS),
	}, params, nil
}

func buildAudioFadePlan(ctx context.Context, req PlanRequest) (ExecutionPlan, error) {
	if strings.TrimSpace(req.WorkDir) == "" {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	refs, err := frozenInputRefs(req.Inputs)
	if err != nil {
		return ExecutionPlan{}, err
	}
	params, err := decodeParams[AudioFadeParams](req.ParamsJSON)
	if err != nil {
		return ExecutionPlan{}, err
	}
	opPlan, canonical, err := validateAudioFadeParams(refs, params)
	if err != nil {
		return ExecutionPlan{}, err
	}
	sourcePath := req.Inputs[0].Path
	probed, err := probeAudioFadeSource(ctx, req.FFprobePath, sourcePath)
	if err != nil {
		return ExecutionPlan{}, err
	}
	if probed.audioIndex < 0 {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}

	effectiveDurationMS := probed.streamDurationMS
	if effectiveDurationMS <= 0 {
		effectiveDurationMS = probed.containerDurationMS
	}
	if effectiveDurationMS <= 0 {
		effectiveDurationMS = canonical.SourceDurationMS
	}
	if effectiveDurationMS < minAudioFadeDurationMS {
		return ExecutionPlan{}, platform.NewAppError(CodeAudioFadeSourceTooShort, nil)
	}
	if canonical.FadeInMS > effectiveDurationMS-canonical.FadeOutMS {
		return ExecutionPlan{}, platform.NewAppError(CodeAudioFadeOverlap, nil)
	}

	outputFile, outputFormat, codecArgs, ok := audioFadeOutputEncoding(probed.formatName, probed.codecName)
	if !ok {
		return ExecutionPlan{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}

	filterChain := buildAudioFadeFilterChain(canonical.FadeInMS, canonical.FadeOutMS, effectiveDurationMS)
	outputPath := filepath.Join(req.WorkDir, outputFile)

	args := []string{
		"-loglevel", "error",
		// -xerror 在解码遇损坏包时立即以非零码退出，避免提前 EOF 的损坏音频被静默放行
		"-xerror",
		"-i", sourcePath,
		"-map", "0:" + strconv.Itoa(probed.audioIndex),
		"-vn",
		"-af", filterChain,
	}
	args = append(args, codecArgs...)
	args = append(args, outputPath)

	state := audioFadeState{
		params:              canonical,
		effectiveDurationMS: effectiveDurationMS,
		outputFormat:        outputFormat,
	}
	return ExecutionPlan{
		Args:               args,
		OutputPath:         outputPath,
		ExpectedDurationUS: effectiveDurationMS * 1000,
		OutputKind:         opPlan.OutputKind,
		ArchiveSuffix:      opPlan.ArchiveSuffix,
		State:              state,
	}, nil
}

func finalizeAudioFade(
	_ context.Context,
	_ string,
	plan ExecutionPlan,
	prepared *asset.PreparedMedia,
) (OutputSpec, error) {
	if prepared == nil || prepared.Blob.Kind != "audio" || prepared.Asset.DurationMS <= 0 {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	state, ok := plan.State.(audioFadeState)
	if !ok || state.effectiveDurationMS <= 0 || state.outputFormat == "" {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	diff := state.effectiveDurationMS - prepared.Asset.DurationMS
	if diff < 0 {
		diff = -diff
	}
	if diff > audioFadeDurationToleranceMS(state.effectiveDurationMS) {
		return OutputSpec{}, platform.NewAppError(CodeLocalTranscodeFailed, nil)
	}
	payload := AudioFadeOutputParams{
		FadeInMS:         state.params.FadeInMS,
		FadeOutMS:        state.params.FadeOutMS,
		Curve:            audioFadeCurveTri,
		SourceDurationMS: state.effectiveDurationMS,
		OutputDurationMS: prepared.Asset.DurationMS,
		OutputFormat:     state.outputFormat,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return OutputSpec{}, fmt.Errorf("mediajob: marshal audio_fade params: %w", err)
	}
	return OutputSpec{
		OutputKind:    "audio",
		ArchiveSuffix: plan.ArchiveSuffix,
		ParamsJSON:    string(encoded),
	}, nil
}

type probedAudioSource struct {
	audioIndex          int
	codecName           string
	formatName          string
	streamDurationMS    int64
	containerDurationMS int64
}

func probeAudioFadeSource(ctx context.Context, ffprobePath, path string) (probedAudioSource, error) {
	if strings.TrimSpace(ffprobePath) == "" {
		ffprobePath = "ffprobe"
	}
	cmd := exec.CommandContext(ctx, ffprobePath, "-v", "error", "-show_streams", "-show_format", "-of", "json", path)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return probedAudioSource{}, ctxErr
		}
		if isExecutableMissing(err) {
			return probedAudioSource{}, platform.WrapAppError(CodeFFmpegNotFound, nil, err)
		}
		return probedAudioSource{}, platform.WrapAppError(CodeLocalTranscodeFailed, nil, fmt.Errorf("mediajob: ffprobe failed: %w", err))
	}
	var parsed struct {
		Format struct {
			FormatName string `json:"format_name"`
			Duration   string `json:"duration"`
		} `json:"format"`
		Streams []struct {
			Index       int    `json:"index"`
			CodecType   string `json:"codec_type"`
			CodecName   string `json:"codec_name"`
			Duration    string `json:"duration"`
			Disposition struct {
				AttachedPic int `json:"attached_pic"`
			} `json:"disposition"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(output, &parsed); err != nil {
		return probedAudioSource{}, platform.WrapAppError(CodeLocalTranscodeFailed, nil, fmt.Errorf("mediajob: parse ffprobe output: %w", err))
	}
	result := probedAudioSource{
		audioIndex:          -1,
		formatName:          strings.TrimSpace(parsed.Format.FormatName),
		containerDurationMS: parseAudioProbeDurationMS(parsed.Format.Duration),
	}
	for _, stream := range parsed.Streams {
		if stream.Disposition.AttachedPic == 1 {
			continue
		}
		if stream.CodecType == "audio" {
			result.audioIndex = stream.Index
			result.codecName = strings.TrimSpace(stream.CodecName)
			result.streamDurationMS = parseAudioProbeDurationMS(stream.Duration)
			break
		}
	}
	return result, nil
}

func parseAudioProbeDurationMS(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "N/A" {
		return 0
	}
	seconds, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds <= 0 {
		return 0
	}
	ms := int64(seconds * 1000)
	if ms <= 0 {
		return 1
	}
	return ms
}

func audioFadeOutputEncoding(formatName, codecName string) (outputFile, outputFormat string, args []string, ok bool) {
	switch formatName {
	case "wav":
		return audioFadeWAVOutputFile, "wav", []string{"-c:a", "pcm_s16le", "-f", "wav"}, true
	case "mp3":
		return "output.mp3", "mp3", []string{"-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3"}, true
	case "flac":
		return "output.flac", "flac", []string{"-c:a", "flac", "-f", "flac"}, true
	case "ogg":
		if codecName == "vorbis" {
			return "output.ogg", "ogg", []string{"-c:a", "libvorbis", "-q:a", "5", "-f", "ogg"}, true
		}
		return "output.ogg", "ogg", []string{"-c:a", "libopus", "-b:a", "128k", "-f", "ogg"}, true
	default:
		return "", "", nil, false
	}
}

func buildAudioFadeFilterChain(fadeInMS, fadeOutMS, effectiveDurationMS int64) string {
	filters := make([]string, 0, 2)
	if fadeInMS > 0 {
		filters = append(filters, fmt.Sprintf("afade=t=in:st=0:d=%s:curve=%s", formatMillisSeconds(fadeInMS), audioFadeCurveTri))
	}
	if fadeOutMS > 0 {
		fadeOutStartMS := effectiveDurationMS - fadeOutMS
		if fadeOutStartMS < 0 {
			fadeOutStartMS = 0
		}
		filters = append(filters, fmt.Sprintf("afade=t=out:st=%s:d=%s:curve=%s",
			formatMillisSeconds(fadeOutStartMS), formatMillisSeconds(fadeOutMS), audioFadeCurveTri))
	}
	return strings.Join(filters, ",")
}

func audioFadeDurationToleranceMS(effectiveDurationMS int64) int64 {
	tolerance := effectiveDurationMS / 2
	if tolerance < minAudioFadeDurationTolerance {
		tolerance = minAudioFadeDurationTolerance
	}
	if tolerance > maxAudioFadeDurationTolerance {
		tolerance = maxAudioFadeDurationTolerance
	}
	return tolerance
}

func formatAudioFadeArchiveSuffix(fadeInMS, fadeOutMS int64) string {
	return fmt.Sprintf("-fade-in%s-out%s", formatDurationToken(fadeInMS), formatDurationToken(fadeOutMS))
}
