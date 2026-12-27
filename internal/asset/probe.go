package asset

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

type probedMedia struct {
	kind, mimeType, extension string
	width, height             int
	duration                  int64
	videoDuration             int64
	fps                       float64
}

func probeMedia(ctx context.Context, path, fileName string) (media probedMedia, err error) {
	probe := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path)
	var probeDiagnostics bytes.Buffer
	probe.Stderr = &probeDiagnostics
	output, err := probe.Output()
	if ctxErr := ctx.Err(); ctxErr != nil {
		return media, ctxErr
	}
	if err != nil {
		return media, classifyMediaToolFailure(ctx, "probe media", err, probeDiagnostics.String())
	}
	var result struct {
		Streams []struct {
			Index        int    `json:"index"`
			CodecType    string `json:"codec_type"`
			CodecName    string `json:"codec_name"`
			AvgFrameRate string `json:"avg_frame_rate"`
			RFrameRate   string `json:"r_frame_rate"`
			StartTime    string `json:"start_time"`
			Duration     string `json:"duration"`
			Width        int    `json:"width"`
			Height       int    `json:"height"`
			Disposition  struct {
				AttachedPic int `json:"attached_pic"`
			} `json:"disposition"`
			SideData []struct {
				Rotation float64 `json:"rotation"`
			} `json:"side_data_list"`
			Tags map[string]string `json:"tags"`
		}
		Format struct {
			FormatName string `json:"format_name"`
			Duration   string `json:"duration"`
			Tags       struct {
				MajorBrand string `json:"major_brand"`
			} `json:"tags"`
		}
	}
	if err = json.Unmarshal(output, &result); err != nil {
		return media, fmt.Errorf("asset: parse probe output: %w", err)
	}
	seconds, parseErr := strconv.ParseFloat(result.Format.Duration, 64)
	if parseErr != nil || seconds <= 0 {
		return media, invalidMediaError("invalid_media_duration", nil, nil)
	}
	media.duration = int64(seconds * 1000)
	streamIndex := -1
	for _, stream := range result.Streams {
		if stream.Disposition.AttachedPic == 1 {
			continue
		}
		if stream.CodecType == "video" && stream.Width > 0 && stream.Height > 0 {
			media.kind, media.width, media.height = "video", stream.Width, stream.Height
			media.fps = parseFrameRate(stream.AvgFrameRate)
			if media.fps == 0 {
				media.fps = parseFrameRate(stream.RFrameRate)
			}
			media.videoDuration = resolveProbeVideoDurationMS(stream.Duration, stream.StartTime, stream.Tags, media.duration)
			rotation, _ := strconv.ParseFloat(lookupProbeTag(stream.Tags, "rotate"), 64)
			for _, sideData := range stream.SideData {
				rotation = sideData.Rotation
			}
			if rotation == 90 || rotation == -90 || rotation == 270 || rotation == -270 {
				media.width, media.height = media.height, media.width
			}
			streamIndex = stream.Index
			break
		}
		if stream.CodecType == "audio" {
			if media.kind == "" {
				media.kind, streamIndex = "audio", stream.Index
			}
		}
	}
	if streamIndex < 0 || media.kind == "" {
		return media, invalidMediaError("media_no_playable_stream", nil, nil)
	}
	webmCompatible := func() bool {
		found := false
		for _, stream := range result.Streams {
			if stream.Disposition.AttachedPic == 1 {
				continue
			}
			switch stream.CodecType {
			case "video":
				if stream.CodecName != "vp8" && stream.CodecName != "vp9" && stream.CodecName != "av1" {
					return false
				}
			case "audio":
				if stream.CodecName != "opus" && stream.CodecName != "vorbis" {
					return false
				}
			default:
				return false
			}
			found = true
		}
		return found
	}
	switch {
	case media.kind == "video" && strings.Contains(result.Format.FormatName, "mp4"):
		if !isMP4MajorBrand(result.Format.Tags.MajorBrand) {
			return media, invalidMediaError("unsupported_media_format", nil, nil)
		}
		media.mimeType, media.extension = "video/mp4", ".mp4"
	case media.kind == "video" && strings.Contains(result.Format.FormatName, "webm"):
		hasDocType, docTypeErr := hasWebMDocType(path)
		if docTypeErr != nil {
			return media, docTypeErr
		}
		if !strings.EqualFold(filepath.Ext(fileName), ".webm") || !webmCompatible() || !hasDocType {
			return media, invalidMediaError("unsupported_media_format", nil, nil)
		}
		media.mimeType, media.extension = "video/webm", ".webm"
	case media.kind == "audio" && result.Format.FormatName == "wav":
		media.mimeType, media.extension = "audio/wav", ".wav"
	case media.kind == "audio" && result.Format.FormatName == "mp3":
		media.mimeType, media.extension = "audio/mpeg", ".mp3"
	case media.kind == "audio" && result.Format.FormatName == "ogg":
		media.mimeType, media.extension = "audio/ogg", ".ogg"
	case media.kind == "audio" && result.Format.FormatName == "flac":
		media.mimeType, media.extension = "audio/flac", ".flac"
	default:
		return media, invalidMediaError("unsupported_media_format", nil, nil)
	}
	// A valid container can describe streams whose payload is missing or corrupt.
	command := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-xerror", "-err_detect", "explode", "-i", path, "-map", "0:"+strconv.Itoa(streamIndex), "-t", "0.1", "-progress", "pipe:1", "-f", "null", "-")
	var diagnostics bytes.Buffer
	command.Stderr = &diagnostics
	output, err = command.Output()
	if ctxErr := ctx.Err(); ctxErr != nil {
		return media, ctxErr
	}
	if err != nil {
		return media, classifyMediaToolFailure(ctx, "decode media", err, diagnostics.String())
	}
	sawNumeric := false
	sawPositive := false
	sawInvalid := false
	sawEnd := false
	for _, line := range strings.Split(string(output), "\n") {
		if value, ok := strings.CutPrefix(line, "out_time_us="); ok {
			value = strings.TrimSpace(value)
			if value == "N/A" {
				continue
			}
			elapsed, parseErr := strconv.ParseInt(value, 10, 64)
			if parseErr != nil || elapsed < 0 {
				sawInvalid = true
				continue
			}
			if elapsed > 0 {
				sawPositive = true
				continue
			}
			sawNumeric = true
		}
		if strings.TrimSpace(line) == "progress=end" {
			sawEnd = true
		}
	}
	if sawPositive {
		return media, nil
	}
	if sawInvalid {
		return media, fmt.Errorf("asset: ffmpeg progress output is invalid")
	}
	if sawNumeric && sawEnd {
		return media, invalidMediaError("media_decode_failed", nil, nil)
	}
	return media, fmt.Errorf("asset: ffmpeg progress output is incomplete")
}

func classifyMediaToolFailure(ctx context.Context, operation string, err error, diagnostics string) error {
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && !exitErr.Exited() {
		return fmt.Errorf("asset: %s: %w", operation, err)
	}
	if errors.As(err, &exitErr) && isInvalidMediaDiagnostic(diagnostics) {
		return invalidMediaError("media_decode_failed", nil, errors.Join(err, errors.New(strings.TrimSpace(diagnostics))))
	}
	return fmt.Errorf("asset: %s: %w: %s", operation, err, strings.TrimSpace(diagnostics))
}

func isInvalidMediaDiagnostic(diagnostics string) bool {
	diagnostics = strings.ToLower(strings.TrimSpace(diagnostics))
	if diagnostics == "" {
		return false
	}
	for _, preserved := range []string{
		"input/output error",
		"permission denied",
		"no such file or directory",
		"operation not permitted",
		"resource temporarily unavailable",
	} {
		if strings.Contains(diagnostics, preserved) {
			return false
		}
	}
	for _, marker := range []string{
		"invalid data found when processing input",
		"moov atom not found",
		"could not find codec parameters",
		"invalid nal unit",
	} {
		if strings.Contains(diagnostics, marker) {
			return true
		}
	}
	return false
}

func parseFrameRate(value string) float64 {
	numerator, denominator, isFraction := strings.Cut(strings.TrimSpace(value), "/")
	if !isFraction {
		fps, err := strconv.ParseFloat(numerator, 64)
		if err != nil || fps <= 0 {
			return 0
		}
		return fps
	}
	top, topErr := strconv.ParseFloat(numerator, 64)
	bottom, bottomErr := strconv.ParseFloat(denominator, 64)
	if topErr != nil || bottomErr != nil || top <= 0 || bottom <= 0 {
		return 0
	}
	return top / bottom
}

func isMP4MajorBrand(brand string) bool {
	brand = strings.ToLower(strings.TrimSpace(brand))
	if brand == "" {
		return false
	}
	for _, prefix := range []string{"qt", "3gp", "3g2", "m4a", "m4b", "m4p"} {
		if strings.HasPrefix(brand, prefix) {
			return false
		}
	}
	return true
}

func hasWebMDocType(path string) (bool, error) {
	file, err := os.Open(path)
	if err != nil {
		return false, fmt.Errorf("asset: inspect WebM header: %w", err)
	}
	defer file.Close()
	header := make([]byte, 128)
	size, err := io.ReadFull(file, header)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
		return false, fmt.Errorf("asset: read WebM header: %w", err)
	}
	header = header[:size]
	offset := bytes.Index(header, []byte{0x42, 0x82})
	if offset < 0 || offset+2 >= len(header) {
		return false, nil
	}
	documentSize, sizeLength, ok := readEBMLVint(header[offset+2:])
	if !ok || sizeLength >= len(header)-offset-2 || documentSize > uint64(len(header)-offset-2-sizeLength) {
		return false, nil
	}
	start := offset + 2 + sizeLength
	return string(header[start:start+int(documentSize)]) == "webm", nil
}

func readEBMLVint(value []byte) (uint64, int, bool) {
	if len(value) == 0 {
		return 0, 0, false
	}
	mask := byte(0x80)
	length := 1
	for length <= 8 && value[0]&mask == 0 {
		mask >>= 1
		length++
	}
	if length > 8 || len(value) < length {
		return 0, 0, false
	}
	result := uint64(value[0] & (mask - 1))
	for _, current := range value[1:length] {
		result = result<<8 | uint64(current)
	}
	return result, length, true
}

func resolveProbeVideoDurationMS(rawDuration, rawStartTime string, tags map[string]string, fallbackMS int64) int64 {
	if durMS := ParseProbeStreamDurationMS(rawDuration, rawStartTime, tags); durMS > 0 {
		return durMS
	}
	return fallbackMS
}

// ParseProbeSignedTimeMS parses a signed ffprobe timestamp in seconds into milliseconds, returning 0 on empty/invalid values.
func ParseProbeSignedTimeMS(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "N/A" {
		return 0
	}
	seconds, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
		return 0
	}
	return int64(math.Round(seconds * 1000))
}

// ParseProbeStreamDurationMS parses ffprobe stream duration, falling back to stream.tags.DURATION (deducting positive start_time) for WebM/Matroska streams without stream.duration.
func ParseProbeStreamDurationMS(rawDuration, rawStartTime string, tags map[string]string) int64 {
	if durMS := parseProbeDurationSecondsMS(rawDuration); durMS > 0 {
		return durMS
	}
	tagDurMS := parseProbeDurationTagMS(tags)
	if tagDurMS <= 0 {
		return 0
	}
	// Matroska/WebM 在 stream.tags.DURATION 写入的是流结束时间戳而非净时长；移除偏移扣除会导致带正 start_time 的 WebM 虚增流时长并与 MP4 stream.duration 口径偏离
	// 守卫测试：TestVideoStreamDurationProbingAndPersistence、TestVideoSpeedWebMMismatchedStreamDuration
	if startMS := ParseProbeSignedTimeMS(rawStartTime); startMS > 0 && tagDurMS > startMS {
		tagDurMS -= startMS
	}
	return tagDurMS
}

func lookupProbeTag(tags map[string]string, key string) string {
	for k, v := range tags {
		if strings.EqualFold(k, key) {
			return v
		}
	}
	return ""
}

func parseProbeDurationSecondsMS(raw string) int64 {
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

func parseProbeDurationTagMS(tags map[string]string) int64 {
	raw := strings.TrimSpace(lookupProbeTag(tags, "duration"))
	if raw == "" || raw == "N/A" {
		return 0
	}
	if direct := parseProbeDurationSecondsMS(raw); direct > 0 {
		return direct
	}
	parts := strings.Split(raw, ":")
	if len(parts) != 3 {
		return 0
	}
	hours, errH := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	minutes, errM := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	seconds, errS := strconv.ParseFloat(strings.TrimSpace(parts[2]), 64)
	if errH != nil || errM != nil || errS != nil ||
		math.IsNaN(hours) || math.IsInf(hours, 0) || hours < 0 ||
		math.IsNaN(minutes) || math.IsInf(minutes, 0) || minutes < 0 || minutes >= 60 ||
		math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 || seconds >= 60 {
		return 0
	}
	total := hours*3600 + minutes*60 + seconds
	if total <= 0 {
		return 0
	}
	return int64(math.Round(total * 1000))
}
