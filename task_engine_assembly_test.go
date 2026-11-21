package main

import (
	"bytes"
	"context"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type assemblyImageDriver struct {
	output []byte
}

const assemblyChildEnv = "KUROBAKO_ASSEMBLY_CHILD"

func runAssemblyChild(test *testing.T, name string) bool {
	test.Helper()
	if os.Getenv(assemblyChildEnv) == "1" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, os.Args[0], "-test.run=^"+name+"$")
	command.Env = append(os.Environ(), assemblyChildEnv+"=1")
	output, err := command.CombinedOutput()
	if ctx.Err() != nil {
		test.Fatalf("%s child hung: %v\n%s", name, ctx.Err(), output)
	}
	if err != nil {
		test.Fatalf("%s child: %v\n%s", name, err, output)
	}
	return true
}

func (driver *assemblyImageDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	return generation.SubmitResult{
		Mode: generation.SubmitModeSyncMedia,
		Output: &generation.MediaOutput{
			Body:     io.NopCloser(bytes.NewReader(driver.output)),
			Name:     "assembly.png",
			MIMEType: "image/png",
		},
	}, nil
}

func (driver *assemblyImageDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, nil
}

func (driver *assemblyImageDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, nil
}

func (driver *assemblyImageDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *assemblyImageDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func TestAssembledDesktopServicesSubmitAndReadTask(test *testing.T) {
	if runAssemblyChild(test, "TestAssembledDesktopServicesSubmitAndReadTask") {
		return
	}
	dataDir := test.TempDir()
	mediaRoot := filepath.Join(dataDir, "media")
	if err := os.MkdirAll(mediaRoot, 0o700); err != nil {
		test.Fatal(err)
	}
	orphan := filepath.Join(mediaRoot, "orphan.tmp")
	if err := os.WriteFile(orphan, []byte("orphan"), 0o600); err != nil {
		test.Fatal(err)
	}
	dbPath := filepath.Join(dataDir, "kurobako.db")
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir, DBPath: dbPath, MediaRoot: mediaRoot,
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", &assemblyImageDriver{output: assemblyPNG(test)})
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	app := &desktop{}
	app.configure(services)
	test.Cleanup(func() { _ = app.shutdown(context.Background()) })
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		test.Fatalf("startup cleanup left orphan: %v", err)
	}
	events := []platform.Change{}
	var eventsMu sync.Mutex
	unsubscribe := services.changes.Subscribe(func(change platform.Change) {
		eventsMu.Lock()
		events = append(events, change)
		eventsMu.Unlock()
	})
	defer unsubscribe()

	projectRecord, err := services.projects.CreateProject(context.Background(), "装配项目")
	if err != nil {
		test.Fatal(err)
	}
	canvasNode, err := services.projects.CreateCanvasNode(context.Background(), projectRecord.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "装配账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := services.catalog.ResolveProviderModel(context.Background(), provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(context.Background(), canvasNode.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: "装配测试", Params: generation.DefaultParams(model, "text-to-image"),
	}); err != nil {
		test.Fatal(err)
	}
	task, err := services.nodes.SubmitNodeTask(context.Background(), canvasNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	api := generationAPI{service: services.catalog}
	finished := waitAssemblyTask(test, api, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" {
		test.Fatalf("assembled task = %#v", finished)
	}
	output, err := services.assets.GetAsset(context.Background(), finished.OutputAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if output.Kind != "image" || output.BlobID == "" {
		test.Fatalf("assembled output = %#v", output)
	}
	if _, err := os.Stat(filepath.Join(mediaRoot, filepath.FromSlash(output.RelativePath))); err != nil {
		test.Fatalf("assembled output file: %v", err)
	}
	rows, err := services.store.Query(context.Background(), "PRAGMA foreign_key_check")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 0 {
		test.Fatalf("foreign key violations = %#v", rows.Values)
	}
	eventsMu.Lock()
	defer eventsMu.Unlock()
	foundTaskCreated := false
	for _, event := range events {
		if event.Resource == platform.TaskResource && event.ID == task.ID &&
			(event.Kind == "created" || event.Kind == "updated") {
			foundTaskCreated = true
		}
	}
	if !foundTaskCreated {
		test.Fatalf("task resource notifications = %#v", events)
	}
}

func TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState(test *testing.T) {
	if runAssemblyChild(test, "TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState") {
		return
	}
	dataDir := test.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	emergency := make(chan struct{})
	var emergencyOnce sync.Once
	releaseEmergency := func() { emergencyOnce.Do(func() { close(emergency) }) }
	driver := &shutdownBlockedDriver{
		entered: make(chan struct{}, 1), canceled: make(chan struct{}),
	}
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		select {
		case driver.entered <- struct{}{}:
		default:
		}
		select {
		case <-request.Context().Done():
			driver.once.Do(func() { close(driver.canceled) })
		case <-emergency:
			driver.once.Do(func() { close(driver.canceled) })
		}
	}))
	driver.server = server
	driver.client = platform.NewLoopbackHTTPClient(30 * time.Second)
	test.Cleanup(func() {
		releaseEmergency()
		server.Close()
	})
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir, DBPath: dbPath,
		Engine: generation.TaskEngineOptions{RequestTimeout: 30 * time.Second},
		RegisterDrivers: func(catalog *generation.Service) error {
			if err := catalog.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
				return err
			}
			return nil
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	app := &desktop{}
	app.configure(services)
	test.Cleanup(func() { _ = app.shutdown(context.Background()) })
	projectRecord, err := services.projects.CreateProject(context.Background(), "关闭项目")
	if err != nil {
		test.Fatal(err)
	}
	canvasNode, err := services.projects.CreateCanvasNode(context.Background(), projectRecord.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "关闭账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := services.catalog.ResolveProviderModel(context.Background(), provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	inputPath := filepath.Join(dataDir, "shutdown-input.png")
	if err := os.WriteFile(inputPath, assemblyPNG(test), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := services.assets.ImportImageFile(context.Background(), projectRecord.ID, inputPath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(context.Background(), canvasNode.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: "关闭等待", Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
	}); err != nil {
		test.Fatal(err)
	}
	task, err := services.nodes.SubmitNodeTask(context.Background(), canvasNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	select {
	case <-driver.entered:
	case <-time.After(3 * time.Second):
		test.Fatal("timed out waiting for blocked worker")
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := app.shutdown(shutdownCtx); err != nil {
		test.Fatal(err)
	}
	select {
	case <-driver.canceled:
	case <-time.After(time.Second):
		test.Fatal("worker did not observe the shutdown context")
	}
	reopened, err := platform.OpenStore(context.Background(), dbPath)
	if err != nil {
		test.Fatal(err)
	}
	defer reopened.Close()
	rows, err := reopened.Query(context.Background(), "SELECT status,remote_task_id FROM generation_tasks WHERE id=?", task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(string) != "submitting" || rows.Values[0][1].(string) != "" {
		test.Fatalf("persisted intermediate task = %#v", rows.Values)
	}
	rows, err = reopened.Query(context.Background(),
		"SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		test.Fatalf("persisted frozen inputs = %#v", rows.Values)
	}
	rows, err = reopened.Query(context.Background(),
		"SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("shutdown created a version: %#v", rows.Values)
	}
	if _, err := os.Stat(filepath.Join(services.media.Root(), filepath.FromSlash(input.RelativePath))); err != nil {
		test.Fatalf("registered input file is unreadable after shutdown: %v", err)
	}
	rows, err = reopened.Query(context.Background(), "PRAGMA foreign_key_check")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 0 {
		test.Fatalf("foreign key violations = %#v", rows.Values)
	}
}

type shutdownBlockedDriver struct {
	entered  chan struct{}
	canceled chan struct{}
	once     sync.Once
	submits  atomic.Int64
	server   *httptest.Server
	client   *http.Client
}

func (driver *shutdownBlockedDriver) Submit(ctx context.Context, _ generation.Connection, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.submits.Add(1)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, driver.server.URL+"/submit", nil)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	response, err := driver.client.Do(request)
	if err != nil {
		return generation.SubmitResult{}, err
	}
	defer response.Body.Close()
	return generation.SubmitResult{}, nil
}

func (driver *shutdownBlockedDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, nil
}

func (driver *shutdownBlockedDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, nil
}

func (driver *shutdownBlockedDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *shutdownBlockedDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func waitAssemblyTask(test *testing.T, api generationAPI, taskID string, predicate func(generation.TaskSummary) bool) generation.TaskSummary {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		task, err := api.GetTask(context.Background(), taskID)
		if err != nil {
			test.Fatal(err)
		}
		if predicate(task) {
			return task
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for assembled task: %#v", task)
		}
		<-ticker.C
	}
}

func assemblyPNG(test *testing.T) []byte {
	test.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, 6, 4))); err != nil {
		test.Fatal(err)
	}
	return buffer.Bytes()
}
