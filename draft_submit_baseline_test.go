package main

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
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
)

type draftBaselineBlockingDriver struct {
	started  chan string
	release  <-chan struct{}
	mu       sync.Mutex
	requests []generation.ExecutionRequest
}

func (driver *draftBaselineBlockingDriver) Submit(
	ctx context.Context,
	_ generation.Connection,
	request generation.ExecutionRequest,
) (generation.SubmitResult, error) {
	driver.mu.Lock()
	driver.requests = append(driver.requests, request)
	driver.mu.Unlock()
	select {
	case driver.started <- request.TaskID:
	default:
	}
	select {
	case <-driver.release:
		return generation.SubmitResult{
			Mode:         generation.SubmitModeAsyncMedia,
			RemoteTaskID: "remote-" + request.TaskID,
			Status:       generation.RemoteStatusFailed,
			Error: &generation.TaskError{
				Code: "baseline_complete", Message: "基线阻塞驱动结束",
			},
		}, nil
	case <-ctx.Done():
		return generation.SubmitResult{}, ctx.Err()
	}
}

func (driver *draftBaselineBlockingDriver) GetTask(
	context.Context,
	generation.Connection,
	string,
) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, errors.New("unexpected status query")
}

func (driver *draftBaselineBlockingDriver) Download(
	context.Context,
	generation.Connection,
	string,
	*generation.RemoteOutput,
) (*generation.MediaOutput, error) {
	return nil, errors.New("unexpected download")
}

func (driver *draftBaselineBlockingDriver) Cancel(
	context.Context,
	generation.Connection,
	string,
) (generation.CancelResult, error) {
	return generation.CancelResult{}, errors.New("unexpected cancel")
}

func (driver *draftBaselineBlockingDriver) StreamText(
	context.Context,
	generation.Connection,
	generation.ExecutionRequest,
	func(string) error,
) error {
	return errors.New("unexpected text stream")
}

func TestAssemblyTwoStageDraftSubmitBaseline(test *testing.T) {
	test.Run("blank text reference differs between validation and submission", func(test *testing.T) {
		services := newDraftBaselineServices(test, nil)
		ctx := context.Background()
		created, err := services.projects.CreateProject(ctx, "空白文本两阶段")
		if err != nil {
			test.Fatal(err)
		}
		provider := createDraftBaselineProvider(test, services, "空白文本账号")
		source := createDraftBaselineNode(test, services, created.ID, "text")
		target := createDraftBaselineNode(test, services, created.ID, "video")
		configureDraftBaselineVideoTarget(test, services, target.ID, provider.ID, "text-to-video", "")
		if err := services.nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
			test.Fatal(err)
		}
		if _, err := services.nodes.UpdateTextNodeBody(ctx, source.ID, " \t\n "); err != nil {
			test.Fatal(err)
		}
		nodeRecord, err := services.nodes.GetNode(ctx, source.ID)
		if err != nil {
			test.Fatal(err)
		}
		if nodeRecord.CurrentAssetID == "" {
			test.Fatal("blank text body did not materialize an asset")
		}

		models, err := services.catalog.ListModels(ctx, generation.NodeKindVideo)
		if err != nil {
			test.Fatal(err)
		}
		model := draftBaselineModel(test, models, provider.ID, "MiniMax-H3")
		validated, err := (generationAPI{service: services.catalog}).ValidateDraft(ctx, generation.ValidationRequest{
			ProviderID: provider.ID,
			ModelID:    "MiniMax-H3",
			NodeKind:   generation.NodeKindVideo,
			InputMode:  "text-to-video",
			Prompt:     "",
			Params:     generation.DefaultParams(model, "text-to-video"),
			Inputs: []generation.Input{{
				Kind: generation.NodeKindText, Role: "reference", Empty: false,
			}},
			ForSubmit: true,
		})
		if err != nil {
			test.Fatal(err)
		}
		if !validated.Valid || len(validated.Errors) != 0 {
			test.Fatalf("two-stage preflight validation = %#v", validated)
		}

		_, err = services.nodes.SubmitNodeTask(ctx, target.ID)
		if err == nil ||
			!strings.Contains(err.Error(), "尚未包含可用内容") ||
			!strings.Contains(err.Error(), "提交前需要填写提示词或提供文本参考") {
			test.Fatalf("submission error = %v", err)
		}
		assertDraftBaselineNoProjectTasks(test, services, created.ID)
		assertDraftBaselineTaskTablesEmpty(test, services)
	})

	test.Run("stale text reference updates are rejected without task or notification", func(test *testing.T) {
		services := newDraftBaselineServices(test, nil)
		ctx := context.Background()
		created, err := services.projects.CreateProject(ctx, "文本上游变更")
		if err != nil {
			test.Fatal(err)
		}
		provider := createDraftBaselineProvider(test, services, "文本上游账号")
		source := createDraftBaselineNode(test, services, created.ID, "text")
		target := createDraftBaselineNode(test, services, created.ID, "video")
		configureDraftBaselineVideoTarget(test, services, target.ID, provider.ID, "text-to-video", "")
		if _, err := services.nodes.UpdateTextNodeBody(ctx, source.ID, "有效台词"); err != nil {
			test.Fatal(err)
		}
		if err := services.nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
			test.Fatal(err)
		}

		models, err := services.catalog.ListModels(ctx, generation.NodeKindVideo)
		if err != nil {
			test.Fatal(err)
		}
		model := draftBaselineModel(test, models, provider.ID, "MiniMax-H3")
		validated, err := (generationAPI{service: services.catalog}).ValidateDraft(ctx, generation.ValidationRequest{
			ProviderID: provider.ID,
			ModelID:    "MiniMax-H3",
			NodeKind:   generation.NodeKindVideo,
			InputMode:  "text-to-video",
			Prompt:     "",
			Params:     generation.DefaultParams(model, "text-to-video"),
			Inputs: []generation.Input{{
				Kind: generation.NodeKindText, Role: "reference", Empty: false,
			}},
			ForSubmit: true,
		})
		if err != nil {
			test.Fatal(err)
		}
		if !validated.Valid {
			test.Fatalf("non-empty text preflight validation = %#v", validated)
		}

		var taskCreated atomic.Int32
		unsubscribe := services.changes.Subscribe(func(change platform.Change) {
			if change.Resource == platform.TaskResource && change.Kind == "created" {
				taskCreated.Add(1)
			}
		})
		defer unsubscribe()
		if _, err := services.nodes.UpdateTextNodeBody(ctx, source.ID, "   "); err != nil {
			test.Fatal(err)
		}
		_, err = services.nodes.SubmitNodeTask(ctx, target.ID)
		if err == nil ||
			!strings.Contains(err.Error(), "尚未包含可用内容") ||
			!strings.Contains(err.Error(), "提交前需要填写提示词或提供文本参考") {
			test.Fatalf("stale text submission error = %v", err)
		}
		if taskCreated.Load() != 0 {
			test.Fatalf("task/created notifications = %d", taskCreated.Load())
		}
		assertDraftBaselineNoProjectTasks(test, services, created.ID)
		assertDraftBaselineTaskTablesEmpty(test, services)
	})

	test.Run("stale image reference freezes the replacement asset", func(test *testing.T) {
		release := make(chan struct{})
		var releaseOnce sync.Once
		releaseDriver := func() {
			releaseOnce.Do(func() { close(release) })
		}
		defer releaseDriver()
		driver := &draftBaselineBlockingDriver{
			started: make(chan string, 1),
			release: release,
		}
		services := newDraftBaselineServices(test, func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
		})
		ctx := context.Background()
		created, err := services.projects.CreateProject(ctx, "图片上游变更")
		if err != nil {
			test.Fatal(err)
		}
		provider := createDraftBaselineProvider(test, services, "图片上游账号")
		source := createDraftBaselineNode(test, services, created.ID, "image")
		target := createDraftBaselineNode(test, services, created.ID, "video")
		assetA := importDraftBaselinePNG(test, services, created.ID, "asset-a.png", 5, 3, 40)
		assetB := importDraftBaselinePNG(test, services, created.ID, "asset-b.png", 7, 2, 200)
		if assetA.BlobID == assetB.BlobID {
			test.Fatal("image fixtures reused the same blob")
		}
		if _, err := services.nodes.SetNodeContent(ctx, source.ID, assetA.ID); err != nil {
			test.Fatal(err)
		}
		configureDraftBaselineVideoTarget(test, services, target.ID, provider.ID, "first-frame", "沿用最新首帧")
		if err := services.nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
			test.Fatal(err)
		}

		models, err := services.catalog.ListModels(ctx, generation.NodeKindVideo)
		if err != nil {
			test.Fatal(err)
		}
		model := draftBaselineModel(test, models, provider.ID, "MiniMax-H3")
		validated, err := (generationAPI{service: services.catalog}).ValidateDraft(ctx, generation.ValidationRequest{
			ProviderID: provider.ID,
			ModelID:    "MiniMax-H3",
			NodeKind:   generation.NodeKindVideo,
			InputMode:  "first-frame",
			Prompt:     "沿用最新首帧",
			Params:     generation.DefaultParams(model, "first-frame"),
			Inputs: []generation.Input{{
				Kind: generation.NodeKindImage, Role: "first_frame", Empty: false,
			}},
			ForSubmit: true,
		})
		if err != nil {
			test.Fatal(err)
		}
		if !validated.Valid {
			test.Fatalf("first-frame preflight validation = %#v", validated)
		}
		if _, err := services.nodes.SetNodeContent(ctx, source.ID, assetB.ID); err != nil {
			test.Fatal(err)
		}

		submitted, err := services.nodes.SubmitNodeTask(ctx, target.ID)
		if err != nil {
			test.Fatal(err)
		}
		waitAssemblyDriverStart(test, driver.started, submitted.ID)
		current, err := (generationAPI{service: services.catalog}).GetTask(ctx, submitted.ID)
		if err != nil {
			test.Fatal(err)
		}
		if draftBaselineTerminal(current.Status) {
			test.Fatalf("task ended before frozen input assertion: %#v", current)
		}
		rows, err := services.store.Query(ctx, `SELECT
			slot_index,role,kind,name,input_asset_id,COALESCE(input_blob_id,'')
			FROM generation_task_inputs WHERE task_id=? ORDER BY slot_index`, submitted.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || len(rows.Values[0]) != 6 {
			test.Fatalf("frozen input rows = %#v", rows.Values)
		}
		row := rows.Values[0]
		if row[0] != int64(0) || row[1] != "first_frame" || row[2] != generation.NodeKindImage ||
			row[4] != assetB.ID || row[5] != assetB.BlobID {
			test.Fatalf("frozen replacement input = %#v; asset A = %#v", row, assetA)
		}
		driver.mu.Lock()
		executedRequests := append([]generation.ExecutionRequest(nil), driver.requests...)
		driver.mu.Unlock()
		if len(executedRequests) != 1 || len(executedRequests[0].Inputs) != 1 ||
			executedRequests[0].Inputs[0].Role != "first_frame" ||
			executedRequests[0].Inputs[0].Kind != generation.NodeKindImage ||
			executedRequests[0].Inputs[0].AssetID != assetB.ID ||
			executedRequests[0].Inputs[0].BlobID != assetB.BlobID {
			test.Fatalf("driver execution request inputs = %#v", executedRequests)
		}

		releaseDriver()
		waitAssemblyTask(test, generationAPI{service: services.catalog}, submitted.ID,
			func(task generation.TaskSummary) bool {
				return task.Status == generation.TaskStatusFailed
			})
	})
}

func newDraftBaselineServices(test *testing.T, registerDrivers func(*generation.Service) error) *appServices {
	test.Helper()
	dataDir := test.TempDir()
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir,
		DBPath:  filepath.Join(dataDir, "kurobako.db"),
		Engine: generation.TaskEngineOptions{
			MaxProviderTasks: 2,
			MaxGlobalTasks:   2,
			PollInterval:     10 * time.Millisecond,
			RequestTimeout:   5 * time.Second,
		},
		RegisterDrivers: registerDrivers,
	})
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() {
		if err := closeAssembledServices(services); err != nil {
			test.Errorf("close assembled services: %v", err)
		}
	})
	return services
}

func createDraftBaselineProvider(test *testing.T, services *appServices, name string) generation.ProviderSummary {
	test.Helper()
	provider, err := services.catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: name, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	return provider
}

func createDraftBaselineNode(test *testing.T, services *appServices, projectID, kind string) node.Node {
	test.Helper()
	created, err := services.nodes.CreateNode(context.Background(), projectID, kind)
	if err != nil {
		test.Fatal(err)
	}
	return created
}

func configureDraftBaselineVideoTarget(
	test *testing.T,
	services *appServices,
	nodeID, providerID, inputMode, prompt string,
) {
	test.Helper()
	ctx := context.Background()
	model, err := services.catalog.ResolveProviderModel(ctx, providerID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	draft, err := services.nodes.GetNodeDraft(ctx, nodeID)
	if err != nil {
		test.Fatal(err)
	}
	draft.ProviderID = providerID
	draft.ModelID = "MiniMax-H3"
	draft.InputMode = inputMode
	draft.Prompt = prompt
	draft.Params = generation.DefaultParams(model, inputMode)
	if _, err := services.nodes.SaveNodeDraft(ctx, nodeID, draft); err != nil {
		test.Fatal(err)
	}
}

func draftBaselineModel(
	test *testing.T,
	models []generation.ModelCapabilities,
	providerID, modelID string,
) generation.ModelCapabilities {
	test.Helper()
	for _, model := range models {
		if model.ProviderID == providerID && model.ID == modelID {
			return model
		}
	}
	test.Fatalf("model %s under provider %s not found in %#v", modelID, providerID, models)
	return generation.ModelCapabilities{}
}

func importDraftBaselinePNG(
	test *testing.T,
	services *appServices,
	projectID, name string,
	width, height int,
	shade uint8,
) asset.Asset {
	test.Helper()
	path := filepath.Join(test.TempDir(), name)
	if err := os.WriteFile(path, draftBaselinePNG(test, width, height, shade), 0o600); err != nil {
		test.Fatal(err)
	}
	imported, err := services.assets.ImportImageFile(context.Background(), projectID, path)
	if err != nil {
		test.Fatal(err)
	}
	return imported
}

func draftBaselinePNG(test *testing.T, width, height int, shade uint8) []byte {
	test.Helper()
	pixels := image.NewGray(image.Rect(0, 0, width, height))
	for index := range pixels.Pix {
		pixels.Pix[index] = shade
	}
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, pixels); err != nil {
		test.Fatal(err)
	}
	return buffer.Bytes()
}

func assertDraftBaselineNoProjectTasks(test *testing.T, services *appServices, projectID string) {
	test.Helper()
	tasks, err := (generationAPI{service: services.catalog}).ListProjectTasks(context.Background(), projectID)
	if err != nil {
		test.Fatal(err)
	}
	if len(tasks) != 0 {
		test.Fatalf("project tasks = %#v, want empty", tasks)
	}
}

func assertDraftBaselineTaskTablesEmpty(test *testing.T, services *appServices) {
	test.Helper()
	for _, table := range []string{"generation_tasks", "generation_task_inputs"} {
		rows, err := services.store.Query(context.Background(), "SELECT COUNT(*) FROM "+table)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0] != int64(0) {
			test.Fatalf("%s rows = %#v", table, rows.Values)
		}
	}
}

func draftBaselineTerminal(status generation.TaskStatus) bool {
	switch status {
	case generation.TaskStatusSucceeded, generation.TaskStatusFailed,
		generation.TaskStatusCancelled, generation.TaskStatusAbandoned:
		return true
	default:
		return false
	}
}
