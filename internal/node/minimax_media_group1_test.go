package node_test

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func TestMain(main *testing.M) {
	platform.SetLoopbackGuard(true)
	os.Exit(main.Run())
}

func newMiniMaxGroup1Fixture(test *testing.T, dbPath, mediaRoot, dataDir string) *taskEngineFixture {
	test.Helper()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	media, err := platform.NewMediaServer(mediaRoot)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = media.Close() })
	changes := platform.NewChanges()
	test.Cleanup(changes.Close)
	assets := asset.New(store, changes, media)
	catalog := generation.New(store, changes, dataDir)
	test.Cleanup(func() { _ = catalog.Close() })
	nodes := node.New(store, assets, changes, catalog)
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	if err := generation.RegisterMiniMaxMediaDrivers(catalog); err != nil {
		test.Fatal(err)
	}
	catalog.AttachAssets(assets)
	catalog.AttachOutcomeStatementBuilder(node.NewOutcomeStatementBuilder(nodes))
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	if err := catalog.Start(ctx, generation.TaskEngineOptions{
		MaxProviderTasks: 2,
		MaxGlobalTasks:   4,
		PollInterval:     10 * time.Millisecond,
		RequestTimeout:   5 * time.Second,
		CancelTimeout:    2 * time.Second,
		DownloadTimeout:  5 * time.Second,
	}); err != nil {
		test.Fatal(err)
	}
	return &taskEngineFixture{
		ctx: ctx, store: store, changes: changes, media: media,
		assets: assets, nodes: nodes, catalog: catalog, projects: projects,
	}
}

func newDefaultMiniMaxGroup1Fixture(test *testing.T) *taskEngineFixture {
	test.Helper()
	return newMiniMaxGroup1Fixture(
		test,
		filepath.Join(test.TempDir(), "tasks.db"),
		filepath.Join(test.TempDir(), "media"),
		test.TempDir(),
	)
}

func importTestPNG(test *testing.T, fixture *taskEngineFixture, projectID, name string, width, height int) asset.Asset {
	test.Helper()
	path := filepath.Join(test.TempDir(), name)
	if err := os.WriteFile(path, testPNG(test, width, height), 0o600); err != nil {
		test.Fatal(err)
	}
	record, err := fixture.assets.ImportImageFile(fixture.ctx, projectID, path)
	if err != nil {
		test.Fatal(err)
	}
	return record
}

func TestMiniMaxImage01AndLiveEndToEnd(test *testing.T) {
	outPNG1 := testPNG(test, 10, 8)
	outPNG2 := testPNG(test, 12, 9)
	outPNG3 := testPNG(test, 14, 10)

	type recordedReq struct {
		path string
		auth string
		raw  string
		body map[string]any
	}
	var mu sync.Mutex
	var requests []recordedReq

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/image_generation":
			rawBytes, _ := io.ReadAll(request.Body)
			var payload map[string]any
			_ = json.Unmarshal(rawBytes, &payload)
			mu.Lock()
			idx := len(requests)
			requests = append(requests, recordedReq{
				path: request.URL.Path,
				auth: request.Header.Get("Authorization"),
				raw:  string(rawBytes),
				body: payload,
			})
			mu.Unlock()
			writer.Header().Set("Content-Type", "application/json")
			if idx == 0 {
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
					"data": map[string]any{
						"image_base64": []string{base64.StdEncoding.EncodeToString(outPNG1)},
					},
				})
				return
			}
			downloadPath := "/download/live.png"
			if idx == 1 {
				downloadPath = "/download/ref.png"
			}
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
				"data": map[string]any{
					"image_urls": []string{server.URL + downloadPath},
				},
			})
		case "/download/ref.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(outPNG2)
		case "/download/live.png":
			writer.Header().Set("Content-Type", "application/octet-stream")
			_, _ = writer.Write(outPNG3)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	fixture := newDefaultMiniMaxGroup1Fixture(test)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "图片测试")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax 图片", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "img-key-01",
	})
	if err != nil {
		test.Fatal(err)
	}

	// 1. image-01 text-to-image (base64)
	t2iNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	model01, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	params01 := generation.DefaultParams(model01, "text-to-image")
	params01["prompt_optimizer"] = "true"
	params01["aigc_watermark"] = "true"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, t2iNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "雨夜街角", Params: params01,
	}); err != nil {
		test.Fatal(err)
	}
	t2iTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, t2iNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	t2iDone := waitForTask(test, fixture.catalog, t2iTask.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	t2iAsset, err := fixture.assets.GetAsset(fixture.ctx, t2iDone.OutputAssetID)
	if err != nil || t2iAsset.Width != 10 || t2iAsset.Height != 8 {
		test.Fatalf("t2i asset = %#v, err = %v", t2iAsset, err)
	}

	// 2. image-01 single-image reference (URL + data:image/ + no loopback URL + single-hop metadata)
	upstreamRefNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	upstreamGrandParent := importTestPNG(test, fixture, proj.ID, "grandparent.png", 3, 3)
	if err := fixture.assets.RecordAssetMetadata(fixture.ctx, asset.AssetMetadata{
		AssetID: upstreamGrandParent.ID, ProjectID: proj.ID, ProviderID: provider.ID,
		ModelID: "image-01", InputMode: "text-to-image", Prompt: "上游",
	}); err != nil {
		test.Fatal(err)
	}
	refImg := importTestPNG(test, fixture, proj.ID, "char.png", 5, 5)
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, upstreamRefNode.ID, refImg.ID); err != nil {
		test.Fatal(err)
	}
	refTextNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "text")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, refTextNode.ID, "补充文字参考"); err != nil {
		test.Fatal(err)
	}
	refTarget, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, upstreamRefNode.ID, refTarget.ID); err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, refTextNode.ID, refTarget.ID); err != nil {
		test.Fatal(err)
	}
	refDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, refTarget.ID)
	if err != nil {
		test.Fatal(err)
	}
	refDraft.ProviderID = provider.ID
	refDraft.ModelID = "image-01"
	refDraft.InputMode = "reference"
	refDraft.Prompt = "海边肖像"
	refDraft.Params = generation.DefaultParams(model01, "reference")
	refDraft.References = []node.ReferenceSlot{
		{Kind: "node_reference", SourceNodeID: upstreamRefNode.ID, Role: "reference"},
		{Kind: "node_reference", SourceNodeID: refTextNode.ID, Role: "reference"},
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, refTarget.ID, refDraft); err != nil {
		test.Fatal(err)
	}
	refTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, refTarget.ID)
	if err != nil {
		test.Fatal(err)
	}
	refDone := waitForTask(test, fixture.catalog, refTask.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	refOutAsset, err := fixture.assets.GetAsset(fixture.ctx, refDone.OutputAssetID)
	if err != nil || refOutAsset.Width != 12 || refOutAsset.Height != 9 {
		test.Fatalf("ref asset = %#v, err = %v", refOutAsset, err)
	}
	meta, err := fixture.assets.GetAssetMetadata(fixture.ctx, refDone.OutputAssetID)
	if err != nil || meta == nil {
		test.Fatalf("metadata = %#v, err = %v", meta, err)
	}
	if meta.ModelID != "image-01" || meta.InputMode != "reference" || len(meta.Inputs) != 2 {
		test.Fatalf("single-hop metadata = %#v", meta)
	}
	if meta.Inputs[0].SlotIndex != 0 || meta.Inputs[0].Kind != "image" || meta.Inputs[0].Role != "reference" || meta.Inputs[0].InputAssetID != refImg.ID || meta.Inputs[0].InputBlobID != refImg.BlobID {
		test.Fatalf("metadata input[0] = %#v", meta.Inputs[0])
	}
	if meta.Inputs[1].SlotIndex != 1 || meta.Inputs[1].Kind != "text" || meta.Inputs[1].Role != "reference" {
		test.Fatalf("metadata input[1] = %#v", meta.Inputs[1])
	}

	// 3. image-01-live single-image reference
	liveNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	liveImg := importTestPNG(test, fixture, proj.ID, "live-ref.png", 4, 4)
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, liveNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01-live", InputMode: "reference",
		Prompt: "动漫风格", Params: generation.DefaultParams(model01, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: liveImg.ID, Role: "reference"}},
	}); err != nil {
		test.Fatal(err)
	}
	liveTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, liveNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	liveDone := waitForTask(test, fixture.catalog, liveTask.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	liveAsset, err := fixture.assets.GetAsset(fixture.ctx, liveDone.OutputAssetID)
	if err != nil || liveAsset.Width != 14 || liveAsset.Height != 10 {
		test.Fatalf("live asset = %#v, err = %v", liveAsset, err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 3 {
		test.Fatalf("requests = %d, want 3", len(requests))
	}
	if requests[0].auth != "Bearer img-key-01" || requests[0].body["model"] != "image-01" ||
		requests[0].body["prompt_optimizer"] != true || requests[0].body["aigc_watermark"] != true {
		test.Fatalf("req[0] = %#v", requests[0])
	}
	if strings.Contains(requests[1].raw, "127.0.0.1") || strings.Contains(requests[1].raw, "localhost") {
		test.Fatalf("req[1] leaked loopback URL: %s", requests[1].raw)
	}
	if !strings.Contains(requests[1].raw, "data:image/png;base64,") || !strings.Contains(requests[1].raw, "补充文字参考") {
		test.Fatalf("req[1] missing data URI or merged text: %s", requests[1].raw)
	}
	if requests[2].body["model"] != "image-01-live" || !strings.Contains(requests[2].raw, "data:image/png;base64,") {
		test.Fatalf("req[2] = %s", requests[2].raw)
	}
}

func TestMiniMaxH3ImageEndToEndAndPreSubmitChecks(test *testing.T) {
	outGen := testPNG(test, 16, 9)
	outEditB64 := testPNG(test, 8, 8)
	outEditURL := testPNG(test, 7, 11)

	type recordedH3 struct {
		path string
		raw  string
		body map[string]any
	}
	var mu sync.Mutex
	var reqs []recordedH3
	var hitCount atomic.Int64

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/images/generations", "/v1/images/edits":
			hitCount.Add(1)
			rawBytes, _ := io.ReadAll(request.Body)
			var payload map[string]any
			_ = json.Unmarshal(rawBytes, &payload)
			mu.Lock()
			idx := len(reqs)
			reqs = append(reqs, recordedH3{path: request.URL.Path, raw: string(rawBytes), body: payload})
			mu.Unlock()
			writer.Header().Set("Content-Type", "application/json")
			switch idx {
			case 0:
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"data": []map[string]any{{"url": server.URL + "/dl/gen.png"}},
				})
			case 1:
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"data": []map[string]any{{"b64_json": base64.StdEncoding.EncodeToString(outEditB64)}},
				})
			default:
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"data": []map[string]any{{"url": server.URL + "/dl/edit.png"}},
				})
			}
		case "/dl/gen.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(outGen)
		case "/dl/edit.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(outEditURL)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	fixture := newDefaultMiniMaxGroup1Fixture(test)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "H3图片")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax H3", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "h3-secret",
	})
	if err != nil {
		test.Fatal(err)
	}
	modelH3, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3-Image", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}

	// 1. Pre-submit block: prompt_optimizer=false + aspect_ratio=auto in text-to-image
	blockedNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	blockedParams := generation.DefaultParams(modelH3, "text-to-image")
	blockedParams["prompt_optimizer"] = "false"
	blockedParams["aspect_ratio"] = "auto"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, blockedNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", InputMode: "text-to-image",
		Prompt: "自动比例拦截测试", Params: blockedParams,
	}); err != nil {
		test.Fatal(err)
	}
	blockedTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, blockedNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	blockedDone := waitForTask(test, fixture.catalog, blockedTask.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusFailed
	})
	if hitCount.Load() != 0 || !strings.Contains(blockedDone.ErrorMessage, "自动比例") {
		test.Fatalf("blocked task = %#v, hits = %d", blockedDone, hitCount.Load())
	}

	// 2. Text-to-image with prompt_optimizer=false & explicit 16:9 -> sends disable_prompt_enhanced=true, omits aigc_watermark
	genNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	genParams := generation.DefaultParams(modelH3, "text-to-image")
	genParams["prompt_optimizer"] = "false"
	genParams["aspect_ratio"] = "16:9"
	genParams["resolution"] = "2K"
	genParams["aigc_watermark"] = "true"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, genNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", InputMode: "text-to-image",
		Prompt: "雪山晨雾", Params: genParams,
	}); err != nil {
		test.Fatal(err)
	}
	genTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, genNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	genDone := waitForTask(test, fixture.catalog, genTask.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	genAsset, err := fixture.assets.GetAsset(fixture.ctx, genDone.OutputAssetID)
	if err != nil || genAsset.Width != 16 || genAsset.Height != 9 {
		test.Fatalf("gen asset = %#v, err = %v", genAsset, err)
	}

	// 3. Multi-image reference (/v1/images/edits, b64_json & url) + single-hop metadata
	img1 := importTestPNG(test, fixture, proj.ID, "ref1.png", 3, 3)
	img2 := importTestPNG(test, fixture, proj.ID, "ref2.png", 4, 4)

	for idx, wantSize := range [][2]int{{8, 8}, {7, 11}} {
		editNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "image")
		if err != nil {
			test.Fatal(err)
		}
		editParams := generation.DefaultParams(modelH3, "reference")
		editParams["prompt_optimizer"] = "false"
		editParams["aspect_ratio"] = "auto"
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, editNode.ID, node.NodeDraft{
			ProviderID: provider.ID, ModelID: "MiniMax-H3-Image", InputMode: "reference",
			Prompt: "多图融合", Params: editParams,
			References: []node.ReferenceSlot{
				{Kind: "independent_asset", AssetID: img1.ID, Role: "reference"},
				{Kind: "independent_asset", AssetID: img2.ID, Role: "reference"},
			},
		}); err != nil {
			test.Fatal(err)
		}
		editTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, editNode.ID)
		if err != nil {
			test.Fatal(err)
		}
		editDone := waitForTask(test, fixture.catalog, editTask.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded
		})
		editAsset, err := fixture.assets.GetAsset(fixture.ctx, editDone.OutputAssetID)
		if err != nil || editAsset.Width != wantSize[0] || editAsset.Height != wantSize[1] {
			test.Fatalf("edit[%d] asset = %#v, err = %v", idx, editAsset, err)
		}
		meta, err := fixture.assets.GetAssetMetadata(fixture.ctx, editDone.OutputAssetID)
		if err != nil || meta == nil || len(meta.Inputs) != 2 ||
			meta.Inputs[0].InputAssetID != img1.ID || meta.Inputs[1].InputAssetID != img2.ID {
			test.Fatalf("edit[%d] metadata = %#v, err = %v", idx, meta, err)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	if len(reqs) != 3 {
		test.Fatalf("reqs = %d, want 3", len(reqs))
	}
	if reqs[0].path != "/v1/images/generations" || reqs[0].body["disable_prompt_enhanced"] != true || reqs[0].body["area"] != "2K" {
		test.Fatalf("gen req = %#v", reqs[0])
	}
	if _, hasWatermark := reqs[0].body["aigc_watermark"]; hasWatermark {
		test.Fatalf("gen req must not send aigc_watermark: %s", reqs[0].raw)
	}
	if reqs[1].path != "/v1/images/edits" {
		test.Fatalf("edit req path = %s", reqs[1].path)
	}
	if _, hasDisable := reqs[1].body["disable_prompt_enhanced"]; hasDisable {
		test.Fatalf("edit req must not send disable_prompt_enhanced: %s", reqs[1].raw)
	}
	if _, hasWatermark := reqs[1].body["aigc_watermark"]; hasWatermark {
		test.Fatalf("edit req must not send aigc_watermark: %s", reqs[1].raw)
	}
	if strings.Contains(reqs[1].raw, "127.0.0.1") || strings.Contains(reqs[1].raw, "localhost") {
		test.Fatalf("edit req leaked loopback URL: %s", reqs[1].raw)
	}
}

func testAudioSample(test *testing.T, ext, codec string) []byte {
	test.Helper()
	path := filepath.Join(test.TempDir(), "sample"+ext)
	cmd := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.3", "-c:a", codec, path)
	if output, err := cmd.CombinedOutput(); err != nil {
		test.Fatalf("ffmpeg %s sample: %v %s", ext, err, output)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		test.Fatal(err)
	}
	return data
}

func TestMiniMaxTTSEndToEndAndListOptionsCache(test *testing.T) {
	mp3Bytes := testAudioSample(test, ".mp3", "libmp3lame")
	wavBytes := testAudioSample(test, ".wav", "pcm_s16le")
	flacBytes := testAudioSample(test, ".flac", "flac")

	type ttsReq struct {
		body map[string]any
	}
	var mu sync.Mutex
	var reqs []ttsReq
	var voiceOffline atomic.Bool

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/t2a_v2":
			rawBytes, _ := io.ReadAll(request.Body)
			var payload map[string]any
			_ = json.Unmarshal(rawBytes, &payload)
			mu.Lock()
			idx := len(reqs)
			reqs = append(reqs, ttsReq{body: payload})
			mu.Unlock()
			writer.Header().Set("Content-Type", "application/json")
			switch idx {
			case 0:
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
					"data":      map[string]any{"audio": hex.EncodeToString(mp3Bytes)},
				})
			case 1:
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
					"data":      map[string]any{"audio": hex.EncodeToString(wavBytes)},
				})
			case 2:
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
					"data":      map[string]any{"audio": hex.EncodeToString(flacBytes)},
				})
			default:
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
					"data":      map[string]any{"audio": server.URL + "/audio/speech.mp3"},
				})
			}
		case "/audio/speech.mp3":
			writer.Header().Set("Content-Type", "audio/mpeg")
			_, _ = writer.Write(mp3Bytes)
		case "/v1/get_voice":
			if voiceOffline.Load() {
				http.Error(writer, "offline", http.StatusServiceUnavailable)
				return
			}
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{
				"base_resp":{"status_code":0,"status_msg":"success"},
				"system_voice":[{"voice_id":"sys-1","voice_name":"系统音色 1"}],
				"voice_cloning":[{"voice_id":"sys-1","voice_name":"重复"},{"voice_id":"clone-2","voice_name":"克隆音色 2"}],
				"voice_generation":[{"voice_id":"design-3","voice_name":"设计音色 3"}]
			}`)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	dbPath := filepath.Join(test.TempDir(), "tts.db")
	mediaRoot := filepath.Join(test.TempDir(), "media")
	dataDir := test.TempDir()
	fixture := newMiniMaxGroup1Fixture(test, dbPath, mediaRoot, dataDir)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "TTS项目")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax TTS", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "tts-secret",
	})
	if err != nil {
		test.Fatal(err)
	}

	// Verify ListOptions refresh, persistence across restart on same dataDir, and offline fallback.
	refreshed, err := fixture.catalog.ListOptions(fixture.ctx, provider.ID, "voice_id", true)
	if err != nil {
		test.Fatalf("ListOptions refresh: %v", err)
	}
	gotIDs := make([]string, 0, len(refreshed.Options))
	for _, opt := range refreshed.Options {
		gotIDs = append(gotIDs, opt.Value)
	}
	if !slices.Equal(gotIDs, []string{"sys-1", "clone-2", "design-3"}) {
		test.Fatalf("voice options = %v", gotIDs)
	}
	restarted := generation.New(nil, nil, dataDir)
	persisted, err := restarted.ListOptions(fixture.ctx, provider.ID, "voice_id", false)
	if err != nil || !persisted.FromCache || persisted.CachedAt != refreshed.CachedAt || len(persisted.Options) != 3 {
		test.Fatalf("restarted cached options = %#v, err = %v", persisted, err)
	}
	voiceOffline.Store(true)
	offline, err := restarted.ListOptions(fixture.ctx, provider.ID, "voice_id", true)
	if err != nil || !offline.FromCache || offline.RefreshError == "" || len(offline.Options) != 3 {
		test.Fatalf("offline fallback options = %#v, err = %v", offline, err)
	}

	ttsTextNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "text")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, ttsTextNode.ID, "你好，世界"); err != nil {
		test.Fatal(err)
	}

	ttsCases := []struct {
		modelID   string
		format    string
		emotion   string
		engNorm   string
		wantMIME  string
		linkInput bool
	}{
		{"speech-2.8-turbo", "mp3", "auto", "false", "audio/mpeg", false},
		{"speech-2.8-hd", "wav", "happy", "true", "audio/wav", false},
		{"speech-2.6-turbo", "flac", "auto", "false", "audio/flac", false},
		{"speech-02-hd", "mp3", "calm", "true", "audio/mpeg", true},
	}

	for _, tc := range ttsCases {
		audioNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "audio")
		if err != nil {
			test.Fatal(err)
		}
		if tc.linkInput {
			if err := fixture.nodes.AddNodeReference(fixture.ctx, ttsTextNode.ID, audioNode.ID); err != nil {
				test.Fatal(err)
			}
		}
		draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, audioNode.ID)
		if err != nil {
			test.Fatal(err)
		}
		model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, tc.modelID, generation.NodeKindAudio)
		if err != nil {
			test.Fatal(err)
		}
		params := generation.DefaultParams(model, "tts")
		params["voice_id"] = "sys-1"
		params["format"] = tc.format
		params["emotion"] = tc.emotion
		params["english_normalization"] = tc.engNorm
		draft.ProviderID = provider.ID
		draft.ModelID = tc.modelID
		draft.InputMode = "tts"
		draft.Prompt = "欢迎使用"
		draft.Params = params
		if tc.linkInput {
			draft.References = []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: ttsTextNode.ID, Role: "reference"}}
		}
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, audioNode.ID, draft); err != nil {
			test.Fatal(err)
		}
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, audioNode.ID)
		if err != nil {
			test.Fatal(err)
		}
		done := waitForTask(test, fixture.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusSucceeded
		})
		outAsset, err := fixture.assets.GetAsset(fixture.ctx, done.OutputAssetID)
		if err != nil || outAsset.MIMEType != tc.wantMIME {
			test.Fatalf("tts %s (%s) asset = %#v, err = %v", tc.modelID, tc.format, outAsset, err)
		}
		meta, err := fixture.assets.GetAssetMetadata(fixture.ctx, done.OutputAssetID)
		if err != nil || meta == nil || meta.ModelID != tc.modelID || meta.InputMode != "tts" {
			test.Fatalf("tts metadata = %#v, err = %v", meta, err)
		}
		if tc.linkInput && (len(meta.Inputs) != 1 || meta.Inputs[0].Kind != "text" || meta.Inputs[0].Role != "reference") {
			test.Fatalf("tts linked metadata inputs = %#v", meta.Inputs)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	if len(reqs) != 4 {
		test.Fatalf("tts requests = %d, want 4", len(reqs))
	}
	vs0 := reqs[0].body["voice_setting"].(map[string]any)
	if _, hasEmotion := vs0["emotion"]; hasEmotion {
		test.Fatalf("emotion=auto must be omitted: %#v", vs0)
	}
	if _, hasNorm := reqs[0].body["text_normalization_mode"]; hasNorm {
		test.Fatalf("english_normalization=false must omit text_normalization_mode: %#v", reqs[0].body)
	}
	vs1 := reqs[1].body["voice_setting"].(map[string]any)
	if vs1["emotion"] != "happy" || reqs[1].body["text_normalization_mode"] != "quality" {
		test.Fatalf("tts req[1] = %#v", reqs[1].body)
	}
	if !strings.Contains(reqs[3].body["text"].(string), "你好，世界") {
		test.Fatalf("tts req[3] missing linked text: %#v", reqs[3].body)
	}
}

func TestMiniMaxMusicEndToEndAndPolicyErrors(test *testing.T) {
	mp3Bytes := testAudioSample(test, ".mp3", "libmp3lame")

	type musicReq struct {
		body map[string]any
	}
	var mu sync.Mutex
	var reqs []musicReq
	var musicMode atomic.Value
	musicMode.Store("ok")

	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/v1/music_generation":
			rawBytes, _ := io.ReadAll(request.Body)
			var payload map[string]any
			_ = json.Unmarshal(rawBytes, &payload)
			mu.Lock()
			reqs = append(reqs, musicReq{body: payload})
			mu.Unlock()
			switch musicMode.Load().(string) {
			case "policy_2022":
				_, _ = io.WriteString(writer, `{"base_resp":{"status_code":2022,"status_msg":"music restricted"}}`)
			case "policy_2069":
				_, _ = io.WriteString(writer, `{"base_resp":{"status_code":2069,"status_msg":"music unavailable"}}`)
			case "policy_403":
				writer.WriteHeader(http.StatusForbidden)
				_, _ = io.WriteString(writer, `{"base_resp":{"status_code":403,"status_msg":"forbidden"}}`)
			case "auth_1004":
				_, _ = io.WriteString(writer, `{"base_resp":{"status_code":1004,"status_msg":"invalid token"}}`)
			case "auth_401":
				writer.WriteHeader(http.StatusUnauthorized)
				_, _ = io.WriteString(writer, `{"error":{"message":"unauthorized"}}`)
			default:
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
					"data":      map[string]any{"audio": hex.EncodeToString(mp3Bytes)},
				})
			}
		case "/v1/t2a_v2":
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
				"data":      map[string]any{"audio": hex.EncodeToString(mp3Bytes)},
			})
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	fixture := newDefaultMiniMaxGroup1Fixture(test)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "音乐项目")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax 音乐", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "music-secret",
	})
	if err != nil {
		test.Fatal(err)
	}

	lyricsNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "text")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, lyricsNode.ID, "[verse]\n星光落在海面"); err != nil {
		test.Fatal(err)
	}

	submitMusic := func(modelID, prompt, instrumental string, withLyrics bool) generation.TaskSummary {
		test.Helper()
		musicNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "audio")
		if err != nil {
			test.Fatal(err)
		}
		if withLyrics {
			if err := fixture.nodes.AddNodeReference(fixture.ctx, lyricsNode.ID, musicNode.ID); err != nil {
				test.Fatal(err)
			}
		}
		draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, musicNode.ID)
		if err != nil {
			test.Fatal(err)
		}
		model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, modelID, generation.NodeKindAudio)
		if err != nil {
			test.Fatal(err)
		}
		params := generation.DefaultParams(model, "music")
		params["instrumental"] = instrumental
		draft.ProviderID = provider.ID
		draft.ModelID = modelID
		draft.InputMode = "music"
		draft.Prompt = prompt
		draft.Params = params
		if withLyrics {
			draft.References = []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: lyricsNode.ID, Role: "reference"}}
		}
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, musicNode.ID, draft); err != nil {
			test.Fatal(err)
		}
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, musicNode.ID)
		if err != nil {
			test.Fatal(err)
		}
		return waitForTask(test, fixture.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
		})
	}

	// 1. music-3.0: pure instrumental, auto-lyrics, linked lyrics
	m3Inst := submitMusic("music-3.0", "Lo-fi chill beat", "true", false)
	m3Auto := submitMusic("music-3.0", "Dreamy synthwave", "false", false)
	m3Lyrics := submitMusic("music-3.0", "Acoustic folk", "false", true)
	// 2. music-2.0: linked lyrics succeeds
	m2Lyrics := submitMusic("music-2.0", "Pop ballad", "false", true)
	for _, done := range []generation.TaskSummary{m3Inst, m3Auto, m3Lyrics, m2Lyrics} {
		if done.Status != generation.TaskStatusSucceeded || done.OutputAssetID == "" {
			test.Fatalf("expected music success, got %#v", done)
		}
	}
	meta, err := fixture.assets.GetAssetMetadata(fixture.ctx, m2Lyrics.OutputAssetID)
	if err != nil || meta == nil || len(meta.Inputs) != 1 || meta.Inputs[0].Kind != "text" || meta.Inputs[0].Role != "reference" {
		test.Fatalf("music-2.0 metadata = %#v, err = %v", meta, err)
	}

	// 3. music-2.0: pre-submit rejections (must not hit server)
	mu.Lock()
	hitsBefore := len(reqs)
	mu.Unlock()
	m2NoLyrics := submitMusic("music-2.0", "Pop ballad", "false", false)
	m2Inst := submitMusic("music-2.0", "Pop ballad", "true", true)
	mu.Lock()
	hitsAfter := len(reqs)
	mu.Unlock()
	if hitsAfter != hitsBefore {
		test.Fatalf("music-2.0 invalid submits hit server %d times", hitsAfter-hitsBefore)
	}
	if m2NoLyrics.Status != generation.TaskStatusFailed || !strings.Contains(m2NoLyrics.ErrorMessage, "歌词") {
		test.Fatalf("m2NoLyrics = %#v", m2NoLyrics)
	}
	if m2Inst.Status != generation.TaskStatusFailed || !strings.Contains(m2Inst.ErrorMessage, "纯音乐") {
		test.Fatalf("m2Inst = %#v", m2Inst)
	}

	mu.Lock()
	if len(reqs) != 4 {
		mu.Unlock()
		test.Fatalf("music server hits = %d, want 4", len(reqs))
	}
	if reqs[0].body["is_instrumental"] != true {
		mu.Unlock()
		test.Fatalf("music-3.0 instrumental req = %#v", reqs[0].body)
	}
	if _, hasLyrics := reqs[0].body["lyrics"]; hasLyrics {
		mu.Unlock()
		test.Fatalf("instrumental req must not send lyrics: %#v", reqs[0].body)
	}
	if reqs[1].body["lyrics_optimizer"] != true {
		mu.Unlock()
		test.Fatalf("auto lyrics req = %#v", reqs[1].body)
	}
	if reqs[2].body["lyrics"] != "[verse]\n星光落在海面" || reqs[3].body["lyrics"] != "[verse]\n星光落在海面" {
		mu.Unlock()
		test.Fatalf("linked lyrics mismatch: %#v / %#v", reqs[2].body, reqs[3].body)
	}
	mu.Unlock()

	// 4. Policy restriction errors (2022, 2069, 403) vs auth errors (1004, 401), then TTS succeeds on same provider
	sharedMusicNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "audio")
	if err != nil {
		test.Fatal(err)
	}
	model3, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "music-3.0", generation.NodeKindAudio)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, sharedMusicNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "music-3.0", InputMode: "music",
		Prompt: "Ambient", Params: generation.DefaultParams(model3, "music"),
	}); err != nil {
		test.Fatal(err)
	}
	for _, mode := range []string{"policy_2022", "policy_2069", "policy_403"} {
		musicMode.Store(mode)
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, sharedMusicNode.ID)
		if err != nil {
			test.Fatalf("%s submit err: %v", mode, err)
		}
		done := waitForTask(test, fixture.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusFailed
		})
		if !strings.Contains(done.ErrorMessage, "2026-08-20") || !strings.Contains(done.ErrorMessage, "TTS") {
			test.Fatalf("%s error = %q", mode, done.ErrorMessage)
		}
	}
	for _, mode := range []string{"auth_1004", "auth_401"} {
		musicMode.Store(mode)
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, sharedMusicNode.ID)
		if err != nil {
			test.Fatalf("%s submit err: %v", mode, err)
		}
		done := waitForTask(test, fixture.catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusFailed
		})
		if !strings.Contains(done.ErrorMessage, "鉴权失败") {
			test.Fatalf("%s error = %q", mode, done.ErrorMessage)
		}
	}

	// Same provider executes TTS successfully right after music policy errors.
	ttsNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "audio")
	if err != nil {
		test.Fatal(err)
	}
	ttsModel, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "speech-2.8-turbo", generation.NodeKindAudio)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, ttsNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "speech-2.8-turbo", InputMode: "tts",
		Prompt: "语音合成正常", Params: generation.DefaultParams(ttsModel, "tts"),
	}); err != nil {
		test.Fatal(err)
	}
	ttsTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, ttsNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	ttsDone := waitForTask(test, fixture.catalog, ttsTask.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	if ttsDone.OutputAssetID == "" {
		test.Fatalf("tts after music policy failure = %#v", ttsDone)
	}
}

func TestMiniMaxDownloadRedirectSecurityAndMIMEMismatch(test *testing.T) {
	validPNG := testPNG(test, 6, 6)
	wavBytes := testAudioSample(test, ".wav", "pcm_s16le")

	var secondAuth atomic.Value
	secondServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		secondAuth.Store(request.Header.Get("Authorization"))
		writer.Header().Set("Content-Type", "image/png")
		_, _ = writer.Write(validPNG)
	}))
	defer secondServer.Close()

	var scenario atomic.Value
	var firstAuth atomic.Value
	var firstServer *httptest.Server
	firstServer = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/image_generation":
			writer.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
				"data":      map[string]any{"image_urls": []string{firstServer.URL + "/download/" + scenario.Load().(string)}},
			})
		case "/download/non-loopback":
			http.Redirect(writer, request, "https://example.com/a.png", http.StatusFound)
		case "/download/loopback-redirect":
			firstAuth.Store(request.Header.Get("Authorization"))
			http.Redirect(writer, request, secondServer.URL+"/ok.png", http.StatusFound)
		case "/download/mime-mismatch":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(wavBytes)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer firstServer.Close()

	fixture := newDefaultMiniMaxGroup1Fixture(test)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "下载安全")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "下载安全账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: firstServer.URL, APIKey: "dl-secret-token",
	})
	if err != nil {
		test.Fatal(err)
	}
	model01, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	imgNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, imgNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "安全测试", Params: generation.DefaultParams(model01, "text-to-image"),
	}); err != nil {
		test.Fatal(err)
	}

	// 1. 302 to non-loopback -> failed
	scenario.Store("non-loopback")
	t1, err := fixture.nodes.SubmitNodeTask(fixture.ctx, imgNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	d1 := waitForTask(test, fixture.catalog, t1.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusFailed || s.Status == generation.TaskStatusUncertain
	})
	if d1.Status != generation.TaskStatusFailed || !strings.Contains(d1.ErrorMessage, "回环") {
		test.Fatalf("non-loopback redirect task = %#v", d1)
	}

	// 2. Explicit MIME mismatch -> failed
	scenario.Store("mime-mismatch")
	t2, err := fixture.nodes.SubmitNodeTask(fixture.ctx, imgNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	d2 := waitForTask(test, fixture.catalog, t2.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusFailed || s.Status == generation.TaskStatusUncertain
	})
	if d2.Status != generation.TaskStatusFailed {
		test.Fatalf("mime mismatch task = %#v", d2)
	}

	// 3. 302 to second loopback origin -> strips Authorization and succeeds
	scenario.Store("loopback-redirect")
	t3, err := fixture.nodes.SubmitNodeTask(fixture.ctx, imgNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	d3 := waitForTask(test, fixture.catalog, t3.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	if d3.OutputAssetID == "" || firstAuth.Load() != "Bearer dl-secret-token" || secondAuth.Load() != "" {
		test.Fatalf("redirect auth strip = %#v firstAuth=%v secondAuth=%v", d3, firstAuth.Load(), secondAuth.Load())
	}
}
