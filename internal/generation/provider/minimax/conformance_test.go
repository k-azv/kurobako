package minimax_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/conformance"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
)

func modelBinding(modelID string) string {
	return generation.ModelBinding("minimax", modelID).String()
}

func protocolBinding(protocolID string) string {
	return generation.ProtocolBinding("minimax", protocolID).String()
}

func conformanceHandler() http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/v1/video_generation":
			if request.Method == http.MethodDelete {
				_, _ = io.WriteString(writer, `{"status":"cancelled"}`)
				return
			}
			_, _ = io.WriteString(writer, `{"task_id":"conformance-v1-task"}`)
		case "/v2/video_generation":
			_, _ = io.WriteString(writer, `{"task_id":"conformance-v2-task","id":"conformance-v2-task"}`)
		case "/v1/images/generations", "/v1/images/edits":
			_, _ = io.WriteString(writer, `{"data":[{"url":"https://cdn.example.com/conformance.png"}]}`)
		case "/v1/image_generation":
			_, _ = io.WriteString(writer, `{"data":{"image_urls":["https://cdn.example.com/conformance-v1.png"]}}`)
		case "/v1/t2a_v2", "/v1/music_generation":
			_, _ = io.WriteString(writer, `{"data":{"audio":"68656c6c6f"}}`)
		case "/v1/get_voice":
			_, _ = io.WriteString(writer, `{"system_voice":[],"voice_cloning":[],"voice_generation":[]}`)
		default:
			_, _ = io.WriteString(writer, `{}`)
		}
	})
}

func parsePayloadObject(body []byte) (map[string]any, error) {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	var root map[string]any
	if err := decoder.Decode(&root); err != nil {
		return nil, fmt.Errorf("decode payload: %w body=%s", err, body)
	}
	return root, nil
}

func requireObject(root map[string]any, key string) (map[string]any, error) {
	value, ok := root[key]
	if !ok {
		return nil, fmt.Errorf("missing object key %q in %v", key, root)
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("key %q is not an object: %v", key, value)
	}
	return object, nil
}

func requireArray(root map[string]any, key string) ([]any, error) {
	value, ok := root[key]
	if !ok {
		return nil, fmt.Errorf("missing array key %q in %v", key, root)
	}
	array, ok := value.([]any)
	if !ok {
		return nil, fmt.Errorf("key %q is not an array: %v", key, value)
	}
	return array, nil
}

func requireEquals(root map[string]any, key string, want any) error {
	got := root[key]
	if fmt.Sprint(got) != fmt.Sprint(want) {
		return fmt.Errorf("field %q = %v, want %v", key, got, want)
	}
	return nil
}

func forbiddenKeyError(raw []byte, keys ...string) error {
	for _, key := range keys {
		if jsonKeyExists(raw, key) {
			return fmt.Errorf("payload contains forbidden key %q: %s", key, raw)
		}
	}
	return nil
}

func payloadCheck(wantModel, wantPath string, verify func(root map[string]any, body []byte) error) func([]conformance.RecordedRequest) error {
	return func(requests []conformance.RecordedRequest) error {
		if len(requests) != 1 {
			return fmt.Errorf("expected 1 outbound request, got %d", len(requests))
		}
		request := requests[0]
		if request.Method != http.MethodPost || request.Path != wantPath {
			return fmt.Errorf("request = %s %s, want POST %s", request.Method, request.Path, wantPath)
		}
		if request.Header.Get("Auth"+"orization") == "" {
			return fmt.Errorf("missing bearer authorization header")
		}
		root, err := parsePayloadObject(request.Body)
		if err != nil {
			return err
		}
		if root["model"] != wantModel {
			return fmt.Errorf("model = %v, want %q", root["model"], wantModel)
		}
		if verify == nil {
			return nil
		}
		return verify(root, request.Body)
	}
}

func mediaInputWithBytes(slot int, role string, data []byte) generation.MediaInput {
	return generation.MediaInput{
		SlotIndex: slot, Role: role, Kind: generation.NodeKindImage, Name: "ref.png",
		Open: func(context.Context) (io.ReadCloser, error) {
			return io.NopCloser(bytes.NewReader(data)), nil
		},
	}
}

func textMediaInput(slot int, text string) generation.MediaInput {
	return generation.MediaInput{SlotIndex: slot, Role: "reference", Kind: generation.NodeKindText, Text: text}
}

func videoV2PlainCheck(wantModel string) func(map[string]any, []byte) error {
	return func(root map[string]any, raw []byte) error {
		if err := forbiddenKeyError(raw, "extra", "prompt_expansion_mode", "prompt_optimizer", "fast_pretreatment"); err != nil {
			return err
		}
		if err := requireEquals(root, "resolution", "768P"); err != nil {
			return err
		}
		if err := requireEquals(root, "ratio", "16:9"); err != nil {
			return err
		}
		if !jsonNumberEquals(root["duration"], "5") {
			return fmt.Errorf("duration = %v, want 5", root["duration"])
		}
		content, err := requireArray(root, "content")
		if err != nil {
			return err
		}
		if len(content) != 1 {
			return fmt.Errorf("content length = %d, want 1", len(content))
		}
		item, _ := content[0].(map[string]any)
		if item["type"] != "text" || item["text"] != "conformance prompt" {
			return fmt.Errorf("content[0] = %v", item)
		}
		return nil
	}
}

func videoV1PlainCheck(wantModel string, wantPromptOptimizer bool) func(map[string]any, []byte) error {
	return func(root map[string]any, raw []byte) error {
		if err := forbiddenKeyError(raw, "fast_pretreatment", "prompt_expansion_mode", "extra"); err != nil {
			return err
		}
		if root["prompt_optimizer"] != wantPromptOptimizer {
			return fmt.Errorf("prompt_optimizer = %v, want true", root["prompt_optimizer"])
		}
		if root["resolution"] != "768P" || !jsonNumberEquals(root["duration"], "6") || root["prompt"] != "conformance prompt" {
			return fmt.Errorf("payload = %v", root)
		}
		if jsonKeyExists(raw, "first_frame_image") || jsonKeyExists(raw, "last_frame_image") {
			return fmt.Errorf("text-to-video must omit frame images: %s", raw)
		}
		return nil
	}
}

func imageV1Check(wantModel string) func(map[string]any, []byte) error {
	return func(root map[string]any, raw []byte) error {
		if err := forbiddenKeyError(raw, "aigc_watermark"); err != nil {
			return err
		}
		if root["prompt_optimizer"] != true || root["aspect_ratio"] != "16:9" || root["prompt"] != "conformance prompt" {
			return fmt.Errorf("payload = %v", root)
		}
		return nil
	}
}

func ttsCheck(modelID string) func(map[string]any, []byte) error {
	return func(root map[string]any, raw []byte) error {
		if root["text"] != "conformance prompt" || root["stream"] != false || root["output_format"] != "hex" ||
			root["text_normalization_mode"] != "quality" {
			return fmt.Errorf("tts payload = %v", root)
		}
		voice, err := requireObject(root, "voice_setting")
		if err != nil {
			return err
		}
		if voice["voice_id"] != "custom-voice-id" || !jsonNumberEquals(voice["speed"], "1.5") ||
			!jsonNumberEquals(voice["vol"], "1.5") || !jsonNumberEquals(voice["pitch"], "3") || voice["emotion"] != "happy" {
			return fmt.Errorf("voice_setting = %v", voice)
		}
		audio, err := requireObject(root, "audio_setting")
		if err != nil {
			return err
		}
		if audio["format"] != "wav" || !jsonNumberEquals(audio["sample_rate"], "44100") || !jsonNumberEquals(audio["bitrate"], "256000") {
			return fmt.Errorf("audio_setting = %v", audio)
		}
		return forbiddenKeyError(raw, "temperature")
	}
}

func musicLegacyCheck(wantModel, wantFormat, wantSampleRate, wantBitrate string) func(map[string]any, []byte) error {
	return func(root map[string]any, raw []byte) error {
		if root["prompt"] != "conformance style" || root["lyrics"] != "conformance lyrics" {
			return fmt.Errorf("music payload = %v", root)
		}
		if err := forbiddenKeyError(raw, "is_instrumental", "lyrics_optimizer"); err != nil {
			return err
		}
		audio, err := requireObject(root, "audio_setting")
		if err != nil {
			return err
		}
		if audio["format"] != wantFormat || !jsonNumberEquals(audio["sample_rate"], wantSampleRate) || !jsonNumberEquals(audio["bitrate"], wantBitrate) {
			return fmt.Errorf("audio_setting = %v", audio)
		}
		return nil
	}
}

func ttsPayloadCase() conformance.MediaPayloadCase {
	return conformance.MediaPayloadCase{
		Name: "tts custom voice and audio settings", InputMode: "tts",
		Params: map[string]string{
			"voice_id": "custom-voice-id", "speed": "1.5", "volume": "1.5", "pitch": "3",
			"emotion": "happy", "audio_format": "wav", "sample_rate": "44100", "bitrate": "256000",
			"english_normalization": "true",
		},
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
		Check:  payloadCheck("", "/v1/t2a_v2", nil),
	}
}

func ttsPayloadCaseFor(modelID string) conformance.MediaPayloadCase {
	payloadCase := ttsPayloadCase()
	payloadCase.Name = "tts " + modelID
	payloadCase.Check = payloadCheck(modelID, "/v1/t2a_v2", ttsCheck(modelID))
	return payloadCase
}

func modelPayloadChecks() map[string][]conformance.MediaPayloadCase {
	checks := map[string][]conformance.MediaPayloadCase{
		modelBinding("MiniMax-H3-Max"): {
			{
				Name: "omni reference prompt expansion with uploaded ref", InputMode: "omni-reference",
				Params: map[string]string{
					"prompt_expansion_mode": "quality", "duration": "10", "resolution": "1080P", "aspect_ratio": "adaptive",
				},
				Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("describe "), asset.NewArchivedRefToken(0, "")},
				Inputs: []generation.MediaInput{{
					SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, Name: "ref.png",
					UploadedRef: "mm_file://9007199254740993123",
				}},
				Check: payloadCheck("MiniMax-H3-Max", "/v2/video_generation", func(root map[string]any, raw []byte) error {
					if err := forbiddenKeyError(raw, "prompt_optimizer", "fast_pretreatment"); err != nil {
						return err
					}
					extra, err := requireObject(root, "extra")
					if err != nil {
						return err
					}
					if extra["prompt_expansion_mode"] != "quality" {
						return fmt.Errorf("extra = %v", extra)
					}
					if root["resolution"] != "1080P" || root["ratio"] != "adaptive" || !jsonNumberEquals(root["duration"], "10") {
						return fmt.Errorf("payload = %v", root)
					}
					content, err := requireArray(root, "content")
					if err != nil {
						return err
					}
					if len(content) != 2 {
						return fmt.Errorf("content = %v", content)
					}
					textItem, _ := content[0].(map[string]any)
					imageItem, _ := content[1].(map[string]any)
					imageURL, _ := imageItem["image_url"].(map[string]any)
					if textItem["type"] != "text" || textItem["text"] != "describe <Picture 1>" ||
						imageItem["type"] != "image_url" || imageItem["role"] != "reference_image" ||
						imageURL["url"] != "mm_file://9007199254740993123" {
						return fmt.Errorf("content = %v", content)
					}
					return nil
				}),
			},
			{
				Name: "omni reference mixed repeated text prompt appends text once", InputMode: "omni-reference",
				Prompt: []asset.ArchivedPromptToken{
					asset.NewArchivedTextToken("use "), asset.NewArchivedRefToken(1, ""),
					asset.NewArchivedTextToken(" with "), asset.NewArchivedRefToken(2, ""),
					asset.NewArchivedTextToken(", repeat "), asset.NewArchivedRefToken(1, ""),
					asset.NewArchivedTextToken(", plus "), asset.NewArchivedRefToken(0, ""),
					asset.NewArchivedTextToken(" and "), asset.NewArchivedRefToken(3, ""),
				},
				Inputs: []generation.MediaInput{
					{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, Name: "a.png", UploadedRef: "mm_file://9007199254740993123"},
					textMediaInput(1, "hero lighting cue"),
					{SlotIndex: 2, Role: "reference", Kind: generation.NodeKindImage, Name: "b.png", UploadedRef: "mm_file://9007199254740993456"},
					textMediaInput(3, "camera orbit cue"),
				},
				Check: payloadCheck("MiniMax-H3-Max", "/v2/video_generation", func(root map[string]any, _ []byte) error {
					content, err := requireArray(root, "content")
					if err != nil {
						return err
					}
					if len(content) != 3 {
						return fmt.Errorf("content length = %d, want 3 (1 text + 2 images): %v", len(content), content)
					}
					textItem, _ := content[0].(map[string]any)
					got, _ := textItem["text"].(string)
					want := "use <Text 1> with <Picture 2>, repeat <Text 1>, plus <Picture 1> and <Text 2>\n\n<Text 1>\nhero lighting cue\n\n<Text 2>\ncamera orbit cue"
					if textItem["type"] != "text" || got != want {
						return fmt.Errorf("compiled prompt = %q, want %q", got, want)
					}
					if strings.Count(got, "hero lighting cue") != 1 || strings.Count(got, "camera orbit cue") != 1 ||
						strings.Count(got, "<Text 1>") != 3 {
						return fmt.Errorf("unexpected text dedupe or numbering in %q", got)
					}
					return nil
				}),
			},
		},
		modelBinding("MiniMax-H3"): {
			{
				Name: "first frame compiles fixed label", InputMode: "first-frame",
				Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("animate "), asset.NewArchivedRefToken(0, "")},
				Inputs: []generation.MediaInput{mediaInputWithBytes(0, "first_frame", samplePNGBytes)},
				Check: payloadCheck("MiniMax-H3", "/v2/video_generation", func(root map[string]any, raw []byte) error {
					if err := forbiddenKeyError(raw, "extra", "prompt_expansion_mode", "prompt_optimizer", "fast_pretreatment"); err != nil {
						return err
					}
					if root["ratio"] != "adaptive" {
						return fmt.Errorf("ratio = %v, want adaptive", root["ratio"])
					}
					content, err := requireArray(root, "content")
					if err != nil {
						return err
					}
					if len(content) != 2 {
						return fmt.Errorf("content = %v", content)
					}
					textItem, _ := content[0].(map[string]any)
					imageItem, _ := content[1].(map[string]any)
					imageURL, _ := imageItem["image_url"].(map[string]any)
					urlValue, _ := imageURL["url"].(string)
					if textItem["text"] != "animate 首帧" || imageItem["role"] != "first_frame" ||
						!strings.HasPrefix(urlValue, "data:image/png;base64,") {
						return fmt.Errorf("content = %v", content)
					}
					return nil
				}),
			},
			{
				Name: "text to video omits legacy params", InputMode: "text-to-video",
				Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
				Check:  payloadCheck("MiniMax-H3", "/v2/video_generation", videoV2PlainCheck("MiniMax-H3")),
			},
		},
		modelBinding("MiniMax-H3-Lite"): {{
			Name: "text to video", InputMode: "text-to-video",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
			Check:  payloadCheck("MiniMax-H3-Lite", "/v2/video_generation", videoV2PlainCheck("MiniMax-H3-Lite")),
		}},
		modelBinding("MiniMax-H3-Highspeed"): {{
			Name: "text to video", InputMode: "text-to-video",
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
			Check:  payloadCheck("MiniMax-H3-Highspeed", "/v2/video_generation", videoV2PlainCheck("MiniMax-H3-Highspeed")),
		}},
		modelBinding("MiniMax-H3-Image"): {
			{
				Name: "text to image disable prompt enhanced", InputMode: "text-to-image",
				Params: map[string]string{"disable_prompt_enhanced": "true"},
				Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
				Check: payloadCheck("MiniMax-H3-Image", "/v1/images/generations", func(root map[string]any, raw []byte) error {
					if err := forbiddenKeyError(raw, "aigc_watermark"); err != nil {
						return err
					}
					if root["disable_prompt_enhanced"] != true || root["aspect_ratio"] != "16:9" || root["area"] != "2K" {
						return fmt.Errorf("payload = %v", root)
					}
					return nil
				}),
			},
			{
				Name: "reference edits omits disable prompt enhanced", InputMode: "reference",
				Params: map[string]string{"disable_prompt_enhanced": "true"},
				Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("edit "), asset.NewArchivedRefToken(0, "")},
				Inputs: []generation.MediaInput{mediaInputWithBytes(0, "reference", samplePNGBytes)},
				Check: payloadCheck("MiniMax-H3-Image", "/v1/images/edits", func(root map[string]any, raw []byte) error {
					if err := forbiddenKeyError(raw, "disable_prompt_enhanced", "aigc_watermark"); err != nil {
						return err
					}
					images, err := requireArray(root, "images")
					if err != nil {
						return err
					}
					if len(images) != 1 {
						return fmt.Errorf("images = %v", images)
					}
					first, _ := images[0].(map[string]any)
					urlValue, _ := first["image_url"].(string)
					if root["prompt"] != "edit <Picture 1>" || !strings.HasPrefix(urlValue, "data:image/png;base64,") {
						return fmt.Errorf("payload = %v", root)
					}
					return nil
				}),
			},
		},
	}
	for _, modelID := range []string{"MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast"} {
		checks[modelBinding(modelID)] = []conformance.MediaPayloadCase{{
			Name: "text to video", InputMode: "text-to-video",
			Params: map[string]string{"prompt_optimizer": "true"},
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
			Check:  payloadCheck(modelID, "/v1/video_generation", videoV1PlainCheck(modelID, true)),
		}}
	}
	for _, modelID := range []string{"image-01", "image-01-live"} {
		checks[modelBinding(modelID)] = []conformance.MediaPayloadCase{{
			Name: "text to image", InputMode: "text-to-image",
			Params: map[string]string{"prompt_optimizer": "true"},
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
			Check:  payloadCheck(modelID, "/v1/image_generation", imageV1Check(modelID)),
		}}
	}
	for _, modelID := range []string{
		"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd",
	} {
		checks[modelBinding(modelID)] = []conformance.MediaPayloadCase{ttsPayloadCaseFor(modelID)}
	}
	for _, modelID := range []string{"music-3.0", "music-2.6"} {
		checks[modelBinding(modelID)] = []conformance.MediaPayloadCase{{
			Name: "song with lyrics", InputMode: "music",
			Params: map[string]string{"instrumental": "false", "audio_format": "wav", "sample_rate": "24000", "bitrate": "128000"},
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance style")},
			Inputs: []generation.MediaInput{textMediaInput(0, "conformance lyrics")},
			Check:  payloadCheck(modelID, "/v1/music_generation", musicLegacyCheck(modelID, "wav", "24000", "128000")),
		}}
	}
	checks[modelBinding("music-2.5")] = []conformance.MediaPayloadCase{{
		Name: "legacy song with lyrics", InputMode: "music",
		Params: map[string]string{"sample_rate": "16000"},
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance style")},
		Inputs: []generation.MediaInput{textMediaInput(0, "conformance lyrics")},
		Check:  payloadCheck("music-2.5", "/v1/music_generation", musicLegacyCheck("music-2.5", "mp3", "16000", "256000")),
	}}
	checks[modelBinding("music-2.0")] = []conformance.MediaPayloadCase{{
		Name: "same as renamed legacy song model", ModelID: "relay-music-2.0", InputMode: "music",
		Params: map[string]string{"audio_format": "wav"},
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance style")},
		Inputs: []generation.MediaInput{textMediaInput(0, "conformance lyrics")},
		Check:  payloadCheck("relay-music-2.0", "/v1/music_generation", musicLegacyCheck("relay-music-2.0", "wav", "44100", "256000")),
	}}
	return checks
}

func protocolPayloadChecks() map[string][]conformance.MediaPayloadCase {
	plainVideoV1 := []conformance.MediaPayloadCase{{
		Name: "text to video", InputMode: "text-to-video",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
		Check:  payloadCheck("video-v1", "/v1/video_generation", videoV1PlainCheck("video-v1", false)),
	}}
	plainVideoV2 := []conformance.MediaPayloadCase{{
		Name: "text to video", InputMode: "text-to-video",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
		Check:  payloadCheck("video-v2", "/v2/video_generation", videoV2PlainCheck("video-v2")),
	}}
	imageCase := []conformance.MediaPayloadCase{{
		Name: "text to image", InputMode: "text-to-image",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
		Check: payloadCheck("image", "/v1/images/generations", func(root map[string]any, raw []byte) error {
			if err := forbiddenKeyError(raw, "aigc_watermark"); err != nil {
				return err
			}
			if root["disable_prompt_enhanced"] != false || root["aspect_ratio"] != "16:9" {
				return fmt.Errorf("payload = %v", root)
			}
			return nil
		}),
	}}
	imageV1Case := []conformance.MediaPayloadCase{{
		Name: "text to image", InputMode: "text-to-image",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
		Check: payloadCheck("image-v1", "/v1/image_generation", func(root map[string]any, raw []byte) error {
			if err := forbiddenKeyError(raw, "aigc_watermark"); err != nil {
				return err
			}
			if root["prompt_optimizer"] != false || root["aspect_ratio"] != "16:9" {
				return fmt.Errorf("payload = %v", root)
			}
			return nil
		}),
	}}
	ttsCase := []conformance.MediaPayloadCase{{
		Name: "default tts", InputMode: "tts",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
		Check: payloadCheck("tts", "/v1/t2a_v2", func(root map[string]any, raw []byte) error {
			if err := forbiddenKeyError(raw, "temperature"); err != nil {
				return err
			}
			if root["text"] != "conformance prompt" || jsonKeyExists(raw, "text_normalization_mode") {
				return fmt.Errorf("payload = %v", root)
			}
			voice, err := requireObject(root, "voice_setting")
			if err != nil {
				return err
			}
			if voice["voice_id"] != "male-qn-qingse" || !jsonNumberEquals(voice["speed"], "1") ||
				!jsonNumberEquals(voice["vol"], "1") || !jsonNumberEquals(voice["pitch"], "0") || jsonKeyExists(raw, "emotion") {
				return fmt.Errorf("voice_setting = %v", voice)
			}
			audio, err := requireObject(root, "audio_setting")
			if err != nil {
				return err
			}
			if audio["format"] != "mp3" || !jsonNumberEquals(audio["sample_rate"], "32000") || !jsonNumberEquals(audio["bitrate"], "128000") {
				return fmt.Errorf("audio_setting = %v", audio)
			}
			return nil
		}),
	}}
	musicCase := []conformance.MediaPayloadCase{{
		Name: "default music", InputMode: "music",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("conformance prompt")},
		Check: payloadCheck("music", "/v1/music_generation", func(root map[string]any, raw []byte) error {
			if root["prompt"] != "conformance prompt" || root["lyrics_optimizer"] != true {
				return fmt.Errorf("payload = %v", root)
			}
			return forbiddenKeyError(raw, "is_instrumental", "lyrics")
		}),
	}}
	return map[string][]conformance.MediaPayloadCase{
		protocolBinding("video-v1"): plainVideoV1,
		protocolBinding("video-v2"): plainVideoV2,
		protocolBinding("image"):    imageCase,
		protocolBinding("image-v1"): imageV1Case,
		protocolBinding("tts"):      ttsCase,
		protocolBinding("music"):    musicCase,
	}
}

func invalidExtraCases() []conformance.InvalidExtraCase {
	text := generation.PromptTokensFromText("conformance prompt")
	return []conformance.InvalidExtraCase{
		{
			Name: "H3-Max omni pure text adaptive ratio", Binding: modelBinding("MiniMax-H3-Max"),
			InputMode: "omni-reference", Prompt: text, Params: map[string]string{"aspect_ratio": "adaptive"},
			ExpectCode: "video_adaptive_ratio_requires_media",
		},
		{
			Name: "H3-Lite omni pure text adaptive ratio", Binding: modelBinding("MiniMax-H3-Lite"),
			InputMode: "omni-reference", Prompt: text, Params: map[string]string{"aspect_ratio": "adaptive"},
			ExpectCode: "video_adaptive_ratio_requires_media",
		},
		{
			Name: "H3-Image disable prompt enhanced requires aspect ratio", Binding: modelBinding("MiniMax-H3-Image"),
			InputMode: "text-to-image", Prompt: text,
			Params:     map[string]string{"disable_prompt_enhanced": "true", "aspect_ratio": "auto"},
			ExpectCode: "image_aspect_ratio_required_without_prompt_enhanced",
		},
		{
			Name: "music-2.5 requires lyrics", Binding: modelBinding("music-2.5"),
			InputMode: "music", Prompt: text, ExpectCode: "music_lyrics_required_for_model",
		},
		{
			Name: "music-2.0 requires lyrics", Binding: modelBinding("music-2.0"),
			InputMode: "music", Prompt: text, ExpectCode: "music_lyrics_required_for_model",
		},
		{
			Name: "music-3.0 instrumental requires prompt", Binding: modelBinding("music-3.0"),
			InputMode: "music", Params: map[string]string{"instrumental": "true"},
			ExpectCode: "music_instrumental_prompt_missing",
		},
		{
			Name: "music-3.0 requires prompt or lyrics", Binding: modelBinding("music-3.0"),
			InputMode: "music", Params: map[string]string{"instrumental": "false"},
			ExpectCode: "music_prompt_or_lyrics_missing",
		},
	}
}

// serial: ProviderSuite 双语一致性检查会切换进程级界面语言
func TestMiniMaxProviderConformance(t *testing.T) {
	reg := generation.NewRegistry()
	if err := reg.RegisterLLMProtocol(newStubLLMProtocol()); err != nil {
		t.Fatalf("register stub llm: %v", err)
	}
	if err := minimax.Register(reg, minimax.Options{DataDir: t.TempDir()}); err != nil {
		t.Fatalf("register minimax: %v", err)
	}
	conformance.RunProviderSuite(t, reg, conformance.ProviderSuiteConfig{
		Namespace:             "minimax",
		Handler:               conformanceHandler(),
		ModelPayloadChecks:    modelPayloadChecks(),
		ProtocolPayloadChecks: protocolPayloadChecks(),
		InvalidExtraCases:     invalidExtraCases(),
		HasFileUploader:       func(purpose string) bool { return purpose == "video_generation_input" },
	})
}

func TestPayloadCheckRegistrationsCoverEveryMiniMaxTarget(t *testing.T) {
	t.Parallel()
	if len(modelPayloadChecks()) != 20 {
		t.Fatalf("model payload checks registered = %d, want 20", len(modelPayloadChecks()))
	}
	if len(protocolPayloadChecks()) != 6 {
		t.Fatalf("protocol payload checks registered = %d, want 6", len(protocolPayloadChecks()))
	}
}
