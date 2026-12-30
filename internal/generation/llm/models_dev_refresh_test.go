package llm_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
)

const modelsDevFixture = `{
  "aaa-gateway": {
    "npm": "@ai-sdk/openai-compatible",
    "models": {
      "deepseek-flash": {"id":"deepseek-flash","name":"Gateway DeepSeek","reasoning":false,"modalities":{"input":["text"],"output":["text"]},"limit":{"output":1000}},
      "openai/gpt-6.3-astra": {"id":"openai/gpt-6.3-astra","name":"Gateway Astra","attachment":true,"reasoning":false,"modalities":{"input":["text","image"],"output":["text"]},"limit":{"output":4096}},
      "image-only": {"id":"image-only","name":"Image Only","modalities":{"input":["text"],"output":["image"]},"limit":{"output":100}},
      "shared-model": {"id":"shared-model","name":"AAA Shared","reasoning":false,"modalities":{"input":["text"],"output":["text"]},"limit":{"output":2048}}
    }
  },
  "zzz-gateway": {
    "npm": "@ai-sdk/anthropic",
    "models": {
      "shared-model": {"id":"shared-model","name":"ZZZ Shared","reasoning":false,"modalities":{"input":["text"],"output":["text"]},"limit":{"output":4096}}
    }
  },
  "alibaba": {
    "npm": "@ai-sdk/openai-compatible",
    "models": {
      "glm-5.4": {"id":"glm-5.4","name":"Alibaba GLM-5.4","reasoning":true,"reasoning_options":[{"type":"toggle"},{"type":"effort","values":["low","high"]}],"modalities":{"input":["text"],"output":["text"]},"limit":{"output":65536}},
      "qwen4-max": {"id":"qwen4-max","name":"Qwen4 Max","reasoning":true,"reasoning_options":[{"type":"effort","values":["xhigh","none","low","high","high","default"],"default":"high"}],"modalities":{"input":["text"],"output":["text"]},"limit":{"output":262144}}
    }
  },
  "zai": {
    "npm": "@ai-sdk/openai-compatible",
    "models": {
      "glm-5.4": {"id":"glm-5.4","name":"GLM-5.4 Official","reasoning":true,"reasoning_options":[{"type":"effort","values":["max","low","high"]}],"modalities":{"input":["text"],"output":["text"]},"limit":{"output":131072}}
    }
  },
  "deepseek": {
    "npm": "@ai-sdk/openai-compatible",
    "models": {
      "deepseek-flash": {"id":"deepseek-flash","name":"DeepSeek Flash Official","reasoning":true,"reasoning_options":[{"type":"toggle"},{"type":"effort","values":["max","low","high","low"],"default":"high"}],"modalities":{"input":["text"],"output":["text"]},"limit":{"output":393216}}
    }
  },
  "openai": {
    "npm": "@ai-sdk/openai",
    "models": {
      "gpt-6.3-astra": {"id":"gpt-6.3-astra","name":"GPT-6.3 Astra Official","attachment":true,"reasoning":true,"reasoning_options":[{"type":"effort","values":["high","low","medium","xhigh","max"],"default":"medium"}],"modalities":{"input":["text","image"],"output":["text"]},"limit":{"output":128000}},
      "fresh-model": {"id":"fresh-model","name":"Fresh Model","provider":{"npm":"@ai-sdk/google"},"reasoning":true,"reasoning_options":[{"type":"effort","values":["none","minimal","low"],"default":"none"}],"modalities":{"input":["text"],"output":["text"]},"limit":{"output":8192}}
    }
  }
}`

func waitChan(t *testing.T, channel <-chan struct{}, label string) {
	t.Helper()
	select {
	case <-channel:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for %s", label)
	}
}

func TestModelsDevRefreshPersistsCacheAndResolvesConflicts(t *testing.T) {
	t.Parallel()
	var requestCount atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	var signaled atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet {
			writer.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if requestCount.Add(1) == 1 {
			if signaled.CompareAndSwap(false, true) {
				close(started)
			}
			<-release
		}
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, modelsDevFixture)
	}))
	defer server.Close()

	fixedNow := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	dataDir := t.TempDir()
	reg := generation.NewRegistry()
	catalog, err := llm.Register(reg, llm.Options{
		DataDir:      dataDir,
		HTTPClient:   server.Client(),
		ModelsDevURL: server.URL,
		Now:          func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	if _, found := catalog.LookupTextModel("fresh-model"); found {
		t.Fatal("fresh-model found before refresh")
	}
	if _, source, found := catalog.LookupExactTextModel("gpt-4o"); !found || source != generation.TextCatalogSourceEmbedded {
		t.Fatalf("embedded source before refresh: found=%v source=%q", found, source)
	}

	catalog.RefreshAsync(context.Background())
	waitChan(t, started, "models.dev refresh request")
	if _, found := catalog.LookupTextModel("fresh-model"); found {
		t.Fatal("fresh-model found while refresh request still blocked")
	}
	close(release)
	if err := catalog.Refresh(context.Background()); err != nil {
		t.Fatalf("synchronize refresh: %v", err)
	}
	if got := requestCount.Load(); got != 1 {
		t.Fatalf("requests = %d, want 1", got)
	}

	fresh, found := catalog.LookupTextModel("fresh-model")
	wantFresh := generation.TextModelMetadata{
		CanonicalID: "fresh-model",
		DisplayName: "Fresh Model",
		Vision:      false,
		Reasoning:   true,
		SupportedEfforts: []generation.ReasoningEffort{
			generation.ReasoningEffortOff,
			generation.ReasoningEffortMinimal,
			generation.ReasoningEffortLow,
		},
		DefaultEffort:   generation.ReasoningEffortOff,
		MaxOutputTokens: 8192,
		DefaultProtocol: generation.BindingLLMGoogleGemini,
	}
	if !found || !reflect.DeepEqual(fresh, wantFresh) {
		t.Fatalf("fresh-model = %+v found=%v, want %+v", fresh, found, wantFresh)
	}
	if _, source, found := catalog.LookupExactTextModel("fresh-model"); !found || source != generation.TextCatalogSourceOnline {
		t.Fatalf("refreshed source: found=%v source=%q", found, source)
	}

	official, found := catalog.LookupTextModel("deepseek-flash")
	wantDeepSeek := generation.TextModelMetadata{
		CanonicalID: "deepseek-flash",
		DisplayName: "DeepSeek Flash Official",
		Vision:      false,
		Reasoning:   true,
		SupportedEfforts: []generation.ReasoningEffort{
			generation.ReasoningEffortOff,
			generation.ReasoningEffortLow,
			generation.ReasoningEffortHigh,
			generation.ReasoningEffortMax,
		},
		DefaultEffort:   generation.ReasoningEffortHigh,
		MaxOutputTokens: 393216,
		DefaultProtocol: generation.BindingLLMOpenAIChat,
	}
	if !found || !reflect.DeepEqual(official, wantDeepSeek) {
		t.Fatalf("deepseek-flash = %+v found=%v, want %+v", official, found, wantDeepSeek)
	}

	// 验证原厂 openai 胜过带前缀的中转站 openai/gpt-6.3-astra，且强制思考不含 off
	astra, found := catalog.LookupTextModel("openai/gpt-6.3-astra")
	wantAstra := generation.TextModelMetadata{
		CanonicalID: "gpt-6.3-astra",
		DisplayName: "GPT-6.3 Astra Official",
		Vision:      true,
		Reasoning:   true,
		SupportedEfforts: []generation.ReasoningEffort{
			generation.ReasoningEffortLow,
			generation.ReasoningEffortMedium,
			generation.ReasoningEffortHigh,
			generation.ReasoningEffortXHigh,
			generation.ReasoningEffortMax,
		},
		DefaultEffort:   generation.ReasoningEffortMedium,
		MaxOutputTokens: 128000,
		DefaultProtocol: generation.BindingLLMOpenAIResponses,
	}
	if !found || !reflect.DeepEqual(astra, wantAstra) {
		t.Fatalf("openai/gpt-6.3-astra = %+v found=%v, want %+v", astra, found, wantAstra)
	}

	// 验证 zai 原厂优先于 alibaba 转售条目
	glm, found := catalog.LookupTextModel("glm-5.4")
	wantGLM := generation.TextModelMetadata{
		CanonicalID: "glm-5.4",
		DisplayName: "GLM-5.4 Official",
		Vision:      false,
		Reasoning:   true,
		SupportedEfforts: []generation.ReasoningEffort{
			generation.ReasoningEffortLow,
			generation.ReasoningEffortHigh,
			generation.ReasoningEffortMax,
		},
		MaxOutputTokens: 131072,
		DefaultProtocol: generation.BindingLLMOpenAIChat,
	}
	if !found || !reflect.DeepEqual(glm, wantGLM) {
		t.Fatalf("glm-5.4 = %+v found=%v, want %+v", glm, found, wantGLM)
	}

	qwen, found := catalog.LookupTextModel("qwen4-max")
	wantQwen := generation.TextModelMetadata{
		CanonicalID: "qwen4-max",
		DisplayName: "Qwen4 Max",
		Vision:      false,
		Reasoning:   true,
		SupportedEfforts: []generation.ReasoningEffort{
			generation.ReasoningEffortOff,
			generation.ReasoningEffortLow,
			generation.ReasoningEffortHigh,
			generation.ReasoningEffortXHigh,
		},
		DefaultEffort:   generation.ReasoningEffortHigh,
		MaxOutputTokens: 262144,
		DefaultProtocol: generation.BindingLLMOpenAIChat,
	}
	if !found || !reflect.DeepEqual(qwen, wantQwen) {
		t.Fatalf("qwen4-max = %+v found=%v, want %+v", qwen, found, wantQwen)
	}

	shared, found := catalog.LookupTextModel("shared-model")
	if !found || shared.CanonicalID != "shared-model" || shared.DisplayName != "AAA Shared" ||
		shared.MaxOutputTokens != 2048 || shared.DefaultProtocol != generation.BindingLLMOpenAIChat {
		t.Fatalf("shared-model = %+v", shared)
	}
	if _, found := catalog.LookupTextModel("image-only"); found {
		t.Fatal("image-only output model should be excluded")
	}

	cachePath := filepath.Join(dataDir, "models_dev_cache.json")
	info, err := os.Stat(cachePath)
	if err != nil {
		t.Fatalf("stat cache: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("cache mode = %o, want 600", info.Mode().Perm())
	}
	compact, err := llm.CompactModelsDevRawJSON([]byte(modelsDevFixture))
	if err != nil {
		t.Fatalf("compact fixture: %v", err)
	}
	cacheData, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatalf("read cache: %v", err)
	}
	var cacheFile, compactedFile struct {
		SchemaVersion int            `json:"schema_version"`
		Models        map[string]any `json:"models"`
	}
	if err := json.Unmarshal(cacheData, &cacheFile); err != nil {
		t.Fatalf("decode cache: %v", err)
	}
	if err := json.Unmarshal(compact, &compactedFile); err != nil {
		t.Fatalf("decode compacted: %v", err)
	}
	if cacheFile.SchemaVersion != 1 || compactedFile.SchemaVersion != 1 {
		t.Fatalf("schema_version cache=%d compacted=%d, want 1", cacheFile.SchemaVersion, compactedFile.SchemaVersion)
	}
	if !reflect.DeepEqual(cacheFile.Models, compactedFile.Models) {
		t.Fatalf("runtime refresh cache and CompactModelsDevRawJSON diverged:\ncache=%+v\ncompact=%+v", cacheFile.Models, compactedFile.Models)
	}

	freshCatalogReg := generation.NewRegistry()
	freshCatalog, err := llm.Register(freshCatalogReg, llm.Options{
		DataDir:      dataDir,
		HTTPClient:   server.Client(),
		ModelsDevURL: server.URL,
		Now:          func() time.Time { return fixedNow.Add(time.Hour) },
	})
	if err != nil {
		t.Fatalf("register fresh catalog: %v", err)
	}
	persistedAstra, found := freshCatalog.LookupTextModel("gpt-6.3-astra")
	if !found || !reflect.DeepEqual(persistedAstra, wantAstra) {
		t.Fatalf("persisted gpt-6.3-astra = %+v found=%v, want %+v", persistedAstra, found, wantAstra)
	}
	if _, source, found := freshCatalog.LookupExactTextModel("gpt-6.3-astra"); !found || source != generation.TextCatalogSourceOnline {
		t.Fatalf("persisted cache source: found=%v source=%q", found, source)
	}
	if err := freshCatalog.Refresh(context.Background()); err != nil {
		t.Fatalf("refresh within 24h: %v", err)
	}
	if got := requestCount.Load(); got != 1 {
		t.Fatalf("requests within 24h = %d, want 1", got)
	}

	staleReg := generation.NewRegistry()
	staleCatalog, err := llm.Register(staleReg, llm.Options{
		DataDir:      dataDir,
		HTTPClient:   server.Client(),
		ModelsDevURL: server.URL,
		Now:          func() time.Time { return fixedNow.Add(25 * time.Hour) },
	})
	if err != nil {
		t.Fatalf("register stale catalog: %v", err)
	}
	if err := staleCatalog.Refresh(context.Background()); err != nil {
		t.Fatalf("refresh after 24h: %v", err)
	}
	if got := requestCount.Load(); got != 2 {
		t.Fatalf("requests after 24h = %d, want 2", got)
	}
}

func TestModelsDevRefreshFailureKeepsExistingIndex(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(writer, `{"error":"boom"}`)
	}))
	defer server.Close()
	dataDir := t.TempDir()
	reg := generation.NewRegistry()
	catalog, err := llm.Register(reg, llm.Options{
		DataDir:      dataDir,
		HTTPClient:   server.Client(),
		ModelsDevURL: server.URL,
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	if err := catalog.Refresh(context.Background()); err == nil {
		t.Fatal("refresh against 500 should fail")
	}
	if metadata, found := catalog.LookupTextModel("gpt-4o"); !found || metadata.DisplayName != "GPT-4o" {
		t.Fatalf("embedded snapshot lost after failed refresh: %+v found=%v", metadata, found)
	}
	if _, source, found := catalog.LookupExactTextModel("gpt-4o"); !found || source != generation.TextCatalogSourceEmbedded {
		t.Fatalf("failed refresh source: found=%v source=%q", found, source)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "models_dev_cache.json")); !os.IsNotExist(err) {
		t.Fatalf("cache should not be written on failed refresh, stat err=%v", err)
	}
}

func TestModelsDevRefreshOnRefreshedCallbackContract(t *testing.T) {
	t.Parallel()
	var requestCount atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet {
			writer.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		requestCount.Add(1)
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, modelsDevFixture)
	}))
	defer server.Close()

	fixedNow := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	dataDir := t.TempDir()
	reg := generation.NewRegistry()
	catalog, err := llm.Register(reg, llm.Options{
		DataDir:      dataDir,
		HTTPClient:   server.Client(),
		ModelsDevURL: server.URL,
		Now:          func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	callbackStarted := make(chan struct{})
	releaseCallback := make(chan struct{})
	callbackResult := make(chan string, 1)
	catalog.SetOnRefreshed(func() {
		lookup := make(chan string, 1)
		go func() {
			metadata, source, found := catalog.LookupExactTextModel("fresh-model")
			lookup <- fmt.Sprintf("found=%v source=%s max=%d", found, source, metadata.MaxOutputTokens)
		}()
		select {
		case result := <-lookup:
			callbackResult <- result
		case <-time.After(2 * time.Second):
			callbackResult <- "lookup blocked"
		}
		close(callbackStarted)
		<-releaseCallback
	})
	refreshResult := make(chan error, 1)
	go func() { refreshResult <- catalog.Refresh(context.Background()) }()
	waitChan(t, callbackStarted, "onRefreshed callback")

	lookupWhileBlocked := make(chan string, 1)
	go func() {
		_, source, found := catalog.LookupExactTextModel("fresh-model")
		lookupWhileBlocked <- fmt.Sprintf("found=%v source=%s", found, source)
	}()
	select {
	case got := <-lookupWhileBlocked:
		if got != "found=true source=online" {
			t.Fatalf("lookup while callback running = %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("LookupExactTextModel blocked while onRefreshed running; catalog.mu still held")
	}

	secondRefresh := make(chan error, 1)
	go func() { secondRefresh <- catalog.Refresh(context.Background()) }()
	select {
	case <-secondRefresh:
		t.Fatal("concurrent Refresh returned before onRefreshed finished")
	case <-time.After(50 * time.Millisecond):
	}
	close(releaseCallback)
	select {
	case err := <-refreshResult:
		if err != nil {
			t.Fatalf("refresh: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("refresh did not return after callback released")
	}
	select {
	case err := <-secondRefresh:
		if err != nil {
			t.Fatalf("second refresh: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("singleflight waiter did not return")
	}
	if got := <-callbackResult; got != "found=true source=online max=8192" {
		t.Fatalf("callback observed %q", got)
	}
	if got := requestCount.Load(); got != 1 {
		t.Fatalf("requests = %d, want 1", got)
	}

	skipReg := generation.NewRegistry()
	skipCatalog, err := llm.Register(skipReg, llm.Options{
		DataDir:      dataDir,
		HTTPClient:   server.Client(),
		ModelsDevURL: server.URL,
		Now:          func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("register skip catalog: %v", err)
	}
	var skipCalls atomic.Int32
	skipCatalog.SetOnRefreshed(func() { skipCalls.Add(1) })
	if err := skipCatalog.Refresh(context.Background()); err != nil {
		t.Fatalf("skip refresh: %v", err)
	}
	if got := skipCalls.Load(); got != 0 {
		t.Fatalf("onRefreshed calls on cache hit = %d, want 0", got)
	}

	failingServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusInternalServerError)
	}))
	defer failingServer.Close()
	failReg := generation.NewRegistry()
	failCatalog, err := llm.Register(failReg, llm.Options{
		DataDir:      t.TempDir(),
		HTTPClient:   failingServer.Client(),
		ModelsDevURL: failingServer.URL,
	})
	if err != nil {
		t.Fatalf("register failing catalog: %v", err)
	}
	var failCalls atomic.Int32
	failCatalog.SetOnRefreshed(func() { failCalls.Add(1) })
	if err := failCatalog.Refresh(context.Background()); err == nil {
		t.Fatal("failing refresh should return error")
	}
	if got := failCalls.Load(); got != 0 {
		t.Fatalf("onRefreshed calls on failed refresh = %d, want 0", got)
	}
}

func TestModelsDevSetOnRefreshedConcurrentWithRefresh(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		once.Do(func() { close(started) })
		<-release
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, modelsDevFixture)
	}))
	defer server.Close()
	reg := generation.NewRegistry()
	catalog, err := llm.Register(reg, llm.Options{
		DataDir:      t.TempDir(),
		HTTPClient:   server.Client(),
		ModelsDevURL: server.URL,
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	var callbackCalls atomic.Int32
	done := make(chan error, 1)
	go func() { done <- catalog.Refresh(context.Background()) }()
	waitChan(t, started, "refresh request")
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for index := 0; ; index++ {
			select {
			case <-stop:
				return
			default:
			}
			if index%2 == 0 {
				catalog.SetOnRefreshed(func() { callbackCalls.Add(1) })
			} else {
				catalog.SetOnRefreshed(nil)
			}
		}
	}()
	close(release)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("refresh: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("refresh did not return")
	}
	close(stop)
	wg.Wait()
	if got := callbackCalls.Load(); got > 1 {
		t.Fatalf("onRefreshed calls = %d, want <= 1", got)
	}
}

func TestModelsDevAbnormalCacheFallsBackToSnapshot(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		content string
	}{
		{
			name:    "missing schema version",
			content: `{"fetched_at":"2026-12-17T12:00:00Z","models":{"broken":{"id":"broken","name":"Broken","max_output_tokens":1}}}`,
		},
		{
			name:    "wrong schema version",
			content: `{"schema_version":2,"fetched_at":"2026-12-17T12:00:00Z","models":{"broken":{"id":"broken","name":"Broken","max_output_tokens":1}}}`,
		},
		{
			name:    "empty name",
			content: `{"schema_version":1,"fetched_at":"2026-12-17T12:00:00Z","models":{"broken":{"id":"broken","name":"","max_output_tokens":1}}}`,
		},
		{
			name:    "invalid supported effort",
			content: `{"schema_version":1,"fetched_at":"2026-12-17T12:00:00Z","models":{"broken":{"id":"broken","name":"Broken","reasoning":true,"supported_efforts":["turbo"],"max_output_tokens":1}}}`,
		},
		{
			name:    "invalid default effort",
			content: `{"schema_version":1,"fetched_at":"2026-12-17T12:00:00Z","models":{"broken":{"id":"broken","name":"Broken","reasoning":true,"default_effort":"turbo","max_output_tokens":1}}}`,
		},
		{
			name:    "invalid default protocol",
			content: `{"schema_version":1,"fetched_at":"2026-12-17T12:00:00Z","models":{"broken":{"id":"broken","name":"Broken","max_output_tokens":1,"default_protocol":"llm/unknown"}}}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dataDir := t.TempDir()
			cachePath := filepath.Join(dataDir, "models_dev_cache.json")
			if err := os.WriteFile(cachePath, []byte(tc.content), 0o600); err != nil {
				t.Fatalf("write cache: %v", err)
			}
			catalog := llm.NewModelsDevCatalog(dataDir)
			if metadata, found := catalog.LookupTextModel("gpt-4o"); !found || metadata.DisplayName != "GPT-4o" {
				t.Fatalf("gpt-4o after abnormal cache = %+v found=%v", metadata, found)
			}
		})
	}
}

func TestModelsDevLegacyCacheRejectedAndRefreshedOnline(t *testing.T) {
	t.Parallel()
	var requestCount atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet {
			writer.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		requestCount.Add(1)
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, modelsDevFixture)
	}))
	defer server.Close()

	fixedNow := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	dataDir := t.TempDir()
	cachePath := filepath.Join(dataDir, "models_dev_cache.json")
	legacy := `{"fetched_at":"2026-12-17T12:00:00Z","models":{"legacy-only":{"id":"legacy-only","name":"Legacy Only","max_output_tokens":16}}}`
	if err := os.WriteFile(cachePath, []byte(legacy), 0o600); err != nil {
		t.Fatalf("write legacy cache: %v", err)
	}

	reg := generation.NewRegistry()
	catalog, err := llm.Register(reg, llm.Options{
		DataDir:      dataDir,
		HTTPClient:   server.Client(),
		ModelsDevURL: server.URL,
		Now:          func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	if _, source, found := catalog.LookupExactTextModel("legacy-only"); found {
		t.Fatalf("legacy cache accepted: found=%v source=%q", found, source)
	}
	if metadata, source, found := catalog.LookupExactTextModel("gpt-4o"); !found || source != generation.TextCatalogSourceEmbedded || metadata.DisplayName != "GPT-4o" {
		t.Fatalf("embedded fallback after legacy cache = %+v source=%q found=%v", metadata, source, found)
	}
	if err := catalog.Refresh(context.Background()); err != nil {
		t.Fatalf("refresh after legacy cache rejection: %v", err)
	}
	if got := requestCount.Load(); got != 1 {
		t.Fatalf("refresh requests = %d, want 1", got)
	}
	if _, source, found := catalog.LookupExactTextModel("fresh-model"); !found || source != generation.TextCatalogSourceOnline {
		t.Fatalf("online refresh after legacy cache: found=%v source=%q", found, source)
	}

	raw, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatalf("read rewritten cache: %v", err)
	}
	var rewritten struct {
		SchemaVersion int            `json:"schema_version"`
		Models        map[string]any `json:"models"`
	}
	if err := json.Unmarshal(raw, &rewritten); err != nil {
		t.Fatalf("decode rewritten cache: %v", err)
	}
	if rewritten.SchemaVersion != 1 {
		t.Fatalf("rewritten schema_version = %d, want 1", rewritten.SchemaVersion)
	}
	if _, ok := rewritten.Models["fresh-model"]; !ok {
		t.Fatalf("rewritten cache missing fresh-model: %+v", rewritten.Models)
	}
	if _, ok := rewritten.Models["legacy-only"]; ok {
		t.Fatalf("rewritten cache kept legacy-only: %+v", rewritten.Models)
	}

	reloaded := llm.NewModelsDevCatalog(dataDir)
	if _, source, found := reloaded.LookupExactTextModel("fresh-model"); !found || source != generation.TextCatalogSourceOnline {
		t.Fatalf("reloaded rewritten cache: found=%v source=%q", found, source)
	}
}
