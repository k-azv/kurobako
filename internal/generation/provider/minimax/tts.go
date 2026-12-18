package minimax

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

type ttsProtocol struct{}

func (*ttsProtocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: namespaceID, NamespaceName: namespaceName, ProtocolID: protocolTTS,
		DisplayName: "MiniMax TTS", EndpointPath: "/v1/t2a_v2", NodeKind: generation.NodeKindAudio,
		CommonCapabilities: ttsCommonCapabilities(),
	}
}

type ttsVoiceSetting struct {
	VoiceID string  `json:"voice_id"`
	Speed   float64 `json:"speed"`
	Vol     float64 `json:"vol"`
	Pitch   int     `json:"pitch"`
	Emotion string  `json:"emotion,omitempty"`
}

type ttsAudioSetting struct {
	Format     string `json:"format"`
	SampleRate int    `json:"sample_rate"`
	Bitrate    int    `json:"bitrate"`
}

type ttsRequest struct {
	Model                 string          `json:"model"`
	Text                  string          `json:"text"`
	Stream                bool            `json:"stream"`
	OutputFormat          string          `json:"output_format"`
	VoiceSetting          ttsVoiceSetting `json:"voice_setting"`
	AudioSetting          ttsAudioSetting `json:"audio_setting"`
	TextNormalizationMode string          `json:"text_normalization_mode,omitempty"`
}

func (*ttsProtocol) Submit(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
	base := v1Base(conn.BaseURL)
	if base == "" {
		return generation.SubmitOutcome{}, localTaskError("minimax_base_url_missing", nil)
	}
	text, err := generation.CompileTextPrompt(req.Prompt, req.Inputs)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	if strings.TrimSpace(text) == "" {
		return generation.SubmitOutcome{}, localTaskError("tts_text_missing", nil)
	}
	voiceID, err := req.Params.String(generation.ParamKeyVoiceID)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	voiceID = strings.TrimSpace(voiceID)
	if voiceID == "" {
		return generation.SubmitOutcome{}, localTaskError("tts_voice_missing", nil)
	}
	speed, err := req.Params.Float64(generation.ParamKeySpeed)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	volume, err := req.Params.Float64(generation.ParamKeyVolume)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	pitch, err := req.Params.Int(generation.ParamKeyPitch)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	emotion, err := req.Params.String(paramEmotion)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	emotion = strings.TrimSpace(emotion)
	if emotion == "auto" {
		emotion = ""
	}
	format, err := req.Params.String(generation.ParamKeyAudioFormat)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	format = strings.TrimSpace(format)
	sampleRate, err := req.Params.Int(generation.ParamKeySampleRate)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	bitrate, err := req.Params.Int(generation.ParamKeyBitrate)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	englishNormalization, err := req.Params.Bool(paramEnglishNormalization)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	normalizationMode := ""
	if englishNormalization {
		normalizationMode = "quality"
	}
	payload := ttsRequest{
		Model: req.ModelID, Text: text, Stream: false, OutputFormat: "hex",
		VoiceSetting:          ttsVoiceSetting{VoiceID: voiceID, Speed: speed, Vol: volume, Pitch: pitch, Emotion: emotion},
		AudioSetting:          ttsAudioSetting{Format: format, SampleRate: sampleRate, Bitrate: bitrate},
		TextNormalizationMode: normalizationMode,
	}
	var parsed struct {
		Data *struct {
			Audio string `json:"audio"`
		} `json:"data"`
	}
	if err := doJSONRequest(ctx, conn, stageSubmit, http.MethodPost, base+"/t2a_v2", payload, maxInlineMediaResponseBytes, &parsed, requestOptions{}); err != nil {
		return generation.SubmitOutcome{}, err
	}
	audio := ""
	if parsed.Data != nil {
		audio = parsed.Data.Audio
	}
	direct, err := resolveAudioOutput(audio, "speech."+format, format)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	return generation.SubmitOutcome{Direct: direct}, nil
}

type voiceItem struct {
	VoiceID     string          `json:"voice_id"`
	VoiceName   string          `json:"voice_name"`
	Description json.RawMessage `json:"description"`
}

func decodeVoiceDescription(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var single string
	if json.Unmarshal(trimmed, &single) == nil {
		return strings.TrimSpace(single)
	}
	var parts []string
	if json.Unmarshal(trimmed, &parts) == nil {
		cleaned := make([]string, 0, len(parts))
		for _, part := range parts {
			if value := strings.TrimSpace(part); value != "" {
				cleaned = append(cleaned, value)
			}
		}
		return strings.Join(cleaned, " / ")
	}
	return ""
}

func (*ttsProtocol) ListOptions(ctx context.Context, conn generation.Connection, _ string, paramKey string) ([]generation.ParamOption, error) {
	if paramKey != generation.ParamKeyVoiceID {
		return nil, nil
	}
	base := v1Base(conn.BaseURL)
	if base == "" {
		return nil, localTaskError("minimax_base_url_missing", nil)
	}
	var parsed struct {
		SystemVoice     []voiceItem `json:"system_voice"`
		VoiceCloning    []voiceItem `json:"voice_cloning"`
		VoiceGeneration []voiceItem `json:"voice_generation"`
	}
	if err := doJSONRequest(ctx, conn, stageOptions, http.MethodPost, base+"/get_voice", map[string]string{"voice_type": "all"}, maxResponseBytes, &parsed, requestOptions{}); err != nil {
		return nil, err
	}
	seen := map[string]struct{}{}
	options := []generation.ParamOption{}
	for _, group := range [][]voiceItem{parsed.SystemVoice, parsed.VoiceCloning, parsed.VoiceGeneration} {
		for _, item := range group {
			voiceID := strings.TrimSpace(item.VoiceID)
			if voiceID == "" {
				continue
			}
			if _, exists := seen[voiceID]; exists {
				continue
			}
			seen[voiceID] = struct{}{}
			label := strings.TrimSpace(item.VoiceName)
			if label == "" {
				label = decodeVoiceDescription(item.Description)
			}
			if label == "" {
				label = voiceID
			}
			options = append(options, generation.ParamOption{Value: voiceID, Label: label})
		}
	}
	return options, nil
}
