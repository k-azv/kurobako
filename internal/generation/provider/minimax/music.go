package minimax

import (
	"context"
	"net/http"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

type musicProtocol struct{}

func (*musicProtocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace: namespaceID, NamespaceName: namespaceName, ProtocolID: protocolMusic,
		DisplayName: "MiniMax Music", EndpointPath: "/v1/music_generation", NodeKind: generation.NodeKindAudio,
		CommonCapabilities: musicCommonCapabilities(),
	}
}

func (*musicProtocol) ValidateExtra(_ context.Context, req generation.ExtraValidationRequest) []generation.ValidationIssue {
	hasPrompt, hasLyrics := textContentPresence(req.Prompt, req.Inputs)
	addIssue := func(code string) []generation.ValidationIssue {
		return []generation.ValidationIssue{{Severity: "error", Code: code, Field: "prompt"}}
	}
	if req.Params.Declared(paramInstrumental) {
		instrumental, err := req.Params.Bool(paramInstrumental)
		if err != nil {
			return nil
		}
		if !hasPrompt && !hasLyrics {
			if instrumental {
				return addIssue("music_instrumental_prompt_missing")
			}
			return addIssue("music_prompt_or_lyrics_missing")
		}
		return nil
	}
	if !hasLyrics {
		return addIssue("music_lyrics_required_for_model")
	}
	return nil
}

func textContentPresence(prompt []generation.PromptToken, inputs []generation.Input) (hasPrompt, hasLyrics bool) {
	referenced := map[string]bool{}
	for _, token := range prompt {
		if token.Type == generation.PromptTokenTypeRef && token.SlotID != "" {
			referenced[token.SlotID] = true
		}
	}
	hasPrompt = generation.PromptTokensHasText(prompt)
	for _, input := range inputs {
		if input.Kind != generation.NodeKindText || input.Empty {
			continue
		}
		if input.SlotID != "" && referenced[input.SlotID] {
			hasPrompt = true
			continue
		}
		hasLyrics = true
	}
	return hasPrompt, hasLyrics
}

type musicAudioSetting struct {
	Format     string `json:"format"`
	SampleRate int    `json:"sample_rate"`
	Bitrate    int    `json:"bitrate"`
}

type musicRequest struct {
	Model           string            `json:"model"`
	Prompt          string            `json:"prompt,omitempty"`
	Lyrics          string            `json:"lyrics,omitempty"`
	IsInstrumental  *bool             `json:"is_instrumental,omitempty"`
	LyricsOptimizer *bool             `json:"lyrics_optimizer,omitempty"`
	Stream          bool              `json:"stream"`
	OutputFormat    string            `json:"output_format"`
	AudioSetting    musicAudioSetting `json:"audio_setting"`
}

func splitTextPrompt(prompt []asset.ArchivedPromptToken, inputs []generation.MediaInput) (stylePrompt, lyrics string, err error) {
	referenced := map[int]bool{}
	for _, token := range prompt {
		if token.Type == asset.ArchivedPromptTokenTypeRef && token.SlotIndex != nil {
			referenced[*token.SlotIndex] = true
		}
	}
	referencedInputs := make([]generation.MediaInput, 0, len(inputs))
	for _, input := range inputs {
		if referenced[input.SlotIndex] {
			referencedInputs = append(referencedInputs, input)
		}
	}
	compiled, err := generation.CompileTextPrompt(prompt, referencedInputs)
	if err != nil {
		return "", "", err
	}
	lyricsParts := make([]string, 0, len(inputs))
	for _, input := range inputs {
		if input.Kind != generation.NodeKindText || referenced[input.SlotIndex] {
			continue
		}
		if text := strings.TrimSpace(input.Text); text != "" {
			lyricsParts = append(lyricsParts, text)
		}
	}
	return strings.TrimSpace(compiled), strings.Join(lyricsParts, "\n"), nil
}

func joinNonEmptyLines(parts ...string) string {
	filtered := make([]string, 0, len(parts))
	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			filtered = append(filtered, trimmed)
		}
	}
	return strings.Join(filtered, "\n")
}

func (*musicProtocol) Submit(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
	base := v1Base(conn.BaseURL)
	if base == "" {
		return generation.SubmitOutcome{}, localTaskError("minimax_base_url_missing", nil)
	}
	stylePrompt, lyricsText, err := splitTextPrompt(req.Prompt, req.Inputs)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	lyricsText = strings.TrimSpace(lyricsText)
	hasInstrumentalParam := req.Params.Declared(paramInstrumental)
	instrumental := false
	if hasInstrumentalParam {
		instrumental, err = req.Params.Bool(paramInstrumental)
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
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
	payload := musicRequest{
		Model: req.ModelID, Stream: false, OutputFormat: "hex",
		AudioSetting: musicAudioSetting{Format: format, SampleRate: sampleRate, Bitrate: bitrate},
	}
	if !hasInstrumentalParam {
		if lyricsText == "" {
			return generation.SubmitOutcome{}, localTaskError("music_lyrics_required_for_model", nil)
		}
		payload.Prompt = stylePrompt
		payload.Lyrics = lyricsText
	} else if instrumental {
		merged := joinNonEmptyLines(stylePrompt, lyricsText)
		if merged == "" {
			return generation.SubmitOutcome{}, localTaskError("music_instrumental_prompt_missing", nil)
		}
		trueValue := true
		payload.IsInstrumental = &trueValue
		payload.Prompt = merged
	} else if lyricsText != "" {
		payload.Prompt = stylePrompt
		payload.Lyrics = lyricsText
	} else {
		if stylePrompt == "" {
			return generation.SubmitOutcome{}, localTaskError("music_prompt_or_lyrics_missing", nil)
		}
		trueValue := true
		payload.Prompt = stylePrompt
		payload.LyricsOptimizer = &trueValue
	}

	var parsed struct {
		Data *struct {
			Audio string `json:"audio"`
		} `json:"data"`
	}
	if err := doJSONRequest(ctx, conn, stageSubmit, http.MethodPost, base+"/music_generation", payload, maxInlineMediaResponseBytes, &parsed, requestOptions{scope: scopeMusic}); err != nil {
		return generation.SubmitOutcome{}, err
	}
	audio := ""
	if parsed.Data != nil {
		audio = parsed.Data.Audio
	}
	direct, err := resolveAudioOutput(audio, "music."+format, format)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	return generation.SubmitOutcome{Direct: direct}, nil
}
