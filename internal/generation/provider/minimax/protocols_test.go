package minimax_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

var samplePNGBytes = []byte("\x89PNG\r\n\x1a\nsample-png")

func imageMediaInput(slot int, role string) generation.MediaInput {
	return generation.MediaInput{
		SlotIndex: slot, Role: role, Kind: generation.NodeKindImage, Name: "ref.png",
		Open: func(context.Context) (io.ReadCloser, error) {
			return io.NopCloser(bytes.NewReader(samplePNGBytes)), nil
		},
	}
}

func TestProtocolOptionalCapabilities(t *testing.T) {
	t.Parallel()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	protocolOf := func(binding string) generation.MediaProtocol {
		return resolveMedia(t, reg, binding).Protocol
	}
	videoV2 := protocolOf("protocol/minimax/video-v2")
	if _, ok := videoV2.(generation.AsyncPoller); !ok {
		t.Fatal("video-v2 must implement AsyncPoller")
	}
	canceller, ok := videoV2.(generation.TaskCanceller)
	if !ok || canceller.CancelCapability() != generation.CancelCapabilityQueuedOnly {
		t.Fatalf("video-v2 canceller = %v/%v", canceller, ok)
	}
	if _, ok := videoV2.(generation.ExtraValidator); !ok {
		t.Fatal("video-v2 must implement ExtraValidator")
	}
	support := videoV2.Spec().UploadSupport
	if len(support) != 1 || support[0].Purpose != "video_generation_input" || support[0].Required ||
		!slices.Equal(support[0].InputKinds, []string{"image", "video", "audio"}) ||
		support[0].MaxBytes["image"] != 30<<20 || support[0].MaxBytes["video"] != 50<<20 || support[0].MaxBytes["audio"] != 15<<20 {
		t.Fatalf("video-v2 upload support = %+v", support)
	}

	videoV1 := protocolOf("protocol/minimax/video-v1")
	if _, ok := videoV1.(generation.AsyncPoller); !ok {
		t.Fatal("video-v1 must implement AsyncPoller")
	}
	if _, ok := videoV1.(generation.TaskCanceller); ok {
		t.Fatal("video-v1 must not implement TaskCanceller")
	}
	if _, ok := protocolOf("protocol/minimax/image").(generation.ExtraValidator); !ok {
		t.Fatal("image must implement ExtraValidator")
	}
	if _, ok := protocolOf("protocol/minimax/image").(generation.AsyncPoller); ok {
		t.Fatal("image must not implement AsyncPoller")
	}
	if _, ok := protocolOf("protocol/minimax/image-v1").(generation.AsyncPoller); ok {
		t.Fatal("image-v1 must not implement AsyncPoller")
	}
	if _, ok := protocolOf("protocol/minimax/tts").(generation.DynamicOptionSource); !ok {
		t.Fatal("tts must implement DynamicOptionSource")
	}
	if _, ok := protocolOf("protocol/minimax/music").(generation.ExtraValidator); !ok {
		t.Fatal("music must implement ExtraValidator")
	}
}

func TestImageProtocolsSubmitDirectOutputsWithoutDownload(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)

	t.Run("H3 text-to-image URL", func(t *testing.T) {
		t.Parallel()
		resolved := resolveMedia(t, reg, "protocol/minimax/image")
		var responseURL string
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			responseURL = "http://" + request.Host + "/out.png"
			writeJSON(writer, `{"data":[{"url":"`+responseURL+`"}]}`)
		})
		req := generation.SubmitRequest{
			ModelID: "MiniMax-H3-Image", InputMode: "text-to-image",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("draw a cat")},
			Params: generation.NewParamReader(resolved.Capabilities, "text-to-image", map[string]string{paramKeyDisablePromptEnhanced: "true"}),
		}
		outcome, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		if err != nil || outcome.Direct == nil || outcome.Direct.Body != nil || outcome.Direct.URL != responseURL {
			t.Fatalf("outcome=%+v err=%v", outcome, err)
		}
		requests := log.snapshot()
		if len(requests) != 1 || requests[0].Method != http.MethodPost || requests[0].Path != "/v1/images/generations" {
			t.Fatalf("requests = %+v", requests)
		}
		root := decodeJSONMap(t, requests[0].Body)
		if root["model"] != "MiniMax-H3-Image" || root["prompt"] != "draw a cat" || root["area"] != "2K" ||
			root["aspect_ratio"] != "16:9" || root["disable_prompt_enhanced"] != true || root["response_format"] != "url" {
			t.Fatalf("payload = %#v", root)
		}
		if jsonKeyExists(requests[0].Body, "aigc_watermark") {
			t.Fatalf("payload must not contain aigc_watermark: %s", requests[0].Body)
		}
	})

	t.Run("H3 reference edits omits hidden parameter", func(t *testing.T) {
		t.Parallel()
		resolved := resolveMedia(t, reg, "protocol/minimax/image")
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			writeJSON(writer, `{"data":[{"url":"http://`+request.Host+`/edit.png"}]}`)
		})
		req := generation.SubmitRequest{
			ModelID: "MiniMax-H3-Image", InputMode: "reference",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("edit it")},
			Params: generation.NewParamReader(resolved.Capabilities, "reference", map[string]string{paramKeyDisablePromptEnhanced: "true"}),
			Inputs: []generation.MediaInput{imageMediaInput(0, "reference")},
		}
		outcome, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		if err != nil || outcome.Direct == nil || outcome.Direct.Body != nil || !strings.HasSuffix(outcome.Direct.URL, "/edit.png") {
			t.Fatalf("outcome=%+v err=%v", outcome, err)
		}
		requests := log.snapshot()
		if len(requests) != 1 || requests[0].Path != "/v1/images/edits" {
			t.Fatalf("requests = %+v", requests)
		}
		if strings.Contains(string(requests[0].Body), paramKeyDisablePromptEnhanced) || jsonKeyExists(requests[0].Body, "aigc_watermark") {
			t.Fatalf("edits payload must omit disable_prompt_enhanced: %s", requests[0].Body)
		}
		root := decodeJSONMap(t, requests[0].Body)
		images := nestedSlice(t, root, "images")
		if len(images) != 1 {
			t.Fatalf("images = %#v", images)
		}
		firstImage, _ := images[0].(map[string]any)
		imageURL, _ := firstImage["image_url"].(string)
		if !strings.HasPrefix(imageURL, "data:image/png;base64,") {
			t.Fatalf("image_url = %q", imageURL)
		}
	})

	t.Run("H3 b64_json body", func(t *testing.T) {
		t.Parallel()
		resolved := resolveMedia(t, reg, "model/minimax/MiniMax-H3-Image")
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writeJSON(writer, `{"data":[{"b64_json":"aGVsbG8="}]}`)
		})
		req := generation.SubmitRequest{
			ModelID: "MiniMax-H3-Image", InputMode: "text-to-image",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("draw")},
			Params: generation.NewParamReader(resolved.Capabilities, "text-to-image", nil),
		}
		outcome, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		if err != nil || outcome.Direct == nil || outcome.Direct.Body == nil || outcome.Direct.Name != "image.png" {
			t.Fatalf("outcome=%+v err=%v", outcome, err)
		}
		body, _ := io.ReadAll(outcome.Direct.Body)
		_ = outcome.Direct.Body.Close()
		if string(body) != "hello" || outcome.Direct.MIMEType != "image/png" {
			t.Fatalf("body=%q mime=%q", body, outcome.Direct.MIMEType)
		}
	})

	t.Run("image-v1 reference base64", func(t *testing.T) {
		t.Parallel()
		resolved := resolveMedia(t, reg, "model/minimax/image-01")
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writeJSON(writer, `{"data":{"image_base64":["aGVsbG8="]}}`)
		})
		req := generation.SubmitRequest{
			ModelID: "image-01", InputMode: "reference",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("make avatar")},
			Params: generation.NewParamReader(resolved.Capabilities, "reference", map[string]string{"prompt_optimizer": "true"}),
			Inputs: []generation.MediaInput{imageMediaInput(0, "reference")},
		}
		outcome, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		if err != nil || outcome.Direct == nil || outcome.Direct.Body == nil {
			t.Fatalf("outcome=%+v err=%v", outcome, err)
		}
		body, _ := io.ReadAll(outcome.Direct.Body)
		_ = outcome.Direct.Body.Close()
		if string(body) != "hello" || outcome.Direct.Name != "image.png" {
			t.Fatalf("body=%q name=%q", body, outcome.Direct.Name)
		}
		requests := log.snapshot()
		if len(requests) != 1 || requests[0].Path != "/v1/image_generation" {
			t.Fatalf("requests = %+v", requests)
		}
		if jsonKeyExists(requests[0].Body, "aigc_watermark") {
			t.Fatalf("payload must not contain aigc_watermark: %s", requests[0].Body)
		}
		root := decodeJSONMap(t, requests[0].Body)
		if root["model"] != "image-01" || root["prompt_optimizer"] != true || root["aspect_ratio"] != "16:9" {
			t.Fatalf("payload = %#v", root)
		}
		references := nestedSlice(t, root, "subject_reference")
		if len(references) != 1 {
			t.Fatalf("subject_reference = %#v", references)
		}
		firstRef, _ := references[0].(map[string]any)
		imageFile, _ := firstRef["image_file"].(string)
		if firstRef["type"] != "character" || !strings.HasPrefix(imageFile, "data:image/png;base64,") {
			t.Fatalf("subject_reference[0] = %#v", firstRef)
		}
	})

	t.Run("image-v1 URL direct output", func(t *testing.T) {
		t.Parallel()
		resolved := resolveMedia(t, reg, "model/minimax/image-01-live")
		var outputURL string
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			outputURL = "http://" + request.Host + "/v1-out.png"
			writeJSON(writer, `{"data":{"image_urls":["`+outputURL+`"]}}`)
		})
		req := generation.SubmitRequest{
			ModelID: "image-01-live", InputMode: "text-to-image",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("draw")},
			Params: generation.NewParamReader(resolved.Capabilities, "text-to-image", nil),
		}
		outcome, err := resolved.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		if err != nil || outcome.Direct == nil || outcome.Direct.Body != nil || outcome.Direct.URL != outputURL {
			t.Fatalf("outcome=%+v err=%v", outcome, err)
		}
		if log.count() != 1 {
			t.Fatalf("Submit must not download URL, requests=%d", log.count())
		}
	})
}

const (
	paramKeyDisablePromptEnhanced = "disable_prompt_enhanced"
	paramKeyAspectRatio           = "aspect_ratio"
)

func TestH3ImageValidateExtraAspectRatioRule(t *testing.T) {
	t.Parallel()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	model, _ := reg.BuiltinMediaModel("model/minimax/MiniMax-H3-Image")
	protocol := resolveMedia(t, reg, "protocol/minimax/image").Protocol
	validator := protocol.(generation.ExtraValidator)
	ctx := context.Background()
	cases := []struct {
		name      string
		mode      string
		params    map[string]string
		inputs    []generation.Input
		wantIssue string
	}{
		{"disabled with auto", "text-to-image", map[string]string{paramKeyDisablePromptEnhanced: "true", paramKeyAspectRatio: "auto"}, nil, "image_aspect_ratio_required_without_prompt_enhanced"},
		{"enabled with auto passes", "text-to-image", map[string]string{paramKeyDisablePromptEnhanced: "false", paramKeyAspectRatio: "auto"}, nil, ""},
		{"disabled with fixed ratio passes", "text-to-image", map[string]string{paramKeyDisablePromptEnhanced: "true", paramKeyAspectRatio: "16:9"}, nil, ""},
		{"reference hides switch", "reference", map[string]string{paramKeyDisablePromptEnhanced: "true", paramKeyAspectRatio: "auto"}, []generation.Input{{Kind: "image", Role: "reference"}}, ""},
	}
	for _, tc := range cases {
		issues := validator.ValidateExtra(ctx, generation.ExtraValidationRequest{
			ModelID: "MiniMax-H3-Image", InputMode: tc.mode,
			Prompt: generation.PromptTokensFromText("draw"),
			Params: generation.NewParamReader(model.Capabilities, tc.mode, tc.params),
			Inputs: tc.inputs, ForSubmit: true,
		})
		if tc.wantIssue == "" {
			if len(issues) != 0 {
				t.Fatalf("%s: unexpected issues %+v", tc.name, issues)
			}
			continue
		}
		if len(issues) != 1 || issues[0].Code != tc.wantIssue || issues[0].Field != "params.aspect_ratio" {
			t.Fatalf("%s: issues = %+v", tc.name, issues)
		}
	}
}

func TestTTSProtocolPayloadAndDynamicVoiceOptions(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	resolved := resolveMedia(t, reg, "model/minimax/speech-2.8-turbo")
	server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
		switch request.URL.Path {
		case "/v1/t2a_v2":
			writeJSON(writer, `{"data":{"audio":"68656c6c6f"}}`)
		case "/v1/get_voice":
			writeJSON(writer, `{
				"system_voice":[{"voice_id":"v1","voice_name":"Voice 1","description":[]},{"voice_id":"dup","voice_name":"Dup","description":["ignored"]}],
				"voice_cloning":[{"voice_id":"dup","voice_name":"Dup Clone"},{"voice_id":"clone-1","voice_name":"Clone One"}],
				"voice_generation":[{"voice_id":"gen-1","description":["Generated One"]},{"voice_id":"gen-2","description":"Generated Two"}]
			}`)
		default:
			writer.WriteHeader(http.StatusNotFound)
		}
	})
	conn := testConnection(server.URL, "tts-key")

	prompt := []asset.ArchivedPromptToken{asset.NewArchivedTextToken("朗读："), asset.NewArchivedRefToken(0, "")}
	inputs := []generation.MediaInput{
		{SlotIndex: 0, Kind: generation.NodeKindText, Text: "第一段"},
		{SlotIndex: 1, Kind: generation.NodeKindText, Text: "第二段"},
	}
	params := map[string]string{
		"voice_id": "custom-clone-voice", "speed": "1.5", "volume": "1.5", "pitch": "3",
		"emotion": "happy", "audio_format": "wav", "sample_rate": "44100", "bitrate": "256000",
		"english_normalization": "true",
	}
	req := generation.SubmitRequest{
		ModelID: "speech-2.8-turbo", InputMode: "tts", Prompt: prompt,
		Params: generation.NewParamReader(resolved.Capabilities, "tts", params), Inputs: inputs,
	}
	outcome, err := resolved.Protocol.Submit(ctx, conn, req)
	if err != nil || outcome.Direct == nil || outcome.Direct.Body == nil {
		t.Fatalf("outcome=%+v err=%v", outcome, err)
	}
	body, _ := io.ReadAll(outcome.Direct.Body)
	_ = outcome.Direct.Body.Close()
	if string(body) != "hello" || outcome.Direct.Name != "speech.wav" || outcome.Direct.MIMEType != "audio/wav" {
		t.Fatalf("audio body=%q name=%q mime=%q", body, outcome.Direct.Name, outcome.Direct.MIMEType)
	}
	submitRequests := log.snapshot()
	root := decodeJSONMap(t, submitRequests[0].Body)
	if root["model"] != "speech-2.8-turbo" || root["text"] != "朗读：第一段\n第二段" ||
		root["stream"] != false || root["output_format"] != "hex" || root["text_normalization_mode"] != "quality" {
		t.Fatalf("payload = %#v", root)
	}
	voice := nestedObject(t, root, "voice_setting")
	if voice["voice_id"] != "custom-clone-voice" || !jsonNumberEquals(voice["speed"], "1.5") ||
		!jsonNumberEquals(voice["vol"], "1.5") || !jsonNumberEquals(voice["pitch"], "3") || voice["emotion"] != "happy" {
		t.Fatalf("voice_setting = %#v", voice)
	}
	audio := nestedObject(t, root, "audio_setting")
	if audio["format"] != "wav" || !jsonNumberEquals(audio["sample_rate"], "44100") || !jsonNumberEquals(audio["bitrate"], "256000") {
		t.Fatalf("audio_setting = %#v", audio)
	}

	source := resolved.Protocol.(generation.DynamicOptionSource)
	options, err := source.ListOptions(ctx, conn, "speech-2.8-turbo", "voice_id")
	if err != nil {
		t.Fatalf("list options: %v", err)
	}
	values := paramOptionValues(options)
	if !slices.Equal(values, []string{"v1", "dup", "clone-1", "gen-1", "gen-2"}) {
		t.Fatalf("voice options = %+v", options)
	}
	if options[0].Label != "Voice 1" || options[1].Label != "Dup" || options[2].Label != "Clone One" || options[3].Label != "Generated One" || options[4].Label != "Generated Two" {
		t.Fatalf("voice labels = %+v", options)
	}
	voiceRequests := log.snapshot()
	last := voiceRequests[len(voiceRequests)-1]
	if last.Path != "/v1/get_voice" || last.Method != http.MethodPost || last.Header.Get("Authorization") != "Bearer tts-key" {
		t.Fatalf("get_voice request = %+v", last)
	}
	if rootBody := decodeJSONMap(t, last.Body); rootBody["voice_type"] != "all" {
		t.Fatalf("get_voice body = %#v", rootBody)
	}
}

func TestTTSProtocolReturnsDirectURLWithoutDownloading(t *testing.T) {
	t.Parallel()
	resolved := resolveMedia(t, newMiniMaxRegistry(t, t.TempDir(), nil), "model/minimax/speech-2.8-hd")
	var outputURL string
	server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
		outputURL = "http://" + request.Host + "/speech.mp3"
		writeJSON(writer, `{"data":{"audio":"`+outputURL+`"}}`)
	})
	req := generation.SubmitRequest{
		ModelID: "speech-2.8-hd", InputMode: "tts",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("say hi")},
		Params: generation.NewParamReader(resolved.Capabilities, "tts", nil),
	}
	outcome, err := resolved.Protocol.Submit(context.Background(), testConnection(server.URL, "key"), req)
	if err != nil || outcome.Direct == nil || outcome.Direct.Body != nil || outcome.Direct.URL != outputURL {
		t.Fatalf("outcome=%+v err=%v", outcome, err)
	}
	if log.count() != 1 {
		t.Fatalf("Submit must not download URL, requests=%d", log.count())
	}
}

func textLyricsInput(text string) generation.MediaInput {
	return generation.MediaInput{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindText, Text: text}
}

func TestMusicProtocolSubmitPayloadsAndLegacyRename(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	server, log := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
		writeJSON(writer, `{"data":{"audio":"6869"}}`)
	})
	conn := testConnection(server.URL, "music-key")

	legacy := resolveMedia(t, reg, "model/minimax/music-2.0")
	legacyParams := map[string]string{"audio_format": "wav", "sample_rate": "24000", "bitrate": "128000"}
	outcome, err := legacy.Protocol.Submit(ctx, conn, generation.SubmitRequest{
		ModelID: "relay-music-2.0", InputMode: "music",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("style")},
		Params: generation.NewParamReader(legacy.Capabilities, "music", legacyParams),
		Inputs: []generation.MediaInput{textLyricsInput("la la")},
	})
	if err != nil || outcome.Direct == nil || outcome.Direct.Body == nil {
		t.Fatalf("legacy submit outcome=%+v err=%v", outcome, err)
	}
	body, _ := io.ReadAll(outcome.Direct.Body)
	_ = outcome.Direct.Body.Close()
	if string(body) != "hi" || outcome.Direct.Name != "music.wav" || outcome.Direct.MIMEType != "audio/wav" {
		t.Fatalf("legacy audio body=%q name=%q", body, outcome.Direct.Name)
	}
	requests := log.snapshot()
	root := decodeJSONMap(t, requests[len(requests)-1].Body)
	if root["model"] != "relay-music-2.0" || root["prompt"] != "style" || root["lyrics"] != "la la" {
		t.Fatalf("legacy renamed payload = %#v", root)
	}
	if jsonKeyExists(requests[len(requests)-1].Body, "is_instrumental") || jsonKeyExists(requests[len(requests)-1].Body, "lyrics_optimizer") {
		t.Fatalf("legacy payload must omit instrumental fields: %s", requests[len(requests)-1].Body)
	}
	audio := nestedObject(t, root, "audio_setting")
	if audio["format"] != "wav" || !jsonNumberEquals(audio["sample_rate"], "24000") || !jsonNumberEquals(audio["bitrate"], "128000") {
		t.Fatalf("legacy audio_setting = %#v", audio)
	}

	before := log.count()
	_, err = legacy.Protocol.Submit(ctx, conn, generation.SubmitRequest{
		ModelID: "relay-music-2.0", InputMode: "music",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("style")},
		Params: generation.NewParamReader(legacy.Capabilities, "music", nil),
	})
	var taskErr *generation.TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "music_lyrics_required_for_model" || taskErr.Retryable ||
		taskErr.Disposition != generation.FailureNotSent || log.count() != before {
		t.Fatalf("legacy missing lyrics err=%#v count=%d", err, log.count())
	}

	modern := resolveMedia(t, reg, "model/minimax/music-3.0")
	instrumentalOutcome, err := modern.Protocol.Submit(ctx, conn, generation.SubmitRequest{
		ModelID: "music-3.0", InputMode: "music",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("style")},
		Params: generation.NewParamReader(modern.Capabilities, "music", map[string]string{"instrumental": "true"}),
		Inputs: []generation.MediaInput{textLyricsInput("la la")},
	})
	if err != nil || instrumentalOutcome.Direct == nil {
		t.Fatalf("instrumental outcome=%+v err=%v", instrumentalOutcome, err)
	}
	_ = instrumentalOutcome.Direct.Body.Close()
	last := log.snapshot()[log.count()-1]
	instrumentalRoot := decodeJSONMap(t, last.Body)
	if instrumentalRoot["prompt"] != "style\nla la" || instrumentalRoot["is_instrumental"] != true {
		t.Fatalf("instrumental payload = %#v", instrumentalRoot)
	}
	if jsonKeyExists(last.Body, "lyrics") || jsonKeyExists(last.Body, "lyrics_optimizer") {
		t.Fatalf("instrumental payload must not include lyrics fields: %s", last.Body)
	}

	styleOnly, err := modern.Protocol.Submit(ctx, conn, generation.SubmitRequest{
		ModelID: "music-3.0", InputMode: "music",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("style only")},
		Params: generation.NewParamReader(modern.Capabilities, "music", nil),
	})
	if err != nil || styleOnly.Direct == nil {
		t.Fatalf("style only outcome=%+v err=%v", styleOnly, err)
	}
	_ = styleOnly.Direct.Body.Close()
	styleRoot := decodeJSONMap(t, log.snapshot()[log.count()-1].Body)
	if styleRoot["prompt"] != "style only" || styleRoot["lyrics_optimizer"] != true {
		t.Fatalf("style only payload = %#v", styleRoot)
	}
}

func TestMusicValidateExtra(t *testing.T) {
	t.Parallel()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	legacyModel, _ := reg.BuiltinMediaModel("model/minimax/music-2.0")
	modernModel, _ := reg.BuiltinMediaModel("model/minimax/music-3.0")
	validator := resolveMedia(t, reg, "protocol/minimax/music").Protocol.(generation.ExtraValidator)
	ctx := context.Background()
	cases := []struct {
		name      string
		caps      generation.Capabilities
		prompt    []generation.PromptToken
		inputs    []generation.Input
		params    map[string]string
		wantIssue string
	}{
		{
			name: "legacy missing lyrics", caps: legacyModel.Capabilities,
			prompt: generation.PromptTokensFromText("style"), wantIssue: "music_lyrics_required_for_model",
		},
		{
			name: "legacy unreferenced text is lyrics", caps: legacyModel.Capabilities,
			prompt: generation.PromptTokensFromText("style"),
			inputs: []generation.Input{{Kind: "text", Role: "reference", SlotID: "lyrics"}},
		},
		{
			name: "legacy referenced text is not lyrics", caps: legacyModel.Capabilities,
			prompt: []generation.PromptToken{
				{Type: generation.PromptTokenTypeText, Text: "style"},
				{Type: generation.PromptTokenTypeRef, SlotID: "lyrics"},
			},
			inputs:    []generation.Input{{Kind: "text", Role: "reference", SlotID: "lyrics"}},
			wantIssue: "music_lyrics_required_for_model",
		},
		{
			name: "instrumental missing prompt", caps: modernModel.Capabilities,
			params: map[string]string{"instrumental": "true"}, wantIssue: "music_instrumental_prompt_missing",
		},
		{
			name: "song missing prompt and lyrics", caps: modernModel.Capabilities,
			params: map[string]string{"instrumental": "false"}, wantIssue: "music_prompt_or_lyrics_missing",
		},
		{
			name: "instrumental with text", caps: modernModel.Capabilities,
			prompt: generation.PromptTokensFromText("style"), params: map[string]string{"instrumental": "true"},
		},
	}
	for _, tc := range cases {
		issues := validator.ValidateExtra(ctx, generation.ExtraValidationRequest{
			InputMode: "music", Prompt: tc.prompt,
			Params: generation.NewParamReader(tc.caps, "music", tc.params),
			Inputs: tc.inputs, ForSubmit: true,
		})
		if tc.wantIssue == "" {
			if len(issues) != 0 {
				t.Fatalf("%s: unexpected issues %+v", tc.name, issues)
			}
			continue
		}
		if len(issues) == 0 || issues[0].Code != tc.wantIssue || issues[0].Severity != "error" {
			t.Fatalf("%s: issues = %+v", tc.name, issues)
		}
	}
}

func TestImageProtocolsNativeBatchParsingAndShortfall(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)

	h3 := resolveMedia(t, reg, "protocol/minimax/image")
	v1 := resolveMedia(t, reg, "protocol/minimax/image-v1")
	if h3.Protocol.Spec().MaxNativeBatch != 9 || v1.Protocol.Spec().MaxNativeBatch != 9 {
		t.Fatalf("MaxNativeBatch h3=%d v1=%d, want 9/9",
			h3.Protocol.Spec().MaxNativeBatch, v1.Protocol.Spec().MaxNativeBatch)
	}

	t.Run("H3 mixed urls item error and shortfall", func(t *testing.T) {
		t.Parallel()
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			writeJSON(writer, `{"data":[
				{"url":"http://`+request.Host+`/0.png"},
				{"url":"http://`+request.Host+`/1.png"},
				{"error":{"code":1027,"message":"content safety blocked"}}
			]}`)
		})
		req := generation.SubmitRequest{
			ModelID: "MiniMax-H3-Image", InputMode: "text-to-image", Count: 4,
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("batch draw")},
			Params: generation.NewParamReader(h3.Capabilities, "text-to-image", nil),
		}
		outcome, err := h3.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		requests := log.snapshot()
		if len(requests) != 1 {
			t.Fatalf("requests = %d, want 1", len(requests))
		}
		root := decodeJSONMap(t, requests[0].Body)
		if !jsonNumberEquals(root["n"], "4") {
			t.Fatalf("payload n = %#v, want 4", root["n"])
		}
		if outcome.Direct != nil || len(outcome.DirectItems) != 4 {
			t.Fatalf("outcome = %+v, want 4 DirectItems", outcome)
		}
		if outcome.DirectItems[0].Index != 0 || outcome.DirectItems[0].Direct == nil || !strings.HasSuffix(outcome.DirectItems[0].Direct.URL, "/0.png") {
			t.Fatalf("item[0] = %+v", outcome.DirectItems[0])
		}
		if outcome.DirectItems[1].Index != 1 || outcome.DirectItems[1].Direct == nil || !strings.HasSuffix(outcome.DirectItems[1].Direct.URL, "/1.png") {
			t.Fatalf("item[1] = %+v", outcome.DirectItems[1])
		}
		if outcome.DirectItems[2].Index != 2 || outcome.DirectItems[2].Error == nil || outcome.DirectItems[2].Error.Code == "" {
			t.Fatalf("item[2] = %+v, want item error", outcome.DirectItems[2])
		}
		if outcome.DirectItems[3].Index != 3 || outcome.DirectItems[3].Error == nil || outcome.DirectItems[3].Error.Code != generation.CodeBatchOutputShortfall {
			t.Fatalf("item[3] = %+v, want shortfall", outcome.DirectItems[3])
		}
	})

	t.Run("H3 bad base64 does not abort sibling items", func(t *testing.T) {
		t.Parallel()
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writeJSON(writer, `{"data":[{"b64_json":"aGVsbG8="},{"b64_json":"!!!invalid!!!"}]}`)
		})
		req := generation.SubmitRequest{
			ModelID: "MiniMax-H3-Image", InputMode: "text-to-image", Count: 2,
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("batch draw")},
			Params: generation.NewParamReader(h3.Capabilities, "text-to-image", nil),
		}
		outcome, err := h3.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		if err != nil || len(outcome.DirectItems) != 2 {
			t.Fatalf("outcome=%+v err=%v", outcome, err)
		}
		if outcome.DirectItems[0].Direct == nil || outcome.DirectItems[0].Direct.Body == nil {
			t.Fatalf("item[0] = %+v", outcome.DirectItems[0])
		}
		_ = outcome.DirectItems[0].Direct.Body.Close()
		if outcome.DirectItems[1].Error == nil {
			t.Fatalf("item[1] = %+v, want decode error", outcome.DirectItems[1])
		}
	})

	t.Run("H3 empty batch response fails task", func(t *testing.T) {
		t.Parallel()
		server, _ := newRecordingServer(t, func(writer http.ResponseWriter, _ *http.Request, _ []byte) {
			writeJSON(writer, `{"data":[]}`)
		})
		req := generation.SubmitRequest{
			ModelID: "MiniMax-H3-Image", InputMode: "text-to-image", Count: 2,
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("batch draw")},
			Params: generation.NewParamReader(h3.Capabilities, "text-to-image", nil),
		}
		_, err := h3.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != "empty_image_output" || taskErr.Disposition != generation.FailureRejected {
			t.Fatalf("err = %+v, want empty_image_output with FailureRejected", taskErr)
		}
	})

	t.Run("image-v1 urls shortfall and base64", func(t *testing.T) {
		t.Parallel()
		server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
			writeJSON(writer, `{"data":{"image_urls":["http://`+request.Host+`/v1-0.png","http://`+request.Host+`/v1-1.png"]}}`)
		})
		req := generation.SubmitRequest{
			ModelID: "image-01", InputMode: "text-to-image", Count: 3,
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("batch v1")},
			Params: generation.NewParamReader(v1.Capabilities, "text-to-image", nil),
		}
		outcome, err := v1.Protocol.Submit(ctx, testConnection(server.URL, "key"), req)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		root := decodeJSONMap(t, log.snapshot()[0].Body)
		if !jsonNumberEquals(root["n"], "3") {
			t.Fatalf("payload n = %#v, want 3", root["n"])
		}
		if outcome.Direct != nil || len(outcome.DirectItems) != 3 {
			t.Fatalf("outcome = %+v, want 3 DirectItems", outcome)
		}
		if outcome.DirectItems[0].Direct == nil || outcome.DirectItems[1].Direct == nil ||
			outcome.DirectItems[2].Error == nil || outcome.DirectItems[2].Error.Code != generation.CodeBatchOutputShortfall {
			t.Fatalf("items = %+v", outcome.DirectItems)
		}
	})
}
