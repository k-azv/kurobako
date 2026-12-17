package node_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/i18n"
	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/minimax"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

var testLocale atomic.Value

func TestMain(m *testing.M) {
	platform.SetLoopbackGuard(true)
	testLocale.Store("en")
	i18n.SetLocaleFunc(func() string {
		tag, _ := testLocale.Load().(string)
		return tag
	})
	os.Exit(m.Run())
}

func appErrorCode(t *testing.T, err error) *platform.AppError {
	t.Helper()
	appErr, ok := platform.AsAppError(err)
	if !ok {
		t.Fatalf("err = %v, want structured AppError", err)
	}
	return appErr
}

func hasConfigIssue(issues []generation.ValidationIssue, code string) bool {
	for _, issue := range issues {
		if issue.Code == code {
			return true
		}
	}
	return false
}

func hasConfigIssueWithParams(issues []generation.ValidationIssue, code string, want map[string]string) bool {
	for _, issue := range issues {
		if issue.Code != code || len(issue.Params) != len(want) {
			continue
		}
		matched := true
		for key, value := range want {
			if issue.Params[key] != value {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func hasAppErrorIssue(appErr *platform.AppError, code string) bool {
	for _, issue := range appErr.Issues {
		if issue.Code == code {
			return true
		}
	}
	return false
}

func hasAppErrorIssueWith(appErr *platform.AppError, code string, want map[string]string) bool {
	for _, issue := range appErr.Issues {
		if issue.Code != code || len(issue.Params) != len(want) {
			continue
		}
		matched := true
		for key, value := range want {
			if issue.Params[key] != value {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func allNodeMigrations() []platform.Migration {
	m := append(asset.Migrations(), generation.Migrations()...)
	m = append(m, node.Migrations()...)
	m = append(m, project.Migrations()...)
	return append(m, project.CanvasMigrations()...)
}

func allMiniMaxTestModels() []generation.ProviderModelInput {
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

func registerNodeTestRegistry(t *testing.T, catalog *generation.Service, dataDir string) {
	t.Helper()
	if _, err := llm.Register(catalog.Registry(), llm.Options{DataDir: dataDir}); err != nil {
		t.Fatal(err)
	}
	if err := minimax.Register(catalog.Registry(), minimax.Options{DataDir: dataDir}); err != nil {
		t.Fatal(err)
	}
	if err := catalog.Registry().Freeze(); err != nil {
		t.Fatal(err)
	}
	if err := catalog.LoadProviders(); err != nil {
		t.Fatal(err)
	}
}

func newTestGeneration(t *testing.T) *generation.Service {
	t.Helper()
	dataDir := t.TempDir()
	s := generation.New(nil, nil, dataDir)
	registerNodeTestRegistry(t, s, dataDir)
	_, err := s.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "MiniMax 测试账号", PresetID: "minimax", SiteID: "cn",
		Models: allMiniMaxTestModels(),
	})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func newTestNodeStore(t *testing.T) (*platform.Store, *asset.Service, *platform.Changes, *node.Service, *generation.Service) {
	t.Helper()
	return newTestNodeStoreWithCatalog(t, newTestGeneration(t))
}

func newTestNodeStoreWithCatalog(t *testing.T, catalog *generation.Service) (*platform.Store, *asset.Service, *platform.Changes, *node.Service, *generation.Service) {
	t.Helper()
	store, changes := testkit.OpenStore(t, allNodeMigrations()...), testkit.NewChanges(t)
	assets := asset.New(store, changes, testkit.NewMediaServer(t))
	return store, assets, changes, node.New(store, assets, changes, catalog), catalog
}

type configPlanFixture struct {
	ctx     context.Context
	store   *platform.Store
	assets  *asset.Service
	changes *platform.Changes
	nodes   *node.Service
	catalog *generation.Service
}

func newConfigPlanFixture(t *testing.T) *configPlanFixture {
	t.Helper()
	return newConfigPlanFixtureWithCatalog(t, newTestGeneration(t))
}

func newConfigPlanFixtureWithCatalog(t *testing.T, catalog *generation.Service) *configPlanFixture {
	t.Helper()
	store, assets, changes, nodes, catalog := newTestNodeStoreWithCatalog(t, catalog)
	return &configPlanFixture{ctx: context.Background(), store: store, assets: assets, changes: changes, nodes: nodes, catalog: catalog}
}

func (f *configPlanFixture) createNode(t *testing.T, kind string) node.Node {
	t.Helper()
	c, err := f.nodes.CreateNode(f.ctx, "project", kind)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func (f *configPlanFixture) importImage(t *testing.T, name string) asset.Asset {
	t.Helper()
	return importTestImage(t, f.assets, "project", name, 4, 3)
}

func (f *configPlanFixture) saveConfigReferences(t *testing.T, nodeID string, refs []node.ReferenceSlot) node.NodeConfig {
	t.Helper()
	d, _ := f.nodes.GetNodeConfig(f.ctx, nodeID)
	d.References = refs
	s, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, d)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func importTestImage(t *testing.T, assets *asset.Service, projectID, name string, w, h int) asset.Asset {
	t.Helper()
	rec, err := assets.ImportImageFile(context.Background(), projectID, testkit.WritePNG(t, "", name, w, h))
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func importTestMediaBytes(t *testing.T, assets *asset.Service, projectID, name string, data []byte) asset.Asset {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	rec, err := assets.ImportMediaFile(context.Background(), projectID, path)
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func importTestAudioWAV(t *testing.T, assets *asset.Service, projectID, name string) asset.Asset {
	t.Helper()
	return importTestMediaBytes(t, assets, projectID, name, testkit.MinimalWAV())
}

func importTestVideoMP4(t *testing.T, assets *asset.Service, projectID, name string) asset.Asset {
	t.Helper()
	return importTestMediaBytes(t, assets, projectID, name, cachedTestMP4(t))
}

var (
	mp4CacheOnce    sync.Once
	mp4CacheBytes   []byte
	mp4CacheErr     error
	audioCacheMu    sync.Mutex
	audioCacheBytes = map[string][]byte{}
)

// cachedTestMP4 进程内仅调用一次 ffmpeg 生成最小 MP4 样本，支持并发测试安全复用
func cachedTestMP4(t *testing.T) []byte {
	t.Helper()
	mp4CacheOnce.Do(func() {
		dir, err := os.MkdirTemp("", "kurobako-mp4-*")
		if err != nil {
			mp4CacheErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		path := filepath.Join(dir, "sample.mp4")
		if _, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=16x16:rate=10", "-t", "0.2", "-c", "mpeg4", path).CombinedOutput(); err != nil {
			mp4CacheErr = err
			return
		}
		mp4CacheBytes, mp4CacheErr = os.ReadFile(path)
	})
	if mp4CacheErr != nil {
		t.Fatalf("cached sample mp4: %v", mp4CacheErr)
	}
	return mp4CacheBytes
}

// cachedTestAudio 进程内按编码格式缓存最小音频样本，避免重复拉起 ffmpeg
func cachedTestAudio(t *testing.T, ext, codec string) []byte {
	t.Helper()
	key := ext + ":" + codec
	audioCacheMu.Lock()
	defer audioCacheMu.Unlock()
	if data, ok := audioCacheBytes[key]; ok {
		return data
	}
	dir, err := os.MkdirTemp("", "kurobako-audio-*")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.RemoveAll(dir) }()
	path := filepath.Join(dir, "sample"+ext)
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.3", "-c:a", codec, path).CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg %s: %v %s", ext, err, out)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	audioCacheBytes[key] = data
	return data
}

func waitForTask(t *testing.T, catalog *generation.Service, taskID string, pred func(generation.TaskSummary) bool) generation.TaskSummary {
	t.Helper()
	var res generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, "task "+taskID, func() bool {
		task, err := catalog.GetTask(context.Background(), taskID)
		if err != nil {
			t.Fatal(err)
		}
		if pred(task) {
			res = task
			return true
		}
		return false
	})
	return res
}

func waitDeadline(t *testing.T) <-chan struct{} {
	t.Helper()
	ch := make(chan struct{})
	timer := time.AfterFunc(3*time.Second, func() { close(ch) })
	t.Cleanup(func() { timer.Stop() })
	return ch
}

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

func defaultEngineOptions() generation.TaskEngineOptions {
	return generation.TaskEngineOptions{
		MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
		RequestTimeout: 5 * time.Second, CancelTimeout: 2 * time.Second, DownloadTimeout: 5 * time.Second,
	}
}

func newTaskEngineFixture(t *testing.T) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureWith(t, nil)
}

func newTaskEngineFixtureWith(t *testing.T, configure func(*generation.Service) error) *taskEngineFixture {
	t.Helper()
	driver := &syncMediaDriver{release: make(chan struct{})}
	f := newTaskEngineFixtureBase(t, func(c *generation.Service) error {
		if err := c.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
			return err
		}
		if configure != nil {
			return configure(c)
		}
		return nil
	})
	f.driver = driver
	return f
}

func newTaskEngineFixtureBase(t *testing.T, configure func(*generation.Service) error) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureAt(t, "", "", "", defaultEngineOptions(), configure)
}

func newTaskEngineFixtureOptions(t *testing.T, options generation.TaskEngineOptions, configure func(*generation.Service) error) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureAt(t, "", "", "", options, configure)
}

func newMiniMaxEnv(t *testing.T, options generation.TaskEngineOptions) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureAt(t, filepath.Join(t.TempDir(), "tasks.db"), filepath.Join(t.TempDir(), "media"), t.TempDir(), options, nil)
}

func newMiniMaxEnvAt(t *testing.T, dbPath, mediaRoot, dataDir string, options generation.TaskEngineOptions) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureAt(t, dbPath, mediaRoot, dataDir, options, nil)
}

func newTaskEngineFixtureAt(t *testing.T, dbPath, mediaRoot, dataDir string, options generation.TaskEngineOptions, configure func(*generation.Service) error) *taskEngineFixture {
	t.Helper()
	ctx := context.Background()
	var store *platform.Store
	if dbPath == "" {
		store = testkit.OpenStore(t, allNodeMigrations()...)
	} else {
		store = testkit.OpenStoreAt(t, dbPath, allNodeMigrations()...)
	}
	var media *platform.MediaServer
	if mediaRoot == "" {
		media = testkit.NewMediaServer(t)
	} else {
		var err error
		if media, err = platform.NewMediaServer(mediaRoot); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = media.Close() })
	}
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, media)
	catalog := generation.New(store, changes, dataDir)
	registerNodeTestRegistry(t, catalog, dataDir)
	t.Cleanup(func() { _ = catalog.Close() })
	nodes := node.New(store, assets, changes, catalog)
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	if configure != nil {
		if err := configure(catalog); err != nil {
			t.Fatal(err)
		}
	}
	catalog.AttachAssets(assets)
	catalog.AttachOutcomeStatementBuilder(node.NewOutcomeStatementBuilder(nodes))
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	if err := catalog.Start(ctx, options); err != nil {
		t.Fatal(err)
	}
	return &taskEngineFixture{ctx: ctx, store: store, changes: changes, media: media, assets: assets, nodes: nodes, catalog: catalog, projects: projects}
}

func gateReleaser(t *testing.T, gate chan struct{}) func() {
	t.Helper()
	var once sync.Once
	release := func() { once.Do(func() { close(gate) }) }
	t.Cleanup(release)
	return release
}

func countRows(t *testing.T, f *taskEngineFixture, table string) int64 {
	t.Helper()
	return testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM "+table)
}

func rawNodeSnapshot(t *testing.T, f *taskEngineFixture, nodeID string) string {
	t.Helper()
	rows, err := f.store.Query(f.ctx, `SELECT COALESCE(current_asset_id,''),COALESCE(selected_version_id,''),type_locked,next_version_number FROM nodes WHERE id=?`, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprint(rows.Values)
}

func promptTokens(text string) []generation.PromptToken {
	return generation.PromptTokensFromText(text)
}

func promptTokensPtr(text string) *[]generation.PromptToken {
	tokens := generation.PromptTokensFromText(text)
	return &tokens
}

func promptText(tokens []generation.PromptToken) string {
	return generation.PromptTokensPlainText(tokens)
}

func decodeArchivedPrompt(t *testing.T, raw string) []asset.ArchivedPromptToken {
	t.Helper()
	tokens, err := asset.DecodeArchivedPromptTokens(raw)
	if err != nil {
		t.Fatal(err)
	}
	return tokens
}

func createProviderAndSubmit(t *testing.T, f *taskEngineFixture, projectID, kind, providerID, modelID, mode, prompt string, refs []node.ReferenceSlot) generation.TaskSummary {
	t.Helper()
	if providerID == "" {
		p, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: "测试账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		if err != nil {
			t.Fatal(err)
		}
		providerID = p.ID
	}
	c, _ := f.nodes.CreateNode(f.ctx, projectID, kind)
	model, _ := f.catalog.ResolveProviderModel(f.ctx, providerID, modelID, kind)
	if _, err := f.nodes.SaveNodeConfig(f.ctx, c.ID, node.NodeConfig{
		ProviderID: providerID, ModelID: modelID, InputMode: mode, Prompt: promptTokens(prompt),
		Params: generation.DefaultParams(model, mode), References: refs,
	}); err != nil {
		t.Fatal(err)
	}
	task, err := f.nodes.SubmitNodeTask(f.ctx, c.ID)
	if err != nil {
		t.Fatal(err)
	}
	return task
}

func submitImageTask(t *testing.T, f *taskEngineFixture, providerID, prompt string) generation.TaskSummary {
	t.Helper()
	return createProviderAndSubmit(t, f, "project", "image", providerID, "image-01", "text-to-image", prompt, nil)
}

func submitVideoTask(t *testing.T, f *taskEngineFixture, providerID, modelID string) generation.TaskSummary {
	t.Helper()
	return createProviderAndSubmit(t, f, "project", "video", providerID, modelID, "text-to-video", "取消测试", nil)
}

func setupReferenceFixture(t *testing.T, f *taskEngineFixture) (generation.ProviderSummary, asset.Asset, generation.ModelCapabilities) {
	t.Helper()
	p, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "参考测试账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(),
	})
	if err != nil {
		t.Fatal(err)
	}
	input := importTestImage(t, f.assets, "project", "ref-input.png", 2, 2)
	m, err := f.catalog.ResolveProviderModel(f.ctx, p.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	return p, input, m
}

func submitReferenceTask(t *testing.T, f *taskEngineFixture, providerID string, _ generation.ModelCapabilities, inputID, prompt string) generation.TaskSummary {
	t.Helper()
	return createProviderAndSubmit(t, f, "project", "image", providerID, "image-01", "reference", prompt,
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: inputID, Role: "reference"}})
}

func rawBusinessRows(t *testing.T, f *taskEngineFixture) string {
	t.Helper()
	queries := []string{
		"SELECT id,kind,mime_type,relative_path,size_bytes FROM blobs ORDER BY id",
		"SELECT id,project_id,kind,COALESCE(blob_id,''),name FROM project_assets ORDER BY id",
		"SELECT asset_id,project_id,provider_id,model_id,input_mode,prompt,params_json FROM asset_metadata ORDER BY asset_id",
		"SELECT id,output_asset_id,project_id,slot_index,role,kind,name,COALESCE(input_asset_id,''),COALESCE(input_blob_id,'') FROM asset_metadata_inputs ORDER BY id",
		"SELECT id,project_id,node_id,COALESCE(task_id,''),version_number,output_asset_id FROM generation_versions ORDER BY id",
	}
	parts := make([]string, len(queries))
	for i, q := range queries {
		rows, err := f.store.Query(f.ctx, q)
		if err != nil {
			t.Fatal(err)
		}
		parts[i] = fmt.Sprint(rows.Values)
	}
	return strings.Join(parts, "\n")
}

func mediaFileNames(t *testing.T, f *taskEngineFixture) string {
	t.Helper()
	entries, err := os.ReadDir(f.media.Root())
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, len(entries))
	for i, e := range entries {
		names[i] = e.Name()
	}
	return strings.Join(names, ",")
}

func awaitEngineClose(t *testing.T, catalog *generation.Service, release func()) {
	t.Helper()
	res := make(chan error, 1)
	done := make(chan struct{})
	go func() { defer close(done); res <- catalog.Close() }()
	t.Cleanup(func() {
		if release != nil {
			release()
		}
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Errorf("background task engine close did not finish")
		}
	})
	select {
	case <-done:
		if err := <-res; err != nil {
			t.Fatal(err)
		}
	case <-waitDeadline(t):
		t.Fatal("task engine close did not finish")
	}
}

type trackedBody struct{ reads, closes atomic.Int64 }

func (b *trackedBody) Read([]byte) (int, error) { b.reads.Add(1); return 0, io.EOF }
func (b *trackedBody) Close() error             { b.closes.Add(1); return nil }

type contextBody struct{ ctx context.Context }

func (b *contextBody) Read([]byte) (int, error) { <-b.ctx.Done(); return 0, b.ctx.Err() }
func (b *contextBody) Close() error             { return nil }

type stubDriver struct{}

func (stubDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, nil
}
func (stubDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, nil
}
func (stubDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}
func (stubDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

type syncMediaDriver struct {
	stubDriver
	release      chan struct{}
	submitCount  atomic.Int64
	output       []byte
	name         string
	mimeType     string
	blockBody    bool
	request      generation.ExecutionRequest
	requestReady chan struct{}
}

func (d *syncMediaDriver) Submit(ctx context.Context, _ generation.Connection, req generation.ExecutionRequest) (generation.SubmitResult, error) {
	d.submitCount.Add(1)
	d.request = req
	if d.requestReady != nil {
		select {
		case d.requestReady <- struct{}{}:
		default:
		}
	}
	select {
	case <-d.release:
	case <-ctx.Done():
		return generation.SubmitResult{}, ctx.Err()
	}
	name, mimeType := d.name, d.mimeType
	if name == "" {
		name = "generated.png"
	}
	if mimeType == "" {
		mimeType = "image/png"
	}
	var body io.ReadCloser = io.NopCloser(bytes.NewReader(d.output))
	if d.blockBody {
		body = &contextBody{ctx: ctx}
	}
	return generation.SubmitResult{Mode: generation.SubmitModeSyncMedia, Output: &generation.MediaOutput{Body: body, Name: name, MIMEType: mimeType}}, nil
}

type asyncMediaDriver struct {
	stubDriver
	mu                                        sync.Mutex
	status                                    generation.RemoteStatus
	output                                    []byte
	outputName, outputMIME                    string
	submitResult                              *generation.SubmitResult
	submitCount, getTaskCount, downloadCount  atomic.Int64
	cancelCount, remoteSeq                    atomic.Int64
	downloadReady, downloadGate               chan struct{}
	cancelReady, cancelGate                   chan struct{}
	cancelAccepted                            bool
	getTaskReady, getTaskGate                 chan struct{}
	getTaskIgnoreCancel, downloadIgnoreCancel bool
	getTaskWaitShort                          time.Duration
	submitBlock, bodyBlock                    bool
	submitPartial                             string
	request                                   generation.ExecutionRequest
	requests                                  []generation.ExecutionRequest
}

func (d *asyncMediaDriver) setStatus(status generation.RemoteStatus) {
	d.mu.Lock()
	d.status = status
	d.mu.Unlock()
}

func (d *asyncMediaDriver) Submit(ctx context.Context, _ generation.Connection, req generation.ExecutionRequest) (generation.SubmitResult, error) {
	d.submitCount.Add(1)
	d.mu.Lock()
	d.request = req
	d.requests = append(d.requests, req)
	d.mu.Unlock()
	if d.submitBlock {
		<-ctx.Done()
		return generation.SubmitResult{RemoteTaskID: d.submitPartial}, ctx.Err()
	}
	if d.submitResult != nil {
		return *d.submitResult, nil
	}
	return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: fmt.Sprintf("remote-%d", d.remoteSeq.Add(1)), Status: generation.RemoteStatusQueued}, nil
}

func (d *asyncMediaDriver) GetTask(ctx context.Context, _ generation.Connection, _ string) (generation.RemoteTask, error) {
	d.getTaskCount.Add(1)
	if d.getTaskReady != nil {
		select {
		case d.getTaskReady <- struct{}{}:
		default:
		}
	}
	if d.getTaskWaitShort > 0 {
		if dl, ok := ctx.Deadline(); ok && time.Until(dl) <= d.getTaskWaitShort {
			<-ctx.Done()
		}
	}
	d.mu.Lock()
	gate := d.getTaskGate
	d.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			if d.getTaskIgnoreCancel {
				<-gate
				break
			}
			return generation.RemoteTask{}, ctx.Err()
		}
	}
	d.mu.Lock()
	status := d.status
	d.mu.Unlock()
	return generation.RemoteTask{Status: status, Output: &generation.RemoteOutput{ID: "artifact"}}, nil
}

func (d *asyncMediaDriver) Download(ctx context.Context, _ generation.Connection, _ string, _ *generation.RemoteOutput) (*generation.MediaOutput, error) {
	d.downloadCount.Add(1)
	if d.downloadReady != nil {
		select {
		case d.downloadReady <- struct{}{}:
		default:
		}
	}
	d.mu.Lock()
	gate := d.downloadGate
	d.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			if d.downloadIgnoreCancel {
				<-gate
				break
			}
			return nil, ctx.Err()
		}
	}
	if d.bodyBlock {
		return &generation.MediaOutput{Body: &contextBody{ctx: ctx}, Name: d.outputName, MIMEType: d.outputMIME}, nil
	}
	name, mimeType := d.outputName, d.outputMIME
	if name == "" {
		name = "async.png"
	}
	if mimeType == "" {
		mimeType = "image/png"
	}
	return &generation.MediaOutput{Body: io.NopCloser(bytes.NewReader(d.output)), Name: name, MIMEType: mimeType}, nil
}

func (d *asyncMediaDriver) Cancel(ctx context.Context, _ generation.Connection, _ string) (generation.CancelResult, error) {
	d.cancelCount.Add(1)
	if d.cancelReady != nil {
		select {
		case d.cancelReady <- struct{}{}:
		default:
		}
	}
	d.mu.Lock()
	gate := d.cancelGate
	d.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return generation.CancelResult{}, ctx.Err()
		}
	}
	return generation.CancelResult{Accepted: d.cancelAccepted}, nil
}

type httpMediaDriver struct {
	stubDriver
	server                                               *httptest.Server
	client                                               *http.Client
	submitCount, statusCount, downloadCount, cancelCount atomic.Int64
	mu                                                   sync.Mutex
	submitIDs, baseURLs                                  []string
}

func newHTTPMediaDriver(t *testing.T, handler http.HandlerFunc) *httpMediaDriver {
	t.Helper()
	d := &httpMediaDriver{client: platform.NewLoopbackHTTPClient(time.Second), server: httptest.NewServer(handler)}
	t.Cleanup(d.server.Close)
	return d
}

func (d *httpMediaDriver) doReq(ctx context.Context, conn generation.Connection, method, path string, extra map[string]string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, d.server.URL+path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Provider-ID", conn.ProviderID)
	req.Header.Set("X-API-Key", conn.APIKey)
	for k, v := range extra {
		req.Header.Set(k, v)
	}
	return d.httpClient(conn).Do(req)
}

func (d *httpMediaDriver) Submit(ctx context.Context, conn generation.Connection, rec generation.ExecutionRequest) (generation.SubmitResult, error) {
	d.submitCount.Add(1)
	d.recordBaseURL(conn.BaseURL)
	resp, err := d.doReq(ctx, conn, http.MethodPost, "/submit", map[string]string{"X-Task-ID": rec.TaskID})
	if err != nil {
		return generation.SubmitResult{}, err
	}
	mt, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if strings.HasPrefix(mt, "image/") {
		return generation.SubmitResult{Mode: generation.SubmitModeSyncMedia, Output: &generation.MediaOutput{Body: resp.Body, Name: "loopback.png", MIMEType: mt, Release: func() {}}}, nil
	}
	defer resp.Body.Close()
	var p struct {
		ID, Status string
		Progress   float64
	}
	if err := json.NewDecoder(resp.Body).Decode(&p); err != nil {
		return generation.SubmitResult{}, err
	}
	d.mu.Lock()
	d.submitIDs = append(d.submitIDs, p.ID)
	d.mu.Unlock()
	return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: p.ID, Status: generation.RemoteStatus(p.Status), Progress: p.Progress}, nil
}

func (d *httpMediaDriver) GetTask(ctx context.Context, conn generation.Connection, remoteID string) (generation.RemoteTask, error) {
	d.statusCount.Add(1)
	d.recordBaseURL(conn.BaseURL)
	resp, err := d.doReq(ctx, conn, http.MethodGet, "/status?id="+remoteID, nil)
	if err != nil {
		return generation.RemoteTask{}, err
	}
	defer resp.Body.Close()
	var p struct {
		ID, Status string
		Progress   float64
	}
	if err := json.NewDecoder(resp.Body).Decode(&p); err != nil {
		return generation.RemoteTask{}, err
	}
	if p.ID == "" {
		p.ID = remoteID
	}
	return generation.RemoteTask{RemoteTaskID: p.ID, Status: generation.RemoteStatus(p.Status), Progress: p.Progress, Output: &generation.RemoteOutput{ID: remoteID}}, nil
}

func (d *httpMediaDriver) Download(ctx context.Context, conn generation.Connection, remoteID string, _ *generation.RemoteOutput) (*generation.MediaOutput, error) {
	d.downloadCount.Add(1)
	d.recordBaseURL(conn.BaseURL)
	resp, err := d.doReq(ctx, conn, http.MethodGet, "/download?id="+remoteID, nil)
	if err != nil {
		return nil, err
	}
	mt, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("download status %d", resp.StatusCode)
	}
	return &generation.MediaOutput{Body: resp.Body, Name: "loopback.png", MIMEType: mt, Release: func() {}}, nil
}

func (d *httpMediaDriver) Cancel(ctx context.Context, conn generation.Connection, remoteID string) (generation.CancelResult, error) {
	d.cancelCount.Add(1)
	resp, err := d.doReq(ctx, conn, http.MethodPost, "/cancel?id="+remoteID, nil)
	if err != nil {
		return generation.CancelResult{}, err
	}
	defer resp.Body.Close()
	var p struct {
		Accepted bool
		Status   string
		Progress float64
	}
	if err := json.NewDecoder(resp.Body).Decode(&p); err != nil {
		return generation.CancelResult{}, err
	}
	return generation.CancelResult{Accepted: p.Accepted, Status: generation.RemoteStatus(p.Status), Progress: p.Progress}, nil
}

func (d *httpMediaDriver) httpClient(conn generation.Connection) *http.Client {
	if d.client != nil {
		return d.client
	}
	return conn.Client
}

func (d *httpMediaDriver) submittedIDs() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.submitIDs...)
}

func (d *httpMediaDriver) recordBaseURL(baseURL string) {
	d.mu.Lock()
	d.baseURLs = append(d.baseURLs, baseURL)
	d.mu.Unlock()
}

type libraryItemReaderFunc func(context.Context, string, string) (node.LibraryItemMedia, error)
type libraryTextItemReaderFunc func(context.Context, string, string) (node.LibraryTextItem, error)
type savedPromptReaderFunc func(context.Context, string, string) (node.SavedPromptRecipe, error)

func (r libraryItemReaderFunc) GetLibraryMediaItem(ctx context.Context, id, pid string) (node.LibraryItemMedia, error) {
	return r(ctx, id, pid)
}
func (r libraryTextItemReaderFunc) GetLibraryTextItem(ctx context.Context, id, pid string) (node.LibraryTextItem, error) {
	return r(ctx, id, pid)
}
func (r savedPromptReaderFunc) GetSavedPromptRecipe(ctx context.Context, id, pid string) (node.SavedPromptRecipe, error) {
	return r(ctx, id, pid)
}

func attachTestLibraryItems(nodes *node.Service, items map[string]node.LibraryItemMedia, scopeErr error) {
	nodes.AttachLibraryItems(libraryItemReaderFunc(func(_ context.Context, id, pid string) (node.LibraryItemMedia, error) {
		item, ok := items[id]
		if !ok {
			return node.LibraryItemMedia{}, os.ErrNotExist
		}
		if item.Scope == "project" && item.ProjectID != pid {
			return node.LibraryItemMedia{}, scopeErr
		}
		return item, nil
	}))
}

func attachTestLibraryTextItems(nodes *node.Service, items map[string]node.LibraryTextItem, scopeErr error) {
	nodes.AttachLibraryTextItems(libraryTextItemReaderFunc(func(_ context.Context, id, pid string) (node.LibraryTextItem, error) {
		item, ok := items[id]
		if !ok {
			return node.LibraryTextItem{}, os.ErrNotExist
		}
		if item.Scope == "project" && item.ProjectID != pid {
			return node.LibraryTextItem{}, scopeErr
		}
		return item, nil
	}))
}

func insertVersion(t *testing.T, store *platform.Store, nodeID, versionID string, number int, assetID string, createdAt int64) {
	t.Helper()
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{{
		SQL:  `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES(?,?,?,NULL,?,?,?)`,
		Args: []any{versionID, "project", nodeID, number, assetID, createdAt},
	}}); err != nil {
		t.Fatal(err)
	}
}

func testWireSignature(references []node.ReferenceSlot) string {
	type entry struct {
		SourceNodeID string `json:"source_node_id"`
		AssetID      string `json:"asset_id"`
		Role         string `json:"role"`
	}
	entries := make([]entry, 0, len(references))
	for _, slot := range references {
		if slot.Kind != "node_reference" {
			continue
		}
		role := slot.Role
		if role == "" {
			role = "reference"
		}
		entries = append(entries, entry{SourceNodeID: slot.SourceNodeID, AssetID: slot.AssetID, Role: role})
	}
	raw, _ := json.Marshal(entries)
	return string(raw)
}
