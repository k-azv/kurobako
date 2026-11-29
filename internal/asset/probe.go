package asset

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	fps                       float64
}

// probeMedia checks metadata and decodes the first media segment before archiving.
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
			Width        int    `json:"width"`
			Height       int    `json:"height"`
			Disposition  struct {
				AttachedPic int `json:"attached_pic"`
			} `json:"disposition"`
			SideData []struct {
				Rotation float64 `json:"rotation"`
			} `json:"side_data_list"`
			Tags struct {
				Rotate string `json:"rotate"`
			} `json:"tags"`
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
		return media, invalidMediaf("invalid duration")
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
			rotation, _ := strconv.ParseFloat(stream.Tags.Rotate, 64)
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
		return media, invalidMediaf("container has no playable audio or video stream")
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
			return media, invalidMediaf("unsupported MP4 brand %q", result.Format.Tags.MajorBrand)
		}
		media.mimeType, media.extension = "video/mp4", ".mp4"
	case media.kind == "video" && strings.Contains(result.Format.FormatName, "webm"):
		hasDocType, docTypeErr := hasWebMDocType(path)
		if docTypeErr != nil {
			return media, docTypeErr
		}
		if !strings.EqualFold(filepath.Ext(fileName), ".webm") || !webmCompatible() || !hasDocType {
			return media, invalidMediaf("incompatible WebM container")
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
		return media, invalidMediaf("unsupported media container")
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
		return media, invalidMediaf("media contains no decodable frames")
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
		return invalidMediaWrap(operation, errors.Join(err, errors.New(strings.TrimSpace(diagnostics))))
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
