package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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

func newMiniMaxVideoFixtureWithOptions(test *testing.T, dbPath, mediaRoot, dataDir string, options generation.TaskEngineOptions) *taskEngineFixture {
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
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
	if err := generation.RegisterMiniMaxMediaDrivers(catalog); err != nil {
		test.Fatal(err)
	}
	catalog.AttachAssets(assets)
	catalog.AttachOutcomeStatementBuilder(node.NewOutcomeStatementBuilder(nodes))
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	if err := catalog.Start(ctx, options); err != nil {
		test.Fatal(err)
	}
	return &taskEngineFixture{
		ctx: ctx, store: store, changes: changes, media: media,
		assets: assets, nodes: nodes, catalog: catalog, projects: projects,
	}
}

func importTestVideo(test *testing.T, fixture *taskEngineFixture, projectID, name string) asset.Asset {
	test.Helper()
	path := filepath.Join(test.TempDir(), name)
	if err := os.WriteFile(path, testMP4(test), 0o600); err != nil {
		test.Fatal(err)
	}
	record, err := fixture.assets.ImportMediaFile(fixture.ctx, projectID, path)
	if err != nil {
		test.Fatal(err)
	}
	return record
}

func importTestAudio(test *testing.T, fixture *taskEngineFixture, projectID, name string) asset.Asset {
	test.Helper()
	path := filepath.Join(test.TempDir(), name)
	if err := os.WriteFile(path, testAudioSample(test, ".wav", "pcm_s16le"), 0o600); err != nil {
		test.Fatal(err)
	}
	record, err := fixture.assets.ImportMediaFile(fixture.ctx, projectID, path)
	if err != nil {
		test.Fatal(err)
	}
	return record
}

func TestMiniMaxAll20ModelsResolvedAndSubmittable(test *testing.T) {
	pngOut := testPNG(test, 6, 6)
	mp3Out := testAudioSample(test, ".mp3", "libmp3lame")
	mp4Out := testMP4(test)

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/image_generation":
			writer.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
				"data":      map[string]any{"image_urls": []string{server.URL + "/media/out.png"}},
			})
		case "/v1/images/generations":
			writer.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"data": []map[string]any{{"url": server.URL + "/media/out.png"}},
			})
		case "/v1/t2a_v2", "/v1/music_generation":
			writer.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
				"data":      map[string]any{"audio": server.URL + "/media/out.mp3"},
			})
		case "/v1/video_generation":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"task_id":"v1-rep","base_resp":{"status_code":0,"status_msg":"success"}}`)
		case "/v1/query/video_generation":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"task_id":"v1-rep","status":"Success","file_id":"778899","base_resp":{"status_code":0,"status_msg":"success"}}`)
		case "/v1/files/retrieve":
			writer.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"file":      map[string]any{"download_url": server.URL + "/media/out.mp4"},
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
			})
		case "/v2/video_generation":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"task_id":"v2-rep"}`)
		case "/v2/query/video_generation/v2-rep":
			writer.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"task_id": "v2-rep",
				"status":  "succeeded",
				"content": map[string]any{"url": server.URL + "/media/out.mp4"},
			})
		case "/media/out.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(pngOut)
		case "/media/out.mp3":
			writer.Header().Set("Content-Type", "audio/mpeg")
			_, _ = writer.Write(mp3Out)
		case "/media/out.mp4":
			writer.Header().Set("Content-Type", "video/mp4")
			_, _ = writer.Write(mp4Out)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	fixture := newDefaultMiniMaxGroup1Fixture(test)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "全量20模型")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax 全量", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "all-20-key",
	})
	if err != nil {
		test.Fatal(err)
	}

	expected := []struct {
		modelID        string
		nodeKind       string
		supportsCancel bool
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
	}

	for _, item := range expected {
		capModel, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, item.modelID, item.nodeKind)
		if err != nil {
			test.Fatalf("ResolveProviderModel(%s): %v", item.modelID, err)
		}
		if capModel.SupportsCancel != item.supportsCancel {
			test.Fatalf("model %s SupportsCancel = %v, want %v", item.modelID, capModel.SupportsCancel, item.supportsCancel)
		}
	}

	// Representative submissions across all 5 driver families.
	repCases := []struct {
		nodeKind  string
		modelID   string
		inputMode string
	}{
		{generation.NodeKindImage, "image-01", "text-to-image"},
		{generation.NodeKindImage, "MiniMax-H3-Image", "text-to-image"},
		{generation.NodeKindAudio, "speech-2.8-turbo", "tts"},
		{generation.NodeKindAudio, "music-3.0", "music"},
		{generation.NodeKindVideo, "MiniMax-Hailuo-02", "text-to-video"},
		{generation.NodeKindVideo, "MiniMax-H3", "text-to-video"},
	}
	for _, rep := range repCases {
		createdNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, rep.nodeKind)
		if err != nil {
			test.Fatal(err)
		}
		capModel, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, rep.modelID, rep.nodeKind)
		if err != nil {
			test.Fatal(err)
		}
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, createdNode.ID, node.NodeDraft{
			ProviderID: provider.ID,
			ModelID:    rep.modelID,
			InputMode:  rep.inputMode,
			Prompt:     "代表型号验证",
			Params:     generation.DefaultParams(capModel, rep.inputMode),
		}); err != nil {
			test.Fatal(err)
		}
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, createdNode.ID)
		if err != nil {
			test.Fatalf("submit %s: %v", rep.modelID, err)
		}
		done := waitForTask(test, fixture.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusSucceeded
		})
		if done.OutputAssetID == "" {
			test.Fatalf("rep %s missing output asset: %#v", rep.modelID, done)
		}
	}
}

func TestMiniMaxV1HailuoEndToEndAndPreSubmitBlock(test *testing.T) {
	mp4Bytes := testMP4(test)

	type v1Req struct {
		raw  string
		body map[string]any
	}
	var mu sync.Mutex
	var submitReqs []v1Req
	var queryCounts sync.Map
	var holdQueued atomic.Bool
	queuedReached := make(chan struct{}, 1)

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/video_generation":
			rawBytes, _ := io.ReadAll(request.Body)
			var payload map[string]any
			_ = json.Unmarshal(rawBytes, &payload)
			mu.Lock()
			idx := len(submitReqs)
			submitReqs = append(submitReqs, v1Req{raw: string(rawBytes), body: payload})
			mu.Unlock()
			writer.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(writer, `{"task_id":"v1-job-%d","base_resp":{"status_code":0,"status_msg":"success"}}`, idx)
		case "/v1/query/video_generation":
			taskID := request.URL.Query().Get("task_id")
			val, _ := queryCounts.LoadOrStore(taskID, new(atomic.Int64))
			cnt := val.(*atomic.Int64).Add(1)
			writer.Header().Set("Content-Type", "application/json")
			if holdQueued.Load() {
				select {
				case queuedReached <- struct{}{}:
				default:
				}
				_, _ = fmt.Fprintf(writer, `{"task_id":%q,"status":"Queueing","base_resp":{"status_code":0,"status_msg":"success"}}`, taskID)
				return
			}
			switch cnt {
			case 1:
				_, _ = fmt.Fprintf(writer, `{"task_id":%q,"status":"Preparing","base_resp":{"status_code":0,"status_msg":"success"}}`, taskID)
			case 2:
				_, _ = fmt.Fprintf(writer, `{"task_id":%q,"status":"Queueing","base_resp":{"status_code":0,"status_msg":"success"}}`, taskID)
			case 3:
				_, _ = fmt.Fprintf(writer, `{"task_id":%q,"status":"Processing","base_resp":{"status_code":0,"status_msg":"success"}}`, taskID)
			default:
				fileID := "9007199254740993001"
				if taskID == "v1-job-2" {
					fileID = "9007199254740993002"
				}
				_, _ = fmt.Fprintf(writer, `{"task_id":%q,"status":"Success","file_id":%s,"base_resp":{"status_code":0,"status_msg":"success"}}`, taskID, fileID)
			}
		case "/v1/files/retrieve":
			fileID := request.URL.Query().Get("file_id")
			writer.Header().Set("Content-Type", "application/json")
			if fileID == "9007199254740993002" {
				// Empty download_url triggers retrieve_content fallback
				_, _ = io.WriteString(writer, `{"file":{"download_url":""},"base_resp":{"status_code":0,"status_msg":"success"}}`)
				return
			}
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"file":      map[string]any{"download_url": server.URL + "/download/hailuo.mp4"},
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
			})
		case "/v1/files/retrieve_content", "/download/hailuo.mp4":
			writer.Header().Set("Content-Type", "video/mp4")
			_, _ = writer.Write(mp4Bytes)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	fixture := newDefaultMiniMaxGroup1Fixture(test)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "Hailuo测试")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax Hailuo", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "hailuo-secret",
	})
	if err != nil {
		test.Fatal(err)
	}

	firstImg := importTestPNG(test, fixture, proj.ID, "first.png", 8, 8)
	lastImg := importTestPNG(test, fixture, proj.ID, "last.png", 8, 8)
	textNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "text")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, textNode.ID, "镜头缓慢推进"); err != nil {
		test.Fatal(err)
	}

	// 1. MiniMax-Hailuo-2.3 text-to-video + linked text
	t2vNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	if err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, textNode.ID, t2vNode.ID); err != nil {
		test.Fatal(err)
	}
	m23, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-Hailuo-2.3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	p23 := generation.DefaultParams(m23, "text-to-video")
	p23["prompt_optimizer"] = "true"
	t2vDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, t2vNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	t2vDraft.ProviderID = provider.ID
	t2vDraft.ModelID = "MiniMax-Hailuo-2.3"
	t2vDraft.InputMode = "text-to-video"
	t2vDraft.Prompt = "雪夜街头"
	t2vDraft.Params = p23
	t2vDraft.References = []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: textNode.ID, Role: "reference"}}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, t2vNode.ID, t2vDraft); err != nil {
		test.Fatal(err)
	}
	t2vTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, t2vNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	t2vDone := waitForTask(test, fixture.catalog, t2vTask.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	t2vAsset, err := fixture.assets.GetAsset(fixture.ctx, t2vDone.OutputAssetID)
	if err != nil || t2vAsset.Kind != "video" || t2vAsset.DurationMS <= 0 {
		test.Fatalf("t2v asset = %#v, err = %v", t2vAsset, err)
	}

	// 2. MiniMax-Hailuo-2.3-Fast first-frame
	ffNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	if err != nil {
		test.Fatal(err)
	}
	mFast, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-Hailuo-2.3-Fast", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, ffNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-Hailuo-2.3-Fast", InputMode: "first-frame",
		Prompt: "海浪涌起", Params: generation.DefaultParams(mFast, "first-frame"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: firstImg.ID, Role: "first_frame"}},
	}); err != nil {
		test.Fatal(err)
	}
	ffTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, ffNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	ffDone := waitForTask(test, fixture.catalog, ffTask.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	if ffDone.OutputAssetID == "" {
		test.Fatalf("first-frame task = %#v", ffDone)
	}

	// 3. MiniMax-Hailuo-02 first-last-frame (uses retrieve_content fallback) + single-hop metadata
	flNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	if err != nil {
		test.Fatal(err)
	}
	m02, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	p02 := generation.DefaultParams(m02, "first-last-frame")
	p02["resolution"] = "768P"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, flNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-Hailuo-02", InputMode: "first-last-frame",
		Prompt: "昼夜交替", Params: p02,
		References: []node.ReferenceSlot{
			{Kind: "independent_asset", AssetID: firstImg.ID, Role: "first_frame"},
			{Kind: "independent_asset", AssetID: lastImg.ID, Role: "last_frame"},
		},
	}); err != nil {
		test.Fatal(err)
	}
	flTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, flNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	flDone := waitForTask(test, fixture.catalog, flTask.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	flMeta, err := fixture.assets.GetAssetMetadata(fixture.ctx, flDone.OutputAssetID)
	if err != nil || flMeta == nil || len(flMeta.Inputs) != 2 ||
		flMeta.Inputs[0].Role != "first_frame" || flMeta.Inputs[0].InputAssetID != firstImg.ID ||
		flMeta.Inputs[1].Role != "last_frame" || flMeta.Inputs[1].InputAssetID != lastImg.ID {
		test.Fatalf("hailuo-02 metadata = %#v, err = %v", flMeta, err)
	}

	// 4. Pre-submit block: MiniMax-Hailuo-02 first-last-frame + 512P -> must NOT hit server
	mu.Lock()
	hitsBefore := len(submitReqs)
	mu.Unlock()
	p02Blocked := generation.DefaultParams(m02, "first-last-frame")
	p02Blocked["resolution"] = "512P"
	flBlockedDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, flNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	flBlockedDraft.Params = p02Blocked
	flBlockedDraft.Prompt = "512P 拦截"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, flNode.ID, flBlockedDraft); err != nil {
		test.Fatal(err)
	}
	blockedTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, flNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	blockedDone := waitForTask(test, fixture.catalog, blockedTask.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusFailed
	})
	mu.Lock()
	hitsAfter := len(submitReqs)
	mu.Unlock()
	if hitsAfter != hitsBefore || !strings.Contains(blockedDone.ErrorMessage, "512P") {
		test.Fatalf("512P block task = %#v, hits=%d->%d", blockedDone, hitsBefore, hitsAfter)
	}

	// 5. V1 SupportsCancel == false -> CancelTask rejected with ErrTaskCannotCancel
	holdQueued.Store(true)
	cancelTestNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, cancelTestNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-Hailuo-2.3", InputMode: "text-to-video",
		Prompt: "不可取消测试", Params: generation.DefaultParams(m23, "text-to-video"),
	}); err != nil {
		test.Fatal(err)
	}
	cancelTargetTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, cancelTestNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	select {
	case <-queuedReached:
	case <-time.After(3 * time.Second):
		test.Fatal("v1 task did not reach queued state")
	}
	waitForTask(test, fixture.catalog, cancelTargetTask.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusQueued
	})
	if _, err := fixture.catalog.CancelTask(fixture.ctx, cancelTargetTask.ID); !errors.Is(err, generation.ErrTaskCannotCancel) {
		test.Fatalf("CancelTask on V1 task = %v, want ErrTaskCannotCancel", err)
	}
	holdQueued.Store(false)
	waitForTask(test, fixture.catalog, cancelTargetTask.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})

	mu.Lock()
	defer mu.Unlock()
	if len(submitReqs) != 4 {
		test.Fatalf("v1 submitReqs = %d, want 4", len(submitReqs))
	}
	if !strings.Contains(submitReqs[0].raw, "镜头缓慢推进") || submitReqs[0].body["prompt_optimizer"] != true {
		test.Fatalf("v1 req[0] = %s", submitReqs[0].raw)
	}
	if _, ok := submitReqs[0].body["duration"].(float64); !ok {
		test.Fatalf("v1 duration type = %T", submitReqs[0].body["duration"])
	}
	for i := 1; i <= 2; i++ {
		if strings.Contains(submitReqs[i].raw, "127.0.0.1") || strings.Contains(submitReqs[i].raw, "localhost") {
			test.Fatalf("v1 req[%d] leaked loopback URL: %s", i, submitReqs[i].raw)
		}
		if !strings.Contains(submitReqs[i].raw, "data:image/png;base64,") {
			test.Fatalf("v1 req[%d] missing data URI: %s", i, submitReqs[i].raw)
		}
	}
	if submitReqs[2].body["last_frame_image"] == nil {
		test.Fatalf("v1 req[2] missing last_frame_image: %s", submitReqs[2].raw)
	}
}

func TestMiniMaxV2H3EndToEndAndPreUploadChecks(test *testing.T) {
	mp4Bytes := testMP4(test)

	type v2Req struct {
		raw  string
		body map[string]any
	}
	type uploadRecord struct {
		purpose string
		size    int
	}
	var mu sync.Mutex
	var submitReqs []v2Req
	var uploads []uploadRecord
	var queryCounts sync.Map
	var uploadSeq atomic.Int64

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch {
		case request.Method == http.MethodPost && request.URL.Path == "/v1/files/upload":
			if err := request.ParseMultipartForm(16 << 20); err != nil {
				writer.WriteHeader(http.StatusBadRequest)
				return
			}
			purpose := request.FormValue("purpose")
			file, _, err := request.FormFile("file")
			if err != nil {
				writer.WriteHeader(http.StatusBadRequest)
				return
			}
			data, _ := io.ReadAll(file)
			_ = file.Close()
			mu.Lock()
			uploads = append(uploads, uploadRecord{purpose: purpose, size: len(data)})
			mu.Unlock()
			id := fmt.Sprintf("900719925474099400%d", uploadSeq.Add(1))
			writer.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(writer, `{"file":{"file_id":%s},"base_resp":{"status_code":0,"status_msg":"success"}}`, id)
		case request.Method == http.MethodPost && request.URL.Path == "/v2/video_generation":
			rawBytes, _ := io.ReadAll(request.Body)
			var payload map[string]any
			_ = json.Unmarshal(rawBytes, &payload)
			mu.Lock()
			idx := len(submitReqs)
			submitReqs = append(submitReqs, v2Req{raw: string(rawBytes), body: payload})
			mu.Unlock()
			writer.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(writer, `{"task_id":"v2-job-%d"}`, idx)
		case request.Method == http.MethodGet && strings.HasPrefix(request.URL.Path, "/v2/query/video_generation/"):
			taskID := strings.TrimPrefix(request.URL.Path, "/v2/query/video_generation/")
			val, _ := queryCounts.LoadOrStore(taskID, new(atomic.Int64))
			cnt := val.(*atomic.Int64).Add(1)
			writer.Header().Set("Content-Type", "application/json")
			useWrapped := taskID == "v2-job-0" || taskID == "v2-job-2"
			var status string
			switch cnt {
			case 1:
				status = "queued"
			case 2:
				status = "running"
			default:
				status = "succeeded"
			}
			if useWrapped {
				taskObj := map[string]any{
					"task_id": taskID,
					"status":  status,
				}
				if status == "succeeded" {
					taskObj["content"] = map[string]any{"url": server.URL + "/download/h3.mp4"}
				}
				_ = json.NewEncoder(writer).Encode(map[string]any{"task": taskObj})
				return
			}
			resp := map[string]any{
				"task_id": taskID,
				"status":  status,
			}
			if status == "succeeded" {
				resp["content"] = map[string]any{"url": server.URL + "/download/h3.mp4"}
			}
			_ = json.NewEncoder(writer).Encode(resp)
		case request.Method == http.MethodGet && request.URL.Path == "/download/h3.mp4":
			writer.Header().Set("Content-Type", "video/mp4")
			_, _ = writer.Write(mp4Bytes)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	fixture := newDefaultMiniMaxGroup1Fixture(test)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "H3视频")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax H3 Video", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "h3-video-secret",
	})
	if err != nil {
		test.Fatal(err)
	}

	refImg := importTestPNG(test, fixture, proj.ID, "ref.png", 8, 8)
	lastImg := importTestPNG(test, fixture, proj.ID, "last.png", 8, 8)
	refVid := importTestVideo(test, fixture, proj.ID, "ref.mp4")
	refAud := importTestAudio(test, fixture, proj.ID, "ref.wav")
	refTxtNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "text")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, refTxtNode.ID, "胶片质感"); err != nil {
		test.Fatal(err)
	}

	mH3, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	mMax, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3-Max", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	mLite, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3-Lite", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	mHigh, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3-Highspeed", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}

	// 1. Pre-submit block: text-to-video with adaptive ratio -> 0 server hits
	t2vBlockedNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	if err != nil {
		test.Fatal(err)
	}
	pBlockedT2V := generation.DefaultParams(mH3, "text-to-video")
	pBlockedT2V["aspect_ratio"] = "adaptive"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, t2vBlockedNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: "自适应拦截", Params: pBlockedT2V,
	}); err != nil {
		test.Fatal(err)
	}
	t2vBlocked, err := fixture.nodes.SubmitNodeTask(fixture.ctx, t2vBlockedNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	t2vBlockedDone := waitForTask(test, fixture.catalog, t2vBlocked.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusFailed
	})
	if !strings.Contains(t2vBlockedDone.ErrorMessage, "adaptive") {
		test.Fatalf("t2v adaptive block = %#v", t2vBlockedDone)
	}

	// 2. Pre-upload block: MiniMax-H3-Lite omni-reference with adaptive ratio -> 0 uploads / 0 submits
	liteBlockedNode, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	if err != nil {
		test.Fatal(err)
	}
	pLiteBlocked := generation.DefaultParams(mLite, "omni-reference")
	pLiteBlocked["aspect_ratio"] = "adaptive"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, liteBlockedNode.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3-Lite", InputMode: "omni-reference",
		Prompt: "Lite自适应拦截", Params: pLiteBlocked,
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: refImg.ID, Role: "reference"}},
	}); err != nil {
		test.Fatal(err)
	}
	liteBlocked, err := fixture.nodes.SubmitNodeTask(fixture.ctx, liteBlockedNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	liteBlockedDone := waitForTask(test, fixture.catalog, liteBlocked.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusFailed
	})
	if !strings.Contains(liteBlockedDone.ErrorMessage, "MiniMax-H3-Lite") {
		test.Fatalf("lite adaptive block = %#v", liteBlockedDone)
	}
	mu.Lock()
	if len(uploads) != 0 || len(submitReqs) != 0 {
		mu.Unlock()
		test.Fatalf("pre-submit blocks hit server: uploads=%d submits=%d", len(uploads), len(submitReqs))
	}
	mu.Unlock()

	// Helper to submit and await success
	submitAndAwait := func(model generation.ModelCapabilities, mode, prompt string, params map[string]string, refs []node.ReferenceSlot, linkTextNode bool) generation.TaskSummary {
		test.Helper()
		n, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
		if err != nil {
			test.Fatal(err)
		}
		if linkTextNode {
			if err := fixture.nodes.AddNodeReference(fixture.ctx, refTxtNode.ID, n.ID); err != nil {
				test.Fatal(err)
			}
		}
		draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, n.ID)
		if err != nil {
			test.Fatal(err)
		}
		draft.ProviderID = provider.ID
		draft.ModelID = model.ID
		draft.InputMode = mode
		draft.Prompt = prompt
		draft.Params = params
		draft.References = refs
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, n.ID, draft); err != nil {
			test.Fatal(err)
		}
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, n.ID)
		if err != nil {
			test.Fatalf("submit %s/%s: %v", model.ID, mode, err)
		}
		done := waitForTask(test, fixture.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusSucceeded
		})
		outAsset, err := fixture.assets.GetAsset(fixture.ctx, done.OutputAssetID)
		if err != nil || outAsset.Kind != "video" || outAsset.DurationMS <= 0 {
			test.Fatalf("%s/%s output asset = %#v, err = %v", model.ID, mode, outAsset, err)
		}
		return done
	}

	// idx 0: MiniMax-H3 text-to-video (wrapped response)
	pT2V := generation.DefaultParams(mH3, "text-to-video")
	pT2V["aspect_ratio"] = "16:9"
	submitAndAwait(mH3, "text-to-video", "城市夜景", pT2V, nil, false)

	// idx 1: MiniMax-H3-Highspeed first-frame (flat response, ratio=adaptive)
	pFF := generation.DefaultParams(mHigh, "first-frame")
	submitAndAwait(mHigh, "first-frame", "风吹麦浪", pFF, []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: refImg.ID, Role: "first_frame"},
	}, false)

	// idx 2: MiniMax-H3 first-last-frame (wrapped response, ratio=adaptive)
	pFL := generation.DefaultParams(mH3, "first-last-frame")
	submitAndAwait(mH3, "first-last-frame", "日出日落", pFL, []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: refImg.ID, Role: "first_frame"},
		{Kind: "independent_asset", AssetID: lastImg.ID, Role: "last_frame"},
	}, false)

	// idx 3: MiniMax-H3 omni-reference (text + image + video + audio, flat response)
	pOmni := generation.DefaultParams(mH3, "omni-reference")
	pOmni["aspect_ratio"] = "adaptive"
	omniDone := submitAndAwait(mH3, "omni-reference", "全能参考合成", pOmni, []node.ReferenceSlot{
		{Kind: "node_reference", SourceNodeID: refTxtNode.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: refImg.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: refVid.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: refAud.ID, Role: "reference"},
	}, true)
	omniMeta, err := fixture.assets.GetAssetMetadata(fixture.ctx, omniDone.OutputAssetID)
	if err != nil || omniMeta == nil || len(omniMeta.Inputs) != 4 {
		test.Fatalf("omni single-hop metadata = %#v, err = %v", omniMeta, err)
	}
	if omniMeta.Inputs[0].Kind != "text" || omniMeta.Inputs[1].Kind != "image" ||
		omniMeta.Inputs[2].Kind != "video" || omniMeta.Inputs[3].Kind != "audio" {
		test.Fatalf("omni metadata inputs order/kinds = %#v", omniMeta.Inputs)
	}

	// idx 4: MiniMax-H3-Max prompt_optimizer=true -> extra.prompt_expansion_mode="balanced"
	pMaxOn := generation.DefaultParams(mMax, "text-to-video")
	pMaxOn["prompt_optimizer"] = "true"
	pMaxOn["aspect_ratio"] = "9:16"
	submitAndAwait(mMax, "text-to-video", "优化开启", pMaxOn, nil, false)

	// idx 5: MiniMax-H3-Max prompt_optimizer=false -> extra.prompt_expansion_mode="disabled"
	pMaxOff := generation.DefaultParams(mMax, "text-to-video")
	pMaxOff["prompt_optimizer"] = "false"
	pMaxOff["aspect_ratio"] = "1:1"
	submitAndAwait(mMax, "text-to-video", "优化关闭", pMaxOff, nil, false)

	mu.Lock()
	defer mu.Unlock()
	if len(uploads) != 6 {
		test.Fatalf("uploads = %d, want 6 (1 first_frame + 2 first_last + 3 omni media)", len(uploads))
	}
	for i, u := range uploads {
		if u.purpose != "video_generation_input" || u.size == 0 {
			test.Fatalf("upload[%d] = %#v", i, u)
		}
	}
	if len(submitReqs) != 6 {
		test.Fatalf("submitReqs = %d, want 6", len(submitReqs))
	}
	for i, req := range submitReqs {
		if strings.Contains(req.raw, "127.0.0.1") || strings.Contains(req.raw, "localhost") {
			test.Fatalf("v2 req[%d] leaked loopback URL: %s", i, req.raw)
		}
	}
	if submitReqs[1].body["ratio"] != "adaptive" || submitReqs[2].body["ratio"] != "adaptive" {
		test.Fatalf("first-frame/first-last-frame ratio mismatch: %#v / %#v", submitReqs[1].body["ratio"], submitReqs[2].body["ratio"])
	}
	// Verify omni-reference content[] roles and mm_file:// URLs
	omniContent := submitReqs[3].body["content"].([]any)
	if len(omniContent) != 4 {
		test.Fatalf("omni content len = %d, want 4: %s", len(omniContent), submitReqs[3].raw)
	}
	item0 := omniContent[0].(map[string]any)
	if item0["type"] != "text" || !strings.Contains(item0["text"].(string), "胶片质感") {
		test.Fatalf("omni content[0] = %#v", item0)
	}
	item1 := omniContent[1].(map[string]any)
	item2 := omniContent[2].(map[string]any)
	item3 := omniContent[3].(map[string]any)
	if item1["type"] != "image_url" || item1["role"] != "reference_image" ||
		!strings.HasPrefix(item1["image_url"].(map[string]any)["url"].(string), "mm_file://") {
		test.Fatalf("omni image item = %#v", item1)
	}
	if item2["type"] != "video_url" || item2["role"] != "reference_video" ||
		!strings.HasPrefix(item2["video_url"].(map[string]any)["url"].(string), "mm_file://") {
		test.Fatalf("omni video item = %#v", item2)
	}
	if item3["type"] != "audio_url" || item3["role"] != "reference_audio" ||
		!strings.HasPrefix(item3["audio_url"].(map[string]any)["url"].(string), "mm_file://") {
		test.Fatalf("omni audio item = %#v", item3)
	}
	extraMaxOn := submitReqs[4].body["extra"].(map[string]any)
	extraMaxOff := submitReqs[5].body["extra"].(map[string]any)
	if extraMaxOn["prompt_expansion_mode"] != "balanced" || extraMaxOff["prompt_expansion_mode"] != "disabled" {
		test.Fatalf("H3-Max extra = %#v / %#v", extraMaxOn, extraMaxOff)
	}
}

func TestMiniMaxV2CancelAllScenarios(test *testing.T) {
	mp4Bytes := testMP4(test)

	type taskState struct {
		status string
	}
	var mu sync.Mutex
	states := map[string]*taskState{}
	var seq atomic.Int64
	var deleteCalls atomic.Int64
	queuedGate := make(chan struct{}, 8)
	holdDeleteGate := make(chan struct{})
	var holdDelete atomic.Bool

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch {
		case request.Method == http.MethodPost && request.URL.Path == "/v1/files/upload":
			id := fmt.Sprintf("900719925474099500%d", seq.Add(1))
			writer.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(writer, `{"file":{"file_id":%s},"base_resp":{"status_code":0,"status_msg":"success"}}`, id)
		case request.Method == http.MethodPost && request.URL.Path == "/v2/video_generation":
			id := fmt.Sprintf("cancel-case-%d", seq.Add(1))
			mu.Lock()
			states[id] = &taskState{status: "queued"}
			mu.Unlock()
			writer.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(writer, `{"task_id":%q}`, id)
		case request.Method == http.MethodGet && strings.HasPrefix(request.URL.Path, "/v2/query/video_generation/"):
			id := strings.TrimPrefix(request.URL.Path, "/v2/query/video_generation/")
			mu.Lock()
			st := states[id]
			status := ""
			if st != nil {
				status = st.status
			}
			mu.Unlock()
			if status == "queued" {
				select {
				case queuedGate <- struct{}{}:
				default:
				}
			}
			writer.Header().Set("Content-Type", "application/json")
			resp := map[string]any{"task_id": id, "status": status}
			if status == "succeeded" {
				resp["content"] = map[string]any{"url": server.URL + "/download/cancel.mp4"}
			}
			_ = json.NewEncoder(writer).Encode(resp)
		case request.Method == http.MethodDelete && strings.HasPrefix(request.URL.Path, "/v2/video_generation/"):
			deleteCalls.Add(1)
			id := strings.TrimPrefix(request.URL.Path, "/v2/video_generation/")
			if holdDelete.Load() {
				select {
				case <-holdDeleteGate:
				case <-request.Context().Done():
					return
				}
			}
			mu.Lock()
			if st := states[id]; st != nil && st.status == "queued" {
				st.status = "cancelled"
			}
			mu.Unlock()
			writer.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(writer, `{"task_id":%q,"status":"cancelled","action":"cancelled"}`, id)
		case request.Method == http.MethodGet && request.URL.Path == "/download/cancel.mp4":
			writer.Header().Set("Content-Type", "video/mp4")
			_, _ = writer.Write(mp4Bytes)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()
	defer close(holdDeleteGate)

	setRemoteStatus := func(remoteID, status string) {
		mu.Lock()
		defer mu.Unlock()
		if st := states[remoteID]; st != nil {
			st.status = status
		}
	}

	// Subtest 1-3 with normal CancelTimeout
	fixture := newMiniMaxVideoFixtureWithOptions(
		test,
		filepath.Join(test.TempDir(), "cancel.db"),
		filepath.Join(test.TempDir(), "media"),
		test.TempDir(),
		generation.TaskEngineOptions{
			MaxProviderTasks: 2,
			MaxGlobalTasks:   4,
			PollInterval:     10 * time.Millisecond,
			RequestTimeout:   5 * time.Second,
			CancelTimeout:    2 * time.Second,
			DownloadTimeout:  5 * time.Second,
		},
	)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "取消全场景")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax Cancel", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "cancel-secret",
	})
	if err != nil {
		test.Fatal(err)
	}
	mH3, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	refImg := importTestPNG(test, fixture, proj.ID, "locked.png", 6, 6)

	submitQueuedTask := func(prompt string, withRef bool) (string, generation.TaskSummary) {
		test.Helper()
		n, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
		if err != nil {
			test.Fatal(err)
		}
		mode := "text-to-video"
		var refs []node.ReferenceSlot
		if withRef {
			mode = "first-frame"
			refs = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: refImg.ID, Role: "first_frame"}}
		}
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, n.ID, node.NodeDraft{
			ProviderID: provider.ID, ModelID: "MiniMax-H3", InputMode: mode,
			Prompt: prompt, Params: generation.DefaultParams(mH3, mode), References: refs,
		}); err != nil {
			test.Fatal(err)
		}
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, n.ID)
		if err != nil {
			test.Fatal(err)
		}
		queued := waitForTask(test, fixture.catalog, task.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		return n.ID, queued
	}

	// Scenario 1: queued stays locked; confirmed cancel unlocks node and frees frozen input
	n1, q1 := submitQueuedTask("场景1确认取消", true)
	draft1, _ := fixture.nodes.GetNodeDraft(fixture.ctx, n1)
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, n1, draft1); !errors.Is(err, generation.ErrNodeLocked) {
		test.Fatalf("locked node save = %v, want ErrNodeLocked", err)
	}
	delRes, err := fixture.assets.DeleteProjectAsset(fixture.ctx, refImg.ID, nil, false)
	if err != nil || delRes.Deleted || delRes.BlockedTier != 1 {
		test.Fatalf("locked asset deletion = %#v, err = %v", delRes, err)
	}
	c1, err := fixture.catalog.CancelTask(fixture.ctx, q1.ID)
	if err != nil || c1.Status != generation.TaskStatusCancelled {
		test.Fatalf("cancel scenario 1 = %#v, err = %v", c1, err)
	}
	if deleteCalls.Load() != 1 {
		test.Fatalf("scenario 1 deleteCalls = %d, want 1", deleteCalls.Load())
	}
	usagesAfterCancel, err := fixture.assets.AssetUsages(fixture.ctx, refImg.ID)
	if err != nil {
		test.Fatal(err)
	}
	for _, u := range usagesAfterCancel {
		if u.Kind == "generation_task_input" {
			test.Fatalf("frozen input still referenced after cancel: %#v", usagesAfterCancel)
		}
	}
	draft1.References = nil
	draft1.InputMode = "text-to-video"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, n1, draft1); err != nil {
		test.Fatalf("unlocked node save after cancel: %v", err)
	}
	if err := fixture.assets.DeleteAsset(fixture.ctx, refImg.ID); err != nil {
		test.Fatalf("frozen input delete after cancel: %v", err)
	}

	// Scenario 2: remote turns running before Cancel sends DELETE -> no DELETE, continues polling to succeeded
	_, q2 := submitQueuedTask("场景2已转运行", false)
	<-queuedGate
	setRemoteStatus(q2.RemoteTaskID, "running")
	_, _ = fixture.catalog.CancelTask(fixture.ctx, q2.ID)
	if deleteCalls.Load() != 1 {
		test.Fatalf("scenario 2 must not send DELETE, deleteCalls = %d", deleteCalls.Load())
	}
	setRemoteStatus(q2.RemoteTaskID, "succeeded")
	done2 := waitForTask(test, fixture.catalog, q2.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	if done2.OutputAssetID == "" {
		test.Fatalf("scenario 2 failed to archive: %#v", done2)
	}

	// Scenario 3: remote already succeeded before Cancel sends DELETE -> no DELETE, archives directly
	_, q3 := submitQueuedTask("场景3已完成保护", false)
	<-queuedGate
	setRemoteStatus(q3.RemoteTaskID, "succeeded")
	_, _ = fixture.catalog.CancelTask(fixture.ctx, q3.ID)
	if deleteCalls.Load() != 1 {
		test.Fatalf("scenario 3 must not send DELETE, deleteCalls = %d", deleteCalls.Load())
	}
	done3 := waitForTask(test, fixture.catalog, q3.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	if done3.OutputAssetID == "" {
		test.Fatalf("scenario 3 failed to archive: %#v", done3)
	}

	// Scenario 4: Cancel confirmation timeout -> uncertain
	timeoutFixture := newMiniMaxVideoFixtureWithOptions(
		test,
		filepath.Join(test.TempDir(), "cancel-timeout.db"),
		filepath.Join(test.TempDir(), "media-timeout"),
		test.TempDir(),
		generation.TaskEngineOptions{
			MaxProviderTasks: 2,
			MaxGlobalTasks:   4,
			PollInterval:     15 * time.Millisecond,
			RequestTimeout:   5 * time.Second,
			CancelTimeout:    120 * time.Millisecond,
			DownloadTimeout:  5 * time.Second,
		},
	)
	proj4, _ := timeoutFixture.projects.CreateProject(timeoutFixture.ctx, "取消超时")
	prov4, _ := timeoutFixture.catalog.CreateProvider(timeoutFixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax Cancel Timeout", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "cancel-timeout-secret",
	})
	n4, _ := timeoutFixture.nodes.CreateNode(timeoutFixture.ctx, proj4.ID, "video")
	m4, _ := timeoutFixture.catalog.ResolveProviderModel(timeoutFixture.ctx, prov4.ID, "MiniMax-H3", generation.NodeKindVideo)
	_, _ = timeoutFixture.nodes.SaveNodeDraft(timeoutFixture.ctx, n4.ID, node.NodeDraft{
		ProviderID: prov4.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: "场景4取消超时", Params: generation.DefaultParams(m4, "text-to-video"),
	})
	t4, err := timeoutFixture.nodes.SubmitNodeTask(timeoutFixture.ctx, n4.ID)
	if err != nil {
		test.Fatal(err)
	}
	waitForTask(test, timeoutFixture.catalog, t4.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
	})
	holdDelete.Store(true)
	_, _ = timeoutFixture.catalog.CancelTask(timeoutFixture.ctx, t4.ID)
	uncertain4 := waitForTask(test, timeoutFixture.catalog, t4.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusUncertain
	})
	if uncertain4.RemoteTaskID == "" {
		test.Fatalf("scenario 4 uncertain missing remote id: %#v", uncertain4)
	}
}

func TestMiniMaxV2SevenDayExpiryAndRecovery(test *testing.T) {
	mp4Bytes := testMP4(test)

	var v1QueryMode atomic.Value
	v1QueryMode.Store("pending")
	var v2QueryMode atomic.Value
	v2QueryMode.Store("404")

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch {
		case request.Method == http.MethodPost && request.URL.Path == "/v1/video_generation":
			_, _ = io.WriteString(writer, `{"task_id":"v1-recover-id","base_resp":{"status_code":0,"status_msg":"success"}}`)
		case request.Method == http.MethodGet && request.URL.Path == "/v1/query/video_generation":
			switch v1QueryMode.Load().(string) {
			case "pending":
				_, _ = io.WriteString(writer, `{"task_id":"v1-recover-id","status":"Queueing","base_resp":{"status_code":0,"status_msg":"success"}}`)
			case "completed":
				_, _ = io.WriteString(writer, `{"task_id":"v1-recover-id","status":"Success","file_id":"556677","base_resp":{"status_code":0,"status_msg":"success"}}`)
			case "expired":
				writer.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(writer, `{"base_resp":{"status_code":2013,"status_msg":"invalid task_id"}}`)
			}
		case request.Method == http.MethodGet && request.URL.Path == "/v1/files/retrieve":
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"file":      map[string]any{"download_url": server.URL + "/download/recover.mp4"},
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
			})
		case request.Method == http.MethodPost && request.URL.Path == "/v2/video_generation":
			_, _ = io.WriteString(writer, `{"task_id":"v2-expiry-id"}`)
		case request.Method == http.MethodGet && request.URL.Path == "/v2/query/video_generation/v2-expiry-id":
			switch v2QueryMode.Load().(string) {
			case "404":
				writer.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(writer, `{"error":{"message":"task not found"}}`)
			case "invalid_task_id":
				_, _ = io.WriteString(writer, `{"error":{"message":"invalid task_id","code":"invalid_task_id"}}`)
			case "pending":
				_, _ = io.WriteString(writer, `{"task_id":"v2-expiry-id","status":"queued"}`)
			case "completed":
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"task_id": "v2-expiry-id",
					"status":  "succeeded",
					"content": map[string]any{"url": server.URL + "/download/recover.mp4"},
				})
			}
		case request.Method == http.MethodGet && request.URL.Path == "/download/recover.mp4":
			writer.Header().Set("Content-Type", "video/mp4")
			_, _ = writer.Write(mp4Bytes)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	dbPath := filepath.Join(test.TempDir(), "expiry-recovery.db")
	mediaRoot := filepath.Join(test.TempDir(), "media")
	dataDir := test.TempDir()
	fixture := newMiniMaxGroup1Fixture(test, dbPath, mediaRoot, dataDir)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "过期与恢复")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "MiniMax Recovery", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "recover-secret",
	})
	if err != nil {
		test.Fatal(err)
	}

	mH3, _ := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	mHailuo, _ := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-Hailuo-2.3", generation.NodeKindVideo)

	// 1. V2 404 and invalid task_id -> failed with 7-day retention message, node unlocked, draft kept
	v2Node, err := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	if err != nil {
		test.Fatal(err)
	}
	v2Draft := node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: "保留草稿提示词", Params: generation.DefaultParams(mH3, "text-to-video"),
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, v2Node.ID, v2Draft); err != nil {
		test.Fatal(err)
	}
	for _, mode := range []string{"404", "invalid_task_id"} {
		v2QueryMode.Store(mode)
		t, err := fixture.nodes.SubmitNodeTask(fixture.ctx, v2Node.ID)
		if err != nil {
			test.Fatal(err)
		}
		done := waitForTask(test, fixture.catalog, t.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusFailed
		})
		if !strings.Contains(done.ErrorMessage, "7 天") {
			test.Fatalf("v2 %s error = %q", mode, done.ErrorMessage)
		}
		gotDraft, err := fixture.nodes.GetNodeDraft(fixture.ctx, v2Node.ID)
		if err != nil || gotDraft.Prompt != "保留草稿提示词" {
			test.Fatalf("draft lost after expiry: %#v, err = %v", gotDraft, err)
		}
	}

	// 2. Crash/restart recovery simulation for V1 and V2
	v1QueryMode.Store("pending")
	v2QueryMode.Store("pending")
	v1Node, _ := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	_, _ = fixture.nodes.SaveNodeDraft(fixture.ctx, v1Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-Hailuo-2.3", InputMode: "text-to-video",
		Prompt: "V1重启恢复", Params: generation.DefaultParams(mHailuo, "text-to-video"),
	})
	v1Task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, v1Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	v2Task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, v2Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	waitForTask(test, fixture.catalog, v1Task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
	})
	waitForTask(test, fixture.catalog, v2Task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
	})

	// Simulate abrupt restart by closing engine and starting a new fixture on the same DB/media/dataDir
	_ = fixture.catalog.Close()
	v1QueryMode.Store("completed")
	v2QueryMode.Store("completed")

	restarted := newMiniMaxGroup1Fixture(test, dbPath, mediaRoot, dataDir)
	if _, err := restarted.catalog.RefreshTask(restarted.ctx, v1Task.ID); err != nil {
		test.Fatalf("RefreshTask v1 after restart: %v", err)
	}
	if _, err := restarted.catalog.RefreshTask(restarted.ctx, v2Task.ID); err != nil {
		test.Fatalf("RefreshTask v2 after restart: %v", err)
	}
	v1Recovered := waitForTask(test, restarted.catalog, v1Task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	v2Recovered := waitForTask(test, restarted.catalog, v2Task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	if v1Recovered.OutputAssetID == "" || v2Recovered.OutputAssetID == "" {
		test.Fatalf("recovered outputs = %#v / %#v", v1Recovered, v2Recovered)
	}
}

func TestMiniMaxVideoLoopbackGuardAndRedirectSecurity(test *testing.T) {
	mp4Bytes := testMP4(test)

	var secondAuth atomic.Value
	secondServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		secondAuth.Store(request.Header.Get("Authorization"))
		writer.Header().Set("Content-Type", "video/mp4")
		_, _ = writer.Write(mp4Bytes)
	}))
	defer secondServer.Close()

	var scenario atomic.Value
	var firstAuth atomic.Value
	var firstServer *httptest.Server
	firstServer = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/video_generation":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"task_id":"v1-guard-task","base_resp":{"status_code":0,"status_msg":"success"}}`)
		case "/v1/query/video_generation":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"task_id":"v1-guard-task","status":"Success","file_id":"998877","base_resp":{"status_code":0,"status_msg":"success"}}`)
		case "/v1/files/retrieve":
			writer.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"file":      map[string]any{"download_url": "https://example.com/external-v1.mp4"},
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
			})
		case "/v2/video_generation":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, `{"task_id":"v2-guard-task"}`)
		case "/v2/query/video_generation/v2-guard-task":
			writer.Header().Set("Content-Type", "application/json")
			dlURL := firstServer.URL + "/download/" + scenario.Load().(string)
			if scenario.Load().(string) == "direct-external" {
				dlURL = "https://example.com/external-v2.mp4"
			}
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"task_id": "v2-guard-task",
				"status":  "succeeded",
				"content": map[string]any{"url": dlURL},
			})
		case "/download/redirect-external":
			http.Redirect(writer, request, "https://example.com/evil.mp4", http.StatusFound)
		case "/download/redirect-loopback":
			firstAuth.Store(request.Header.Get("Authorization"))
			http.Redirect(writer, request, secondServer.URL+"/ok.mp4", http.StatusFound)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer firstServer.Close()

	fixture := newDefaultMiniMaxGroup1Fixture(test)
	proj, err := fixture.projects.CreateProject(fixture.ctx, "视频回环安全")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "视频安全账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: firstServer.URL, APIKey: "video-guard-secret",
	})
	if err != nil {
		test.Fatal(err)
	}

	// 1. V1 files/retrieve returns external URL -> blocked by ErrLoopbackOnly
	v1Node, _ := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	mV1, _ := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-Hailuo-2.3", generation.NodeKindVideo)
	_, _ = fixture.nodes.SaveNodeDraft(fixture.ctx, v1Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-Hailuo-2.3", InputMode: "text-to-video",
		Prompt: "V1外网拦截", Params: generation.DefaultParams(mV1, "text-to-video"),
	})
	tV1, err := fixture.nodes.SubmitNodeTask(fixture.ctx, v1Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	dV1 := waitForTask(test, fixture.catalog, tV1.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusFailed || s.Status == generation.TaskStatusUncertain
	})
	if dV1.Status != generation.TaskStatusFailed || !strings.Contains(dV1.ErrorMessage, "回环") {
		test.Fatalf("v1 external download task = %#v", dV1)
	}

	// 2. V2 external URL & 302 to external -> blocked by ErrLoopbackOnly; 302 to second loopback -> strips Auth and succeeds
	v2Node, _ := fixture.nodes.CreateNode(fixture.ctx, proj.ID, "video")
	mV2, _ := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	_, _ = fixture.nodes.SaveNodeDraft(fixture.ctx, v2Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: "V2安全校验", Params: generation.DefaultParams(mV2, "text-to-video"),
	})

	for _, sc := range []string{"direct-external", "redirect-external"} {
		scenario.Store(sc)
		t, err := fixture.nodes.SubmitNodeTask(fixture.ctx, v2Node.ID)
		if err != nil {
			test.Fatal(err)
		}
		done := waitForTask(test, fixture.catalog, t.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusFailed || s.Status == generation.TaskStatusUncertain
		})
		if done.Status != generation.TaskStatusFailed || !strings.Contains(done.ErrorMessage, "回环") {
			test.Fatalf("v2 %s task = %#v", sc, done)
		}
	}

	scenario.Store("redirect-loopback")
	tOK, err := fixture.nodes.SubmitNodeTask(fixture.ctx, v2Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	dOK := waitForTask(test, fixture.catalog, tOK.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	if dOK.OutputAssetID == "" || firstAuth.Load() != "Bearer video-guard-secret" || secondAuth.Load() != "" {
		test.Fatalf("v2 redirect auth strip = %#v firstAuth=%v secondAuth=%v", dOK, firstAuth.Load(), secondAuth.Load())
	}
}
