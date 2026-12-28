package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func must[T any](v T, err error) func(*testing.T) T {
	return func(t *testing.T) T {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
}

func mustOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func openAppServices(t *testing.T, opts ...func(*Options)) *Services {
	t.Helper()
	dataDir := t.TempDir()
	return openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), opts...)
}

func openAppServicesAt(t *testing.T, dataDir, dbPath string, opts ...func(*Options)) *Services {
	t.Helper()
	cfg := Options{DataDir: dataDir, DBPath: dbPath}
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}
	if cfg.RegisterRegistry == nil {
		cfg.RegisterRegistry = func(reg *generation.Registry) error {
			if _, err := llm.Register(reg, llm.Options{DataDir: cfg.DataDir}); err != nil {
				return err
			}
			return minimax.Register(reg, minimax.Options{DataDir: cfg.DataDir})
		}
	}
	services := must(Assemble(context.Background(), cfg))(t)
	t.Cleanup(func() { _ = services.Close() })
	return services
}

var assemblyEngineClockOrigin = time.Now()

func withFastEngine(opts *Options) {
	opts.Engine.GlobalSlotLimit, opts.Engine.PerProviderSlotLimit = 4, 4
	opts.Engine.Now = func() time.Time {
		return assemblyEngineClockOrigin.Add(time.Since(assemblyEngineClockOrigin) * 20)
	}
	opts.Engine.After = func(duration time.Duration) <-chan time.Time {
		if duration > 0 {
			duration /= 20
		}
		if duration < time.Millisecond {
			duration = time.Millisecond
		}
		return time.After(duration)
	}
}

func allMiniMaxAssemblyModels() []generation.ProviderModelInput {
	entries := []struct{ id, kind string }{
		{"MiniMax-H3", generation.NodeKindVideo}, {"MiniMax-H3-Max", generation.NodeKindVideo},
		{"MiniMax-H3-Lite", generation.NodeKindVideo}, {"MiniMax-H3-Highspeed", generation.NodeKindVideo},
		{"MiniMax-Hailuo-02", generation.NodeKindVideo}, {"MiniMax-Hailuo-2.3", generation.NodeKindVideo},
		{"MiniMax-Hailuo-2.3-Fast", generation.NodeKindVideo},
		{"MiniMax-H3-Image", generation.NodeKindImage}, {"image-01", generation.NodeKindImage},
		{"image-01-live", generation.NodeKindImage},
		{"speech-2.8-turbo", generation.NodeKindAudio}, {"speech-2.8-hd", generation.NodeKindAudio},
		{"speech-2.6-turbo", generation.NodeKindAudio}, {"speech-2.6-hd", generation.NodeKindAudio},
		{"speech-02-turbo", generation.NodeKindAudio}, {"speech-02-hd", generation.NodeKindAudio},
		{"music-3.0", generation.NodeKindAudio}, {"music-2.6", generation.NodeKindAudio},
		{"music-2.5", generation.NodeKindAudio}, {"music-2.0", generation.NodeKindAudio},
		{"MiniMax-M3.1-Flash", generation.NodeKindText}, {"MiniMax-M3", generation.NodeKindText},
	}
	models := make([]generation.ProviderModelInput, 0, len(entries))
	for _, entry := range entries {
		models = append(models, generation.ProviderModelInput{
			ModelID: entry.id, NodeKind: entry.kind, Source: generation.ModelSourceBuiltin, Enabled: true,
		})
	}
	return models
}

func setLoopbackGuard(t *testing.T, enabled bool) {
	t.Helper()
	previous := platform.LoopbackGuardEnabled()
	platform.SetLoopbackGuard(enabled)
	t.Cleanup(func() { platform.SetLoopbackGuard(previous) })
}

func mustExec(t *testing.T, store *platform.Store, stmts ...sqlite.Statement) {
	t.Helper()
	if _, err := store.Transaction(context.Background(), stmts); err != nil {
		t.Fatal(err)
	}
}

func mustImportPNG(t *testing.T, services *Services, projectID, name string, w, h int, shade uint8) asset.Asset {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	mustOK(t, os.WriteFile(path, testkit.PNGShade(w, h, shade), 0o600))
	return must(services.Assets.ImportImageFile(context.Background(), projectID, path))(t)
}

func createMediaProvider(t *testing.T, services *Services, name string) generation.ProviderSummary {
	t.Helper()
	fake := testkit.NewMiniMaxFakeServer(t)
	return createMediaProviderAtURL(t, services, name, fake.URL())
}

func createMediaProviderAtURL(t *testing.T, services *Services, name, baseURL string) generation.ProviderSummary {
	t.Helper()
	return must(services.Catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: name, PresetID: "minimax", BaseURL: baseURL, APIKey: "assembly-media-key",
		Models: allMiniMaxAssemblyModels(),
	}))(t)
}

func createTextProvider(t *testing.T, services *Services, name, baseURL string) (generation.ProviderSummary, string) {
	t.Helper()
	const modelID = "assembly-text"
	p := must(services.Catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: name, BaseURL: baseURL, APIKey: "assembly-text-key",
		Models: []generation.ProviderModelInput{{
			ModelID: modelID, NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceManual, Enabled: true, Binding: generation.BindingLLMOpenAIChat,
		}},
	}))(t)
	return p, modelID
}

func saveConfig(
	t *testing.T,
	services *Services,
	nodeID, providerID, modelID, kind, mode, prompt string,
	refs []node.ReferenceSlot,
	paramOverrides ...map[string]string,
) node.NodeConfig {
	t.Helper()
	ctx := context.Background()
	model := services.Catalog.ResolveModelForNode(ctx, providerID, modelID, kind)
	current := must(services.Nodes.GetNodeConfig(ctx, nodeID))(t)
	current.ProviderID = providerID
	current.ModelID = modelID
	current.InputMode = mode
	current.Prompt = generation.PromptTokensFromText(prompt)
	current.Params = generation.DefaultParamValues(model.Capabilities, mode)
	for _, ov := range paramOverrides {
		maps.Copy(current.Params, ov)
	}
	if refs != nil {
		current.References = refs
	}
	return must(services.Nodes.SaveNodeConfig(ctx, nodeID, current))(t)
}

const localMediaTaskTimeout = 15 * time.Second

func waitTaskWithTimeout(t *testing.T, catalog *generation.Service, taskID string, timeout time.Duration, pred func(generation.TaskSummary) bool) generation.TaskSummary {
	t.Helper()
	var last generation.TaskSummary
	testkit.Eventually(t, timeout, fmt.Sprintf("task %s", taskID), func() bool {
		last = must(catalog.GetTask(context.Background(), taskID))(t)
		return pred(last)
	})
	return last
}

func waitTask(t *testing.T, catalog *generation.Service, taskID string, pred func(generation.TaskSummary) bool) generation.TaskSummary {
	t.Helper()
	return waitTaskWithTimeout(t, catalog, taskID, 5*time.Second, pred)
}

func waitTempRootEmpty(t *testing.T, tempRoot string, msg string) {
	t.Helper()
	// Worker defer removes workDir strictly after SQLite terminal status is committed.
	var last []os.DirEntry
	var lastErr error
	testkit.Eventually(t, 5*time.Second, msg, func() bool {
		last, lastErr = os.ReadDir(tempRoot)
		return lastErr == nil && len(last) == 0
	})
}

func waitStoredTaskStatus(t *testing.T, store *platform.Store, taskID string, want generation.TaskStatus) {
	t.Helper()
	testkit.Eventually(t, 5*time.Second, fmt.Sprintf("stored status %s for %s", want, taskID), func() bool {
		rows := must(store.Query(context.Background(), "SELECT status FROM generation_tasks WHERE id=?", taskID))(t)
		return len(rows.Values) == 1 && rows.Values[0][0] == string(want)
	})
}

func writeSSEChatStream(w http.ResponseWriter, body string) {
	w.Header().Set("Content-Type", "text/event-stream")
	flusher, _ := w.(http.Flusher)
	delta, _ := json.Marshal(map[string]any{
		"choices": []any{map[string]any{"delta": map[string]string{"content": body}}},
	})
	_, _ = fmt.Fprintf(w, "data: %s\n\n", delta)
	if flusher != nil {
		flusher.Flush()
	}
	_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
	_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	if flusher != nil {
		flusher.Flush()
	}
}

func managedFiles(t *testing.T, root string) []string {
	t.Helper()
	if _, err := os.Stat(root); errors.Is(err, os.ErrNotExist) {
		return []string{}
	} else if err != nil {
		t.Fatal(err)
	}
	files := []string{}
	mustOK(t, filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil || entry.IsDir() {
			return walkErr
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		slash := filepath.ToSlash(rel)
		if strings.HasSuffix(slash, ".tmp") {
			t.Fatalf("managed media left temporary file: %s", slash)
		}
		files = append(files, slash)
		return nil
	}))
	sort.Strings(files)
	return files
}

var (
	assemblyMP4Once sync.Once
	assemblyMP4Data []byte
	assemblyMP4Err  error
)

func cachedAssemblyMP4(t *testing.T) []byte {
	t.Helper()
	assemblyMP4Once.Do(func() {
		dir, err := os.MkdirTemp("", "kurobako-assembly-mp4-*")
		if err != nil {
			assemblyMP4Err = err
			return
		}
		defer os.RemoveAll(dir)
		path := filepath.Join(dir, "sample.mp4")
		if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=16x16:rate=10", "-t", "0.2", "-c:v", "mpeg4", path).CombinedOutput(); err != nil {
			assemblyMP4Err = fmt.Errorf("ffmpeg: %v %s", err, out)
			return
		}
		assemblyMP4Data, assemblyMP4Err = os.ReadFile(path)
	})
	if assemblyMP4Err != nil {
		t.Fatalf("cached assembly mp4: %v", assemblyMP4Err)
	}
	return assemblyMP4Data
}

func startBlockingTextStream(t *testing.T, chunk string, finishOnRelease bool) (*httptest.Server, <-chan struct{}, func()) {
	t.Helper()
	started := make(chan struct{})
	release := make(chan struct{})
	var startOnce, releaseOnce sync.Once
	releaseFn := func() { releaseOnce.Do(func() { close(release) }) }
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		delta, _ := json.Marshal(map[string]any{
			"choices": []any{map[string]any{"delta": map[string]string{"content": chunk}}},
		})
		_, _ = fmt.Fprintf(w, "data: %s\n\n", delta)
		if flusher != nil {
			flusher.Flush()
		}
		startOnce.Do(func() { close(started) })
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		if finishOnRelease {
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	t.Cleanup(func() {
		releaseFn()
		srv.Close()
	})
	return srv, started, releaseFn
}

var assemblySnapshotTables = []string{
	"asset_derivation_inputs", "asset_derivations",
	"asset_metadata", "asset_metadata_inputs", "blobs", "canvas_nodes", "generation_tasks",
	"generation_task_inputs", "generation_versions", "library_asset_items", "library_folders",
	"node_config", "node_config_assets", "node_references", "nodes", "project_assets", "projects",
	"saved_prompt_attachments", "saved_prompts",
}

func snapshotDB(t *testing.T, store *platform.Store) map[string]string {
	t.Helper()
	out := make(map[string]string, len(assemblySnapshotTables))
	for _, table := range assemblySnapshotTables {
		out[table] = fmt.Sprintf("%#v", must(store.Query(context.Background(), "SELECT * FROM "+table+" ORDER BY rowid"))(t).Values)
	}
	return out
}

func assertManagedFile(t *testing.T, s *Services, relPath string, want bool) {
	t.Helper()
	_, err := os.Stat(filepath.Join(s.Media.Root(), filepath.FromSlash(relPath)))
	if (err == nil) != want {
		t.Fatalf("file %s exists=%v (err=%v), want %v", relPath, err == nil, err, want)
	}
}

func assertChanges(t *testing.T, got, want []platform.Change) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("changes = %#v, want %#v", got, want)
	}
	var prevRev uint64
	for i := range want {
		if got[i].Resource != want[i].Resource || got[i].ID != want[i].ID || got[i].Kind != want[i].Kind || got[i].Revision <= prevRev {
			t.Fatalf("changes = %#v, want %#v (monotonic revision)", got, want)
		}
		prevRev = got[i].Revision
	}
}
