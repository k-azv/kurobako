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
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func writeLoopbackJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func TestRegisterE2ELoopbackDriversCoversMiniMaxMediaModelsAndTextProtocols(t *testing.T) {
	t.Parallel()
	catalog := generation.New(nil, nil, "")
	mustOK(t, registerE2ELoopbackDrivers(catalog))
	wantMedia := []string{
		"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed",
		"MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast",
		"image-01", "image-01-live", "MiniMax-H3-Image",
		"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd",
		"speech-02-turbo", "speech-02-hd", "music-2.0", "music-2.5", "music-2.6", "music-3.0",
	}
	for _, m := range wantMedia {
		if err := catalog.RegisterMediaDriver("minimax", m, &e2eLoopbackDriver{}); !errors.Is(err, generation.ErrDriverConflict) {
			t.Errorf("media driver %s = %v, want ErrDriverConflict", m, err)
		}
	}
	gotMedia, sortedWant := generation.MiniMaxMediaModelIDs(), slices.Clone(wantMedia)
	slices.Sort(gotMedia)
	slices.Sort(sortedWant)
	if !slices.Equal(gotMedia, sortedWant) {
		t.Fatalf("MiniMaxMediaModelIDs() = %v, want %v", gotMedia, sortedWant)
	}
	wantProto := []string{"openai_chat", "openai_responses", "anthropic_messages", "google_gemini"}
	if got := generation.TextProtocols(); !slices.Equal(got, wantProto) {
		t.Fatalf("TextProtocols() = %v, want %v", got, wantProto)
	}
	for _, p := range wantProto {
		if err := catalog.RegisterTextDriver(p, &e2eLoopbackDriver{}); !errors.Is(err, generation.ErrDriverConflict) {
			t.Errorf("text driver %s = %v, want ErrDriverConflict", p, err)
		}
	}

	svc := generation.New(nil, nil, "")
	must(svc.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "MiniMax 回环目录", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "e2e-catalog-key",
	}))(t)
	var textIDs []string
	for _, m := range must(svc.ListModels(context.Background(), generation.NodeKindText))(t) {
		textIDs = append(textIDs, m.ID)
	}
	if !slices.Equal(textIDs, []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}) {
		t.Fatalf("text models = %v", textIDs)
	}
}

func TestRegisterE2ELoopbackDriversStopsAtFirstConflictAndKeepsPrefix(t *testing.T) {
	t.Parallel()
	t.Run("media", func(t *testing.T) {
		t.Parallel()
		c := generation.New(nil, nil, "")
		for _, m := range []string{"speech-2.8-turbo", "music-3.0"} {
			_ = c.RegisterMediaDriver("minimax", m, &e2eLoopbackDriver{})
		}
		if err := registerE2ELoopbackDrivers(c); !errors.Is(err, generation.ErrDriverConflict) || !strings.Contains(err.Error(), "speech-2.8-turbo") || strings.Contains(err.Error(), "music-3.0") {
			t.Fatalf("media conflict err = %v", err)
		}
		for _, m := range []string{"MiniMax-H3", "MiniMax-Hailuo-02", "image-01", "image-01-live"} {
			if err := c.RegisterMediaDriver("minimax", m, &e2eLoopbackDriver{}); !errors.Is(err, generation.ErrDriverConflict) {
				t.Fatalf("prefix %q = %v", m, err)
			}
		}
		mustOK(t, c.RegisterMediaDriver("minimax", "speech-2.8-hd", &e2eLoopbackDriver{}))
	})
	t.Run("text", func(t *testing.T) {
		t.Parallel()
		c := generation.New(nil, nil, "")
		for _, p := range []string{generation.ProtocolAnthropicMessages, generation.ProtocolGoogleGemini} {
			_ = c.RegisterTextDriver(p, &e2eLoopbackDriver{})
		}
		if err := registerE2ELoopbackDrivers(c); !errors.Is(err, generation.ErrDriverConflict) || !strings.Contains(err.Error(), generation.ProtocolAnthropicMessages) || strings.Contains(err.Error(), generation.ProtocolGoogleGemini) {
			t.Fatalf("text conflict err = %v", err)
		}
		for _, p := range []string{generation.ProtocolOpenAIChat, generation.ProtocolOpenAIResponses} {
			if err := c.RegisterTextDriver(p, &e2eLoopbackDriver{}); !errors.Is(err, generation.ErrDriverConflict) {
				t.Fatalf("prefix %q = %v", p, err)
			}
		}
	})
}

// serial: 修改环境变量 KUROBAKO_E2E_PROVIDER_URL，不启用 t.Parallel()
func TestE2ELoopbackDriverCarriesFrozenInputsAndProtocolResults(t *testing.T) {
	png := testkit.PNG(6, 4)
	var mu sync.Mutex
	var submits []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/e2e/submit":
			var p map[string]any
			_ = json.NewDecoder(r.Body).Decode(&p)
			mu.Lock()
			submits = append(submits, p)
			mu.Unlock()
			switch p["prompt"] {
			case "直接媒体":
				w.Header().Set("Content-Type", "image/png")
				w.Header().Set("X-Media-Name", "direct.png")
				_, _ = w.Write(png)
			case "编码媒体":
				writeLoopbackJSON(w, 200, map[string]any{"mode": generation.SubmitModeSyncMedia, "media_base64": base64.StdEncoding.EncodeToString(png), "media_name": "encoded.png", "media_mime": "image/png"})
			default:
				writeLoopbackJSON(w, 200, map[string]any{"mode": generation.SubmitModeAsyncMedia, "remote_task_id": "remote-1", "status": generation.RemoteStatusQueued})
			}
		case "/e2e/status":
			id := r.URL.Query().Get("id")
			if id == "missing" {
				writeLoopbackJSON(w, 404, map[string]any{"error": map[string]any{"code": "not_found", "message": "过期"}})
				return
			}
			writeLoopbackJSON(w, 200, map[string]any{"remote_task_id": id, "status": generation.RemoteStatusRunning, "progress": 0.5, "output": map[string]any{"id": "output-1", "name": "result.png", "mime_type": "image/png"}})
		case "/e2e/download":
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("X-Media-Name", "downloaded.png")
			_, _ = w.Write(png)
		case "/e2e/cancel":
			writeLoopbackJSON(w, 200, map[string]any{"accepted": true, "status": generation.RemoteStatusCancelled})
		case "/e2e/stream_text":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = io.WriteString(w, "流式")
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			_, _ = io.WriteString(w, "正文")
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	t.Setenv("KUROBAKO_E2E_PROVIDER_URL", server.URL)

	driver := &e2eLoopbackDriver{}
	conn := generation.Connection{BaseURL: "http://127.0.0.1:1", Client: platform.NewLoopbackHTTPClient(5 * time.Second)}
	req := generation.ExecutionRequest{
		TaskID: "task-1", ProjectID: "project-1", NodeID: "node-1", NodeKind: generation.NodeKindImage,
		ProviderID: "provider-1", ModelID: "image-01", InputMode: "reference", Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("异步提交")}, Params: map[string]string{"aspect_ratio": "16:9"},
		Inputs: []generation.ExecutionInput{
			{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindText, Name: "剧本", Text: "上游正文"},
			{SlotIndex: 1, Role: "reference", Kind: generation.NodeKindImage, Name: "参考.png", AssetID: "asset-1", BlobID: "blob-1", Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader([]byte("abc"))), nil }},
		},
	}
	res := must(driver.Submit(context.Background(), conn, req))(t)
	mu.Lock()
	submitted := submits[0]
	mu.Unlock()
	inputs := submitted["inputs"].([]any)
	if res.Mode != generation.SubmitModeAsyncMedia || res.RemoteTaskID != "remote-1" || submitted["prompt"] != "异步提交" ||
		inputs[0].(map[string]any)["text"] != "上游正文" || inputs[1].(map[string]any)["size_bytes"] != float64(3) || inputs[1].(map[string]any)["blob_id"] != "blob-1" {
		t.Fatalf("submit = %#v payload = %#v", res, submitted)
	}
	remote := must(driver.GetTask(context.Background(), conn, "remote-1"))(t)
	if remote.Status != generation.RemoteStatusRunning || remote.Output.Name != "result.png" ||
		must(driver.GetTask(context.Background(), conn, "missing"))(t).Status != generation.RemoteStatusNotFound {
		t.Fatalf("remote task = %#v", remote)
	}
	media := must(driver.Download(context.Background(), conn, "remote-1", remote.Output))(t)
	dl := must(io.ReadAll(media.Body))(t)
	_ = media.Body.Close()
	cancelled := must(driver.Cancel(context.Background(), conn, "remote-1"))(t)
	var streamed strings.Builder
	mustOK(t, driver.StreamText(context.Background(), conn, req, func(delta string) error { streamed.WriteString(delta); return nil }))
	if !bytes.Equal(dl, png) || media.Name != "downloaded.png" || !cancelled.Accepted || cancelled.Status != generation.RemoteStatusCancelled || streamed.String() != "流式正文" {
		t.Fatalf("dl=%d cancel=%#v stream=%q", len(dl), cancelled, streamed.String())
	}
	for _, tc := range []struct{ prompt, name string }{{"直接媒体", "direct.png"}, {"编码媒体", "encoded.png"}} {
		r := req
		r.Prompt = []asset.ArchivedPromptToken{asset.NewArchivedTextToken(tc.prompt)}
		got := must(driver.Submit(context.Background(), conn, r))(t)
		body := must(io.ReadAll(got.Output.Body))(t)
		_ = got.Output.Body.Close()
		if got.Mode != generation.SubmitModeSyncMedia || got.Output.Name != tc.name || !bytes.Equal(body, png) {
			t.Fatalf("%s submit = %#v", tc.prompt, got)
		}
	}
}

// serial: 修改环境变量 KUROBAKO_E2E_PROVIDER_URL，不启用 t.Parallel()
func TestE2ELoopbackDriverRejectsNonLoopbackTargets(t *testing.T) {
	t.Setenv("KUROBAKO_E2E_PROVIDER_URL", "")
	_, err := (&e2eLoopbackDriver{}).Submit(context.Background(), generation.Connection{BaseURL: "http://192.0.2.1"}, generation.ExecutionRequest{
		TaskID: "task-guard", NodeKind: generation.NodeKindImage, ModelID: "image-01",
	})
	if !errors.Is(err, platform.ErrLoopbackOnly) {
		t.Fatalf("non-loopback submit = %v, want ErrLoopbackOnly", err)
	}
}

// serial: 子进程内部修改 KUROBAKO_E2E_PROVIDER_URL，不启用 t.Parallel()
func TestE2ELoopbackDriversSubmitPollCancelAndRestartRecovery(t *testing.T) {
	if runAssemblyChild(t, "TestE2ELoopbackDriversSubmitPollCancelAndRestartRecovery") {
		return
	}
	var (
		mu                    sync.Mutex
		prompts, cancelled    = map[string]string{}, map[string]bool{}
		cancelHits, downloads int
		recoverCompleted      bool
	)
	png := testkit.PNG(6, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/e2e/submit":
			var p struct {
				TaskID string `json:"task_id"`
				Prompt string `json:"prompt"`
			}
			_ = json.NewDecoder(r.Body).Decode(&p)
			rid := "remote-" + p.TaskID
			mu.Lock()
			prompts[rid] = p.Prompt
			mu.Unlock()
			writeLoopbackJSON(w, 200, map[string]any{"mode": generation.SubmitModeAsyncMedia, "remote_task_id": rid, "status": generation.RemoteStatusQueued})
		case "/e2e/status":
			rid := r.URL.Query().Get("id")
			mu.Lock()
			isCancelled, done := cancelled[rid], recoverCompleted && prompts[rid] == "重启任务"
			mu.Unlock()
			switch {
			case isCancelled:
				writeLoopbackJSON(w, 200, map[string]any{"remote_task_id": rid, "status": generation.RemoteStatusCancelled})
			case done:
				writeLoopbackJSON(w, 200, map[string]any{"remote_task_id": rid, "status": generation.RemoteStatusCompleted, "output": map[string]any{"id": "out-" + rid, "name": "recovered.png", "mime_type": "image/png"}})
			default:
				writeLoopbackJSON(w, 200, map[string]any{"remote_task_id": rid, "status": generation.RemoteStatusQueued})
			}
		case "/e2e/cancel":
			mu.Lock()
			cancelHits++
			cancelled[r.URL.Query().Get("id")] = true
			mu.Unlock()
			writeLoopbackJSON(w, 200, map[string]any{"accepted": true, "status": generation.RemoteStatusCancelled})
		case "/e2e/download":
			mu.Lock()
			downloads++
			mu.Unlock()
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("X-Media-Name", "recovered.png")
			_, _ = w.Write(png)
		}
	}))
	t.Cleanup(server.Close)
	t.Setenv("KUROBAKO_E2E_PROVIDER_URL", server.URL)

	dataDir := t.TempDir()
	dbPath := dataDir + "/kurobako.db"
	opts := []func(*appServiceOptions){withFastEngine, func(o *appServiceOptions) { o.RegisterDrivers = registerE2ELoopbackDrivers }}
	s := openAppServicesAt(t, dataDir, dbPath, opts...)
	ctx := context.Background()
	proj := must(s.projects.CreateProject(ctx, "回环驱动"))(t)
	prov := must(s.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "回环账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: "http://127.0.0.1:1",
	}))(t)
	videoNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveConfig(t, s, videoNode.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "取消任务", nil)
	videoTask := must(s.nodes.SubmitNodeTask(ctx, videoNode.Node.ID))(t)
	waitTask(t, s.catalog, videoTask.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
	})
	res := must(s.catalog.CancelTask(ctx, videoTask.ID))(t)
	mu.Lock()
	hits := cancelHits
	mu.Unlock()
	if res.Status != generation.TaskStatusCancelled || hits != 1 {
		t.Fatalf("cancel = %#v hits=%d", res, hits)
	}

	imageNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	saveConfig(t, s, imageNode.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "text-to-image", "重启任务", nil)
	imageTask := must(s.nodes.SubmitNodeTask(ctx, imageNode.Node.ID))(t)
	running := waitTask(t, s.catalog, imageTask.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
	})
	_ = closeAssembledServices(s)

	mu.Lock()
	recoverCompleted = true
	mu.Unlock()
	restarted := openAppServicesAt(t, dataDir, dbPath, opts...)
	recovered := waitTask(t, restarted.catalog, imageTask.ID, func(st generation.TaskSummary) bool { return st.Status == generation.TaskStatusSucceeded })
	mu.Lock()
	dl := downloads
	mu.Unlock()
	if recovered.RemoteTaskID != running.RemoteTaskID || recovered.OutputAssetID == "" || dl == 0 {
		t.Fatalf("restart recovery = %#v downloads=%d", recovered, dl)
	}
	if nodeRec := must(restarted.nodes.GetNode(ctx, imageNode.Node.ID))(t); nodeRec.CurrentAssetID != recovered.OutputAssetID {
		t.Fatalf("recovered node = %#v", nodeRec)
	}
}
