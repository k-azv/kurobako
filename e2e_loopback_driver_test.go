package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestRegisterE2ELoopbackDriversCoversMiniMaxMediaModelsAndTextProtocols(test *testing.T) {
	catalog := generation.New(nil, nil, "")
	if err := registerE2ELoopbackDrivers(catalog); err != nil {
		test.Fatal(err)
	}
	if generation.PresetMiniMax != "minimax" {
		test.Fatalf("PresetMiniMax = %q", generation.PresetMiniMax)
	}
	mediaModels := []string{
		"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed",
		"MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast",
		"image-01", "image-01-live", "MiniMax-H3-Image",
		"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd",
		"speech-02-turbo", "speech-02-hd",
		"music-2.0", "music-2.5", "music-2.6", "music-3.0",
	}
	for _, modelID := range mediaModels {
		err := catalog.RegisterMediaDriver("minimax", modelID, &e2eLoopbackDriver{})
		if !errors.Is(err, generation.ErrDriverConflict) {
			test.Errorf("media driver %s = %v, want ErrDriverConflict", modelID, err)
		}
	}
	exportedMedia := generation.MiniMaxMediaModelIDs()
	slices.Sort(exportedMedia)
	wantMedia := slices.Clone(mediaModels)
	slices.Sort(wantMedia)
	if !slices.Equal(exportedMedia, wantMedia) {
		test.Fatalf("MiniMaxMediaModelIDs() = %v, want %v", exportedMedia, wantMedia)
	}
	wantProtocols := []string{
		generation.ProtocolOpenAIChat,
		generation.ProtocolOpenAIResponses,
		generation.ProtocolAnthropicMessages,
		generation.ProtocolGoogleGemini,
	}
	if exportedProtocols := generation.TextProtocols(); !slices.Equal(exportedProtocols, wantProtocols) {
		test.Fatalf("TextProtocols() = %v, want %v", exportedProtocols, wantProtocols)
	}
	for _, protocol := range wantProtocols {
		err := catalog.RegisterTextDriver(protocol, &e2eLoopbackDriver{})
		if !errors.Is(err, generation.ErrDriverConflict) {
			test.Errorf("text driver %s = %v, want ErrDriverConflict", protocol, err)
		}
	}

	service := generation.New(nil, nil, "")
	if _, err := service.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "MiniMax 回环目录", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		APIKey: "e2e-catalog-key-0184",
	}); err != nil {
		test.Fatal(err)
	}
	textModels, err := service.ListModels(context.Background(), generation.NodeKindText)
	if err != nil {
		test.Fatal(err)
	}
	textIDs := []string{}
	for _, model := range textModels {
		textIDs = append(textIDs, model.ID)
	}
	if want := []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}; !slices.Equal(textIDs, want) {
		test.Fatalf("text models = %v, want %v", textIDs, want)
	}
}

func TestRegisterE2ELoopbackDriversStopsAtFirstConflictAndKeepsPrefix(test *testing.T) {
	test.Run("media", func(test *testing.T) {
		catalog := generation.New(nil, nil, "")
		conflicts := []string{"speech-2.8-turbo", "music-3.0"}
		for _, modelID := range conflicts {
			if err := catalog.RegisterMediaDriver("minimax", modelID, &e2eLoopbackDriver{}); err != nil {
				test.Fatal(err)
			}
		}

		err := registerE2ELoopbackDrivers(catalog)
		if !errors.Is(err, generation.ErrDriverConflict) {
			test.Fatalf("registration error = %v, want ErrDriverConflict", err)
		}
		if !strings.Contains(err.Error(), conflicts[0]) || strings.Contains(err.Error(), conflicts[1]) {
			test.Fatalf("first conflict error = %q, want only %q", err, conflicts[0])
		}
		for _, modelID := range []string{"MiniMax-H3", "MiniMax-Hailuo-02", "image-01", "image-01-live"} {
			if err := catalog.RegisterMediaDriver("minimax", modelID, &e2eLoopbackDriver{}); !errors.Is(err, generation.ErrDriverConflict) {
				test.Fatalf("registered prefix model %q = %v, want ErrDriverConflict", modelID, err)
			}
		}
		if err := catalog.RegisterMediaDriver("minimax", "speech-2.8-hd", &e2eLoopbackDriver{}); err != nil {
			test.Fatalf("registration continued past the first conflict: %v", err)
		}
	})

	test.Run("text", func(test *testing.T) {
		catalog := generation.New(nil, nil, "")
		protocols := []string{
			generation.ProtocolOpenAIChat,
			generation.ProtocolOpenAIResponses,
			generation.ProtocolAnthropicMessages,
			generation.ProtocolGoogleGemini,
		}
		for _, protocol := range protocols[2:] {
			if err := catalog.RegisterTextDriver(protocol, &e2eLoopbackDriver{}); err != nil {
				test.Fatal(err)
			}
		}

		err := registerE2ELoopbackDrivers(catalog)
		if !errors.Is(err, generation.ErrDriverConflict) {
			test.Fatalf("registration error = %v, want ErrDriverConflict", err)
		}
		if !strings.Contains(err.Error(), protocols[2]) || strings.Contains(err.Error(), protocols[3]) {
			test.Fatalf("first conflict error = %q, want only %q", err, protocols[2])
		}
		for _, protocol := range protocols[:2] {
			if err := catalog.RegisterTextDriver(protocol, &e2eLoopbackDriver{}); !errors.Is(err, generation.ErrDriverConflict) {
				test.Fatalf("registered prefix protocol %q = %v, want ErrDriverConflict", protocol, err)
			}
		}
	})
}

type loopbackDriverProbe struct {
	mu         sync.Mutex
	submits    []map[string]any
	statusIDs  []string
	cancelIDs  []string
	streamCall int
	streamBody map[string]any
}

func TestE2ELoopbackDriverCarriesFrozenInputsAndProtocolResults(test *testing.T) {
	probe := &loopbackDriverProbe{}
	png := assemblyPNG(test)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/e2e/submit":
			var payload map[string]any
			decodeLoopbackJSON(test, request, &payload)
			probe.mu.Lock()
			probe.submits = append(probe.submits, payload)
			probe.mu.Unlock()
			prompt, _ := payload["prompt"].(string)
			switch prompt {
			case "直接媒体":
				response.Header().Set("Content-Type", "image/png")
				response.Header().Set("X-Media-Name", "direct.png")
				_, _ = response.Write(png)
			case "编码媒体":
				response.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(response).Encode(map[string]any{
					"mode":         generation.SubmitModeSyncMedia,
					"media_base64": base64.StdEncoding.EncodeToString(png),
					"media_name":   "encoded.png",
					"media_mime":   "image/png",
				})
			default:
				response.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(response).Encode(map[string]any{
					"mode":           generation.SubmitModeAsyncMedia,
					"remote_task_id": "remote-1",
					"status":         generation.RemoteStatusQueued,
				})
			}
		case "/e2e/status":
			remoteID := request.URL.Query().Get("id")
			probe.mu.Lock()
			probe.statusIDs = append(probe.statusIDs, remoteID)
			probe.mu.Unlock()
			if remoteID == "missing" {
				response.Header().Set("Content-Type", "application/json")
				response.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(response).Encode(map[string]any{
					"error": map[string]any{
						"code": "not_found", "message": "远端任务已过期或不存在", "retryable": false,
					},
				})
				return
			}
			response.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(response).Encode(map[string]any{
				"remote_task_id": remoteID,
				"status":         generation.RemoteStatusRunning,
				"progress":       0.5,
				"output": map[string]any{
					"id": "output-1", "name": "result.png", "mime_type": "image/png",
				},
			})
		case "/e2e/download":
			probe.mu.Lock()
			probe.statusIDs = append(probe.statusIDs, request.URL.Query().Get("id"))
			probe.mu.Unlock()
			response.Header().Set("Content-Type", "image/png")
			response.Header().Set("X-Media-Name", "downloaded.png")
			_, _ = response.Write(png)
		case "/e2e/cancel":
			probe.mu.Lock()
			probe.cancelIDs = append(probe.cancelIDs, request.URL.Query().Get("id"))
			probe.mu.Unlock()
			response.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(response).Encode(map[string]any{
				"accepted": true,
				"status":   generation.RemoteStatusCancelled,
			})
		case "/e2e/stream_text":
			var payload map[string]any
			decodeLoopbackJSON(test, request, &payload)
			probe.mu.Lock()
			probe.streamCall++
			probe.streamBody = payload
			probe.mu.Unlock()
			response.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = io.WriteString(response, "流式")
			if flusher, ok := response.(http.Flusher); ok {
				flusher.Flush()
			}
			_, _ = io.WriteString(response, "正文")
		default:
			http.NotFound(response, request)
		}
	}))
	defer server.Close()
	test.Setenv("KUROBAKO_E2E_PROVIDER_URL", server.URL)
	driver := &e2eLoopbackDriver{}
	connection := generation.Connection{
		BaseURL: "http://127.0.0.1:1",
		Client:  platform.NewLoopbackHTTPClient(5 * time.Second),
	}
	request := generation.ExecutionRequest{
		TaskID: "task-1", ProjectID: "project-1", NodeID: "node-1",
		NodeKind: generation.NodeKindImage, ProviderID: "provider-1",
		ModelID: "image-01", InputMode: "reference", Prompt: "异步提交",
		Params: map[string]string{"aspect_ratio": "16:9"},
		Inputs: []generation.ExecutionInput{
			{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindText, Name: "剧本", Text: "上游正文"},
			{
				SlotIndex: 1, Role: "reference", Kind: generation.NodeKindImage,
				Name: "参考.png", AssetID: "asset-1", BlobID: "blob-1",
				Open: func(context.Context) (io.ReadCloser, error) {
					return io.NopCloser(bytes.NewReader([]byte("abc"))), nil
				},
			},
		},
	}
	result, err := driver.Submit(context.Background(), connection, request)
	if err != nil {
		test.Fatal(err)
	}
	if result.Mode != generation.SubmitModeAsyncMedia || result.RemoteTaskID != "remote-1" {
		test.Fatalf("async submit = %#v", result)
	}
	probe.mu.Lock()
	if len(probe.submits) != 1 {
		probe.mu.Unlock()
		test.Fatalf("submit calls = %d", len(probe.submits))
	}
	submitted := probe.submits[0]
	probe.mu.Unlock()
	if submitted["task_id"] != "task-1" || submitted["project_id"] != "project-1" ||
		submitted["node_id"] != "node-1" || submitted["node_kind"] != "image" ||
		submitted["provider_id"] != "provider-1" || submitted["model_id"] != "image-01" ||
		submitted["input_mode"] != "reference" || submitted["prompt"] != "异步提交" {
		test.Fatalf("submitted request = %#v", submitted)
	}
	inputs, ok := submitted["inputs"].([]any)
	if !ok || len(inputs) != 2 {
		test.Fatalf("submitted inputs = %#v", submitted["inputs"])
	}
	first, _ := inputs[0].(map[string]any)
	second, _ := inputs[1].(map[string]any)
	if first["text"] != "上游正文" || first["slot_index"] != float64(0) {
		test.Fatalf("text input = %#v", first)
	}
	if second["size_bytes"] != float64(3) || second["blob_id"] != "blob-1" ||
		second["asset_id"] != "asset-1" || second["name"] != "参考.png" {
		test.Fatalf("media input = %#v", second)
	}
	params, _ := submitted["params"].(map[string]any)
	if params["aspect_ratio"] != "16:9" {
		test.Fatalf("submitted params = %#v", submitted["params"])
	}

	remote, err := driver.GetTask(context.Background(), connection, "remote-1")
	if err != nil {
		test.Fatal(err)
	}
	if remote.Status != generation.RemoteStatusRunning || remote.Progress != 0.5 ||
		remote.Output == nil || remote.Output.Name != "result.png" {
		test.Fatalf("remote task = %#v", remote)
	}
	missing, err := driver.GetTask(context.Background(), connection, "missing")
	if err != nil {
		test.Fatal(err)
	}
	if missing.Status != generation.RemoteStatusNotFound || missing.Error == nil {
		test.Fatalf("missing remote task = %#v", missing)
	}
	media, err := driver.Download(context.Background(), connection, "remote-1", remote.Output)
	if err != nil {
		test.Fatal(err)
	}
	downloaded, err := io.ReadAll(media.Body)
	media.Body.Close()
	if err != nil || !bytes.Equal(downloaded, png) || media.Name != "downloaded.png" || media.MIMEType != "image/png" {
		test.Fatalf("download = %q %q %q, err = %v", downloaded, media.Name, media.MIMEType, err)
	}
	cancelled, err := driver.Cancel(context.Background(), connection, "remote-1")
	if err != nil {
		test.Fatal(err)
	}
	if !cancelled.Accepted || cancelled.Status != generation.RemoteStatusCancelled {
		test.Fatalf("cancel result = %#v", cancelled)
	}
	var streamed strings.Builder
	if err := driver.StreamText(context.Background(), connection, request, func(delta string) error {
		streamed.WriteString(delta)
		return nil
	}); err != nil {
		test.Fatal(err)
	}
	if streamed.String() != "流式正文" {
		test.Fatalf("streamed text = %q", streamed.String())
	}

	directRequest := request
	directRequest.Prompt = "直接媒体"
	direct, err := driver.Submit(context.Background(), connection, directRequest)
	if err != nil {
		test.Fatal(err)
	}
	if direct.Mode != generation.SubmitModeSyncMedia || direct.Output == nil {
		test.Fatalf("direct media submit = %#v", direct)
	}
	directBody, err := io.ReadAll(direct.Output.Body)
	direct.Output.Body.Close()
	if err != nil || !bytes.Equal(directBody, png) || direct.Output.Name != "direct.png" {
		test.Fatalf("direct media = %q %q, err = %v", directBody, direct.Output.Name, err)
	}
	encodedRequest := request
	encodedRequest.Prompt = "编码媒体"
	encoded, err := driver.Submit(context.Background(), connection, encodedRequest)
	if err != nil {
		test.Fatal(err)
	}
	if encoded.Output == nil || encoded.Output.Name != "encoded.png" || encoded.Output.MIMEType != "image/png" {
		test.Fatalf("encoded media submit = %#v", encoded)
	}
	encodedBody, err := io.ReadAll(encoded.Output.Body)
	encoded.Output.Body.Close()
	if err != nil || !bytes.Equal(encodedBody, png) {
		test.Fatalf("encoded media = %q, err = %v", encodedBody, err)
	}
}

func TestE2ELoopbackDriverRejectsNonLoopbackTargets(test *testing.T) {
	test.Setenv("KUROBAKO_E2E_PROVIDER_URL", "")
	driver := &e2eLoopbackDriver{}
	_, err := driver.Submit(context.Background(), generation.Connection{BaseURL: "http://192.0.2.1"}, generation.ExecutionRequest{
		TaskID: "task-guard", NodeKind: generation.NodeKindImage, ModelID: "image-01",
	})
	if !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("non-loopback submit = %v, want ErrLoopbackOnly", err)
	}
}

func decodeLoopbackJSON(test *testing.T, request *http.Request, target any) {
	test.Helper()
	if err := json.NewDecoder(request.Body).Decode(target); err != nil {
		test.Errorf("decode request: %v", err)
	}
}

type e2eServiceServerState struct {
	mu               sync.Mutex
	prompts          map[string]string
	cancelled        map[string]bool
	cancelHits       int
	downloads        int
	recoverCompleted bool
}

func TestE2ELoopbackDriversSubmitPollCancelAndRestartRecovery(test *testing.T) {
	if runAssemblyChild(test, "TestE2ELoopbackDriversSubmitPollCancelAndRestartRecovery") {
		return
	}
	state := &e2eServiceServerState{prompts: map[string]string{}, cancelled: map[string]bool{}}
	png := assemblyPNG(test)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/e2e/submit":
			var payload struct {
				TaskID  string `json:"task_id"`
				ModelID string `json:"model_id"`
				Prompt  string `json:"prompt"`
			}
			decodeLoopbackJSON(test, request, &payload)
			remoteID := "remote-" + payload.TaskID
			state.mu.Lock()
			state.prompts[remoteID] = payload.Prompt
			state.mu.Unlock()
			response.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(response).Encode(map[string]any{
				"mode":           generation.SubmitModeAsyncMedia,
				"remote_task_id": remoteID,
				"status":         generation.RemoteStatusQueued,
			})
		case "/e2e/status":
			remoteID := request.URL.Query().Get("id")
			state.mu.Lock()
			prompt := state.prompts[remoteID]
			cancelled := state.cancelled[remoteID]
			completed := state.recoverCompleted && prompt == "重启任务"
			state.mu.Unlock()
			response.Header().Set("Content-Type", "application/json")
			switch {
			case cancelled:
				_ = json.NewEncoder(response).Encode(map[string]any{
					"remote_task_id": remoteID, "status": generation.RemoteStatusCancelled,
				})
			case completed:
				_ = json.NewEncoder(response).Encode(map[string]any{
					"remote_task_id": remoteID,
					"status":         generation.RemoteStatusCompleted,
					"output": map[string]any{
						"id": "output-" + remoteID, "name": "recovered.png", "mime_type": "image/png",
					},
				})
			default:
				_ = json.NewEncoder(response).Encode(map[string]any{
					"remote_task_id": remoteID, "status": generation.RemoteStatusQueued,
				})
			}
		case "/e2e/cancel":
			remoteID := request.URL.Query().Get("id")
			state.mu.Lock()
			state.cancelHits++
			state.cancelled[remoteID] = true
			state.mu.Unlock()
			response.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(response).Encode(map[string]any{
				"accepted": true, "status": generation.RemoteStatusCancelled,
			})
		case "/e2e/download":
			state.mu.Lock()
			state.downloads++
			state.mu.Unlock()
			response.Header().Set("Content-Type", "image/png")
			response.Header().Set("X-Media-Name", "recovered.png")
			_, _ = response.Write(png)
		default:
			http.NotFound(response, request)
		}
	}))
	defer server.Close()
	test.Setenv("KUROBAKO_E2E_PROVIDER_URL", server.URL)

	dataDir := test.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	options := appServiceOptions{
		DataDir: dataDir, DBPath: dbPath,
		Engine: generation.TaskEngineOptions{
			MaxProviderTasks: 4, MaxGlobalTasks: 4, PollInterval: 20 * time.Millisecond,
			CancelTimeout: 2 * time.Second,
		},
		RegisterDrivers: registerE2ELoopbackDrivers,
	}
	services, err := assembleAppServices(context.Background(), options)
	if err != nil {
		test.Fatal(err)
	}
	closed := false
	test.Cleanup(func() {
		if !closed {
			_ = services.catalog.Close()
			_ = services.media.Close()
			_ = services.store.Close()
		}
	})
	projectRecord, err := services.projects.CreateProject(context.Background(), "回环驱动")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "回环账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: "http://127.0.0.1:1",
	})
	if err != nil {
		test.Fatal(err)
	}
	videoNode, err := services.projects.CreateCanvasNode(context.Background(), projectRecord.ID, "video", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	videoModel, err := services.catalog.ResolveProviderModel(context.Background(), provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(context.Background(), videoNode.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: "取消任务", Params: generation.DefaultParams(videoModel, "text-to-video"),
	}); err != nil {
		test.Fatal(err)
	}
	videoTask, err := services.nodes.SubmitNodeTask(context.Background(), videoNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	api := generationAPI{service: services.catalog}
	waitAssemblyTask(test, api, videoTask.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued && current.RemoteTaskID != ""
	})
	cancelled, err := services.catalog.CancelTask(context.Background(), videoTask.ID)
	if err != nil {
		test.Fatal(err)
	}
	if cancelled.Status != generation.TaskStatusCancelled {
		test.Fatalf("cancelled task = %#v", cancelled)
	}
	state.mu.Lock()
	cancelHits := state.cancelHits
	state.mu.Unlock()
	if cancelHits != 1 {
		test.Fatalf("cancel requests = %d, want 1", cancelHits)
	}

	imageNode, err := services.projects.CreateCanvasNode(context.Background(), projectRecord.ID, "image", 240, 0)
	if err != nil {
		test.Fatal(err)
	}
	imageTask := submitAssemblyImageTask(test, services, imageNode.Node.ID, provider.ID, "重启任务")
	runningTask := waitAssemblyTask(test, api, imageTask.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued && current.RemoteTaskID != ""
	})
	_ = services.catalog.Close()
	_ = services.media.Close()
	_ = services.store.Close()
	closed = true

	state.mu.Lock()
	state.recoverCompleted = true
	state.mu.Unlock()
	restarted, err := assembleAppServices(context.Background(), options)
	if err != nil {
		test.Fatal(err)
	}
	defer func() {
		_ = restarted.catalog.Close()
		_ = restarted.media.Close()
		_ = restarted.store.Close()
	}()
	restartedAPI := generationAPI{service: restarted.catalog}
	recovered := waitAssemblyTask(test, restartedAPI, imageTask.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if recovered.RemoteTaskID != runningTask.RemoteTaskID || recovered.OutputAssetID == "" {
		test.Fatalf("restart recovery = %#v, original remote %q", recovered, runningTask.RemoteTaskID)
	}
	state.mu.Lock()
	downloads := state.downloads
	state.mu.Unlock()
	if downloads == 0 {
		test.Fatal("restart recovery did not download the remote output")
	}
	nodeRecord, err := restarted.nodes.GetNode(context.Background(), imageNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if nodeRecord.CurrentAssetID != recovered.OutputAssetID {
		test.Fatalf("recovered node content = %q, want %q", nodeRecord.CurrentAssetID, recovered.OutputAssetID)
	}
}
