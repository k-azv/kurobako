package llm_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
)

const modelsDevFixture = `{
  "aaa-gateway": {
    "models": {
      "deepseek-v3.2": {"id":"deepseek-v3.2","name":"Gateway DeepSeek","reasoning":false,"modalities":{"input":["text"],"output":["text"]},"limit":{"output":1000}},
      "gpt-5": {"id":"gpt-5","name":"Gateway GPT","attachment":true,"reasoning":false,"modalities":{"input":["text","image"],"output":["text"]},"limit":{"output":4096}},
      "image-only": {"id":"image-only","name":"Image Only","modalities":{"input":["text"],"output":["image"]},"limit":{"output":100}},
      "shared-model": {"id":"shared-model","name":"AAA Shared","reasoning":false,"modalities":{"input":["text"],"output":["text"]},"limit":{"output":2048}}
    }
  },
  "zzz-gateway": {
    "models": {
      "shared-model": {"id":"shared-model","name":"ZZZ Shared","reasoning":false,"modalities":{"input":["text"],"output":["text"]},"limit":{"output":4096}}
    }
  },
  "deepseek": {
    "models": {
      "deepseek-v3.2": {"id":"deepseek-v3.2","name":"DeepSeek V3.2 Official","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"output":65536}}
    }
  },
  "openai": {
    "models": {
      "gpt-5": {"id":"gpt-5","name":"GPT-5 Official","attachment":true,"reasoning":true,"modalities":{"input":["text","image"],"output":["text"]},"limit":{"output":128000}},
      "fresh-model": {"id":"fresh-model","name":"Fresh Model","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"output":8192}}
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
	if !found || fresh != (generation.TextModelMetadata{DisplayName: "Fresh Model", Vision: false, Reasoning: true, MaxOutputTokens: 8192}) {
		t.Fatalf("fresh-model = %+v found=%v", fresh, found)
	}
	official, found := catalog.LookupTextModel("deepseek-v3.2")
	if !found || official.DisplayName != "DeepSeek V3.2 Official" || !official.Reasoning || official.MaxOutputTokens != 65536 {
		t.Fatalf("deepseek-v3.2 = %+v", official)
	}
	gpt, found := catalog.LookupTextModel("openai/gpt-5")
	if !found || gpt.DisplayName != "GPT-5 Official" || !gpt.Vision || !gpt.Reasoning || gpt.MaxOutputTokens != 128000 {
		t.Fatalf("gpt-5 = %+v", gpt)
	}
	shared, found := catalog.LookupTextModel("shared-model")
	if !found || shared.DisplayName != "AAA Shared" || shared.MaxOutputTokens != 2048 {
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
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("cache mode = %o, want 600", info.Mode().Perm())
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
	if _, found := freshCatalog.LookupTextModel("fresh-model"); !found {
		t.Fatal("fresh-model missing from persisted cache")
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
	if _, err := os.Stat(filepath.Join(dataDir, "models_dev_cache.json")); !os.IsNotExist(err) {
		t.Fatalf("cache should not be written on failed refresh, stat err=%v", err)
	}
}

func TestModelsDevAbnormalCacheFallsBackToSnapshot(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	cachePath := filepath.Join(dataDir, "models_dev_cache.json")
	content := `{"fetched_at":"2026-12-17T12:00:00Z","models":{"broken":{"id":"broken","name":"","max_output_tokens":1}}}`
	if err := os.WriteFile(cachePath, []byte(content), 0o600); err != nil {
		t.Fatalf("write cache: %v", err)
	}
	catalog := llm.NewModelsDevCatalog(dataDir)
	if metadata, found := catalog.LookupTextModel("gpt-4o"); !found || metadata.DisplayName != "GPT-4o" {
		t.Fatalf("gpt-4o after abnormal cache = %+v found=%v", metadata, found)
	}
}
