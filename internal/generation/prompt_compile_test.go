package generation

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"maps"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

var promptTestVideo = []byte("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2MP4DATA")

func promptTestMedia(slot int, kind, role, name string, data []byte) ExecutionInput {
	return ExecutionInput{
		SlotIndex: slot, Kind: kind, Role: role, Name: name,
		AssetID: "asset-" + name, BlobID: "blob-" + name,
		Open: func(context.Context) (io.ReadCloser, error) {
			return io.NopCloser(bytes.NewReader(data)), nil
		},
	}
}

func promptTestText(slot int, text string) ExecutionInput {
	return ExecutionInput{
		SlotIndex: slot, Kind: NodeKindText, Role: "reference", Name: "剧本", AssetID: "text-asset",
		Text: text,
	}
}

func promptTestRef(index int) asset.ArchivedPromptToken {
	return asset.NewArchivedRefToken(index, "参考")
}

func promptTestTextToken(text string) asset.ArchivedPromptToken {
	return asset.NewArchivedTextToken(text)
}

func decodePromptTestDataURI(t *testing.T, uri string) []byte {
	t.Helper()
	comma := strings.IndexByte(uri, ',')
	if comma < 0 || !strings.HasPrefix(uri, "data:") {
		t.Fatalf("invalid data uri %q", uri)
	}
	decoded, err := base64.StdEncoding.DecodeString(uri[comma+1:])
	if err != nil {
		t.Fatalf("decode data uri: %v", err)
	}
	return decoded
}

func promptTestConnection(t *testing.T, fake *testkit.MiniMaxFakeServer, modelID string) Connection {
	t.Helper()
	return Connection{
		BaseURL: fake.URL(), APIKey: "prompt-compile-key", ModelID: modelID,
		Client: platform.NewLoopbackHTTPClient(5 * time.Second),
	}
}

func TestMiniMaxV2CompilesPromptReferencesInUploadOrder(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	conn := promptTestConnection(t, fake, "MiniMax-H3")
	imageA, imageB := testkit.PNG(3, 3), testkit.PNG(5, 4)
	video, audio := promptTestVideo, testkit.MinimalWAV()
	request := ExecutionRequest{
		ModelID: "MiniMax-H3", InputMode: "omni-reference",
		Params: map[string]string{"duration": "5", "resolution": "768P", "aspect_ratio": "16:9"},
		Prompt: []asset.ArchivedPromptToken{
			promptTestTextToken("开场"),
			promptTestRef(0),
			promptTestRef(2),
			promptTestRef(1),
			promptTestRef(4),
			promptTestRef(5),
			promptTestRef(6),
			promptTestTextToken("结束"),
		},
		Inputs: []ExecutionInput{
			promptTestMedia(0, NodeKindImage, "first_frame", "frame.png", imageA),
			promptTestText(1, "被引用文本"),
			promptTestMedia(2, NodeKindImage, "reference", "b.png", imageB),
			promptTestText(3, "未引用文本"),
			promptTestMedia(4, NodeKindVideo, "reference", "v.mp4", video),
			promptTestMedia(5, NodeKindAudio, "reference", "a.wav", audio),
			promptTestMedia(6, NodeKindImage, "reference", "b-copy.png", imageB),
		},
	}
	if _, err := (miniMaxH3VideoDriver{}).Submit(context.Background(), conn, request); err != nil {
		t.Fatalf("submit: %v", err)
	}
	reqs := fake.Requests("/v2/video_generation")
	if len(reqs) != 1 || fake.Count("/v1/files/upload") != 5 {
		t.Fatalf("requests = %d uploads = %d", len(reqs), fake.Count("/v1/files/upload"))
	}
	content := reqs[0].JSON["content"].([]any)
	wantPrompt := "开场首帧<Picture 2>被引用文本<Video 1><Audio 1><Picture 3>结束\n未引用文本"
	if len(content) != 6 || content[0].(map[string]any)["text"] != wantPrompt {
		t.Fatalf("content = %#v", content)
	}
	for index, want := range []struct{ typ, role string }{
		{"image_url", "first_frame"},
		{"image_url", "reference_image"},
		{"video_url", "reference_video"},
		{"audio_url", "reference_audio"},
		{"image_url", "reference_image"},
	} {
		item := content[index+1].(map[string]any)
		if item["type"] != want.typ || item["role"] != want.role {
			t.Fatalf("content[%d] = %#v", index+1, item)
		}
	}
}

func TestMiniMaxV2SwappedFramesKeepMediaAndPromptConsistent(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		inputs    []ExecutionInput
		prompt    []asset.ArchivedPromptToken
		wantText  string
		wantRoles []string
	}{
		{
			name: "first then last",
			inputs: []ExecutionInput{
				promptTestMedia(0, NodeKindImage, "first_frame", "first.png", testkit.PNG(2, 2)),
				promptTestMedia(1, NodeKindImage, "last_frame", "last.png", testkit.PNG(3, 3)),
			},
			prompt:   []asset.ArchivedPromptToken{promptTestTextToken("从"), promptTestRef(0), promptTestTextToken("到"), promptTestRef(1)},
			wantText: "从首帧到尾帧", wantRoles: []string{"first_frame", "last_frame"},
		},
		{
			name: "swapped last then first",
			inputs: []ExecutionInput{
				promptTestMedia(0, NodeKindImage, "last_frame", "last.png", testkit.PNG(3, 3)),
				promptTestMedia(1, NodeKindImage, "first_frame", "first.png", testkit.PNG(2, 2)),
			},
			prompt:   []asset.ArchivedPromptToken{promptTestTextToken("从"), promptTestRef(0), promptTestTextToken("到"), promptTestRef(1)},
			wantText: "从尾帧到首帧", wantRoles: []string{"last_frame", "first_frame"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewMiniMaxFakeServer(t)
			conn := promptTestConnection(t, fake, "MiniMax-H3")
			request := ExecutionRequest{
				ModelID: "MiniMax-H3", InputMode: "first-last-frame", Params: map[string]string{"duration": "5"},
				Prompt: tc.prompt, Inputs: tc.inputs,
			}
			if _, err := (miniMaxH3VideoDriver{}).Submit(context.Background(), conn, request); err != nil {
				t.Fatalf("submit: %v", err)
			}
			content := fake.Requests("/v2/video_generation")[0].JSON["content"].([]any)
			if content[0].(map[string]any)["text"] != tc.wantText {
				t.Fatalf("text = %v", content[0])
			}
			for index, role := range tc.wantRoles {
				if got := content[index+1].(map[string]any)["role"]; got != role {
					t.Fatalf("content[%d] role = %v", index+1, got)
				}
			}
		})
	}
}

func TestMiniMaxV1CompilesFrameRolesAndPromptText(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	conn := promptTestConnection(t, fake, "MiniMax-Hailuo-02")
	first, last := testkit.PNG(2, 2), testkit.PNG(4, 4)
	request := ExecutionRequest{
		ModelID: "MiniMax-Hailuo-02", InputMode: "first-last-frame",
		Params: map[string]string{"duration": "6", "resolution": "768P"},
		Prompt: []asset.ArchivedPromptToken{
			promptTestTextToken("从"), promptTestRef(1), promptTestTextToken("过渡到"), promptTestRef(0),
		},
		Inputs: []ExecutionInput{
			promptTestMedia(0, NodeKindImage, "last_frame", "last.png", last),
			promptTestMedia(1, NodeKindImage, "first_frame", "first.png", first),
		},
	}
	if _, err := (miniMaxV1VideoDriver{}).Submit(context.Background(), conn, request); err != nil {
		t.Fatalf("submit: %v", err)
	}
	payload := fake.Requests("/v1/video_generation")[0].JSON
	if payload["prompt"] != "从首帧过渡到尾帧" {
		t.Fatalf("prompt = %v", payload["prompt"])
	}
	if !bytes.Equal(decodePromptTestDataURI(t, payload["first_frame_image"].(string)), first) ||
		!bytes.Equal(decodePromptTestDataURI(t, payload["last_frame_image"].(string)), last) {
		t.Fatalf("frame payloads do not match slot media")
	}
}

func TestMiniMaxImageCompilesPromptReferences(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, modelID, mode, endpoint string
		inputs                        []ExecutionInput
		prompt                        []asset.ArchivedPromptToken
		wantPrompt                    string
		wantImages                    [][]byte
	}{
		{
			name: "h3 reference", modelID: "MiniMax-H3-Image", mode: "reference", endpoint: "/v1/images/edits",
			inputs: []ExecutionInput{
				promptTestMedia(0, NodeKindImage, "reference", "one.png", testkit.PNG(2, 2)),
				promptTestText(1, "被引用"),
				promptTestMedia(2, NodeKindImage, "reference", "two.png", testkit.PNG(3, 3)),
				promptTestText(3, "未引用"),
			},
			prompt: []asset.ArchivedPromptToken{
				promptTestTextToken("风格"), promptTestRef(2), promptTestRef(1), promptTestTextToken("完成"),
			},
			wantPrompt: "风格<Picture 2>被引用完成\n未引用",
			wantImages: [][]byte{testkit.PNG(2, 2), testkit.PNG(3, 3)},
		},
		{
			name: "image-01 reference", modelID: "image-01", mode: "reference", endpoint: "/v1/image_generation",
			inputs: []ExecutionInput{
				promptTestMedia(0, NodeKindImage, "reference", "one.png", testkit.PNG(2, 2)),
				promptTestText(1, "被引用"),
				promptTestText(2, "未引用"),
			},
			prompt: []asset.ArchivedPromptToken{
				promptTestTextToken("画面"), promptTestRef(0), promptTestRef(1),
			},
			wantPrompt: "画面<Picture 1>被引用\n未引用",
			wantImages: [][]byte{testkit.PNG(2, 2)},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewMiniMaxFakeServer(t)
			conn := promptTestConnection(t, fake, tc.modelID)
			driver := Driver(miniMaxV1ImageDriver{})
			if strings.HasPrefix(tc.modelID, "MiniMax-H3") {
				driver = miniMaxH3ImageDriver{}
			}
			request := ExecutionRequest{
				ModelID: tc.modelID, InputMode: tc.mode,
				Params: map[string]string{"aspect_ratio": "16:9", "prompt_optimizer": "false"},
				Prompt: tc.prompt, Inputs: tc.inputs,
			}
			if _, err := driver.Submit(context.Background(), conn, request); err != nil {
				t.Fatalf("submit: %v", err)
			}
			payload := fake.Requests(tc.endpoint)[0].JSON
			if payload["prompt"] != tc.wantPrompt {
				t.Fatalf("prompt = %v", payload["prompt"])
			}
			if tc.modelID == "MiniMax-H3-Image" {
				images := payload["images"].([]any)
				if len(images) != len(tc.wantImages) {
					t.Fatalf("images = %d", len(images))
				}
				for index, want := range tc.wantImages {
					got := decodePromptTestDataURI(t, images[index].(map[string]any)["image_url"].(string))
					if !bytes.Equal(got, want) {
						t.Fatalf("image %d order mismatch", index)
					}
				}
			} else if !strings.Contains(payload["prompt"].(string), "<Picture 1>") {
				t.Fatalf("image-01 prompt = %v", payload["prompt"])
			}
		})
	}
}

func TestMiniMaxTTSCompilesInlineAndUnreferencedText(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	conn := promptTestConnection(t, fake, "speech-2.8-turbo")
	request := ExecutionRequest{
		ModelID: "speech-2.8-turbo", InputMode: "tts",
		Params: map[string]string{"voice_id": "sys-1"},
		Prompt: []asset.ArchivedPromptToken{promptTestTextToken("朗读："), promptTestRef(0)},
		Inputs: []ExecutionInput{
			promptTestText(0, "第一段"),
			promptTestText(1, "第二段"),
		},
	}
	if _, err := (miniMaxTTSDriver{}).Submit(context.Background(), conn, request); err != nil {
		t.Fatalf("submit: %v", err)
	}
	if got := fake.Requests("/v1/t2a_v2")[0].JSON["text"]; got != "朗读：第一段\n第二段" {
		t.Fatalf("text = %v", got)
	}
}

func TestMiniMaxMusicCompilesTextReferencesByMode(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, modelID, instrumental string
		prompt                      []asset.ArchivedPromptToken
		inputs                      []ExecutionInput
		wantPrompt                  string
		wantLyrics                  string
		wantInstrumental            bool
		wantErrCode                 string
		wantRequests                int
	}{
		{
			name: "instrumental merges unreferenced text", modelID: "music-3.0", instrumental: "true",
			prompt:     []asset.ArchivedPromptToken{promptTestTextToken("主风格，"), promptTestRef(0)},
			inputs:     []ExecutionInput{promptTestText(0, "风格A"), promptTestText(1, "歌词B")},
			wantPrompt: "主风格，风格A\n歌词B", wantInstrumental: true, wantRequests: 1,
		},
		{
			name: "song mode keeps unreferenced text as lyrics", modelID: "music-3.0", instrumental: "false",
			prompt:     []asset.ArchivedPromptToken{promptTestTextToken("主风格，"), promptTestRef(0)},
			inputs:     []ExecutionInput{promptTestText(0, "风格A"), promptTestText(1, "歌词B")},
			wantPrompt: "主风格，风格A", wantLyrics: "歌词B", wantRequests: 1,
		},
		{
			name: "legacy song mode rejects empty unreferenced lyrics", modelID: "music-2.0", instrumental: "false",
			prompt:      []asset.ArchivedPromptToken{promptTestTextToken("主风格，"), promptTestRef(0)},
			inputs:      []ExecutionInput{promptTestText(0, "全部被引用")},
			wantErrCode: "music_lyrics_required_for_model", wantRequests: 0,
		},
		{
			name: "legacy song mode keeps referenced text out of lyrics", modelID: "music-2.0", instrumental: "false",
			prompt:     []asset.ArchivedPromptToken{promptTestTextToken("主风格，"), promptTestRef(0)},
			inputs:     []ExecutionInput{promptTestText(0, "风格A"), promptTestText(1, "歌词B")},
			wantPrompt: "主风格，风格A", wantLyrics: "歌词B", wantRequests: 1,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewMiniMaxFakeServer(t)
			conn := promptTestConnection(t, fake, tc.modelID)
			request := ExecutionRequest{
				ModelID: tc.modelID, InputMode: "music",
				Params: map[string]string{"instrumental": tc.instrumental},
				Prompt: tc.prompt, Inputs: tc.inputs,
			}
			_, err := (miniMaxMusicDriver{}).Submit(context.Background(), conn, request)
			if tc.wantErrCode != "" {
				var taskErr *TaskError
				if !errors.As(err, &taskErr) || taskErr.Retryable || taskErr.Code != tc.wantErrCode {
					t.Fatalf("err = %#v, want %s", err, tc.wantErrCode)
				}
			} else if err != nil {
				t.Fatalf("submit: %v", err)
			}
			reqs := fake.Requests("/v1/music_generation")
			if len(reqs) != tc.wantRequests {
				t.Fatalf("requests = %d", len(reqs))
			}
			if tc.wantRequests == 0 {
				return
			}
			payload := reqs[0].JSON
			if payload["prompt"] != tc.wantPrompt {
				t.Fatalf("prompt = %v", payload["prompt"])
			}
			if tc.wantLyrics != "" && payload["lyrics"] != tc.wantLyrics {
				t.Fatalf("lyrics = %v", payload["lyrics"])
			}
			if tc.wantInstrumental && payload["is_instrumental"] != true {
				t.Fatalf("is_instrumental = %v", payload["is_instrumental"])
			}
			if !tc.wantInstrumental && payload["is_instrumental"] != nil {
				t.Fatalf("unexpected is_instrumental = %v", payload["is_instrumental"])
			}
		})
	}
}

func TestTextDriversCompilePromptReferencesIntoEightBPayload(t *testing.T) {
	t.Parallel()
	imageBytes := testkit.PNG(2, 2)
	imageB64 := base64.StdEncoding.EncodeToString(imageBytes)
	for _, protocol := range TextProtocols() {
		t.Run(protocol, func(t *testing.T) {
			t.Parallel()
			srv, reqs := newSSEServer(t, http.StatusOK, "text/event-stream", textSSEChunkForProtocol(protocol))
			request := ExecutionRequest{
				ModelID: "vision-model",
				Prompt: []asset.ArchivedPromptToken{
					promptTestTextToken("构图："), promptTestRef(2), promptTestTextToken("，"), promptTestRef(1),
				},
				Inputs: []ExecutionInput{
					promptTestText(0, "未引用上游"),
					promptTestText(1, "被引用正文"),
					promptTestMedia(2, NodeKindImage, "reference", "image.png", imageBytes),
				},
			}
			var output strings.Builder
			mustOK(t, textDriverForProtocol(t, protocol).StreamText(
				context.Background(), textConn(protocol, srv.URL, "key", "vision-model"), request,
				func(delta string) error { output.WriteString(delta); return nil },
			))
			payload := mustJSONMap(t, (<-reqs).Body)
			text, imageParts := textPayloadPromptAndImages(t, protocol, payload)
			if text != "未引用上游\n\n构图：图片 1，被引用正文" {
				t.Fatalf("text = %q", text)
			}
			if len(imageParts) != 1 || !strings.Contains(imageParts[0], imageB64) {
				t.Fatalf("images = %#v", imageParts)
			}
		})
	}
}

func TestTextDriversCompileImageReferencesInPayloadOrder(t *testing.T) {
	t.Parallel()
	first, second := testkit.PNG(2, 2), testkit.PNG(3, 3)
	srv, reqs := newSSEServer(t, http.StatusOK, "text/event-stream", textSSEChunkForProtocol(ProtocolOpenAIChat))
	request := ExecutionRequest{
		ModelID: "vision-model",
		Prompt:  []asset.ArchivedPromptToken{promptTestRef(2), promptTestRef(0)},
		Inputs: []ExecutionInput{
			promptTestMedia(0, NodeKindImage, "reference", "first.png", first),
			promptTestText(1, "中间文本"),
			promptTestMedia(2, NodeKindImage, "reference", "second.png", second),
		},
	}
	mustOK(t, textDriverForProtocol(t, ProtocolOpenAIChat).StreamText(
		context.Background(), textConn(ProtocolOpenAIChat, srv.URL, "key", "vision-model"), request,
		func(string) error { return nil },
	))
	payload := mustJSONMap(t, (<-reqs).Body)
	text, images := textPayloadPromptAndImages(t, ProtocolOpenAIChat, payload)
	if text != "中间文本\n\n图片 2图片 1" {
		t.Fatalf("text = %q", text)
	}
	wantFirst := base64.StdEncoding.EncodeToString(first)
	wantSecond := base64.StdEncoding.EncodeToString(second)
	if len(images) != 2 || !strings.Contains(images[0], wantFirst) || !strings.Contains(images[1], wantSecond) {
		t.Fatalf("image order = %#v", images)
	}
}

func TestDriverPromptReferenceErrorsAreNonRetryable(t *testing.T) {
	t.Parallel()
	image := func(slot int) ExecutionInput {
		return promptTestMedia(slot, NodeKindImage, "reference", "image.png", testkit.PNG(2, 2))
	}
	assertRefError := func(t *testing.T, err error, wantCode string, wantParams map[string]string) {
		t.Helper()
		var taskErr *TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != wantCode || !maps.Equal(taskErr.Params, wantParams) || taskErr.Retryable {
			t.Fatalf("err = %#v, want code=%s params=%v", err, wantCode, wantParams)
		}
	}
	fake := testkit.NewMiniMaxFakeServer(t)
	submitCases := []struct {
		name       string
		modelID    string
		wantCode   string
		wantParams map[string]string
		driver     Driver
		request    ExecutionRequest
	}{
		{"v2 slot missing", "MiniMax-H3", "prompt_ref_slot_missing", nil, miniMaxH3VideoDriver{}, ExecutionRequest{
			ModelID: "MiniMax-H3", InputMode: "omni-reference",
			Params: map[string]string{"duration": "5", "aspect_ratio": "16:9"},
			Prompt: []asset.ArchivedPromptToken{{Type: asset.ArchivedPromptTokenTypeRef, FallbackLabel: "参考"}}, Inputs: []ExecutionInput{image(0)},
		}},
		{"v2 input missing", "MiniMax-H3", "prompt_ref_input_missing", map[string]string{"slotIndex": "5"}, miniMaxH3VideoDriver{}, ExecutionRequest{
			ModelID: "MiniMax-H3", InputMode: "omni-reference",
			Params: map[string]string{"duration": "5", "aspect_ratio": "16:9"},
			Prompt: []asset.ArchivedPromptToken{promptTestRef(5)}, Inputs: []ExecutionInput{image(0)},
		}},
		{"v2 detached slot", "MiniMax-H3", "prompt_ref_input_missing", map[string]string{"slotIndex": "-1"}, miniMaxH3VideoDriver{}, ExecutionRequest{
			ModelID: "MiniMax-H3", InputMode: "omni-reference",
			Params: map[string]string{"duration": "5", "aspect_ratio": "16:9"},
			Prompt: []asset.ArchivedPromptToken{asset.NewArchivedRefToken(-1, "失效")}, Inputs: []ExecutionInput{image(0)},
		}},
		{"v1 video reference unsupported", "MiniMax-Hailuo-02", "prompt_ref_unsupported_model", nil, miniMaxV1VideoDriver{}, ExecutionRequest{
			ModelID: "MiniMax-Hailuo-02", InputMode: "first-frame",
			Prompt: []asset.ArchivedPromptToken{promptTestRef(1)},
			Inputs: []ExecutionInput{
				promptTestMedia(0, NodeKindImage, "first_frame", "first.png", testkit.PNG(2, 2)),
				promptTestMedia(1, NodeKindVideo, "reference", "v.mp4", promptTestVideo),
			},
		}},
		{"h3 image video reference unsupported", "MiniMax-H3-Image", "prompt_ref_unsupported_model", nil, miniMaxH3ImageDriver{}, ExecutionRequest{
			ModelID: "MiniMax-H3-Image", InputMode: "reference",
			Params: map[string]string{"aspect_ratio": "16:9"},
			Prompt: []asset.ArchivedPromptToken{promptTestRef(0)},
			Inputs: []ExecutionInput{promptTestMedia(0, NodeKindVideo, "reference", "v.mp4", promptTestVideo)},
		}},
		{"tts reference unsupported", "speech-2.8-turbo", "prompt_ref_unsupported_model", nil, miniMaxTTSDriver{}, ExecutionRequest{
			ModelID: "speech-2.8-turbo", InputMode: "tts",
			Params: map[string]string{"voice_id": "sys-1"},
			Prompt: []asset.ArchivedPromptToken{promptTestRef(0)}, Inputs: []ExecutionInput{image(0)},
		}},
		{"music reference unsupported", "music-3.0", "prompt_ref_unsupported_model", nil, miniMaxMusicDriver{}, ExecutionRequest{
			ModelID: "music-3.0", InputMode: "music",
			Prompt: []asset.ArchivedPromptToken{promptTestRef(0)}, Inputs: []ExecutionInput{image(0)},
		}},
	}
	for _, tc := range submitCases {
		t.Run(tc.name, func(t *testing.T) {
			conn := promptTestConnection(t, fake, tc.modelID)
			_, err := tc.driver.Submit(context.Background(), conn, tc.request)
			assertRefError(t, err, tc.wantCode, tc.wantParams)
		})
	}
	if fake.Count("/v1/files/upload") != 0 || fake.Count("/v2/video_generation") != 0 ||
		fake.Count("/v1/video_generation") != 0 || fake.Count("/v1/t2a_v2") != 0 ||
		fake.Count("/v1/music_generation") != 0 || fake.Count("/v1/images/") != 0 {
		t.Fatalf("reference errors reached provider: %#v", fake.Requests(""))
	}

	srv, reqs := newSSEServer(t, http.StatusOK, "text/event-stream", textSSEChunkForProtocol(ProtocolOpenAIChat))
	err := textDriverForProtocol(t, ProtocolOpenAIChat).StreamText(
		context.Background(), textConn(ProtocolOpenAIChat, srv.URL, "key", "model"),
		ExecutionRequest{
			ModelID: "model",
			Prompt:  []asset.ArchivedPromptToken{promptTestRef(2)},
			Inputs:  []ExecutionInput{image(0)},
		},
		func(string) error { return nil },
	)
	assertRefError(t, err, "prompt_ref_input_missing", map[string]string{"slotIndex": "2"})
	err = textDriverForProtocol(t, ProtocolOpenAIChat).StreamText(
		context.Background(), textConn(ProtocolOpenAIChat, srv.URL, "key", "model"),
		ExecutionRequest{
			ModelID: "model",
			Prompt:  []asset.ArchivedPromptToken{promptTestRef(1)},
			Inputs:  []ExecutionInput{promptTestMedia(1, NodeKindVideo, "reference", "v.mp4", promptTestVideo)},
		},
		func(string) error { return nil },
	)
	assertRefError(t, err, "prompt_ref_unsupported_protocol", nil)
	select {
	case req := <-reqs:
		t.Fatalf("text request sent despite reference error: %s", req.Body)
	default:
	}
}

func textSSEChunkForProtocol(protocol string) string {
	switch protocol {
	case ProtocolOpenAIResponses:
		return "data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\ndata: {\"type\":\"response.completed\"}\n\n"
	case ProtocolAnthropicMessages:
		return "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n"
	case ProtocolGoogleGemini:
		return "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"OK\"}]},\"finishReason\":\"STOP\"}]}\n\n"
	default:
		return "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\n"
	}
}

func textPayloadPromptAndImages(t *testing.T, protocol string, payload map[string]any) (string, []string) {
	t.Helper()
	images := []string{}
	text := ""
	switch protocol {
	case ProtocolOpenAIChat:
		parts := payload["messages"].([]any)[0].(map[string]any)["content"].([]any)
		for _, part := range parts {
			item := part.(map[string]any)
			if item["type"] == "text" {
				text = item["text"].(string)
			} else {
				images = append(images, item["image_url"].(map[string]any)["url"].(string))
			}
		}
	case ProtocolOpenAIResponses:
		parts := payload["input"].([]any)[0].(map[string]any)["content"].([]any)
		for _, part := range parts {
			item := part.(map[string]any)
			if item["type"] == "input_text" {
				text = item["text"].(string)
			} else {
				images = append(images, item["image_url"].(string))
			}
		}
	case ProtocolAnthropicMessages:
		parts := payload["messages"].([]any)[0].(map[string]any)["content"].([]any)
		for _, part := range parts {
			item := part.(map[string]any)
			if item["type"] == "text" {
				text = item["text"].(string)
			} else {
				images = append(images, item["source"].(map[string]any)["data"].(string))
			}
		}
	case ProtocolGoogleGemini:
		parts := payload["contents"].([]any)[0].(map[string]any)["parts"].([]any)
		for _, part := range parts {
			item := part.(map[string]any)
			if item["text"] != nil {
				text = item["text"].(string)
			} else {
				images = append(images, item["inlineData"].(map[string]any)["data"].(string))
			}
		}
	}
	return text, images
}
