package node_test

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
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

type taskEngineFixture struct {
	ctx      context.Context
	store    *platform.Store
	changes  *platform.Changes
	media    *platform.MediaServer
	assets   *asset.Service
	nodes    *node.Service
	catalog  *generation.Service
	projects *project.Service
	driver   *syncMediaDriver
}

func newTaskEngineFixture(test *testing.T) *taskEngineFixture {
	test.Helper()
	driver := &syncMediaDriver{release: make(chan struct{})}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	fixture.driver = driver
	return fixture
}

func newTaskEngineFixtureWith(test *testing.T, configure func(*generation.Service) error) *taskEngineFixture {
	test.Helper()
	driver := &syncMediaDriver{release: make(chan struct{})}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		if err := catalog.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
			return err
		}
		if configure != nil {
			return configure(catalog)
		}
		return nil
	})
	fixture.driver = driver
	return fixture
}

func newTaskEngineFixtureBase(test *testing.T, configure func(*generation.Service) error) *taskEngineFixture {
	return newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 2,
		MaxGlobalTasks:   4,
		PollInterval:     10 * time.Millisecond,
		RequestTimeout:   time.Second,
		CancelTimeout:    time.Second,
		DownloadTimeout:  time.Second,
	}, configure)
}

func newTaskEngineFixtureOptions(test *testing.T, options generation.TaskEngineOptions, configure func(*generation.Service) error) *taskEngineFixture {
	test.Helper()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "tasks.db"))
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
	media, err := platform.NewMediaServer(filepath.Join(test.TempDir(), "media"))
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = media.Close() })
	changes := platform.NewChanges()
	test.Cleanup(changes.Close)
	assets := asset.New(store, changes, media)
	catalog := generation.New(store, changes, "")
	test.Cleanup(func() { _ = catalog.Close() })
	nodes := node.New(store, assets, changes, catalog)
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	if configure != nil {
		if err := configure(catalog); err != nil {
			test.Fatal(err)
		}
	}
	catalog.AttachAssets(assets)
	catalog.AttachOutcomeStatementBuilder(node.NewOutcomeStatementBuilder(nodes))
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	if err := catalog.Start(ctx, options); err != nil {
		test.Fatal(err)
	}
	fixture := &taskEngineFixture{
		ctx: ctx, store: store, changes: changes, media: media,
		assets: assets, nodes: nodes, catalog: catalog, projects: projects,
	}
	return fixture
}

func gateReleaser(test *testing.T, gate chan struct{}) func() {
	test.Helper()
	var once sync.Once
	release := func() {
		once.Do(func() { close(gate) })
	}
	test.Cleanup(release)
	return release
}

type syncMediaDriver struct {
	release      chan struct{}
	entered      atomic.Bool
	submitCount  atomic.Int64
	output       []byte
	name         string
	mimeType     string
	blockBody    bool
	request      generation.ExecutionRequest
	requestReady chan struct{}
}

func (driver *syncMediaDriver) Submit(ctx context.Context, _ generation.Connection, request generation.ExecutionRequest) (generation.SubmitResult, error) {
	driver.submitCount.Add(1)
	driver.request = request
	driver.entered.Store(true)
	if driver.requestReady != nil {
		select {
		case driver.requestReady <- struct{}{}:
		default:
		}
	}
	select {
	case <-driver.release:
	case <-ctx.Done():
		return generation.SubmitResult{}, ctx.Err()
	}
	name := driver.name
	if name == "" {
		name = "generated.png"
	}
	mimeType := driver.mimeType
	if mimeType == "" {
		mimeType = "image/png"
	}
	return generation.SubmitResult{
		Mode: generation.SubmitModeSyncMedia,
		Output: &generation.MediaOutput{
			Body:     syncMediaBody(driver.blockBody, ctx, driver.output),
			Name:     name,
			MIMEType: mimeType,
		},
	}, nil
}

func syncMediaBody(block bool, ctx context.Context, output []byte) io.ReadCloser {
	if block {
		return &contextBody{ctx: ctx}
	}
	return io.NopCloser(bytes.NewReader(output))
}

func (driver *syncMediaDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, nil
}

func (driver *syncMediaDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, nil
}

func (driver *syncMediaDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *syncMediaDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func TestSubmitSyncImageArchivesVersionAndTaskAtomically(test *testing.T) {
	fixture := newTaskEngineFixture(test)
	releaseSubmit := gateReleaser(test, fixture.driver.release)
	fixture.driver.output = testPNG(test, 9, 6)
	fixture.driver.requestReady = make(chan struct{}, 1)

	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "同步图片账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	draft := node.NodeDraft{
		ProviderID: provider.ID,
		ModelID:    "image-01",
		InputMode:  "text-to-image",
		Prompt:     "薄雾中的灯塔",
		Params:     generation.DefaultParams(model, "text-to-image"),
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, draft); err != nil {
		test.Fatal(err)
	}

	summary, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if summary.Status != generation.TaskStatusLocalQueued {
		test.Fatalf("submitted status = %s", summary.Status)
	}

	select {
	case <-fixture.driver.requestReady:
	case <-time.After(3 * time.Second):
		test.Fatal("timed out waiting for submit")
	}
	current := waitForTask(test, fixture.catalog, summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSubmitting
	})
	if current.RemoteTaskID != "" || current.NodeID != created.ID || current.ModelID != "image-01" {
		test.Fatalf("submitting task = %#v", current)
	}

	releaseSubmit()
	finished := waitForTask(test, fixture.catalog, summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" || finished.FinishedAt == 0 ||
		finished.UpdatedAt != finished.FinishedAt || finished.Progress != 1 ||
		finished.ErrorMessage != "" {
		test.Fatalf("finished task = %#v", finished)
	}
	detail, err := fixture.nodes.GetNode(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.CurrentAssetID != finished.OutputAssetID || detail.SelectedVersionID == "" ||
		detail.NextVersionNumber != 2 || !detail.TypeLocked {
		test.Fatalf("node after archive = %#v", detail)
	}
	output, err := fixture.assets.GetAsset(fixture.ctx, finished.OutputAssetID)
	if err != nil {
		test.Fatal(err)
	}
	archived, err := fixture.assets.OpenBlob(fixture.ctx, output.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	bytesRead, err := io.ReadAll(archived)
	_ = archived.Close()
	if err != nil {
		test.Fatal(err)
	}
	if !bytes.Equal(bytesRead, fixture.driver.output) {
		test.Fatal("archived bytes differ from the provider result")
	}
	rows, err := fixture.store.Query(fixture.ctx,
		"SELECT version_number,output_asset_id FROM generation_versions WHERE task_id=?", summary.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 ||
		rows.Values[0][1].(string) != finished.OutputAssetID {
		test.Fatalf("version rows = %#v", rows.Values)
	}
	rows, err = fixture.store.Query(fixture.ctx,
		"SELECT output_asset_id FROM generation_tasks WHERE id=?", summary.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 ||
		rows.Values[0][0].(string) != finished.OutputAssetID {
		test.Fatalf("task output after archive = %#v", rows.Values)
	}
	rows, err = fixture.store.Query(fixture.ctx, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("frozen inputs remained after success: %#v", rows.Values)
	}
}

func TestSubmitRejectsEmptyLinkedReferenceWithoutWritingTask(test *testing.T) {
	fixture := newTaskEngineFixture(test)
	fixture.driver.output = testPNG(test, 2, 2)
	fixture.driver.release = make(chan struct{})

	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "空参考账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	source, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.ProviderID = provider.ID
	draft.ModelID = "image-01"
	draft.InputMode = "reference"
	draft.Prompt = "使用空参考"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}

	if _, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID); err == nil ||
		!strings.Contains(err.Error(), "提交前需要至少 1 个参考") {
		test.Fatalf("empty reference submission error = %v", err)
	}
	if got := fixture.driver.submitCount.Load(); got != 0 {
		test.Fatalf("submit count = %d", got)
	}
	for _, table := range []string{"generation_tasks", "generation_task_inputs"} {
		rows, err := fixture.store.Query(fixture.ctx, "SELECT COUNT(*) FROM "+table)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
			test.Fatalf("%s rows after rejected submit = %#v", table, rows.Values)
		}
	}
}

func TestSubmitVideoAllowsCapabilityWarning(test *testing.T) {
	driver := &syncMediaDriver{
		release:  make(chan struct{}),
		output:   testMP4(test),
		name:     "generated.mp4",
		mimeType: "video/mp4",
	}
	fixture := newTaskEngineFixtureWith(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	releaseSubmit := gateReleaser(test, driver.release)
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "视频警告账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	params := generation.DefaultParams(model, "text-to-video")
	params["fast_pretreatment"] = "true"
	params["prompt_optimizer"] = "false"
	draft := node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: "镜头缓慢推进", Params: params,
	}
	saved, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if !strings.Contains(strings.Join(saved.Warnings, "\n"), "快速预处理仅在提示词优化开启时生效") {
		test.Fatalf("warning view = %#v", saved.Warnings)
	}
	summary, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	releaseSubmit()
	finished := waitForTask(test, fixture.catalog, summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" {
		test.Fatalf("video task = %#v", finished)
	}
}

func testMP4(test *testing.T) []byte {
	test.Helper()
	path := filepath.Join(test.TempDir(), "generated.mp4")
	command := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=16x16:rate=10", "-t", "0.2", "-c", "mpeg4", path)
	if output, err := command.CombinedOutput(); err != nil {
		test.Fatalf("sample video: %v %s", err, output)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		test.Fatal(err)
	}
	return data
}

func waitForTask(test *testing.T, catalog *generation.Service, taskID string, predicate func(generation.TaskSummary) bool) generation.TaskSummary {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		task, err := catalog.GetTask(context.Background(), taskID)
		if err != nil {
			test.Fatal(err)
		}
		if predicate(task) {
			return task
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for task %s; last = %#v", taskID, task)
		}
		<-ticker.C
	}
}
