package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type testDiscoverer struct {
	mu       sync.Mutex
	calls    int
	lastConn generation.Connection
	discover func(context.Context, generation.Connection) (generation.DiscoverResult, error)
}

func (d *testDiscoverer) DiscoverModels(ctx context.Context, conn generation.Connection) (generation.DiscoverResult, error) {
	d.mu.Lock()
	d.calls++
	d.lastConn = conn
	fn := d.discover
	d.mu.Unlock()
	if fn != nil {
		return fn(ctx, conn)
	}
	return generation.DiscoverResult{Complete: true}, nil
}

func (d *testDiscoverer) snapshot() (int, generation.Connection) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.calls, d.lastConn
}

type testMediaProtocol struct {
	spec       generation.MediaProtocolSpec
	probeKey   string
	probeLabel string
	probe      func(context.Context, generation.Connection) generation.ProbeResult
}

func (p *testMediaProtocol) Spec() generation.MediaProtocolSpec { return p.spec }

func (p *testMediaProtocol) Submit(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
	return generation.SubmitOutcome{}, nil
}

func (p *testMediaProtocol) ProbeSpec() generation.ProbeSpec {
	return generation.ProbeSpec{ProbeKey: p.probeKey, Label: p.probeLabel}
}

func (p *testMediaProtocol) Ping(ctx context.Context, conn generation.Connection) generation.ProbeResult {
	if p.probe == nil {
		return generation.ProbeResult{Status: generation.ProbeStatusPassed}
	}
	return p.probe(ctx, conn)
}

func newTicket19Service(t *testing.T, dataDir string, extras func(*generation.Registry)) *generation.Service {
	t.Helper()
	service := generation.New(nil, testkit.NewChanges(t), dataDir)
	if _, err := llm.Register(service.Registry(), llm.Options{DataDir: dataDir}); err != nil {
		t.Fatal(err)
	}
	if err := minimax.Register(service.Registry(), minimax.Options{DataDir: dataDir}); err != nil {
		t.Fatal(err)
	}
	if extras != nil {
		extras(service.Registry())
	}
	noErr(t, service.Registry().Freeze())
	noErr(t, service.LoadProviders())
	return service
}

func registerTestSourcePreset(t *testing.T, reg *generation.Registry, discoverer generation.ModelDiscoverer, prober generation.Prober) {
	t.Helper()
	noErr(t, reg.RegisterPreset(generation.Preset{
		ID: "testsrc", Name: "Test Source", DefaultSiteID: "main",
		Sites:              []generation.PresetSite{{ID: "main", BaseURL: "https://source.example.com"}},
		SupportedNodeKinds: []string{generation.NodeKindVideo},
		BuiltinModels: []generation.PresetBuiltinModel{{
			ModelID: "MiniMax-H3", DisplayName: "MiniMax-H3",
			NodeKind: generation.NodeKindVideo, Binding: "model/minimax/MiniMax-H3",
		}},
		Prober:     prober,
		Discoverer: discoverer,
	}))
}

func findDiscoveredView(views []generation.ProviderModelView, modelID string) (generation.ProviderModelView, bool) {
	for _, view := range views {
		if view.ModelID == modelID {
			return view, true
		}
	}
	return generation.ProviderModelView{}, false
}

type cacheFileDoc struct {
	Discovery map[string]struct {
		ConnFingerprint string `json:"conn_fingerprint"`
		Complete        bool   `json:"complete"`
		Models          []struct {
			ModelID string `json:"model_id"`
			Binding string `json:"binding"`
		} `json:"models"`
	} `json:"discovery"`
	Options map[string]any `json:"options"`
}

func readCacheDoc(t *testing.T, dataDir string) cacheFileDoc {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dataDir, "provider_cache.json"))
	noErr(t, err)
	var doc cacheFileDoc
	noErr(t, json.Unmarshal(raw, &doc))
	return doc
}

func TestDiscoverProviderModelsOwnershipCacheAndCompleteStale(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	discoverer := &testDiscoverer{}
	writeProvidersFixture(t, dataDir, []generation.Provider{{
		ID: "prov-src", Name: "来源账号", PresetID: "testsrc", SiteID: "main", APIKey: "key-src",
		Models: []generation.ModelEntry{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "manual-video", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/minimax/video-v1"},
			{ModelID: "remote-a", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote, Enabled: true, Binding: "protocol/minimax/video-v2"},
			{ModelID: "remote-gone", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote, Enabled: true, Binding: "protocol/minimax/video-v2"},
		},
	}})
	writeProviderCacheFixture(t, dataDir, nil, map[string]any{
		"prov-src\x00remote-a\x00voice_id": optionsEntryFixture("https://source.example.com", "key-src"),
	})
	service := newTicket19Service(t, dataDir, func(reg *generation.Registry) {
		registerTestSourcePreset(t, reg, discoverer, nil)
	})
	discoverer.discover = func(context.Context, generation.Connection) (generation.DiscoverResult, error) {
		return generation.DiscoverResult{Complete: true, Models: []generation.DiscoveredModel{
			{ModelID: "remote-a", DisplayName: "Remote A", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			{ModelID: "remote-new", DisplayName: "Remote New", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
		}}, nil
	}
	result, err := service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
		ProviderID: "prov-src", PresetID: "testsrc", SiteID: "main", APIKeyMode: generation.DraftAPIKeyModeStored,
	})
	noErr(t, err)
	if !result.Supported || !result.Complete || result.CachedAt <= 0 {
		t.Fatalf("discover result = %#v", result)
	}
	calls, conn := discoverer.snapshot()
	if calls != 1 || conn.ProviderID != "prov-src" || conn.PresetID != "testsrc" || conn.SiteID != "main" ||
		conn.BaseURL != "https://source.example.com" || conn.APIKey != "key-src" {
		t.Fatalf("discover connection = calls=%d conn=%#v", calls, conn)
	}
	builtin, ok := findDiscoveredView(result.Models, "MiniMax-H3")
	if !ok || !builtin.Enabled || builtin.Source != generation.ModelSourceBuiltin || builtin.Stale {
		t.Fatalf("builtin view = %#v", builtin)
	}
	manual, ok := findDiscoveredView(result.Models, "manual-video")
	if !ok || !manual.Enabled || manual.Source != generation.ModelSourceManual || manual.Stale {
		t.Fatalf("manual view = %#v", manual)
	}
	remoteA, ok := findDiscoveredView(result.Models, "remote-a")
	if !ok || !remoteA.Enabled || remoteA.Source != generation.ModelSourceRemote || remoteA.Stale {
		t.Fatalf("remote-a view = %#v", remoteA)
	}
	gone, ok := findDiscoveredView(result.Models, "remote-gone")
	if !ok || !gone.Enabled || gone.Source != generation.ModelSourceRemote || !gone.Stale {
		t.Fatalf("remote-gone view = %#v", gone)
	}
	remoteNew, ok := findDiscoveredView(result.Models, "remote-new")
	if !ok || remoteNew.Enabled || remoteNew.Source != generation.ModelSourceRemote || remoteNew.Stale ||
		remoteNew.Binding != "protocol/minimax/video-v2" || remoteNew.BindingDisplayName != "MiniMax Video V2" ||
		remoteNew.CanConfigure || remoteNew.CanDelete {
		t.Fatalf("remote-new view = %#v", remoteNew)
	}
	doc := readCacheDoc(t, dataDir)
	entry, ok := doc.Discovery["prov-src"]
	if !ok || entry.ConnFingerprint != cacheFingerprint("https://source.example.com", "key-src") ||
		!entry.Complete || len(entry.Models) != 2 || entry.Models[0].ModelID != "remote-a" || entry.Models[1].ModelID != "remote-new" {
		t.Fatalf("cache discovery = %#v", doc.Discovery)
	}
	if _, ok := doc.Options["prov-src\x00remote-a\x00voice_id"]; !ok || len(doc.Options) != 1 {
		t.Fatalf("options partition overwritten: %#v", doc.Options)
	}
	summary := mustProviderSummary(t, service, "prov-src")
	if view, _ := findModelView(summary, "remote-gone"); !view.Stale {
		t.Fatalf("summary stale = %#v", summary.Models)
	}

	// 部分失败保留旧快照其余项，不误标 stale
	discoverer.discover = func(context.Context, generation.Connection) (generation.DiscoverResult, error) {
		return generation.DiscoverResult{Complete: false, Models: []generation.DiscoveredModel{
			{ModelID: "remote-partial", DisplayName: "Remote Partial", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
		}}, nil
	}
	partial, err := service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
		ProviderID: "prov-src", PresetID: "testsrc", SiteID: "main", APIKeyMode: generation.DraftAPIKeyModeStored,
	})
	noErr(t, err)
	if !partial.Supported || partial.Complete {
		t.Fatalf("partial result = %#v", partial)
	}
	if view, ok := findDiscoveredView(partial.Models, "remote-gone"); !ok || view.Stale {
		t.Fatalf("partial stale view = %#v, ok=%v", view, ok)
	}
	if view, ok := findDiscoveredView(partial.Models, "remote-new"); !ok || view.Enabled || view.Stale {
		t.Fatalf("partial old snapshot view = %#v, ok=%v", view, ok)
	}
	if view, ok := findDiscoveredView(partial.Models, "remote-partial"); !ok || view.Enabled || view.Stale {
		t.Fatalf("partial new view = %#v, ok=%v", view, ok)
	}
	doc = readCacheDoc(t, dataDir)
	entry = doc.Discovery["prov-src"]
	if entry.Complete || len(entry.Models) != 3 || entry.Models[0].ModelID != "remote-a" ||
		entry.Models[1].ModelID != "remote-new" || entry.Models[2].ModelID != "remote-partial" {
		t.Fatalf("partial merged cache = %#v", entry)
	}
	if _, ok := doc.Options["prov-src\x00remote-a\x00voice_id"]; !ok {
		t.Fatalf("partial write dropped options: %#v", doc.Options)
	}

	// 再次完整刷新替换快照并重新标 stale
	discoverer.discover = func(context.Context, generation.Connection) (generation.DiscoverResult, error) {
		return generation.DiscoverResult{Complete: true, Models: []generation.DiscoveredModel{
			{ModelID: "remote-a", DisplayName: "Remote A", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
		}}, nil
	}
	refreshed, err := service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
		ProviderID: "prov-src", PresetID: "testsrc", SiteID: "main", APIKeyMode: generation.DraftAPIKeyModeStored,
	})
	noErr(t, err)
	if !refreshed.Complete {
		t.Fatalf("refreshed = %#v", refreshed)
	}
	if view, ok := findDiscoveredView(refreshed.Models, "remote-gone"); !ok || !view.Stale {
		t.Fatalf("refreshed stale = %#v, ok=%v", view, ok)
	}
	if _, ok := findDiscoveredView(refreshed.Models, "remote-partial"); ok {
		t.Fatalf("complete refresh leaked old snapshot model: %#v", refreshed.Models)
	}
	doc = readCacheDoc(t, dataDir)
	if len(doc.Discovery["prov-src"].Models) != 1 || doc.Discovery["prov-src"].Models[0].ModelID != "remote-a" {
		t.Fatalf("refreshed cache = %#v", doc.Discovery)
	}
}

func TestDiscoverUnsupportedAndDraftStagingPromotion(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	discoverer := &testDiscoverer{}
	service := newTicket19Service(t, dataDir, func(reg *generation.Registry) {
		registerTestSourcePreset(t, reg, discoverer, nil)
	})
	unsupported, err := service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
		PresetID: "", BaseURL: "https://relay.example.com/v1", APIKeyMode: generation.DraftAPIKeyModeInline,
	})
	noErr(t, err)
	if unsupported.Supported || unsupported.Complete || len(unsupported.Models) != 0 || unsupported.CachedAt != 0 {
		t.Fatalf("custom unsupported = %#v", unsupported)
	}
	discoverer.discover = func(context.Context, generation.Connection) (generation.DiscoverResult, error) {
		return generation.DiscoverResult{Complete: true, Models: []generation.DiscoveredModel{
			{ModelID: "remote-one", DisplayName: "Remote One", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			{ModelID: "remote-two", DisplayName: "Remote Two", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			{ModelID: "remote-three", DisplayName: "Remote Three", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
		}}, nil
	}
	staged, err := service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
		PresetID: "testsrc", SiteID: "main", APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "key-draft",
	})
	noErr(t, err)
	if !staged.Supported || !staged.Complete || staged.CachedAt <= 0 {
		t.Fatalf("draft discovery = %#v", staged)
	}
	_, conn := discoverer.snapshot()
	if conn.ProviderID != "" || conn.APIKey != "key-draft" || conn.BaseURL != "https://source.example.com" {
		t.Fatalf("draft connection = %#v", conn)
	}
	if view, ok := findDiscoveredView(staged.Models, "remote-one"); !ok || view.Enabled || view.Source != generation.ModelSourceRemote {
		t.Fatalf("draft remote view = %#v, ok=%v", view, ok)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "provider_cache.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("draft discovery wrote cache file: %v", err)
	}

	created := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "草稿转正", PresetID: "testsrc", SiteID: "main", APIKey: "key-draft",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "remote-one", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote, Enabled: true, Alias: "远端一号"},
			{ModelID: "remote-two", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote, Enabled: true, Binding: "protocol/minimax/video-v1"},
		},
	})
	one, ok := findModelView(created, "remote-one")
	if !ok || !one.Enabled || one.Source != generation.ModelSourceRemote || one.Alias != "远端一号" ||
		one.DisplayName != "远端一号" || one.Binding != "protocol/minimax/video-v2" || one.BindingDisplayName != "MiniMax Video V2" || one.Stale {
		t.Fatalf("created remote-one = %#v", one)
	}
	two, ok := findModelView(created, "remote-two")
	if !ok || !two.Enabled || two.Source != generation.ModelSourceManual || two.Binding != "protocol/minimax/video-v1" {
		t.Fatalf("created remote-two = %#v", two)
	}
	three, ok := findModelView(created, "remote-three")
	if !ok || three.Enabled || three.Source != generation.ModelSourceRemote || three.CanDelete || three.Stale {
		t.Fatalf("promoted remote-three = %#v", three)
	}
	rawModels := persistedModelsRaw(t, dataDir, created.ID)
	rawOne, ok := rawModelByID(rawModels, "remote-one")
	if !ok || rawOne["source"] != "remote" || rawOne["binding"] != "protocol/minimax/video-v2" ||
		rawOne["enabled"] != true || rawOne["alias"] != "远端一号" || rawOne["node_kind"] != "video" {
		t.Fatalf("persisted remote-one = %#v", rawOne)
	}
	rawTwo, ok := rawModelByID(rawModels, "remote-two")
	if !ok || rawTwo["source"] != "manual" || rawTwo["binding"] != "protocol/minimax/video-v1" {
		t.Fatalf("persisted rebound remote-two = %#v", rawTwo)
	}
	if _, ok := rawModelByID(rawModels, "remote-three"); ok {
		t.Fatalf("unselected remote model persisted into providers.json: %#v", rawModels)
	}
	doc := readCacheDoc(t, dataDir)
	entry, ok := doc.Discovery[created.ID]
	if !ok || entry.ConnFingerprint != cacheFingerprint("https://source.example.com", "key-draft") ||
		!entry.Complete || len(entry.Models) != 3 {
		t.Fatalf("promoted cache = %#v", doc.Discovery)
	}

	// 暂存转正后已清除：同指纹新供应商不会重复获得旧快照
	second := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "第二供应商", PresetID: "testsrc", SiteID: "main", APIKey: "key-draft",
	})
	if _, ok := findModelView(second, "remote-three"); ok {
		t.Fatalf("staged snapshot promoted twice: %#v", second.Models)
	}

	// 指纹不匹配忽略暂存，匹配时再转正
	mismatchDir := t.TempDir()
	mismatchDiscoverer := &testDiscoverer{}
	mismatchService := newTicket19Service(t, mismatchDir, func(reg *generation.Registry) {
		registerTestSourcePreset(t, reg, mismatchDiscoverer, nil)
	})
	mismatchDiscoverer.discover = func(context.Context, generation.Connection) (generation.DiscoverResult, error) {
		return generation.DiscoverResult{Complete: true, Models: []generation.DiscoveredModel{
			{ModelID: "remote-match", DisplayName: "Remote Match", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
		}}, nil
	}
	_, err = mismatchService.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
		PresetID: "testsrc", SiteID: "main", APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "key-match",
	})
	noErr(t, err)
	mismatched := mustCreateProvider(t, mismatchService, generation.CreateProviderInput{
		Name: "不匹配", PresetID: "testsrc", SiteID: "main", APIKey: "key-other",
	})
	if _, ok := findModelView(mismatched, "remote-match"); ok {
		t.Fatalf("mismatched fingerprint promoted staging: %#v", mismatched.Models)
	}
	matched := mustCreateProvider(t, mismatchService, generation.CreateProviderInput{
		Name: "匹配", PresetID: "testsrc", SiteID: "main", APIKey: "key-match",
	})
	if view, ok := findModelView(matched, "remote-match"); !ok || view.Source != generation.ModelSourceRemote {
		t.Fatalf("matching fingerprint did not promote: %#v", matched.Models)
	}
}

func TestDiscoverDraftStagingPromotionOnUpdate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	discoverer := &testDiscoverer{}
	service := newTicket19Service(t, dataDir, func(reg *generation.Registry) {
		registerTestSourcePreset(t, reg, discoverer, nil)
	})
	saved := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "待更新", PresetID: "testsrc", SiteID: "main", APIKey: "old-key",
	})
	discoverer.discover = func(context.Context, generation.Connection) (generation.DiscoverResult, error) {
		return generation.DiscoverResult{Complete: true, Models: []generation.DiscoveredModel{
			{ModelID: "remote-updated", DisplayName: "Remote Updated", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			{ModelID: "remote-rebound", DisplayName: "Remote Rebound", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			{ModelID: "remote-unselected", DisplayName: "Remote Unselected", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
		}}, nil
	}
	draftResult, err := service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
		ProviderID: saved.ID, PresetID: "testsrc", SiteID: "main",
		APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "new-key",
	})
	noErr(t, err)
	if !draftResult.Complete {
		t.Fatalf("draft update discovery = %#v", draftResult)
	}
	_, conn := discoverer.snapshot()
	if conn.APIKey != "new-key" {
		t.Fatalf("discovery key = %q", conn.APIKey)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "provider_cache.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dirty draft discovery wrote cache: %v", err)
	}
	updated := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: saved.ID, Name: saved.Name, SiteID: "main", BaseURL: "",
		APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "new-key",
		Models: []generation.ProviderModelInput{
			{ModelID: "remote-updated", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote, Enabled: true, Binding: "protocol/minimax/video-v2"},
			{ModelID: "remote-rebound", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote, Enabled: true, Binding: "protocol/minimax/video-v1"},
		},
	})
	updatedView, ok := findModelView(updated, "remote-updated")
	if !ok || !updatedView.Enabled || updatedView.Source != generation.ModelSourceRemote || updatedView.Binding != "protocol/minimax/video-v2" {
		t.Fatalf("updated remote-updated = %#v", updatedView)
	}
	reboundView, ok := findModelView(updated, "remote-rebound")
	if !ok || !reboundView.Enabled || reboundView.Source != generation.ModelSourceManual || reboundView.Binding != "protocol/minimax/video-v1" {
		t.Fatalf("updated remote-rebound = %#v", reboundView)
	}
	unselectedView, ok := findModelView(updated, "remote-unselected")
	if !ok || unselectedView.Enabled || unselectedView.Source != generation.ModelSourceRemote {
		t.Fatalf("updated remote-unselected = %#v", unselectedView)
	}
	rawModels := persistedModelsRaw(t, dataDir, saved.ID)
	if raw, ok := rawModelByID(rawModels, "remote-updated"); !ok || raw["source"] != "remote" || raw["binding"] != "protocol/minimax/video-v2" {
		t.Fatalf("persisted remote-updated = %#v", raw)
	}
	if raw, ok := rawModelByID(rawModels, "remote-rebound"); !ok || raw["source"] != "manual" || raw["binding"] != "protocol/minimax/video-v1" {
		t.Fatalf("persisted remote-rebound = %#v", raw)
	}
	if _, ok := rawModelByID(rawModels, "remote-unselected"); ok {
		t.Fatalf("unselected update model persisted: %#v", rawModels)
	}
	doc := readCacheDoc(t, dataDir)
	entry, ok := doc.Discovery[saved.ID]
	if !ok || entry.ConnFingerprint != cacheFingerprint("https://source.example.com", "new-key") ||
		!entry.Complete || len(entry.Models) != 3 {
		t.Fatalf("updated promoted cache = %#v", doc.Discovery)
	}
}

func TestDiscoverInlineEmptyKeyNeverFallsBackToStoredKey(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	writeProvidersFixture(t, dataDir, []generation.Provider{{
		ID: "prov-target", Name: "目标账号", PresetID: "testsrc", SiteID: "main", APIKey: "stored-secret",
	}})
	discoverer := &testDiscoverer{}
	service := newTicket19Service(t, dataDir, func(reg *generation.Registry) {
		registerTestSourcePreset(t, reg, discoverer, nil)
	})
	discoverer.discover = func(context.Context, generation.Connection) (generation.DiscoverResult, error) {
		return generation.DiscoverResult{Complete: true, Models: []generation.DiscoveredModel{{
			ModelID: "remote-keyless", DisplayName: "Remote Keyless", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2",
		}}}, nil
	}
	result, err := service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
		ProviderID: "prov-target", PresetID: "testsrc", SiteID: "main",
		APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "",
	})
	noErr(t, err)
	if !result.Supported || !result.Complete {
		t.Fatalf("inline empty discover = %#v", result)
	}
	_, conn := discoverer.snapshot()
	if conn.APIKey != "" {
		t.Fatalf("inline empty discover used stored key %q", conn.APIKey)
	}
	if view, ok := findDiscoveredView(result.Models, "remote-keyless"); !ok || view.Enabled {
		t.Fatalf("inline empty discover view = %#v, ok=%v", view, ok)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "provider_cache.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("changed-key discovery wrote cache before save: %v", err)
	}
	updated := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-target", Name: "目标账号", SiteID: "main", BaseURL: "",
		APIKeyMode: generation.UpdateAPIKeyModeClear, Models: []generation.ProviderModelInput{},
	})
	if view, ok := findModelView(updated, "remote-keyless"); !ok || view.Source != generation.ModelSourceRemote || view.Enabled {
		t.Fatalf("cleared-key update did not promote staged snapshot: %#v", updated.Models)
	}
	doc := readCacheDoc(t, dataDir)
	entry, ok := doc.Discovery["prov-target"]
	if !ok || entry.ConnFingerprint != cacheFingerprint("https://source.example.com", "") ||
		!entry.Complete || len(entry.Models) != 1 || entry.Models[0].ModelID != "remote-keyless" {
		t.Fatalf("cleared-key promoted cache = %#v", doc.Discovery)
	}
}

func TestDiscoverAsyncDriftDiscardsWriteback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	runDrift := func(t *testing.T, mutate func(*generation.Service)) {
		t.Helper()
		dataDir := t.TempDir()
		started := make(chan struct{})
		release := make(chan struct{})
		var once sync.Once
		discoverer := &testDiscoverer{
			discover: func(context.Context, generation.Connection) (generation.DiscoverResult, error) {
				once.Do(func() { close(started) })
				<-release
				return generation.DiscoverResult{Complete: true, Models: []generation.DiscoveredModel{{
					ModelID: "poison-remote", DisplayName: "Poison", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2",
				}}}, nil
			},
		}
		writeProvidersFixture(t, dataDir, []generation.Provider{
			{ID: "prov-target", Name: "目标", PresetID: "testsrc", SiteID: "main", APIKey: "key-old"},
			{ID: "prov-other", Name: "其他", BaseURL: "https://other.example.com/v1", APIKey: "other-key"},
		})
		writeProviderCacheFixture(t, dataDir, nil, map[string]any{
			"prov-other\x00model\x00voice_id": optionsEntryFixture("https://other.example.com/v1", "other-key"),
		})
		service := newTicket19Service(t, dataDir, func(reg *generation.Registry) {
			registerTestSourcePreset(t, reg, discoverer, nil)
		})
		type outcome struct {
			result generation.DiscoverModelsResult
			err    error
		}
		done := make(chan outcome, 1)
		go func() {
			result, err := service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{
				ProviderID: "prov-target", PresetID: "testsrc", SiteID: "main",
				APIKeyMode: generation.DraftAPIKeyModeStored,
			})
			done <- outcome{result: result, err: err}
		}()
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			t.Fatal("discovery request did not start")
		}
		mutate(service)
		close(release)
		select {
		case got := <-done:
			if !errors.Is(got.err, generation.ErrProviderChanged) {
				t.Fatalf("drift result = %#v, err=%v", got.result, got.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("drift discovery did not finish")
		}
		doc := readCacheDoc(t, dataDir)
		if _, ok := doc.Discovery["prov-target"]; ok {
			t.Fatalf("drifted discovery wrote cache: %#v", doc.Discovery)
		}
		if _, ok := doc.Options["prov-other\x00model\x00voice_id"]; !ok {
			t.Fatalf("drifted discovery dropped unrelated options: %#v", doc.Options)
		}
	}

	t.Run("key_rotation", func(t *testing.T) {
		runDrift(t, func(service *generation.Service) {
			mustUpdateProvider(t, service, generation.UpdateProviderInput{
				ID: "prov-target", Name: "目标", SiteID: "main", BaseURL: "",
				APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "key-rotated",
				Models: []generation.ProviderModelInput{},
			})
		})
	})
	t.Run("delete", func(t *testing.T) {
		runDrift(t, func(service *generation.Service) {
			noErr(t, service.DeleteProvider(ctx, "prov-target"))
		})
	})
}

func TestPingProviderDraftBoundariesAndZeroProbes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("zero_model_and_half_baked_custom", func(t *testing.T) {
		fake := testkit.NewMiniMaxFakeServer(t)
		service := newTestService(t, nil, t.TempDir())
		result, err := service.PingProvider(ctx, generation.PingProviderInput{
			PresetID: "", SiteID: "", BaseURL: fake.URL(),
			APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "",
		})
		noErr(t, err)
		if result.Status != generation.PingStatusUnsupported || len(result.Items) != 0 {
			t.Fatalf("custom zero-model ping = %#v", result)
		}
		half, err := service.PingProvider(ctx, generation.PingProviderInput{
			PresetID: "", SiteID: "", BaseURL: "https://relay.example.com/v1",
			APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "sk-empty",
			Models: []generation.DraftModelBindingInput{
				{ModelID: "half", NodeKind: generation.NodeKindVideo, Binding: "", Enabled: true},
				{ModelID: "bad", NodeKind: generation.NodeKindVideo, Binding: "bad/format", Enabled: true},
				{ModelID: "unknown", NodeKind: generation.NodeKindVideo, Binding: "model/ghost/missing", Enabled: true},
				{ModelID: "disabled", NodeKind: generation.NodeKindText, Binding: "llm/openai_chat", Enabled: false},
			},
		})
		noErr(t, err)
		if half.Status != generation.PingStatusUnsupported || len(half.Items) != 0 {
			t.Fatalf("half-baked ping = %#v", half)
		}
		if len(fake.Requests("")) != 0 {
			t.Fatalf("zero-probe ping sent requests: %#v", fake.Requests(""))
		}
	})

	t.Run("same_as_minimax_does_not_borrow_provider_probe", func(t *testing.T) {
		fake := testkit.NewMiniMaxFakeServer(t)
		service := newTestService(t, nil, t.TempDir())
		result, err := service.PingProvider(ctx, generation.PingProviderInput{
			PresetID: "", SiteID: "", BaseURL: fake.URL(),
			APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "sk-relay",
			Models: []generation.DraftModelBindingInput{{
				ModelID: "custom-h3", NodeKind: generation.NodeKindVideo,
				Binding: "model/minimax/MiniMax-H3", Enabled: true,
			}},
		})
		noErr(t, err)
		if result.Status != generation.PingStatusUnsupported || len(result.Items) != 0 || len(fake.Requests("")) != 0 {
			t.Fatalf("same-as ping = %#v requests=%#v", result, fake.Requests(""))
		}
	})

	t.Run("cleared_key_inline_empty_never_reads_stored_key", func(t *testing.T) {
		fake := testkit.NewMiniMaxFakeServer(t)
		service := newTestService(t, nil, t.TempDir())
		saved := mustCreateProvider(t, service, generation.CreateProviderInput{
			Name: "清空密钥", PresetID: "minimax", BaseURL: fake.URL(), APIKey: "stored-secret-key",
		})
		stored, err := service.PingProvider(ctx, generation.PingProviderInput{
			ProviderID: saved.ID, PresetID: "minimax", BaseURL: fake.URL(),
			APIKeyMode: generation.DraftAPIKeyModeStored,
		})
		noErr(t, err)
		if stored.Status != generation.PingStatusPassed || len(stored.Items) != 1 {
			t.Fatalf("stored ping = %#v", stored)
		}
		requests := fake.Requests("/v1/get_voice")
		if len(requests) != 1 || requests[0].Auth != "Bearer stored-secret-key" {
			t.Fatalf("stored ping requests = %#v", requests)
		}
		fake.ResetRequests()
		cleared, err := service.PingProvider(ctx, generation.PingProviderInput{
			ProviderID: saved.ID, PresetID: "minimax", BaseURL: fake.URL(),
			APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "",
		})
		noErr(t, err)
		if cleared.Status != generation.PingStatusPassed || len(cleared.Items) != 1 {
			t.Fatalf("cleared ping = %#v", cleared)
		}
		requests = fake.Requests("/v1/get_voice")
		if len(requests) != 1 || requests[0].Auth != "" {
			t.Fatalf("cleared ping reused stored key: %#v", requests)
		}
	})

	t.Run("ignores_task_lock_and_empty_key_allowed", func(t *testing.T) {
		fake := testkit.NewMiniMaxFakeServer(t)
		store := newTaskStore(t)
		service := newRegisteredService(t, store, testkit.NewChanges(t), t.TempDir())
		saved := mustCreateProvider(t, service, generation.CreateProviderInput{
			Name: "任务锁定", PresetID: "minimax", BaseURL: fake.URL(), APIKey: "lock-key",
		})
		insertTask(t, store, "task-running", saved.ID, "running")
		result, err := service.PingProvider(ctx, generation.PingProviderInput{
			ProviderID: saved.ID, PresetID: "minimax", BaseURL: fake.URL(),
			APIKeyMode: generation.DraftAPIKeyModeStored,
		})
		noErr(t, err)
		if result.Status != generation.PingStatusPassed {
			t.Fatalf("locked provider ping = %#v", result)
		}
	})
}

func TestPingProviderProbeDedupConcurrencyAndStatuses(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("llm_probe_key_dedup", func(t *testing.T) {
		var requests atomic.Int32
		var authHeader atomic.Value
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/models" {
				http.NotFound(w, r)
				return
			}
			requests.Add(1)
			authHeader.Store(r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[]}`))
		}))
		t.Cleanup(server.Close)
		service := newTestService(t, nil, t.TempDir())
		result, err := service.PingProvider(ctx, generation.PingProviderInput{
			PresetID: "", SiteID: "", BaseURL: server.URL + "/v1",
			APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "sk-llm-key",
			Models: []generation.DraftModelBindingInput{
				{ModelID: "chat-a", NodeKind: generation.NodeKindText, Binding: "llm/openai_chat", Enabled: true},
				{ModelID: "responses-b", NodeKind: generation.NodeKindText, Binding: "llm/openai_responses", Enabled: true},
				{ModelID: "disabled-c", NodeKind: generation.NodeKindText, Binding: "llm/anthropic_messages", Enabled: false},
				{ModelID: "half-d", NodeKind: generation.NodeKindText, Binding: "", Enabled: true},
			},
		})
		noErr(t, err)
		if result.Status != generation.PingStatusPassed || len(result.Items) != 1 ||
			result.Items[0].ProbeKey != "llm:openai_models" || result.Items[0].Label != "OpenAI Models" ||
			result.Items[0].Status != generation.PingStatusPassed {
			t.Fatalf("dedup ping = %#v", result)
		}
		if requests.Load() != 1 || authHeader.Load() != "Bearer sk-llm-key" {
			t.Fatalf("dedup requests=%d auth=%v", requests.Load(), authHeader.Load())
		}
	})

	t.Run("concurrent_limit_four_and_status_aggregation", func(t *testing.T) {
		started := make(chan string, 6)
		release := make(chan struct{})
		var active atomic.Int32
		var maxActive atomic.Int32
		dataDir := t.TempDir()
		service := newTicket19Service(t, dataDir, func(reg *generation.Registry) {
			for index := 1; index <= 6; index++ {
				key := fmt.Sprintf("test:p%d", index)
				label := fmt.Sprintf("Probe %d", index)
				protocol := &testMediaProtocol{
					spec: generation.MediaProtocolSpec{
						Namespace: "test", NamespaceName: "Test", ProtocolID: fmt.Sprintf("p%d", index),
						DisplayName: label, NodeKind: generation.NodeKindVideo,
					},
					probeKey: key, probeLabel: label,
					probe: func(context.Context, generation.Connection) generation.ProbeResult {
						current := active.Add(1)
						for {
							highest := maxActive.Load()
							if current <= highest || maxActive.CompareAndSwap(highest, current) {
								break
							}
						}
						started <- key
						<-release
						active.Add(-1)
						return generation.ProbeResult{Status: generation.ProbeStatusPassed}
					},
				}
				noErr(t, reg.RegisterMediaProtocol(protocol))
			}
		})
		models := make([]generation.DraftModelBindingInput, 0, 6)
		for index := 1; index <= 6; index++ {
			models = append(models, generation.DraftModelBindingInput{
				ModelID: fmt.Sprintf("model-%d", index), NodeKind: generation.NodeKindVideo,
				Binding: fmt.Sprintf("protocol/test/p%d", index), Enabled: true,
			})
		}
		type outcome struct {
			result generation.PingResult
			err    error
		}
		done := make(chan outcome, 1)
		go func() {
			result, err := service.PingProvider(ctx, generation.PingProviderInput{
				PresetID: "", SiteID: "", BaseURL: "https://relay.example.com/v1",
				APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "relay-key", Models: models,
			})
			done <- outcome{result: result, err: err}
		}()
		for index := 0; index < 4; index++ {
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("probes did not start concurrently")
			}
		}
		select {
		case extra := <-started:
			t.Fatalf("more than four probes started concurrently: %s", extra)
		default:
		}
		if maxActive.Load() != 4 {
			t.Fatalf("max active probes = %d", maxActive.Load())
		}
		close(release)
		var got outcome
		select {
		case got = <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("ping did not finish")
		}
		noErr(t, got.err)
		if got.result.Status != generation.PingStatusPassed || len(got.result.Items) != 6 {
			t.Fatalf("concurrent ping = %#v", got.result)
		}
		for index, item := range got.result.Items {
			wantKey := fmt.Sprintf("test:p%d", index+1)
			if item.ProbeKey != wantKey || item.Status != generation.PingStatusPassed {
				t.Fatalf("item[%d] = %#v", index, item)
			}
		}

		statusDir := t.TempDir()
		statusService := newTicket19Service(t, statusDir, func(reg *generation.Registry) {
			statuses := []struct {
				key    string
				status generation.ProbeStatus
				err    error
			}{
				{key: "status:passed", status: generation.ProbeStatusPassed},
				{key: "status:failed", status: generation.ProbeStatusFailed, err: platform.NewAppError("probe_denied", map[string]string{"detail": "leaked secret-key"})},
				{key: "status:unsupported", status: generation.ProbeStatusUnsupported},
			}
			for index, entry := range statuses {
				entry := entry
				noErr(t, reg.RegisterMediaProtocol(&testMediaProtocol{
					spec: generation.MediaProtocolSpec{
						Namespace: "status", NamespaceName: "Status", ProtocolID: fmt.Sprintf("s%d", index),
						DisplayName: entry.key, NodeKind: generation.NodeKindVideo,
					},
					probeKey: entry.key, probeLabel: entry.key,
					probe: func(context.Context, generation.Connection) generation.ProbeResult {
						return generation.ProbeResult{Status: entry.status, Error: entry.err}
					},
				}))
			}
		})
		mixed, err := statusService.PingProvider(ctx, generation.PingProviderInput{
			PresetID: "", SiteID: "", BaseURL: "https://relay.example.com/v1",
			APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "secret-key",
			Models: []generation.DraftModelBindingInput{
				{ModelID: "m1", NodeKind: generation.NodeKindVideo, Binding: "protocol/status/s0", Enabled: true},
				{ModelID: "m2", NodeKind: generation.NodeKindVideo, Binding: "protocol/status/s1", Enabled: true},
				{ModelID: "m3", NodeKind: generation.NodeKindVideo, Binding: "protocol/status/s2", Enabled: true},
			},
		})
		noErr(t, err)
		if mixed.Status != generation.PingStatusPartial || len(mixed.Items) != 3 ||
			mixed.Items[0].Status != generation.PingStatusPassed ||
			mixed.Items[1].Status != generation.PingStatusFailed || mixed.Items[1].Error == nil ||
			mixed.Items[1].Error.Code != "probe_denied" ||
			mixed.Items[1].Error.Params["detail"] != "leaked [REDACTED]" ||
			mixed.Items[2].Status != generation.PingStatusUnsupported {
			t.Fatalf("mixed ping = %#v", mixed)
		}
		failedOnly, err := statusService.PingProvider(ctx, generation.PingProviderInput{
			PresetID: "", SiteID: "", BaseURL: "https://relay.example.com/v1",
			APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "secret-key",
			Models: []generation.DraftModelBindingInput{
				{ModelID: "m2", NodeKind: generation.NodeKindVideo, Binding: "protocol/status/s1", Enabled: true},
			},
		})
		noErr(t, err)
		if failedOnly.Status != generation.PingStatusFailed || len(failedOnly.Items) != 1 {
			t.Fatalf("failed-only ping = %#v", failedOnly)
		}
		unsupportedOnly, err := statusService.PingProvider(ctx, generation.PingProviderInput{
			PresetID: "", SiteID: "", BaseURL: "https://relay.example.com/v1",
			APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "secret-key",
			Models: []generation.DraftModelBindingInput{
				{ModelID: "m3", NodeKind: generation.NodeKindVideo, Binding: "protocol/status/s2", Enabled: true},
			},
		})
		noErr(t, err)
		if unsupportedOnly.Status != generation.PingStatusUnsupported || len(unsupportedOnly.Items) != 1 ||
			unsupportedOnly.Items[0].Status != generation.PingStatusUnsupported {
			t.Fatalf("unsupported-only ping = %#v", unsupportedOnly)
		}
	})
}

func TestPingProviderLoopbackGuardPreservesStructuredError(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	// TestMain 开启全局 loopback guard 时，回环地址仍可访问；用外部地址验证被拦截且错误码保留
	result, err := service.PingProvider(ctx, generation.PingProviderInput{
		PresetID: "", SiteID: "", BaseURL: "https://remote.example.com/v1",
		APIKeyMode: generation.DraftAPIKeyModeInline, APIKey: "sk-guard",
		Models: []generation.DraftModelBindingInput{
			{ModelID: "writer", NodeKind: generation.NodeKindText, Binding: "llm/openai_chat", Enabled: true},
		},
	})
	noErr(t, err)
	if result.Status != generation.PingStatusFailed || len(result.Items) != 1 ||
		result.Items[0].Status != generation.PingStatusFailed || result.Items[0].Error == nil ||
		result.Items[0].Error.Code != platform.ErrLoopbackOnly.Code {
		t.Fatalf("loopback guarded ping = %#v", result)
	}
	if strings.Contains(fmt.Sprintf("%#v", result), "sk-guard") {
		t.Fatalf("ping error leaked api key: %#v", result)
	}
}
