package node_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func promptSlot(id, kind, assetID, sourceNodeID, role string) node.ReferenceSlot {
	return node.ReferenceSlot{ID: id, Kind: kind, AssetID: assetID, SourceNodeID: sourceNodeID, Role: role}
}

func promptRefToken(slotID string) generation.PromptToken {
	return generation.PromptToken{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"}
}

func promptTextToken(text string) generation.PromptToken {
	return generation.PromptToken{Type: generation.PromptTokenTypeText, Text: text}
}

func savePromptConfig(
	t *testing.T,
	f *taskEngineFixture,
	nodeID, providerID, modelID, mode string,
	refs []node.ReferenceSlot,
	prompt []generation.PromptToken,
) node.NodeConfig {
	t.Helper()
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, providerID, modelID, configNodeKind(t, f, nodeID))
	config.ProviderID, config.ModelID, config.InputMode = providerID, modelID, mode
	config.References, config.Prompt = refs, prompt
	config.Params = generation.DefaultParamValues(model.Capabilities, mode)
	saved, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, config)
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func configNodeKind(t *testing.T, f *taskEngineFixture, nodeID string) string {
	t.Helper()
	record, err := f.nodes.GetNode(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	return record.Type
}

func submitPromptTask(t *testing.T, f *taskEngineFixture, nodeID string) generation.TaskSummary {
	t.Helper()
	task, err := f.nodes.SubmitNodeTask(f.ctx, nodeID)
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	return waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
	})
}

func frozenPrompt(t *testing.T, f *taskEngineFixture, taskID string) []asset.ArchivedPromptToken {
	t.Helper()
	rows, err := f.store.Query(f.ctx, "SELECT prompt FROM generation_tasks WHERE id=?", taskID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 {
		t.Fatalf("task %s has no stored prompt", taskID)
	}
	return decodeArchivedPrompt(t, rows.Values[0][0].(string))
}

func frozenInputNames(t *testing.T, f *taskEngineFixture, taskID string) []string {
	t.Helper()
	rows, err := f.store.Query(f.ctx,
		"SELECT name FROM generation_task_inputs WHERE task_id=? ORDER BY slot_index", taskID)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		names = append(names, row[0].(string))
	}
	return names
}

func decodePromptPNG(t *testing.T, uri string) []byte {
	t.Helper()
	comma := strings.IndexByte(uri, ',')
	if comma < 0 {
		t.Fatalf("invalid data uri")
	}
	decoded, err := base64.StdEncoding.DecodeString(uri[comma+1:])
	if err != nil {
		t.Fatal(err)
	}
	return decoded
}

func TestSubmitNodeTaskFreezesPromptAndInputsFromSameRevision(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("succeeded")
	fake.SetMediaBytes(testkit.PNG(6, 4), nil, cachedTestMP4(t))
	fake.SetFault("/v1/files/upload", testkit.MiniMaxFault{Delay: 100 * time.Millisecond})
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "冻结提示词")
	p := createMiniMaxProvider(t, f, "冻结账号", fake.URL(), "freeze-key")

	imageA := importTestImage(t, f.assets, proj.ID, "a.png", 3, 3)
	imageB := importTestImage(t, f.assets, proj.ID, "b.png", 4, 4)
	video := importTestVideoMP4(t, f.assets, proj.ID, "clip.mp4")
	text1, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, text1.ID, "被引用文本")
	text2, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, text2.ID, "未引用文本")
	target, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "video")

	refs := []node.ReferenceSlot{
		promptSlot("slot-b", "independent_asset", imageB.ID, "", "reference"),
		promptSlot("slot-text-1", "node_reference", "", text1.ID, "reference"),
		promptSlot("slot-a", "independent_asset", imageA.ID, "", "reference"),
		promptSlot("slot-text-2", "node_reference", "", text2.ID, "reference"),
		promptSlot("slot-video", "independent_asset", video.ID, "", "reference"),
		promptSlot("slot-a2", "independent_asset", imageA.ID, "", "reference"),
	}
	prompt := []generation.PromptToken{
		promptTextToken("开场"),
		promptRefToken("slot-a2"),
		promptRefToken("slot-b"),
		promptRefToken("slot-video"),
		promptRefToken("slot-text-1"),
		promptTextToken("结束"),
	}
	savePromptConfig(t, f, target.ID, p.ID, "MiniMax-H3", "omni-reference", refs, prompt)

	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	wantFrozen := []asset.ArchivedPromptToken{
		asset.NewArchivedTextToken("开场"),
		asset.NewArchivedRefToken(5, "a"),
		asset.NewArchivedRefToken(0, "b"),
		asset.NewArchivedRefToken(4, "clip"),
		asset.NewArchivedRefToken(1, text1.Name),
		asset.NewArchivedTextToken("结束"),
	}
	if got := frozenPrompt(t, f, task.ID); !reflect.DeepEqual(got, wantFrozen) {
		t.Fatalf("frozen prompt = %#v", got)
	}
	wantNames := []string{imageB.Name, text1.Name, imageA.Name, text2.Name, video.Name, imageA.Name}
	gotNames := frozenInputNames(t, f, task.ID)
	if len(gotNames) != len(wantNames) {
		t.Fatalf("frozen input names = %#v", gotNames)
	}
	for index, want := range wantNames {
		if gotNames[index] != want {
			t.Fatalf("frozen input %d name = %q, want %q", index, gotNames[index], want)
		}
	}

	finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("task = %#v", finished)
	}
	reqs := fake.Requests("/v2/video_generation")
	if len(reqs) != 1 {
		t.Fatalf("requests = %d", len(reqs))
	}
	content := reqs[0].JSON["content"].([]any)
	wantPrompt := "开场<Picture 3><Picture 1><Video 1><Text 1>结束\n\n<Text 1>\n被引用文本\n\n<Text 2>\n未引用文本"
	if content[0].(map[string]any)["text"] != wantPrompt {
		t.Fatalf("compiled prompt = %v", content[0].(map[string]any)["text"])
	}
	if len(content) != 5 {
		t.Fatalf("content = %#v", content)
	}
}

func TestSubmitNodeTaskSkipsEmptySlotWhenFreezingPromptRefs(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("succeeded")
	fake.SetMediaBytes(testkit.PNG(6, 4), nil, cachedTestMP4(t))
	fake.SetFault("/v1/files/upload", testkit.MiniMaxFault{Delay: 100 * time.Millisecond})
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "空槽冻结")
	p := createMiniMaxProvider(t, f, "空槽账号", fake.URL(), "empty-slot-key")

	imageA := importTestImage(t, f.assets, proj.ID, "a.png", 3, 3)
	imageB := importTestImage(t, f.assets, proj.ID, "b.png", 4, 4)
	emptyText, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	target, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "video")
	refs := []node.ReferenceSlot{
		promptSlot("slot-a", "independent_asset", imageA.ID, "", "reference"),
		promptSlot("slot-empty", "node_reference", "", emptyText.ID, "reference"),
		promptSlot("slot-b", "independent_asset", imageB.ID, "", "reference"),
	}
	prompt := []generation.PromptToken{
		promptTextToken("图"), promptRefToken("slot-b"),
	}
	savePromptConfig(t, f, target.ID, p.ID, "MiniMax-H3", "omni-reference", refs, prompt)

	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	wantFrozen := []asset.ArchivedPromptToken{
		asset.NewArchivedTextToken("图"),
		asset.NewArchivedRefToken(1, "b"),
	}
	if got := frozenPrompt(t, f, task.ID); !reflect.DeepEqual(got, wantFrozen) {
		t.Fatalf("frozen prompt = %#v", got)
	}
	if names := frozenInputNames(t, f, task.ID); len(names) != 2 {
		t.Fatalf("frozen inputs = %#v", names)
	}
	finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("task = %#v", finished)
	}
	content := fake.Requests("/v2/video_generation")[0].JSON["content"].([]any)
	if content[0].(map[string]any)["text"] != "图<Picture 2>" {
		t.Fatalf("compiled prompt = %v", content[0].(map[string]any)["text"])
	}
}

func TestSubmitNodeTaskSwappedFramesKeepOutboundOrderConsistent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "首尾帧交换")
	p := createMiniMaxProvider(t, f, "首尾帧账号", fake.URL(), "swap-key")

	firstImage := importTestImage(t, f.assets, proj.ID, "first.png", 2, 2)
	lastImage := importTestImage(t, f.assets, proj.ID, "last.png", 3, 3)
	firstBytes := readTestAssetBytes(t, f, firstImage)
	lastBytes := readTestAssetBytes(t, f, lastImage)
	target, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "video")
	prompt := []generation.PromptToken{
		promptTextToken("从"), promptRefToken("slot-first"), promptTextToken("到"), promptRefToken("slot-last"),
	}
	savePromptConfig(t, f, target.ID, p.ID, "MiniMax-Hailuo-02", "first-last-frame", []node.ReferenceSlot{
		promptSlot("slot-first", "independent_asset", firstImage.ID, "", "first_frame"),
		promptSlot("slot-last", "independent_asset", lastImage.ID, "", "last_frame"),
	}, prompt)
	if done := submitPromptTask(t, f, target.ID); done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("first submit = %#v", done)
	}

	config, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
	config.References = []node.ReferenceSlot{
		promptSlot("slot-last", "independent_asset", lastImage.ID, "", "last_frame"),
		promptSlot("slot-first", "independent_asset", firstImage.ID, "", "first_frame"),
	}
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config); err != nil {
		t.Fatalf("swap save: %v", err)
	}
	if done := submitPromptTask(t, f, target.ID); done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("second submit = %#v", done)
	}

	reqs := fake.Requests("/v1/video_generation")
	if len(reqs) != 2 {
		t.Fatalf("requests = %d", len(reqs))
	}
	first, second := reqs[0].JSON, reqs[1].JSON
	if first["prompt"] != "从首帧到尾帧" || second["prompt"] != "从尾帧到首帧" {
		t.Fatalf("prompts = %v / %v", first["prompt"], second["prompt"])
	}
	if !bytes.Equal(decodePromptPNG(t, first["first_frame_image"].(string)), firstBytes) ||
		!bytes.Equal(decodePromptPNG(t, first["last_frame_image"].(string)), lastBytes) ||
		!bytes.Equal(decodePromptPNG(t, second["first_frame_image"].(string)), lastBytes) ||
		!bytes.Equal(decodePromptPNG(t, second["last_frame_image"].(string)), firstBytes) {
		t.Fatalf("frame media order does not follow swapped slots")
	}
}

func readTestAssetBytes(t *testing.T, f *taskEngineFixture, record asset.Asset) []byte {
	t.Helper()
	reader, err := f.assets.OpenBlob(f.ctx, record.BlobID)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	data, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestSubmitNodeTaskImageDriversCompilePromptReferences(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "图片编译")
	p := createMiniMaxProvider(t, f, "图片账号", fake.URL(), "image-key")

	imageA := importTestImage(t, f.assets, proj.ID, "a.png", 2, 2)
	imageB := importTestImage(t, f.assets, proj.ID, "b.png", 3, 3)
	textReferenced, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, textReferenced.ID, "被引用")
	textExtra, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, textExtra.ID, "未引用")

	target, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "image")
	savePromptConfig(t, f, target.ID, p.ID, "MiniMax-H3-Image", "reference", []node.ReferenceSlot{
		promptSlot("slot-a", "independent_asset", imageA.ID, "", "reference"),
		promptSlot("slot-text", "node_reference", "", textReferenced.ID, "reference"),
		promptSlot("slot-b", "independent_asset", imageB.ID, "", "reference"),
		promptSlot("slot-extra", "node_reference", "", textExtra.ID, "reference"),
	}, []generation.PromptToken{
		promptTextToken("风格"), promptRefToken("slot-b"), promptRefToken("slot-text"), promptTextToken("完成"), promptRefToken("slot-text"),
	})
	if done := submitPromptTask(t, f, target.ID); done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("h3 submit = %#v", done)
	}
	h3Payload := fake.Requests("/v1/images/edits")[0].JSON
	if h3Payload["prompt"] != "风格<Picture 2><Text 1>完成<Text 1>\n\n<Text 1>\n被引用\n\n<Text 2>\n未引用" {
		t.Fatalf("h3 prompt = %v", h3Payload["prompt"])
	}
	h3Images := h3Payload["images"].([]any)
	if len(h3Images) != 2 ||
		!bytes.Equal(decodePromptPNG(t, h3Images[0].(map[string]any)["image_url"].(string)), readTestAssetBytes(t, f, imageA)) ||
		!bytes.Equal(decodePromptPNG(t, h3Images[1].(map[string]any)["image_url"].(string)), readTestAssetBytes(t, f, imageB)) {
		t.Fatalf("h3 image order mismatch")
	}

	single, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "image")
	savePromptConfig(t, f, single.ID, p.ID, "image-01", "reference", []node.ReferenceSlot{
		promptSlot("slot-single", "independent_asset", imageA.ID, "", "reference"),
		promptSlot("slot-text", "node_reference", "", textReferenced.ID, "reference"),
	}, []generation.PromptToken{
		promptTextToken("画面"), promptRefToken("slot-single"), promptRefToken("slot-text"),
	})
	if done := submitPromptTask(t, f, single.ID); done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("image-01 submit = %#v", done)
	}
	if got := fake.Requests("/v1/image_generation")[0].JSON["prompt"]; got != "画面<Picture 1><Text 1>\n\n<Text 1>\n被引用" {
		t.Fatalf("image-01 prompt = %v", got)
	}
}

func TestSubmitNodeTaskTTSCompilesTextReferences(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(nil, cachedTestAudio(t, ".mp3", "libmp3lame"), nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "语音编译")
	p := createMiniMaxProvider(t, f, "语音账号", fake.URL(), "tts-key")

	referenced, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, referenced.ID, "被引用")
	extra, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, extra.ID, "未引用")
	target, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "audio")
	savePromptConfig(t, f, target.ID, p.ID, "speech-2.8-turbo", "tts", []node.ReferenceSlot{
		promptSlot("slot-text", "node_reference", "", referenced.ID, "reference"),
		promptSlot("slot-extra", "node_reference", "", extra.ID, "reference"),
	}, []generation.PromptToken{
		promptTextToken("朗读："), promptRefToken("slot-text"),
	})
	config, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
	config.Params["voice_id"] = "sys-1"
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	if done := submitPromptTask(t, f, target.ID); done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("tts submit = %#v", done)
	}
	if got := fake.Requests("/v1/t2a_v2")[0].JSON["text"]; got != "朗读：被引用\n未引用" {
		t.Fatalf("tts text = %v", got)
	}
}

func TestSubmitNodeTaskMusicCompilesTextReferencesByMode(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(nil, cachedTestAudio(t, ".mp3", "libmp3lame"), nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "音乐编译")
	p := createMiniMaxProvider(t, f, "音乐账号", fake.URL(), "music-key")

	referenced, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, referenced.ID, "风格A")
	extra, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, extra.ID, "歌词B")
	refs := []node.ReferenceSlot{
		promptSlot("slot-text", "node_reference", "", referenced.ID, "reference"),
		promptSlot("slot-extra", "node_reference", "", extra.ID, "reference"),
	}
	prompt := []generation.PromptToken{promptTextToken("主风格，"), promptRefToken("slot-text")}

	prepareMusic := func(modelID, instrumental string, withExtra bool) string {
		target, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "audio")
		usedRefs := refs
		if !withExtra {
			usedRefs = refs[:1]
		}
		savePromptConfig(t, f, target.ID, p.ID, modelID, "music", usedRefs, prompt)
		config, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		config.Params["instrumental"] = instrumental
		if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config); err != nil {
			t.Fatal(err)
		}
		return target.ID
	}
	submitMusic := func(modelID, instrumental string, withExtra bool) generation.TaskSummary {
		return submitPromptTask(t, f, prepareMusic(modelID, instrumental, withExtra))
	}

	if done := submitMusic("music-3.0", "true", true); done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("instrumental submit = %#v", done)
	}
	if done := submitMusic("music-3.0", "false", true); done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("song submit = %#v", done)
	}
	missingTarget := prepareMusic("music-2.0", "false", false)
	if _, err := f.nodes.SubmitNodeTask(f.ctx, missingTarget); err == nil {
		t.Fatal("legacy missing lyrics unexpectedly submitted")
	} else {
		appErr := appErrorCode(t, err)
		if appErr.Code != "config_validation_failed" || !hasAppErrorIssue(appErr, "music_lyrics_required_for_model") {
			t.Fatalf("legacy missing lyrics err = %v", appErr)
		}
	}
	if done := submitMusic("music-2.0", "false", true); done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("legacy song submit = %#v", done)
	}

	reqs := fake.Requests("/v1/music_generation")
	if len(reqs) != 3 {
		t.Fatalf("requests = %d", len(reqs))
	}
	instrumental, song, legacy := reqs[0].JSON, reqs[1].JSON, reqs[2].JSON
	if instrumental["prompt"] != "主风格，风格A\n歌词B" || instrumental["is_instrumental"] != true {
		t.Fatalf("instrumental payload = %#v", instrumental)
	}
	if _, has := instrumental["lyrics"]; has {
		t.Fatalf("instrumental sent lyrics")
	}
	if song["prompt"] != "主风格，风格A" || song["lyrics"] != "歌词B" {
		t.Fatalf("song payload = %#v", song)
	}
	if legacy["prompt"] != "主风格，风格A" || legacy["lyrics"] != "歌词B" {
		t.Fatalf("legacy payload = %#v", legacy)
	}
}

func TestSubmitNodeTaskTextDriversCompilePromptReferences(t *testing.T) {
	t.Parallel()
	imageBytes := testkit.PNG(2, 2)
	imageB64 := base64.StdEncoding.EncodeToString(imageBytes)
	for _, protocol := range []string{generation.ProtocolOpenAIChat, generation.ProtocolOpenAIResponses, generation.ProtocolAnthropicMessages, generation.ProtocolGoogleGemini} {
		t.Run(protocol, func(t *testing.T) {
			t.Parallel()
			srv, reqs := newLoopbackTextServer(t, protocol, "OK")
			f, p := newTextFixture(t, srv.URL, protocol, "vision-model", false)
			proj, _ := f.projects.CreateProject(f.ctx, "文本编译")

			image := importTestImage(t, f.assets, proj.ID, "image.png", 2, 2)
			referenced, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
			_, _ = f.nodes.UpdateTextNodeBody(f.ctx, referenced.ID, "被引用正文")
			extra, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
			_, _ = f.nodes.UpdateTextNodeBody(f.ctx, extra.ID, "未引用正文")
			target, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
			savePromptConfig(t, f, target.ID, p.ID, "vision-model", "script", []node.ReferenceSlot{
				promptSlot("slot-image", "independent_asset", image.ID, "", "reference"),
				promptSlot("slot-text", "node_reference", "", referenced.ID, "reference"),
				promptSlot("slot-extra", "node_reference", "", extra.ID, "reference"),
			}, []generation.PromptToken{
				promptTextToken("构图："), promptRefToken("slot-image"), promptTextToken("，"), promptRefToken("slot-text"),
			})
			done := submitPromptTask(t, f, target.ID)
			if done.Status != generation.TaskStatusSucceeded {
				t.Fatalf("submit = %#v", done)
			}
			req := <-reqs
			text, images := nodeTextPayloadPromptAndImages(t, protocol, req.Body)
			if text != "未引用正文\n\n构图：图片 1，被引用正文" {
				t.Fatalf("payload text = %q", text)
			}
			if len(images) != 1 || !strings.Contains(images[0], imageB64) {
				t.Fatalf("payload images = %#v", images)
			}
		})
	}
}

func nodeTextPayloadPromptAndImages(t *testing.T, protocol string, raw []byte) (string, []string) {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("payload = %s", raw)
	}
	images := []string{}
	text := ""
	switch protocol {
	case generation.ProtocolOpenAIChat:
		content := payload["messages"].([]any)[0].(map[string]any)["content"]
		if rawText, ok := content.(string); ok {
			text = rawText
			return text, images
		}
		parts := content.([]any)
		for _, part := range parts {
			item := part.(map[string]any)
			if item["type"] == "text" {
				text = item["text"].(string)
			} else {
				images = append(images, item["image_url"].(map[string]any)["url"].(string))
			}
		}
	case generation.ProtocolOpenAIResponses:
		parts := payload["input"].([]any)[0].(map[string]any)["content"].([]any)
		for _, part := range parts {
			item := part.(map[string]any)
			if item["type"] == "input_text" {
				text = item["text"].(string)
			} else {
				images = append(images, item["image_url"].(string))
			}
		}
	case generation.ProtocolAnthropicMessages:
		parts := payload["messages"].([]any)[0].(map[string]any)["content"].([]any)
		for _, part := range parts {
			item := part.(map[string]any)
			if item["type"] == "text" {
				text = item["text"].(string)
			} else {
				images = append(images, item["source"].(map[string]any)["data"].(string))
			}
		}
	case generation.ProtocolGoogleGemini:
		parts := payload["contents"].([]any)[0].(map[string]any)["parts"].([]any)
		for _, part := range parts {
			item := part.(map[string]any)
			if item["text"] != nil {
				text = item["text"].(string)
			} else {
				images = append(images, item["inlineData"].(map[string]any)["data"].(string))
			}
		}
	default:
		t.Fatalf("unknown protocol %s", protocol)
	}
	return text, images
}

func TestConcurrentConfigWriteDuringSubmitKeepsFrozenPrompt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("succeeded")
	fake.SetMediaBytes(testkit.PNG(6, 4), nil, cachedTestMP4(t))
	fake.SetFault("/v2/video_generation", testkit.MiniMaxFault{Delay: 150 * time.Millisecond})
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "写入交错")
	p := createMiniMaxProvider(t, f, "交错账号", fake.URL(), "interleave-key")

	image := importTestImage(t, f.assets, proj.ID, "a.png", 2, 2)
	target, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "video")
	savePromptConfig(t, f, target.ID, p.ID, "MiniMax-H3", "omni-reference", []node.ReferenceSlot{
		promptSlot("slot-a", "independent_asset", image.ID, "", "reference"),
	}, []generation.PromptToken{
		promptTextToken("冻结提示词"), promptRefToken("slot-a"),
	})
	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	testkit.Eventually(t, 3*time.Second, "provider submit started", func() bool {
		return fake.Count("/v2/video_generation") == 1
	})
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		Prompt: &[]generation.PromptToken{promptTextToken("任务运行中的写入")},
	}); err == nil || !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("concurrent config write err = %v", err)
	}
	if got := fake.Requests("/v2/video_generation")[0].JSON["content"].([]any)[0].(map[string]any)["text"]; got != "冻结提示词<Picture 1>" {
		t.Fatalf("compiled prompt = %v", got)
	}
	finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("task = %#v", finished)
	}
}
