package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"net/http"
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
	"github.com/k-azv/kurobako/internal/generation/minimax"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

const assemblyChildEnv = "KUROBAKO_ASSEMBLY_CHILD"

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

func closeAssembledServices(services *appServices) error {
	if services == nil {
		return nil
	}
	catalogErr := services.catalog.Close()
	services.changes.Close()
	return errors.Join(catalogErr, services.store.Close(), services.media.Close())
}

func openAppServices(t *testing.T, opts ...func(*appServiceOptions)) *appServices {
	t.Helper()
	dataDir := t.TempDir()
	return openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), opts...)
}

func openAppServicesAt(t *testing.T, dataDir, dbPath string, opts ...func(*appServiceOptions)) *appServices {
	t.Helper()
	cfg := appServiceOptions{DataDir: dataDir, DBPath: dbPath}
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
	services := must(assembleAppServices(context.Background(), cfg))(t)
	var closeOnce sync.Once
	t.Cleanup(func() {
		closeOnce.Do(func() { _ = closeAssembledServices(services) })
	})
	return services
}

func withFastEngine(opts *appServiceOptions) {
	opts.Engine = generation.TaskEngineOptions{
		MaxProviderTasks: 4, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: 5 * time.Second, CancelTimeout: 2 * time.Second, DownloadTimeout: 5 * time.Second,
	}
}

func withMediaDriver(modelID string, driver generation.Driver) func(*appServiceOptions) {
	return func(opts *appServiceOptions) {
		prev := opts.ConfigureService
		opts.ConfigureService = func(catalog *generation.Service) error {
			if prev != nil {
				if err := prev(catalog); err != nil {
					return err
				}
			}
			return catalog.RegisterMediaDriver("minimax", modelID, driver)
		}
	}
}

type assemblyTextDriver struct{}

func (assemblyTextDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	return generation.SubmitResult{Mode: generation.SubmitModeText}, nil
}
func (assemblyTextDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, errors.New("unsupported text get task")
}
func (assemblyTextDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, errors.New("unsupported text download")
}
func (assemblyTextDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, errors.New("unsupported text cancel")
}
func (assemblyTextDriver) StreamText(ctx context.Context, conn generation.Connection, _ generation.ExecutionRequest, emit func(string) error) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(conn.BaseURL, "/")+"/chat/completions", strings.NewReader(`{"stream":true}`))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	if conn.APIKey != "" {
		request.Header.Set("Authorization", "Bearer "+conn.APIKey)
	}
	client := conn.Client
	if client == nil {
		client = platform.NewHTTPClient(0)
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("text loopback status %d", response.StatusCode)
	}
	scanner := bufio.NewScanner(response.Body)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data: "))
		if data == "[DONE]" {
			return nil
		}
		var event struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
				FinishReason string `json:"finish_reason"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(data), &event); err != nil {
			return err
		}
		for _, choice := range event.Choices {
			if choice.Delta.Content != "" {
				if err := emit(choice.Delta.Content); err != nil {
					return err
				}
			}
			if choice.FinishReason != "" {
				return nil
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return errors.New("text stream ended without terminator")
}

func withTextDrivers(opts *appServiceOptions) {
	prev := opts.ConfigureService
	opts.ConfigureService = func(catalog *generation.Service) error {
		if prev != nil {
			if err := prev(catalog); err != nil {
				return err
			}
		}
		for _, protocol := range []string{
			generation.ProtocolOpenAIChat, generation.ProtocolOpenAIResponses,
			generation.ProtocolAnthropicMessages, generation.ProtocolGoogleGemini,
		} {
			if err := catalog.RegisterTextDriver(protocol, assemblyTextDriver{}); err != nil {
				return err
			}
		}
		return nil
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

// runAssemblyChild 在独立子进程中隔离会修改 mygo.App 全局钩子的测试
func runAssemblyChild(t *testing.T, name string) bool {
	t.Helper()
	if os.Getenv(assemblyChildEnv) == "1" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, os.Args[0], "-test.run=^"+name+"$")
	command.Env = append(os.Environ(), assemblyChildEnv+"=1")
	output, err := command.CombinedOutput()
	if ctx.Err() != nil {
		t.Fatalf("%s child hung: %v\n%s", name, ctx.Err(), output)
	}
	if err != nil {
		t.Fatalf("%s child: %v\n%s", name, err, output)
	}
	return true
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

func mustImportPNG(t *testing.T, services *appServices, projectID, name string, w, h int, shade uint8) asset.Asset {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	mustOK(t, os.WriteFile(path, testkit.PNGShade(w, h, shade), 0o600))
	return must(services.assets.ImportImageFile(context.Background(), projectID, path))(t)
}

func createMediaProvider(t *testing.T, services *appServices, name string) generation.ProviderSummary {
	t.Helper()
	return must(services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: name, PresetID: "minimax", SiteID: "cn", APIKey: "assembly-media-key",
		Models: allMiniMaxAssemblyModels(),
	}))(t)
}

func createTextProvider(t *testing.T, services *appServices, name, baseURL string) (generation.ProviderSummary, string) {
	t.Helper()
	const modelID = "assembly-text"
	p := must(services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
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
	services *appServices,
	nodeID, providerID, modelID, kind, mode, prompt string,
	refs []node.ReferenceSlot,
	paramOverrides ...map[string]string,
) node.NodeConfig {
	t.Helper()
	ctx := context.Background()
	model := services.catalog.ResolveModelForNode(ctx, providerID, modelID, kind)
	current := must(services.nodes.GetNodeConfig(ctx, nodeID))(t)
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
	return must(services.nodes.SaveNodeConfig(ctx, nodeID, current))(t)
}

func waitTask(t *testing.T, catalog *generation.Service, taskID string, pred func(generation.TaskSummary) bool) generation.TaskSummary {
	t.Helper()
	var last generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, fmt.Sprintf("task %s", taskID), func() bool {
		last = must(catalog.GetTask(context.Background(), taskID))(t)
		return pred(last)
	})
	return last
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
