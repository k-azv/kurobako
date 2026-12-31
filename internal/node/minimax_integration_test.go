package node_test

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func createMiniMaxProvider(t *testing.T, f *taskEngineFixture, name, baseURL, apiKey string) generation.ProviderSummary {
	t.Helper()
	p, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: name, PresetID: "minimax", Models: allMiniMaxTestModels(), BaseURL: baseURL, APIKey: apiKey,
	})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func submitConfigAndWait(
	t *testing.T, f *taskEngineFixture, projectID, kind, providerID, modelID, mode, prompt string,
	params map[string]string, refs []node.ReferenceSlot, linkNodeIDs ...string,
) (string, generation.TaskSummary) {
	t.Helper()
	c, _ := f.nodes.CreateNodeForTest(f.ctx, projectID, kind)
	for _, srcID := range linkNodeIDs {
		_ = f.nodes.AddNodeReference(f.ctx, srcID, c.ID)
	}
	if params == nil {
		m := f.catalog.ResolveModelForNode(f.ctx, providerID, modelID, kind)
		params = generation.DefaultParamValues(m.Capabilities, mode)
	}
	d, _ := f.nodes.GetNodeConfig(f.ctx, c.ID)
	d.ProviderID, d.ModelID, d.InputMode, d.Params, d.References = providerID, modelID, mode, params, refs
	d.Prompt = promptTokens(prompt)
	if _, err := f.nodes.SaveNodeConfig(f.ctx, c.ID, d); err != nil {
		t.Fatal(err)
	}
	task, err := f.nodes.SubmitNodeTask(f.ctx, c.ID)
	if err != nil {
		t.Fatalf("submit %s/%s: %v", modelID, mode, err)
	}
	return c.ID, waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
	})
}

func submitConfigExpectValidationError(
	t *testing.T, f *taskEngineFixture, projectID, kind, providerID, modelID, mode, prompt string,
	params map[string]string, refs []node.ReferenceSlot,
) (string, *platform.AppError) {
	t.Helper()
	c, _ := f.nodes.CreateNodeForTest(f.ctx, projectID, kind)
	if params == nil {
		m := f.catalog.ResolveModelForNode(f.ctx, providerID, modelID, kind)
		params = generation.DefaultParamValues(m.Capabilities, mode)
	}
	d, _ := f.nodes.GetNodeConfig(f.ctx, c.ID)
	d.ProviderID, d.ModelID, d.InputMode, d.Params, d.References = providerID, modelID, mode, params, refs
	d.Prompt = promptTokens(prompt)
	if _, err := f.nodes.SaveNodeConfig(f.ctx, c.ID, d); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SubmitNodeTask(f.ctx, c.ID); err == nil {
		t.Fatal("SubmitNodeTask unexpectedly succeeded")
	} else {
		return c.ID, appErrorCode(t, err)
	}
	return c.ID, &platform.AppError{}
}

func hasAppErrorIssueField(appErr *platform.AppError, code, field string) bool {
	for _, issue := range appErr.Issues {
		if issue.Code == code && issue.Field == field {
			return true
		}
	}
	return false
}

func paramsWith(t *testing.T, f *taskEngineFixture, pid, modelID, kind, mode string, kv ...string) map[string]string {
	t.Helper()
	m := f.catalog.ResolveModelForNode(f.ctx, pid, modelID, kind)
	p := generation.DefaultParamValues(m.Capabilities, mode)
	for i := 0; i < len(kv); i += 2 {
		p[kv[i]] = kv[i+1]
	}
	return p
}

func TestMiniMaxAll20ModelsResolvedAndSubmittable(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetUseDownloadURL(true)
	fake.SetInitialV1Status("Success")
	fake.SetInitialV2Status("succeeded")
	fake.SetMediaBytes(testkit.PNG(6, 6), testkit.MinimalWAV(), cachedTestMP4(t))

	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "全量20模型")
	p := createMiniMaxProvider(t, f, "MiniMax 全量", fake.URL(), "all-20-key")

	for _, item := range []struct {
		id, kind string
		cancel   bool
	}{
		{"MiniMax-H3", generation.NodeKindVideo, true},
		{"MiniMax-H3-Max", generation.NodeKindVideo, true},
		{"MiniMax-H3-Lite", generation.NodeKindVideo, true},
		{"MiniMax-H3-Highspeed", generation.NodeKindVideo, true},
		{"MiniMax-Hailuo-02", generation.NodeKindVideo, false},
		{"MiniMax-Hailuo-2.3", generation.NodeKindVideo, false},
		{"MiniMax-Hailuo-2.3-Fast", generation.NodeKindVideo, false},
		{"MiniMax-H3-Image", generation.NodeKindImage, false},
		{"image-01", generation.NodeKindImage, false},
		{"image-01-live", generation.NodeKindImage, false},
		{"speech-2.8-turbo", generation.NodeKindAudio, false},
		{"speech-2.8-hd", generation.NodeKindAudio, false},
		{"speech-2.6-turbo", generation.NodeKindAudio, false},
		{"speech-2.6-hd", generation.NodeKindAudio, false},
		{"speech-02-turbo", generation.NodeKindAudio, false},
		{"speech-02-hd", generation.NodeKindAudio, false},
		{"music-3.0", generation.NodeKindAudio, false},
		{"music-2.6", generation.NodeKindAudio, false},
		{"music-2.5", generation.NodeKindAudio, false},
		{"music-2.0", generation.NodeKindAudio, false},
	} {
		t.Run("resolve/"+item.id, func(t *testing.T) {
			m := f.catalog.ResolveModelForNode(f.ctx, p.ID, item.id, item.kind)
			wantCapability := generation.CancelCapabilityNone
			if item.cancel {
				wantCapability = generation.CancelCapabilityQueuedOnly
			}
			if m.Status != generation.ResolvedModelStatusAvailable || m.CancelCapability != wantCapability {
				t.Fatalf("resolve %s = %#v", item.id, m)
			}
		})
	}
	for _, rep := range []struct{ kind, id, mode string }{
		{generation.NodeKindImage, "image-01", "text-to-image"},
		{generation.NodeKindImage, "MiniMax-H3-Image", "text-to-image"},
		{generation.NodeKindAudio, "speech-2.8-turbo", "tts"},
		{generation.NodeKindAudio, "music-3.0", "music"},
		{generation.NodeKindVideo, "MiniMax-Hailuo-02", "text-to-video"},
		{generation.NodeKindVideo, "MiniMax-H3", "text-to-video"},
	} {
		t.Run("submit/"+rep.id, func(t *testing.T) {
			if _, done := submitConfigAndWait(t, f, proj.ID, rep.kind, p.ID, rep.id, rep.mode, "代表型号验证", nil, nil); done.Status != generation.TaskStatusSucceeded || done.OutputAssetID == "" {
				t.Fatalf("rep %s = %#v", rep.id, done)
			}
		})
	}
}

func TestMiniMaxImage01AndLiveEndToEnd(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(testkit.PNG(10, 8), nil, nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "图片测试")
	p := createMiniMaxProvider(t, f, "MiniMax 图片", fake.URL(), "img-key-01")

	_, t2i := submitConfigAndWait(t, f, proj.ID, "image", p.ID, "image-01", "text-to-image", "雨夜街角",
		paramsWith(t, f, p.ID, "image-01", "image", "text-to-image", "prompt_optimizer", "true"), nil)
	if a, _ := f.assets.GetAsset(f.ctx, t2i.OutputAssetID); a.Width != 10 || a.Height != 8 {
		t.Fatalf("t2i asset = %#v", a)
	}

	fake.SetUseDownloadURL(true)
	fake.SetMediaBytes(testkit.PNG(12, 9), nil, nil)
	upNode, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "image")
	gp := importTestImage(t, f.assets, proj.ID, "grandparent.png", 3, 3)
	_ = f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID: gp.ID, ProjectID: proj.ID, ProviderID: p.ID, ModelID: "image-01", InputMode: "text-to-image", Prompt: asset.ArchivedPromptTokensFromText("上游"),
	})
	refImg := importTestImage(t, f.assets, proj.ID, "char.png", 5, 5)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, upNode.ID, refImg.ID); err != nil {
		t.Fatal(err)
	}
	txtNode, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, txtNode.ID, "补充文字参考")
	_, refDone := submitConfigAndWait(t, f, proj.ID, "image", p.ID, "image-01", "reference", "海边肖像", nil,
		[]node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: upNode.ID, Role: "reference"}, {Kind: "node_reference", SourceNodeID: txtNode.ID, Role: "reference"}},
		upNode.ID, txtNode.ID)
	refOut, _ := f.assets.GetAsset(f.ctx, refDone.OutputAssetID)
	meta, _ := f.assets.GetAssetMetadata(f.ctx, refDone.OutputAssetID)
	if refOut.Width != 12 || refOut.Height != 9 || meta == nil || len(meta.Inputs) != 2 || meta.Inputs[0].InputAssetID != refImg.ID || meta.Inputs[1].Kind != "text" {
		t.Fatalf("refOut=%#v meta=%#v", refOut, meta)
	}

	fake.SetMediaBytes(testkit.PNG(14, 10), nil, nil)
	liveImg := importTestImage(t, f.assets, proj.ID, "live-ref.png", 4, 4)
	_, liveDone := submitConfigAndWait(t, f, proj.ID, "image", p.ID, "image-01-live", "reference", "动漫风格", nil,
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: liveImg.ID, Role: "reference"}})
	if a, _ := f.assets.GetAsset(f.ctx, liveDone.OutputAssetID); a.Width != 14 || a.Height != 10 {
		t.Fatalf("live asset = %#v", a)
	}

	reqs := fake.Requests("/v1/image_generation")
	if len(reqs) != 3 || reqs[0].Auth != "Bearer img-key-01" || reqs[0].JSON["prompt_optimizer"] != true {
		t.Fatalf("reqs[0] = %#v", reqs)
	}
	for _, idx := range []int{1, 2} {
		raw := string(reqs[idx].Body)
		if strings.Contains(raw, "127.0.0.1") || strings.Contains(raw, "localhost") || !strings.Contains(raw, "data:image/png;base64,") {
			t.Fatalf("req[%d] = %s", idx, raw)
		}
	}
	if !strings.Contains(string(reqs[1].Body), "补充文字参考") || reqs[2].JSON["model"] != "image-01-live" {
		t.Fatalf("req[1]/req[2] = %s / %s", reqs[1].Body, reqs[2].Body)
	}
}

func TestMiniMaxH3ImageEndToEndAndPreSubmitChecks(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "H3图片")
	p := createMiniMaxProvider(t, f, "MiniMax H3", fake.URL(), "h3-secret")

	_, blockedErr := submitConfigExpectValidationError(t, f, proj.ID, "image", p.ID, "MiniMax-H3-Image", "text-to-image", "自动比例拦截",
		paramsWith(t, f, p.ID, "MiniMax-H3-Image", "image", "text-to-image", "disable_prompt_enhanced", "true", "aspect_ratio", "auto"), nil)
	if blockedErr.Code != "config_validation_failed" || !hasAppErrorIssue(blockedErr, "image_aspect_ratio_required_without_prompt_enhanced") ||
		fake.Count("/v1/images/") != 0 || countRows(t, f, "generation_tasks") != 0 {
		t.Fatalf("blocked = %#v hits=%d", blockedErr, fake.Count("/v1/images/"))
	}

	fake.SetUseDownloadURL(true)
	fake.SetMediaBytes(testkit.PNG(16, 9), nil, nil)
	_, gen := submitConfigAndWait(t, f, proj.ID, "image", p.ID, "MiniMax-H3-Image", "text-to-image", "雪山晨雾",
		paramsWith(t, f, p.ID, "MiniMax-H3-Image", "image", "text-to-image", "disable_prompt_enhanced", "true", "aspect_ratio", "16:9", "resolution", "2K"), nil)
	if a, _ := f.assets.GetAsset(f.ctx, gen.OutputAssetID); a.Width != 16 || a.Height != 9 {
		t.Fatalf("gen asset = %#v", a)
	}

	img1 := importTestImage(t, f.assets, proj.ID, "ref1.png", 3, 3)
	img2 := importTestImage(t, f.assets, proj.ID, "ref2.png", 4, 4)
	for _, tc := range []struct {
		useURL bool
		w, h   int
	}{{false, 8, 8}, {true, 7, 11}} {
		fake.SetUseDownloadURL(tc.useURL)
		fake.SetMediaBytes(testkit.PNG(tc.w, tc.h), nil, nil)
		_, edit := submitConfigAndWait(t, f, proj.ID, "image", p.ID, "MiniMax-H3-Image", "reference", "多图融合",
			paramsWith(t, f, p.ID, "MiniMax-H3-Image", "image", "reference", "aspect_ratio", "auto"),
			[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: img1.ID, Role: "reference"}, {Kind: "independent_asset", AssetID: img2.ID, Role: "reference"}})
		a, _ := f.assets.GetAsset(f.ctx, edit.OutputAssetID)
		meta, _ := f.assets.GetAssetMetadata(f.ctx, edit.OutputAssetID)
		if a.Width != tc.w || a.Height != tc.h || meta == nil || len(meta.Inputs) != 2 || meta.Inputs[0].InputAssetID != img1.ID || meta.Inputs[1].InputAssetID != img2.ID {
			t.Fatalf("edit = %#v meta=%#v", a, meta)
		}
	}

	genReqs, editReqs := fake.Requests("/v1/images/generations"), fake.Requests("/v1/images/edits")
	if len(genReqs) != 1 || len(editReqs) != 2 || genReqs[0].JSON["disable_prompt_enhanced"] != true || genReqs[0].JSON["area"] != "2K" {
		t.Fatalf("genReqs=%#v editReqs=%d", genReqs, len(editReqs))
	}
	if _, has := genReqs[0].JSON["aigc_watermark"]; has {
		t.Fatalf("genReq leaked aigc_watermark")
	}
	for _, k := range []string{"disable_prompt_enhanced", "aigc_watermark"} {
		if _, has := editReqs[0].JSON[k]; has {
			t.Fatalf("editReq leaked %s", k)
		}
	}
	if raw := string(editReqs[0].Body); strings.Contains(raw, "127.0.0.1") || strings.Contains(raw, "localhost") {
		t.Fatalf("editReq leaked loopback URL: %s", raw)
	}
}

func TestMiniMaxTTSEndToEndAndListOptionsCache(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetFault("/v1/get_voice", testkit.MiniMaxFault{
		Status: http.StatusOK, Remaining: 1,
		Body: `{"base_resp":{"status_code":0,"status_msg":"success"},"system_voice":[{"voice_id":"sys-1","voice_name":"系统 1"}],"voice_cloning":[{"voice_id":"sys-1","voice_name":"重"},{"voice_id":"clone-2","voice_name":"克隆 2"}],"voice_generation":[{"voice_id":"design-3","voice_name":"设计 3"}]}`,
	})
	dbPath, mediaRoot, dataDir := t.TempDir()+"/tts.db", t.TempDir()+"/media", t.TempDir()
	f := newMiniMaxEnvAt(t, dbPath, mediaRoot, dataDir, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "TTS项目")
	p := createMiniMaxProvider(t, f, "MiniMax TTS", fake.URL(), "tts-secret")

	refreshed, err := f.catalog.ListOptions(f.ctx, p.ID, "speech-2.8-turbo", "voice_id", true)
	var ids []string
	for _, opt := range refreshed.Options {
		ids = append(ids, opt.Value)
	}
	if err != nil || !slices.Equal(ids, []string{"sys-1", "clone-2", "design-3"}) {
		t.Fatalf("voice options = %v, err=%v", ids, err)
	}
	restarted := generation.New(nil, nil, dataDir)
	registerNodeTestRegistry(t, restarted, dataDir)
	persisted, err := restarted.ListOptions(f.ctx, p.ID, "speech-2.8-turbo", "voice_id", false)
	fake.SetFault("/v1/get_voice", testkit.MiniMaxFault{Status: http.StatusServiceUnavailable, Body: "offline"})
	offline, err2 := restarted.ListOptions(f.ctx, p.ID, "speech-2.8-turbo", "voice_id", true)
	if err != nil || persisted.Source != generation.DynamicOptionsSourceCache || persisted.CachedAt != refreshed.CachedAt || err2 != nil || offline.Source != generation.DynamicOptionsSourceCache || offline.RefreshError == nil {
		t.Fatalf("cache persisted=%#v offline=%#v err=%v/%v", persisted, offline, err, err2)
	}

	txtNode, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, txtNode.ID, "你好，世界")
	for _, tc := range []struct {
		id, format, emotion, eng, mime string
		audio                          []byte
		useURL, link                   bool
	}{
		{"speech-2.8-turbo", "mp3", "auto", "false", "audio/mpeg", cachedTestAudio(t, ".mp3", "libmp3lame"), false, false},
		{"speech-2.8-hd", "wav", "happy", "true", "audio/wav", testkit.MinimalWAV(), false, false},
		{"speech-2.6-turbo", "flac", "auto", "false", "audio/flac", cachedTestAudio(t, ".flac", "flac"), false, false},
		{"speech-02-hd", "wav", "calm", "true", "audio/wav", testkit.MinimalWAV(), true, true},
	} {
		fake.SetUseDownloadURL(tc.useURL)
		fake.SetMediaBytes(nil, tc.audio, nil)
		var refs []node.ReferenceSlot
		var links []string
		if tc.link {
			refs, links = []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: txtNode.ID, Role: "reference"}}, []string{txtNode.ID}
		}
		_, done := submitConfigAndWait(t, f, proj.ID, "audio", p.ID, tc.id, "tts", "欢迎使用",
			paramsWith(t, f, p.ID, tc.id, "audio", "tts", "voice_id", "sys-1", "audio_format", tc.format, "emotion", tc.emotion, "english_normalization", tc.eng),
			refs, links...)
		out, _ := f.assets.GetAsset(f.ctx, done.OutputAssetID)
		meta, _ := f.assets.GetAssetMetadata(f.ctx, done.OutputAssetID)
		if out.MIMEType != tc.mime || meta == nil || meta.ModelID != tc.id || (tc.link && len(meta.Inputs) != 1) {
			t.Fatalf("tts %s out=%#v meta=%#v", tc.id, out, meta)
		}
	}
	reqs := fake.Requests("/v1/t2a_v2")
	vs0, vs1 := reqs[0].JSON["voice_setting"].(map[string]any), reqs[1].JSON["voice_setting"].(map[string]any)
	if _, has := vs0["emotion"]; has {
		t.Fatalf("emotion=auto omitted failed")
	}
	if _, has := reqs[0].JSON["text_normalization_mode"]; has || vs1["emotion"] != "happy" || reqs[1].JSON["text_normalization_mode"] != "quality" || !strings.Contains(reqs[3].JSON["text"].(string), "你好，世界") {
		t.Fatalf("tts payloads = %#v / %#v / %#v", reqs[0].JSON, reqs[1].JSON, reqs[3].JSON)
	}
}

func TestMiniMaxMusicEndToEndAndPolicyErrors(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(nil, cachedTestAudio(t, ".mp3", "libmp3lame"), nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "音乐项目")
	p := createMiniMaxProvider(t, f, "MiniMax 音乐", fake.URL(), "music-secret")
	lyricsNode, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, lyricsNode.ID, "[verse]\n星光落在海面")

	runMusic := func(id, prompt, inst string, withLyrics bool) generation.TaskSummary {
		var refs []node.ReferenceSlot
		var links []string
		if withLyrics {
			refs, links = []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: lyricsNode.ID, Role: "reference"}}, []string{lyricsNode.ID}
		}
		_, done := submitConfigAndWait(t, f, proj.ID, "audio", p.ID, id, "music", prompt,
			paramsWith(t, f, p.ID, id, "audio", "music", "instrumental", inst), refs, links...)
		return done
	}
	for _, tc := range []struct {
		id, prompt, inst string
		lyrics           bool
	}{
		{"music-3.0", "Lo-fi", "true", false}, {"music-3.0", "Dreamy", "false", false},
		{"music-3.0", "Acoustic", "false", true}, {"music-2.0", "Pop", "false", true},
	} {
		done := runMusic(tc.id, tc.prompt, tc.inst, tc.lyrics)
		if done.Status != generation.TaskStatusSucceeded || done.OutputAssetID == "" {
			t.Fatalf("%s = %#v", tc.id, done)
		}
		if tc.id == "music-2.0" {
			if m, _ := f.assets.GetAssetMetadata(f.ctx, done.OutputAssetID); m == nil || len(m.Inputs) != 1 || m.Inputs[0].Kind != "text" {
				t.Fatalf("music-2.0 meta = %#v", m)
			}
		}
	}
	hitsBefore := fake.Count("/v1/music_generation")
	_, m2Err := submitConfigExpectValidationError(t, f, proj.ID, "audio", p.ID, "music-2.0", "music", "Pop",
		paramsWith(t, f, p.ID, "music-2.0", "audio", "music"), nil)
	if m2Err.Code != "config_validation_failed" || !hasAppErrorIssue(m2Err, "music_lyrics_required_for_model") {
		t.Fatalf("m2 no lyrics err = %v", m2Err)
	}
	if fake.Count("/v1/music_generation") != hitsBefore {
		t.Fatal("music-2.0 invalid submits hit server")
	}
	reqs := fake.Requests("/v1/music_generation")
	if reqs[0].JSON["is_instrumental"] != true || reqs[1].JSON["lyrics_optimizer"] != true ||
		reqs[2].JSON["lyrics"] != "[verse]\n星光落在海面" || reqs[3].JSON["lyrics"] != "[verse]\n星光落在海面" {
		t.Fatalf("music reqs = %#v", reqs)
	}
	if _, has := reqs[0].JSON["lyrics"]; has {
		t.Fatal("instrumental sent lyrics")
	}
	for _, fc := range []struct {
		fault    testkit.MiniMaxFault
		wantCode string
	}{
		{testkit.MiniMaxFault{Status: 200, Body: `{"base_resp":{"status_code":2022,"status_msg":"restricted"}}`}, "music_permission_denied"},
		{testkit.MiniMaxFault{Status: 200, Body: `{"base_resp":{"status_code":2069,"status_msg":"unavailable"}}`}, "music_permission_denied"},
		{testkit.MiniMaxFault{Status: 403, Body: `{"base_resp":{"status_code":403,"status_msg":"forbidden"}}`}, "music_permission_denied"},
		{testkit.MiniMaxFault{Status: 200, Body: `{"base_resp":{"status_code":1004,"status_msg":"bad token"}}`}, "auth_failed"},
		{testkit.MiniMaxFault{Status: 401, Body: `{"error":{"message":"unauthorized"}}`}, "auth_failed"},
	} {
		fake.SetFault("/v1/music_generation", fc.fault)
		done := runMusic("music-3.0", "Ambient", "true", false)
		if done.Status != generation.TaskStatusFailed || done.ErrorCode != fc.wantCode {
			t.Fatalf("fault %#v -> %#v", fc.fault, done)
		}
	}
	if _, tts := submitConfigAndWait(t, f, proj.ID, "audio", p.ID, "speech-2.8-turbo", "tts", "语音正常", nil, nil); tts.Status != generation.TaskStatusSucceeded {
		t.Fatalf("tts after policy = %#v", tts)
	}
}

func TestMiniMaxV1HailuoEndToEndAndPreSubmitBlock(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV1Status("Success")
	fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "Hailuo测试")
	p := createMiniMaxProvider(t, f, "MiniMax Hailuo", fake.URL(), "hailuo-secret")
	firstImg := importTestImage(t, f.assets, proj.ID, "first.png", 8, 8)
	lastImg := importTestImage(t, f.assets, proj.ID, "last.png", 8, 8)
	txtNode, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, txtNode.ID, "镜头缓慢推进")

	_, t2v := submitConfigAndWait(t, f, proj.ID, "video", p.ID, "MiniMax-Hailuo-2.3", "text-to-video", "雪夜街头",
		paramsWith(t, f, p.ID, "MiniMax-Hailuo-2.3", "video", "text-to-video", "prompt_optimizer", "true"),
		[]node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: txtNode.ID, Role: "reference"}}, txtNode.ID)
	if a, _ := f.assets.GetAsset(f.ctx, t2v.OutputAssetID); a.Kind != "video" || a.DurationMS <= 0 {
		t.Fatalf("t2v asset = %#v", a)
	}
	if _, ff := submitConfigAndWait(t, f, proj.ID, "video", p.ID, "MiniMax-Hailuo-2.3-Fast", "first-frame", "海浪", nil,
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: firstImg.ID, Role: "first_frame"}}); ff.OutputAssetID == "" {
		t.Fatalf("ff = %#v", ff)
	}
	fake.SetRetrieveFallback(true)
	_, fl := submitConfigAndWait(t, f, proj.ID, "video", p.ID, "MiniMax-Hailuo-02", "first-last-frame", "昼夜交替",
		paramsWith(t, f, p.ID, "MiniMax-Hailuo-02", "video", "first-last-frame", "resolution", "768P"),
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: firstImg.ID, Role: "first_frame"}, {Kind: "independent_asset", AssetID: lastImg.ID, Role: "last_frame"}})
	fake.SetRetrieveFallback(false)
	if m, _ := f.assets.GetAssetMetadata(f.ctx, fl.OutputAssetID); m == nil || len(m.Inputs) != 2 || fake.Count("/v1/files/retrieve_content") == 0 {
		t.Fatalf("hailuo-02 meta=%#v retrieve_content=%d", m, fake.Count("/v1/files/retrieve_content"))
	}

	hitsBefore := fake.Count("/v1/video_generation")
	_, bErr := submitConfigExpectValidationError(t, f, proj.ID, "video", p.ID, "MiniMax-Hailuo-02", "first-last-frame", "512P拦截",
		paramsWith(t, f, p.ID, "MiniMax-Hailuo-02", "video", "first-last-frame", "resolution", "512P"),
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: firstImg.ID, Role: "first_frame"}, {Kind: "independent_asset", AssetID: lastImg.ID, Role: "last_frame"}})
	if bErr.Code != "config_validation_failed" || !hasAppErrorIssueField(bErr, "parameter_value_invalid", "params.resolution") ||
		fake.Count("/v1/video_generation") != hitsBefore {
		t.Fatalf("512P block = %#v hits=%d", bErr, fake.Count("/v1/video_generation"))
	}

	fake.SetInitialV1Status("Queueing")
	cn := submitVideoTask(t, f, p.ID, "MiniMax-Hailuo-2.3")
	waitForTask(t, f.catalog, cn.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
	})
	if _, err := f.catalog.CancelTask(f.ctx, cn.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("CancelTask on V1 = %v, want task_state_conflict", err)
	}
	if _, err := f.catalog.AbandonTask(f.ctx, cn.ID); err != nil {
		t.Fatalf("AbandonTask on V1 = %v", err)
	}

	reqs := fake.Requests("/v1/video_generation")
	if _, ok := reqs[0].JSON["duration"].(float64); !ok || len(reqs) != 4 || !strings.Contains(string(reqs[0].Body), "镜头缓慢推进") || reqs[2].JSON["last_frame_image"] == nil {
		t.Fatalf("v1 reqs = %#v", reqs)
	}
}

func TestMiniMaxV2H3EndToEndAndPreUploadChecks(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("succeeded")
	fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "H3视频")
	p := createMiniMaxProvider(t, f, "MiniMax H3 Video", fake.URL(), "h3-video-secret")
	refImg := importTestImage(t, f.assets, proj.ID, "ref.png", 8, 8)
	lastImg := importTestImage(t, f.assets, proj.ID, "last.png", 8, 8)
	refVid := importTestVideoMP4(t, f.assets, proj.ID, "ref.mp4")
	refAud := importTestAudioWAV(t, f.assets, proj.ID, "ref.wav")
	txtNode, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "text")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, txtNode.ID, "胶片质感")

	_, b1 := submitConfigExpectValidationError(t, f, proj.ID, "video", p.ID, "MiniMax-H3", "text-to-video", "自适应拦截",
		paramsWith(t, f, p.ID, "MiniMax-H3", "video", "text-to-video", "aspect_ratio", "adaptive"), nil)
	if b1.Code != "config_validation_failed" || !hasAppErrorIssueField(b1, "parameter_value_invalid", "params.aspect_ratio") {
		t.Fatalf("b1 = %#v", b1)
	}
	_, b2 := submitConfigExpectValidationError(t, f, proj.ID, "video", p.ID, "MiniMax-H3-Lite", "omni-reference", "Lite拦截",
		paramsWith(t, f, p.ID, "MiniMax-H3-Lite", "video", "omni-reference", "aspect_ratio", "adaptive"),
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: refImg.ID, Role: "reference"}})
	if b2.Code != "config_validation_failed" || !hasAppErrorIssueField(b2, "parameter_value_invalid", "params.aspect_ratio") {
		t.Fatalf("b2 = %#v", b2)
	}
	_, b3 := submitConfigExpectValidationError(t, f, proj.ID, "video", p.ID, "MiniMax-H3", "omni-reference", "无媒体自适应拦截",
		paramsWith(t, f, p.ID, "MiniMax-H3", "video", "omni-reference", "aspect_ratio", "adaptive"), nil)
	if b3.Code != "config_validation_failed" || !hasAppErrorIssue(b3, "video_adaptive_ratio_requires_media") {
		t.Fatalf("b3 = %#v", b3)
	}
	if fake.Count("/v1/files/upload") != 0 || fake.Count("/v2/video_generation") != 0 || countRows(t, f, "generation_tasks") != 0 {
		t.Fatal("pre-submit blocks hit server or created tasks")
	}

	for _, sc := range []struct {
		wrap   bool
		model  string
		mode   string
		prompt string
		params map[string]string
		refs   []node.ReferenceSlot
		links  []string
	}{
		{true, "MiniMax-H3", "text-to-video", "夜景", paramsWith(t, f, p.ID, "MiniMax-H3", "video", "text-to-video", "aspect_ratio", "16:9"), nil, nil},
		{false, "MiniMax-H3-Highspeed", "first-frame", "麦浪", nil, []node.ReferenceSlot{{Kind: "independent_asset", AssetID: refImg.ID, Role: "first_frame"}}, nil},
		{true, "MiniMax-H3", "first-last-frame", "日出", nil, []node.ReferenceSlot{{Kind: "independent_asset", AssetID: refImg.ID, Role: "first_frame"}, {Kind: "independent_asset", AssetID: lastImg.ID, Role: "last_frame"}}, nil},
		{false, "MiniMax-H3", "omni-reference", "全能", paramsWith(t, f, p.ID, "MiniMax-H3", "video", "omni-reference", "aspect_ratio", "adaptive"), []node.ReferenceSlot{
			{Kind: "node_reference", SourceNodeID: txtNode.ID, Role: "reference"}, {Kind: "independent_asset", AssetID: refImg.ID, Role: "reference"},
			{Kind: "independent_asset", AssetID: refVid.ID, Role: "reference"}, {Kind: "independent_asset", AssetID: refAud.ID, Role: "reference"},
		}, []string{txtNode.ID}},
		{false, "MiniMax-H3-Max", "text-to-video", "优化开", paramsWith(t, f, p.ID, "MiniMax-H3-Max", "video", "text-to-video", "prompt_expansion_mode", "balanced", "aspect_ratio", "9:16"), nil, nil},
		{false, "MiniMax-H3-Max", "text-to-video", "优化关", paramsWith(t, f, p.ID, "MiniMax-H3-Max", "video", "text-to-video", "prompt_expansion_mode", "disabled", "aspect_ratio", "1:1"), nil, nil},
	} {
		fake.SetWrapV2Query(sc.wrap)
		_, done := submitConfigAndWait(t, f, proj.ID, "video", p.ID, sc.model, sc.mode, sc.prompt, sc.params, sc.refs, sc.links...)
		if a, _ := f.assets.GetAsset(f.ctx, done.OutputAssetID); a.Kind != "video" || a.DurationMS <= 0 {
			t.Fatalf("%s/%s asset = %#v", sc.model, sc.mode, a)
		}
		if sc.mode == "omni-reference" {
			if m, _ := f.assets.GetAssetMetadata(f.ctx, done.OutputAssetID); m == nil || len(m.Inputs) != 4 || m.Inputs[3].Kind != "audio" {
				t.Fatalf("omni meta = %#v", m)
			}
		}
	}
	reqs := fake.Requests("/v2/video_generation")
	if fake.Count("/v1/files/upload") != 4 || len(reqs) != 6 || reqs[1].JSON["ratio"] != "adaptive" || reqs[2].JSON["ratio"] != "adaptive" ||
		reqs[4].JSON["extra"].(map[string]any)["prompt_expansion_mode"] != "balanced" ||
		reqs[5].JSON["extra"].(map[string]any)["prompt_expansion_mode"] != "disabled" {
		t.Fatalf("v2 uploads=%d reqs=%d", fake.Count("/v1/files/upload"), len(reqs))
	}
	for _, r := range reqs {
		if raw := string(r.Body); strings.Contains(raw, "127.0.0.1") || strings.Contains(raw, "localhost") {
			t.Fatalf("v2 req leaked loopback: %s", raw)
		}
	}
	omni := reqs[3].JSON["content"].([]any)
	for i, w := range []struct{ typ, role, field string }{
		{"image_url", "reference_image", "image_url"}, {"video_url", "reference_video", "video_url"}, {"audio_url", "reference_audio", "audio_url"},
	} {
		item := omni[i+1].(map[string]any)
		if item["type"] != w.typ || item["role"] != w.role || !strings.HasPrefix(item[w.field].(map[string]any)["url"].(string), "mm_file://") {
			t.Fatalf("omni[%d] = %#v", i+1, item)
		}
	}
}

func TestMiniMaxV2CancelAndSevenDayExpiryRecovery(t *testing.T) {
	t.Parallel()
	t.Run("cancel_scenarios", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("queued")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		options := defaultEngineOptions()
		options.After = func(time.Duration) <-chan time.Time { return make(chan time.Time) }
		f := newMiniMaxEnv(t, options)
		proj, _ := f.projects.CreateProject(f.ctx, "取消全场景")
		p := createMiniMaxProvider(t, f, "MiniMax Cancel", fake.URL(), "cancel-secret")
		refImg := importTestImage(t, f.assets, proj.ID, "locked.png", 6, 6)

		submitQueued := func(withRef bool) (string, generation.TaskSummary) {
			mode, refs := "text-to-video", []node.ReferenceSlot(nil)
			if withRef {
				mode, refs = "first-frame", []node.ReferenceSlot{{Kind: "independent_asset", AssetID: refImg.ID, Role: "first_frame"}}
			}
			n, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "video")
			if _, err := f.nodes.SaveNodeConfig(f.ctx, n.ID, node.NodeConfig{
				ProviderID: p.ID, ModelID: "MiniMax-H3", InputMode: mode, Prompt: promptTokens("取消"),
				Params: paramsWith(t, f, p.ID, "MiniMax-H3", "video", mode), References: refs,
			}); err != nil {
				t.Fatal(err)
			}
			task, _ := f.nodes.SubmitNodeTask(f.ctx, n.ID)
			return n.ID, waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
			})
		}

		n1, q1 := submitQueued(true)
		d1, _ := f.nodes.GetNodeConfig(f.ctx, n1)
		if _, err := f.nodes.SaveNodeConfig(f.ctx, n1, d1); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("locked save = %v", err)
		}
		if del, _ := f.assets.DeleteProjectAsset(f.ctx, refImg.ID, nil, false); del.Deleted || del.BlockedTier != 1 {
			t.Fatalf("locked asset del = %#v", del)
		}
		if c1, err := f.catalog.CancelTask(f.ctx, q1.ID); err != nil || c1.Outcome != generation.CancelOutcomeCancelled ||
			c1.Task.Status != generation.TaskStatusCancelled || c1.Task.FinishedAt == 0 ||
			fake.Count("/v2/video_generation/") != 1 || fake.Count("/v2/video_generation") != 1 ||
			countRows(t, f, "generation_task_inputs") != 0 {
			t.Fatalf("cancel1 = %#v, err=%v deletes=%d submits=%d", c1, err,
				fake.Count("/v2/video_generation/"), fake.Count("/v2/video_generation"))
		}
		d1.References, d1.InputMode = nil, "text-to-video"
		if _, err := f.nodes.SaveNodeConfig(f.ctx, n1, d1); err != nil {
			t.Fatalf("unlocked save = %v", err)
		}
		if err := f.assets.DeleteAsset(f.ctx, refImg.ID); err != nil {
			t.Fatalf("delete after cancel = %v", err)
		}

		deletesAfterQ1 := fake.Count("/v2/video_generation/")
		if deletesAfterQ1 != 1 {
			t.Fatalf("q1 deletes = %d", deletesAfterQ1)
		}
		for _, st := range []string{"running", "succeeded"} {
			_, q := submitQueued(false)
			fake.SetTaskStatus(q.RemoteTaskID, st)
			cancelResult, err := f.catalog.CancelTask(f.ctx, q.ID)
			if err != nil {
				t.Fatalf("cancel %s err=%v", st, err)
			}
			switch st {
			case "running":
				if cancelResult.Outcome != generation.CancelOutcomeUnsupportedInState ||
					cancelResult.Task.Status != generation.TaskStatusRunning ||
					cancelResult.Task.FinishedAt != 0 || cancelResult.Task.RemoteTaskID != q.RemoteTaskID {
					t.Fatalf("running cancel = %#v", cancelResult)
				}
				fake.SetTaskStatus(q.RemoteTaskID, "succeeded")
				refreshed, err := f.catalog.RefreshTask(f.ctx, q.ID)
				if err != nil || refreshed.Status != generation.TaskStatusArchiving {
					t.Fatalf("running refresh = %#v err=%v", refreshed, err)
				}
			case "succeeded":
				if cancelResult.Outcome != generation.CancelOutcomeAlreadyCompleted ||
					cancelResult.Task.Status != generation.TaskStatusArchiving {
					t.Fatalf("completed cancel = %#v", cancelResult)
				}
			}
			if fake.Count("/v2/video_generation/") != deletesAfterQ1 {
				t.Fatalf("sent DELETE for %s: deletes=%d", st, fake.Count("/v2/video_generation/"))
			}
			if done := waitForTask(t, f.catalog, q.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded }); done.OutputAssetID == "" {
				t.Fatalf("%s archive failed: %#v", st, done)
			}
		}
		if fake.Count("/v2/video_generation") != 3 {
			t.Fatalf("submits = %d", fake.Count("/v2/video_generation"))
		}

		opts := defaultEngineOptions()
		opts.CancelVerifyWindow = 500 * time.Millisecond
		tf := newMiniMaxEnv(t, opts)
		tp := createMiniMaxProvider(t, tf, "Timeout", fake.URL(), "timeout-secret")
		t4 := submitVideoTask(t, tf, tp.ID, "MiniMax-H3")
		waitForTask(t, tf.catalog, t4.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		fake.SetFault("/v2/query/video_generation/", testkit.MiniMaxFault{
			Status: http.StatusOK, Body: `{"task_id":"queued","status":"queued"}`,
		})
		fake.SetFault("/v2/video_generation/", testkit.MiniMaxFault{
			Status: http.StatusOK, Body: `{"task_id":"queued","status":"queued"}`,
		})
		deletesBeforeTimeout := fake.Count("/v2/video_generation/")
		c4, err := tf.catalog.CancelTask(tf.ctx, t4.ID)
		if err != nil || c4.Outcome != generation.CancelOutcomeAccepted ||
			c4.Task.Status != generation.TaskStatusUncertain || c4.Task.ErrorCode != "cancel_timeout" {
			t.Fatalf("timeout cancel = %#v err=%v", c4, err)
		}
		if u := waitForTask(t, tf.catalog, t4.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain }); u.RemoteTaskID == "" ||
			u.ErrorCode != "cancel_timeout" || fake.Count("/v2/video_generation/") != deletesBeforeTimeout+1 {
			t.Fatalf("uncertain=%#v deletes=%d", u, fake.Count("/v2/video_generation/"))
		}
	})

	t.Run("expiry_and_restart_recovery", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV1Status("Queueing")
		fake.SetInitialV2Status("queued")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		dbPath, mediaRoot, dataDir := t.TempDir()+"/exp.db", t.TempDir()+"/media", t.TempDir()
		f := newMiniMaxEnvAt(t, dbPath, mediaRoot, dataDir, defaultEngineOptions())
		proj, _ := f.projects.CreateProject(f.ctx, "过期恢复")
		p := createMiniMaxProvider(t, f, "Recovery", fake.URL(), "recover-secret")
		v2Node, _ := f.nodes.CreateNodeForTest(f.ctx, proj.ID, "video")
		if _, err := f.nodes.SaveNodeConfig(f.ctx, v2Node.ID, node.NodeConfig{
			ProviderID: p.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video", Prompt: promptTokens("保留草稿提示词"),
			Params: paramsWith(t, f, p.ID, "MiniMax-H3", "video", "text-to-video"),
		}); err != nil {
			t.Fatal(err)
		}
		for _, flt := range []testkit.MiniMaxFault{
			{Status: http.StatusNotFound, Body: `{"error":{"message":"task not found"}}`},
			{Status: http.StatusOK, Body: `{"error":{"message":"invalid task_id","code":"invalid_task_id"}}`},
		} {
			fake.SetFault("/v2/query/video_generation/", flt)
			if _, d := submitConfigAndWait(t, f, proj.ID, "video", p.ID, "MiniMax-H3", "text-to-video", "保留", nil, nil); d.Status != generation.TaskStatusFailed || d.ErrorCode != "task_expired_or_not_found" {
				t.Fatalf("expiry fault %#v -> %#v", flt, d)
			}
		}
		fake.ClearFault("/v2/query/video_generation/")
		if gd, _ := f.nodes.GetNodeConfig(f.ctx, v2Node.ID); promptText(gd.Prompt) != "保留草稿提示词" {
			t.Fatalf("config lost = %#v", gd)
		}
		v1Task := submitVideoTask(t, f, p.ID, "MiniMax-Hailuo-2.3")
		v2Task, _ := f.nodes.SubmitNodeTask(f.ctx, v2Node.ID)
		waitForTask(t, f.catalog, v1Task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		waitForTask(t, f.catalog, v2Task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		_ = f.catalog.Close()
		fake.CompleteQueued()
		restarted := newMiniMaxEnvAt(t, dbPath, mediaRoot, dataDir, defaultEngineOptions())
		r1 := waitForTask(t, restarted.catalog, v1Task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		r2 := waitForTask(t, restarted.catalog, v2Task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		if r1.OutputAssetID == "" || r2.OutputAssetID == "" {
			t.Fatalf("recovery = %#v / %#v", r1, r2)
		}
	})
}

func TestMiniMaxDownloadSecurityAndMIMEMismatch(t *testing.T) {
	t.Parallel()
	validPNG, wavBytes, mp4Bytes := testkit.PNG(6, 6), testkit.MinimalWAV(), cachedTestMP4(t)
	var secondAuth, firstAuth, scenario atomic.Value
	secondSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secondAuth.Store(r.Header.Get("Authorization"))
		if strings.HasSuffix(r.URL.Path, ".mp4") {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(mp4Bytes)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(validPNG)
	}))
	t.Cleanup(secondSrv.Close)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/image_generation":
			_ = json.NewEncoder(w).Encode(map[string]any{"base_resp": map[string]any{"status_code": 0, "status_msg": "success"}, "data": map[string]any{"image_urls": []string{srv.URL + "/dl/" + scenario.Load().(string)}}})
		case "/v1/video_generation":
			_, _ = io.WriteString(w, `{"task_id":"v1-guard","base_resp":{"status_code":0,"status_msg":"success"}}`)
		case "/v1/query/video_generation":
			_, _ = io.WriteString(w, `{"task_id":"v1-guard","status":"Success","file_id":"998877","base_resp":{"status_code":0,"status_msg":"success"}}`)
		case "/v1/files/retrieve":
			_ = json.NewEncoder(w).Encode(map[string]any{"file": map[string]any{"download_url": "https://example.com/external-v1.mp4"}, "base_resp": map[string]any{"status_code": 0, "status_msg": "success"}})
		case "/v2/video_generation":
			_, _ = io.WriteString(w, `{"task_id":"v2-guard"}`)
		case "/v2/query/video_generation/v2-guard":
			dl := srv.URL + "/dl/" + scenario.Load().(string)
			if scenario.Load().(string) == "direct-external" {
				dl = "https://example.com/external-v2.mp4"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"task_id": "v2-guard", "status": "succeeded", "content": map[string]any{"url": dl}})
		case "/dl/non-loopback", "/dl/redirect-external":
			http.Redirect(w, r, "https://example.com/evil", http.StatusFound)
		case "/dl/mime-mismatch":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(wavBytes)
		case "/dl/redirect-loopback-img":
			firstAuth.Store(r.Header.Get("Authorization"))
			http.Redirect(w, r, secondSrv.URL+"/ok.png", http.StatusFound)
		case "/dl/redirect-loopback-vid":
			firstAuth.Store(r.Header.Get("Authorization"))
			http.Redirect(w, r, secondSrv.URL+"/ok.mp4", http.StatusFound)
		}
	}))
	t.Cleanup(srv.Close)

	f := newMiniMaxEnv(t, defaultEngineOptions())
	proj, _ := f.projects.CreateProject(f.ctx, "下载安全")
	p := createMiniMaxProvider(t, f, "下载安全", srv.URL, "dl-secret-token")
	for _, tc := range []struct {
		name, kind, model, mode, sc, wantCode string
		want                                  generation.TaskStatus
	}{
		{"image_non_loopback_redirect", "image", "image-01", "text-to-image", "non-loopback", "loopback_blocked", generation.TaskStatusFailed},
		{"image_mime_mismatch", "image", "image-01", "text-to-image", "mime-mismatch", "", generation.TaskStatusFailed},
		{"image_loopback_redirect_strips_auth", "image", "image-01", "text-to-image", "redirect-loopback-img", "", generation.TaskStatusSucceeded},
		{"video_v1_external_retrieve", "video", "MiniMax-Hailuo-2.3", "text-to-video", "", "loopback_blocked", generation.TaskStatusFailed},
		{"video_v2_direct_external", "video", "MiniMax-H3", "text-to-video", "direct-external", "loopback_blocked", generation.TaskStatusFailed},
		{"video_v2_redirect_external", "video", "MiniMax-H3", "text-to-video", "redirect-external", "loopback_blocked", generation.TaskStatusFailed},
		{"video_v2_loopback_redirect_strips_auth", "video", "MiniMax-H3", "text-to-video", "redirect-loopback-vid", "", generation.TaskStatusSucceeded},
	} {
		firstAuth.Store("")
		secondAuth.Store("")
		scenario.Store(tc.sc)
		_, done := submitConfigAndWait(t, f, proj.ID, tc.kind, p.ID, tc.model, tc.mode, tc.name, nil, nil)
		if done.Status != tc.want || (tc.wantCode != "" && done.ErrorCode != tc.wantCode) {
			t.Fatalf("%s = %#v", tc.name, done)
		}
		if tc.want == generation.TaskStatusSucceeded && (done.OutputAssetID == "" || firstAuth.Load() != "Bearer dl-secret-token" || secondAuth.Load() != "") {
			t.Fatalf("%s auth strip failed: first=%v second=%v", tc.name, firstAuth.Load(), secondAuth.Load())
		}
	}
}
