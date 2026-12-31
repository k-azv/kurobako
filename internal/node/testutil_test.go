package node_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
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
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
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
	media := testkit.NewMediaServer(t)
	assets := asset.New(store, changes, media)
	registerTestMediaService(t, assets, store, media, changes)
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
	c, err := f.nodes.CreateNodeForTest(f.ctx, "project", kind)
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

func replaceTestNodeImage(t *testing.T, nodes *node.Service, nodeID, name string, w, h int) node.ImportNodeMediaResult {
	t.Helper()
	res, err := nodes.SetNodeMediaFromFile(context.Background(), nodeID, testkit.WritePNG(t, "", name, w, h))
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func attachTestNodeAsset(t *testing.T, store *platform.Store, nodeID, assetID string) {
	t.Helper()
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{{
		SQL:  `UPDATE nodes SET current_asset_id=?, selected_version_id=NULL, type_locked=1 WHERE id=?`,
		Args: []any{assetID, nodeID},
	}}); err != nil {
		t.Fatal(err)
	}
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
	return importCachedTestMedia(t, assets, projectID, name, "audio", testkit.MinimalWAV())
}

func importTestVideoMP4(t *testing.T, assets *asset.Service, projectID, name string) asset.Asset {
	t.Helper()
	return importCachedTestMedia(t, assets, projectID, name, "video", cachedTestMP4(t))
}

type testMediaEnv struct {
	store   *platform.Store
	media   *platform.MediaServer
	changes *platform.Changes
}

type testMediaTemplate struct {
	data           []byte
	ext            string
	blob           asset.Blob
	insertBlobSQL  string
	insertAssetSQL string
}

var (
	testMediaEnvsMu sync.RWMutex
	testMediaEnvs   = map[*asset.Service]testMediaEnv{}

	mp4TemplateOnce sync.Once
	mp4Template     testMediaTemplate
	mp4TemplateErr  error

	wavTemplateOnce sync.Once
	wavTemplate     testMediaTemplate
	wavTemplateErr  error
)

func registerTestMediaService(t *testing.T, assets *asset.Service, store *platform.Store, media *platform.MediaServer, changes *platform.Changes) {
	t.Helper()
	testMediaEnvsMu.Lock()
	testMediaEnvs[assets] = testMediaEnv{store: store, media: media, changes: changes}
	testMediaEnvsMu.Unlock()
	t.Cleanup(func() {
		testMediaEnvsMu.Lock()
		delete(testMediaEnvs, assets)
		testMediaEnvsMu.Unlock()
	})
}

func lookupTestMediaEnv(assets *asset.Service) (testMediaEnv, bool) {
	testMediaEnvsMu.RLock()
	env, ok := testMediaEnvs[assets]
	testMediaEnvsMu.RUnlock()
	return env, ok
}

// 进程内仅经真实 asset.Service.PrepareMedia 探测一次固定样本，后续测试复用真实元数据与建表 SQL 模板
func probeTestMediaTemplate(fileName, requiredKind string, data []byte) (testMediaTemplate, error) {
	dir, err := os.MkdirTemp("", "kurobako-media-probe-*")
	if err != nil {
		return testMediaTemplate{}, err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(dir, "probe.db"))
	if err != nil {
		return testMediaTemplate{}, err
	}
	defer func() { _ = store.Close() }()
	if err := store.Migrate(ctx, asset.Migrations()...); err != nil {
		return testMediaTemplate{}, err
	}
	media, err := platform.NewMediaServer(filepath.Join(dir, "media"))
	if err != nil {
		return testMediaTemplate{}, err
	}
	defer func() { _ = media.Close() }()
	changes := platform.NewChanges()
	defer changes.Close()
	svc := asset.New(store, changes, media)
	prepared, err := svc.PrepareMedia(ctx, "probe-project", fileName, "", bytes.NewReader(data), requiredKind)
	if err != nil {
		return testMediaTemplate{}, err
	}
	defer prepared.Release()
	var insertBlobSQL, insertAssetSQL string
	for _, stmt := range prepared.Statements {
		trimmed := strings.TrimSpace(stmt.SQL)
		switch {
		case strings.HasPrefix(trimmed, "INSERT INTO blobs"):
			insertBlobSQL = stmt.SQL
		case strings.HasPrefix(trimmed, "INSERT INTO project_assets"):
			insertAssetSQL = stmt.SQL
		}
	}
	if insertBlobSQL == "" || insertAssetSQL == "" {
		return testMediaTemplate{}, fmt.Errorf("missing expected PreparedMedia statements for %s", fileName)
	}
	return testMediaTemplate{
		data:           data,
		ext:            filepath.Ext(prepared.Blob.RelativePath),
		blob:           prepared.Blob,
		insertBlobSQL:  insertBlobSQL,
		insertAssetSQL: insertAssetSQL,
	}, nil
}

func cachedTestMediaTemplate(t *testing.T, kind string) testMediaTemplate {
	t.Helper()
	switch kind {
	case "video":
		data := cachedTestMP4(t)
		mp4TemplateOnce.Do(func() {
			mp4Template, mp4TemplateErr = probeTestMediaTemplate("sample.mp4", "video", data)
		})
		if mp4TemplateErr != nil {
			t.Fatalf("probe cached mp4 template: %v", mp4TemplateErr)
		}
		return mp4Template
	case "audio":
		wavTemplateOnce.Do(func() {
			wavTemplate, wavTemplateErr = probeTestMediaTemplate("sample.wav", "audio", testkit.MinimalWAV())
		})
		if wavTemplateErr != nil {
			t.Fatalf("probe cached wav template: %v", wavTemplateErr)
		}
		return wavTemplate
	default:
		t.Fatalf("unsupported cached test media kind %q", kind)
		return testMediaTemplate{}
	}
}

func buildCachedPreparedMedia(t *testing.T, assets *asset.Service, projectID, name, kind string) *asset.PreparedMedia {
	t.Helper()
	env, ok := lookupTestMediaEnv(assets)
	if !ok {
		return nil
	}
	tmpl := cachedTestMediaTemplate(t, kind)
	blobID := rand.Text()
	assetID := rand.Text()
	relPath := blobID + tmpl.ext
	targetPath := filepath.Join(env.media.Root(), relPath)
	if err := os.WriteFile(targetPath, tmpl.data, 0o600); err != nil {
		t.Fatalf("write cached test media: %v", err)
	}
	createdAt := time.Now().UnixMilli()
	blob := tmpl.blob
	blob.ID = blobID
	blob.RelativePath = relPath
	blob.CreatedAt = createdAt
	blob.MediaURL = env.media.URL(relPath)
	blob.ThumbnailURL = env.media.ThumbnailURL(relPath, blob.MIMEType, blob.Width, blob.Height)
	cleanName := filepath.Base(strings.TrimSpace(name))
	if cleanName == "" || cleanName == "." || cleanName == string(filepath.Separator) {
		cleanName = "media" + tmpl.ext
	}
	rec := asset.Asset{
		ID:              assetID,
		ProjectID:       projectID,
		Kind:            blob.Kind,
		Status:          asset.StatusReady,
		Visibility:      asset.VisibilityProject,
		BlobID:          blob.ID,
		DurationMS:      blob.DurationMS,
		VideoDurationMS: blob.VideoDurationMS,
		FPS:             blob.FPS,
		Name:            cleanName,
		MIMEType:        blob.MIMEType,
		RelativePath:    blob.RelativePath,
		SizeBytes:       blob.SizeBytes,
		Width:           blob.Width,
		Height:          blob.Height,
		MediaURL:        blob.MediaURL,
		ThumbnailURL:    blob.ThumbnailURL,
	}
	pm := &asset.PreparedMedia{
		Asset: rec,
		Blob:  blob,
		Statements: []sqlite.Statement{
			{
				SQL: tmpl.insertBlobSQL,
				Args: []any{
					blob.ID, blob.Kind, blob.MIMEType, blob.RelativePath, blob.SizeBytes,
					blob.Width, blob.Height, blob.DurationMS, blob.VideoDurationMS, blob.FPS, blob.CreatedAt,
				},
			},
			{SQL: tmpl.insertAssetSQL},
		},
	}
	pm.SetAssetName(cleanName)
	return pm
}

func importCachedTestMedia(t *testing.T, assets *asset.Service, projectID, name, kind string, fallbackData []byte) asset.Asset {
	t.Helper()
	env, ok := lookupTestMediaEnv(assets)
	if !ok {
		return importTestMediaBytes(t, assets, projectID, name, fallbackData)
	}
	prepared := buildCachedPreparedMedia(t, assets, projectID, name, kind)
	ctx := context.Background()
	err := env.store.WithWrite(ctx, func(ctx context.Context) error {
		stmts := append(append([]sqlite.Statement{}, prepared.Statements...),
			platform.TouchProjectStatement(projectID, prepared.Blob.CreatedAt))
		_, txErr := env.store.Transaction(ctx, stmts)
		return txErr
	})
	if err != nil {
		_ = os.Remove(filepath.Join(env.media.Root(), filepath.FromSlash(prepared.Blob.RelativePath)))
		t.Fatalf("insert cached test media %s: %v", name, err)
	}
	if env.changes != nil {
		env.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: prepared.Asset.ID, Kind: "created"})
	}
	rec, err := assets.GetAsset(ctx, prepared.Asset.ID)
	if err != nil {
		t.Fatalf("reload cached test media %s: %v", name, err)
	}
	return rec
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
		if _, err := exec.Command("ffmpeg", "-v", "error", "-threads", "1", "-f", "lavfi", "-i", "color=size=16x16:rate=10", "-t", "0.2", "-c", "mpeg4", path).CombinedOutput(); err != nil {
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
	if out, err := exec.Command("ffmpeg", "-v", "error", "-threads", "1", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.3", "-c:a", codec, path).CombinedOutput(); err != nil {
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
}

var testEngineClockOrigin = time.Now()

// defaultEngineOptions 用 20 倍虚拟时钟加速既有集成测试的轮询与退避，保持时间比例一致
func defaultEngineOptions() generation.EngineOptions {
	return generation.EngineOptions{
		GlobalSlotLimit: 4, PerProviderSlotLimit: 2,
		Now: func() time.Time {
			return testEngineClockOrigin.Add(time.Since(testEngineClockOrigin) * 20)
		},
		After: func(duration time.Duration) <-chan time.Time {
			if duration > 0 {
				duration = duration / 20
			}
			if duration < time.Millisecond {
				duration = time.Millisecond
			}
			return time.After(duration)
		},
	}
}

func newTaskEngineFixture(t *testing.T) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureWith(t, nil)
}

func newTaskEngineFixtureWith(t *testing.T, configure func(*generation.Service) error) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureBase(t, configure)
}

func newTaskEngineFixtureBase(t *testing.T, configure func(*generation.Service) error) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureAt(t, "", "", "", defaultEngineOptions(), configure)
}

func newTaskEngineFixtureOptions(t *testing.T, options generation.EngineOptions, configure func(*generation.Service) error) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureAt(t, "", "", "", options, configure)
}

func newMiniMaxEnv(t *testing.T, options generation.EngineOptions) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureAt(t, filepath.Join(t.TempDir(), "tasks.db"), filepath.Join(t.TempDir(), "media"), t.TempDir(), options, nil)
}

func newMiniMaxEnvAt(t *testing.T, dbPath, mediaRoot, dataDir string, options generation.EngineOptions) *taskEngineFixture {
	t.Helper()
	return newTaskEngineFixtureAt(t, dbPath, mediaRoot, dataDir, options, nil)
}

func newTaskEngineFixtureAt(t *testing.T, dbPath, mediaRoot, dataDir string, options generation.EngineOptions, configure func(*generation.Service) error) *taskEngineFixture {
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
	registerTestMediaService(t, assets, store, media, changes)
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
	outcomeBuilder := node.NewOutcomeStatementBuilder(nodes)
	catalog.AttachOutcomeStatementBuilder(outcomeBuilder)
	catalog.AttachRetryNodeVerifier(outcomeBuilder)
	catalog.AttachLiveNodeLister(outcomeBuilder)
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
	var b strings.Builder
	for _, token := range tokens {
		if token.Type == generation.PromptTokenTypeText {
			b.WriteString(token.Text)
		}
	}
	return b.String()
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
	c, _ := f.nodes.CreateNodeForTest(f.ctx, projectID, kind)
	model := f.catalog.ResolveModelForNode(f.ctx, providerID, modelID, kind)
	if _, err := f.nodes.SaveNodeConfig(f.ctx, c.ID, node.NodeConfig{
		ProviderID: providerID, ModelID: modelID, InputMode: mode, Prompt: promptTokens(prompt),
		Params: generation.DefaultParamValues(model.Capabilities, mode), References: refs,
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

func setupReferenceFixture(t *testing.T, f *taskEngineFixture) (generation.ProviderSummary, asset.Asset, generation.ResolvedNodeModel) {
	t.Helper()
	p, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "参考测试账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(),
	})
	if err != nil {
		t.Fatal(err)
	}
	input := importTestImage(t, f.assets, "project", "ref-input.png", 2, 2)
	m := f.catalog.ResolveModelForNode(f.ctx, p.ID, "image-01", generation.NodeKindImage)
	return p, input, m
}

func submitReferenceTask(t *testing.T, f *taskEngineFixture, providerID string, _ generation.ResolvedNodeModel, inputID, prompt string) generation.TaskSummary {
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
