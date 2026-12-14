package generation

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"strconv"
	"strings"
)

type miniMaxTTSDriver struct {
	syncMediaOnlyDriver
}

type miniMaxTTSVoiceSetting struct {
	VoiceID string  `json:"voice_id"`
	Speed   float64 `json:"speed"`
	Emotion string  `json:"emotion,omitempty"`
}

type miniMaxTTSAudioSetting struct {
	Format string `json:"format"`
}

type miniMaxTTSRequest struct {
	Model                 string                 `json:"model"`
	Text                  string                 `json:"text"`
	Stream                bool                   `json:"stream"`
	OutputFormat          string                 `json:"output_format"`
	VoiceSetting          miniMaxTTSVoiceSetting `json:"voice_setting"`
	AudioSetting          miniMaxTTSAudioSetting `json:"audio_setting"`
	TextNormalizationMode string                 `json:"text_normalization_mode,omitempty"`
}

func (miniMaxTTSDriver) Submit(ctx context.Context, conn Connection, request ExecutionRequest) (SubmitResult, error) {
	v1 := miniMaxV1Base(conn.BaseURL)
	if v1 == "" {
		return SubmitResult{}, &TaskError{Code: "minimax_base_url_missing", Retryable: false}
	}
	compiledText, referenced, err := compileTextOnlyPrompt(request)
	if err != nil {
		return SubmitResult{}, err
	}
	text := joinCompiledExecutionText(compiledText, unreferencedExecutionText(request.Inputs, referenced))
	if text == "" {
		return SubmitResult{}, &TaskError{Code: "tts_text_missing", Retryable: false}
	}
	voiceID := strings.TrimSpace(request.Params["voice_id"])
	if voiceID == "" {
		return SubmitResult{}, &TaskError{Code: "tts_voice_missing", Retryable: false}
	}
	speed := 1.0
	if rawSpeed := strings.TrimSpace(request.Params["speed"]); rawSpeed != "" {
		parsed, err := strconv.ParseFloat(rawSpeed, 64)
		if err != nil || parsed <= 0 {
			return SubmitResult{}, &TaskError{Code: "invalid_speech_speed", Retryable: false}
		}
		speed = parsed
	}
	emotion := strings.TrimSpace(request.Params["emotion"])
	if emotion == "auto" {
		emotion = ""
	}
	format := strings.TrimSpace(request.Params["format"])
	if format == "" {
		format = "mp3"
	}
	normMode := ""
	if request.Params["english_normalization"] == "true" {
		normMode = "quality"
	}

	payload := miniMaxTTSRequest{
		Model:        conn.ModelID,
		Text:         text,
		Stream:       false,
		OutputFormat: "hex",
		VoiceSetting: miniMaxTTSVoiceSetting{
			VoiceID: voiceID,
			Speed:   speed,
			Emotion: emotion,
		},
		AudioSetting:          miniMaxTTSAudioSetting{Format: format},
		TextNormalizationMode: normMode,
	}

	var parsed struct {
		Data *struct {
			Audio string `json:"audio"`
		} `json:"data"`
	}
	if err := doMiniMaxJSONRequestWithLimit(ctx, conn, miniMaxStageSubmit, http.MethodPost, v1+"/t2a_v2", payload, miniMaxScopeDefault, miniMaxInlineMediaResponseLimit, &parsed); err != nil {
		return SubmitResult{}, err
	}
	audio := ""
	if parsed.Data != nil {
		audio = parsed.Data.Audio
	}
	output, err := resolveMiniMaxAudioOutput(ctx, conn, audio, "speech."+format)
	if err != nil {
		return SubmitResult{}, err
	}
	return SubmitResult{Mode: SubmitModeSyncMedia, Output: output}, nil
}

type miniMaxMusicDriver struct {
	syncMediaOnlyDriver
}

type miniMaxMusicAudioSetting struct {
	Format     string `json:"format"`
	SampleRate int    `json:"sample_rate"`
	Bitrate    int    `json:"bitrate"`
}

type miniMaxMusicRequest struct {
	Model           string                   `json:"model"`
	Prompt          string                   `json:"prompt,omitempty"`
	Lyrics          string                   `json:"lyrics,omitempty"`
	IsInstrumental  *bool                    `json:"is_instrumental,omitempty"`
	LyricsOptimizer *bool                    `json:"lyrics_optimizer,omitempty"`
	Stream          bool                     `json:"stream"`
	OutputFormat    string                   `json:"output_format"`
	AudioSetting    miniMaxMusicAudioSetting `json:"audio_setting"`
}

func (miniMaxMusicDriver) Submit(ctx context.Context, conn Connection, request ExecutionRequest) (SubmitResult, error) {
	v1 := miniMaxV1Base(conn.BaseURL)
	if v1 == "" {
		return SubmitResult{}, &TaskError{Code: "minimax_base_url_missing", Retryable: false}
	}

	instrumental := request.Params["instrumental"] == "true"
	compiledStyle, referenced, err := compileTextOnlyPrompt(request)
	if err != nil {
		return SubmitResult{}, err
	}
	stylePrompt := strings.TrimSpace(compiledStyle)
	lyricsText := unreferencedExecutionText(request.Inputs, referenced)

	format := strings.TrimSpace(request.Params["format"])
	if format == "" {
		format = "mp3"
	}
	sampleRate := 44100
	if rawRate := strings.TrimSpace(request.Params["sample_rate"]); rawRate != "" {
		parsed, err := strconv.Atoi(rawRate)
		if err != nil || parsed <= 0 {
			return SubmitResult{}, &TaskError{Code: "invalid_sample_rate", Retryable: false}
		}
		sampleRate = parsed
	}
	bitrate := 256000
	if rawBitrate := strings.TrimSpace(request.Params["bitrate"]); rawBitrate != "" {
		parsed, err := strconv.Atoi(rawBitrate)
		if err != nil || parsed <= 0 {
			return SubmitResult{}, &TaskError{Code: "invalid_bitrate", Retryable: false}
		}
		bitrate = parsed
	}

	payload := miniMaxMusicRequest{
		Model:        conn.ModelID,
		Stream:       false,
		OutputFormat: "hex",
		AudioSetting: miniMaxMusicAudioSetting{
			Format:     format,
			SampleRate: sampleRate,
			Bitrate:    bitrate,
		},
	}

	isLegacy := conn.ModelID == "music-2.0" || conn.ModelID == "music-2.5"
	if isLegacy {
		if instrumental {
			return SubmitResult{}, &TaskError{Code: "music_instrumental_unsupported", Retryable: false}
		}
		if lyricsText == "" {
			return SubmitResult{}, &TaskError{Code: "music_lyrics_required_for_model", Retryable: false}
		}
		payload.Prompt = stylePrompt
		payload.Lyrics = lyricsText
	} else {
		if instrumental {
			merged := joinNonEmptyLines(stylePrompt, lyricsText)
			if merged == "" {
				return SubmitResult{}, &TaskError{Code: "music_instrumental_prompt_missing", Retryable: false}
			}
			isTrue := true
			payload.IsInstrumental = &isTrue
			payload.Prompt = merged
		} else if lyricsText != "" {
			payload.Prompt = stylePrompt
			payload.Lyrics = lyricsText
		} else {
			if stylePrompt == "" {
				return SubmitResult{}, &TaskError{Code: "music_prompt_or_lyrics_missing", Retryable: false}
			}
			optTrue := true
			payload.Prompt = stylePrompt
			payload.LyricsOptimizer = &optTrue
		}
	}

	var parsed struct {
		Data *struct {
			Audio string `json:"audio"`
		} `json:"data"`
	}
	if err := doMiniMaxJSONRequestWithLimit(ctx, conn, miniMaxStageSubmit, http.MethodPost, v1+"/music_generation", payload, miniMaxScopeMusic, miniMaxInlineMediaResponseLimit, &parsed); err != nil {
		return SubmitResult{}, err
	}
	audio := ""
	if parsed.Data != nil {
		audio = parsed.Data.Audio
	}
	output, err := resolveMiniMaxAudioOutput(ctx, conn, audio, "music."+format)
	if err != nil {
		return SubmitResult{}, err
	}
	return SubmitResult{Mode: SubmitModeSyncMedia, Output: output}, nil
}

func joinNonEmptyLines(parts ...string) string {
	filtered := make([]string, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed != "" {
			filtered = append(filtered, trimmed)
		}
	}
	return strings.Join(filtered, "\n")
}

func resolveMiniMaxAudioOutput(ctx context.Context, conn Connection, audio, fallbackName string) (*MediaOutput, error) {
	trimmed := strings.TrimSpace(audio)
	if trimmed == "" {
		return nil, &TaskError{Code: "empty_audio_output", Retryable: false}
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		return downloadMediaURL(ctx, conn, trimmed, fallbackName, true)
	}
	decoded, err := decodeHexMedia(trimmed)
	if err != nil {
		return nil, err
	}
	return &MediaOutput{
		Body:    io.NopCloser(bytes.NewReader(decoded)),
		Name:    fallbackName,
		Release: func() {},
	}, nil
}
