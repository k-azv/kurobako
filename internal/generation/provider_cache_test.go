package generation

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestProviderCacheDualPartitionPersistenceAndFingerprintGuards(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	cache := newProviderCache(dir)
	discoveryA := DiscoveryCacheEntry{
		ConnFingerprint: "fp-a",
		FetchedAt:       100,
		Complete:        true,
		Models: []DiscoveredModel{{
			ModelID: "relay-video", DisplayName: "Relay Video", NodeKind: NodeKindVideo,
			Binding: "protocol/minimax/video-v2",
		}},
	}
	noErrInternal(t, cache.SetDiscovery("prov-a", discoveryA))
	noErrInternal(t, cache.SetOptions("prov-a", "relay-video", "voice_id", OptionsCacheEntry{
		ConnFingerprint: "fp-a",
		FetchedAt:       200,
		Options:         []ParamOption{{Value: "voice-1", Label: "Voice 1"}},
	}))

	raw, err := os.ReadFile(filepath.Join(dir, "provider_cache.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc providerCacheFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if doc.SchemaVersion != ProviderCacheSchemaVersion || len(doc.Discovery) != 1 || len(doc.Options) != 1 {
		t.Fatalf("cache document = %#v", doc)
	}
	info, err := os.Stat(filepath.Join(dir, "provider_cache.json"))
	if err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		t.Fatalf("cache file mode = %v, err=%v", info, err)
	}
	if strings.Contains(string(raw), "api_key") {
		t.Fatalf("cache leaked api key field: %s", raw)
	}

	gotDiscovery, ok := cache.GetDiscovery("prov-a", "fp-a")
	if !ok || gotDiscovery.ConnFingerprint != "fp-a" || len(gotDiscovery.Models) != 1 ||
		gotDiscovery.Models[0].ModelID != "relay-video" {
		t.Fatalf("discovery = %#v, ok=%v", gotDiscovery, ok)
	}
	if _, ok := cache.GetDiscovery("prov-a", "fp-mismatch"); ok {
		t.Fatal("discovery fingerprint mismatch must miss")
	}
	gotOptions, ok := cache.GetOptions("prov-a", "relay-video", "voice_id", "fp-a")
	if !ok || len(gotOptions.Options) != 1 || gotOptions.Options[0].Label != "Voice 1" {
		t.Fatalf("options = %#v, ok=%v", gotOptions, ok)
	}
	if _, ok := cache.GetOptions("prov-a", "relay-video", "voice_id", "fp-mismatch"); ok {
		t.Fatal("options fingerprint mismatch must miss")
	}

	// 写入发现分区不得覆盖动态选项分区，反之亦然
	discoveryB := DiscoveryCacheEntry{
		ConnFingerprint: "fp-b", FetchedAt: 300, Complete: false,
		Models: []DiscoveredModel{{ModelID: "relay-image", NodeKind: NodeKindImage, Binding: "protocol/minimax/image"}},
	}
	noErrInternal(t, cache.SetDiscovery("prov-b", discoveryB))
	noErrInternal(t, cache.SetOptions("prov-b", "other", "emotion", OptionsCacheEntry{
		ConnFingerprint: "fp-b", FetchedAt: 400, Options: []ParamOption{{Value: "happy"}},
	}))
	if _, ok := cache.GetOptions("prov-a", "relay-video", "voice_id", "fp-a"); !ok {
		t.Fatal("discovery write dropped options partition")
	}
	if _, ok := cache.GetDiscovery("prov-b", "fp-b"); !ok {
		t.Fatal("options write dropped discovery partition")
	}

	reloaded := newProviderCache(dir)
	reloaded.Load()
	if entry, ok := reloaded.GetDiscovery("prov-a", "fp-a"); !ok || entry.Models[0].ModelID != "relay-video" {
		t.Fatalf("reloaded discovery = %#v, ok=%v", entry, ok)
	}
	if options, ok := reloaded.GetOptions("prov-a", "relay-video", "voice_id", "fp-a"); !ok || len(options.Options) != 1 {
		t.Fatalf("reloaded options = %#v, ok=%v", options, ok)
	}

	noErrInternal(t, reloaded.PurgeProvider("prov-a"))
	if _, ok := reloaded.GetDiscovery("prov-a", "fp-a"); ok {
		t.Fatal("purged discovery still present")
	}
	if _, ok := reloaded.GetOptions("prov-a", "relay-video", "voice_id", "fp-a"); ok {
		t.Fatal("purged options still present")
	}
	if _, ok := reloaded.GetDiscovery("prov-b", "fp-b"); !ok {
		t.Fatal("purge removed unrelated provider discovery")
	}
	if _, ok := reloaded.GetOptions("prov-b", "other", "emotion", "fp-b"); !ok {
		t.Fatal("purge removed unrelated provider options")
	}

	noErrInternal(t, reloaded.ClearAll())
	if _, ok := reloaded.GetDiscovery("prov-b", "fp-b"); ok {
		t.Fatal("ClearAll kept discovery")
	}
	if _, ok := reloaded.GetOptions("prov-b", "other", "emotion", "fp-b"); ok {
		t.Fatal("ClearAll kept options")
	}
}

func TestProviderCacheSilentlyRebuildsCorruptFiles(t *testing.T) {
	t.Parallel()
	for name, content := range map[string]string{
		"invalid_json":  "{broken",
		"wrong_version": `{"schema_version": 2, "discovery": {"p": {"conn_fingerprint": "fp"}}, "options": {}}`,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "provider_cache.json")
			if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			cache := newProviderCache(dir)
			cache.Load()
			if _, ok := cache.GetDiscovery("p", "fp"); ok {
				t.Fatal("corrupt cache kept discovery entry")
			}
			if _, ok := cache.GetOptions("p", "m", "k", "fp"); ok {
				t.Fatal("corrupt cache kept options entry")
			}
			rebuiltRaw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var rebuilt providerCacheFile
			if err := json.Unmarshal(rebuiltRaw, &rebuilt); err != nil ||
				rebuilt.SchemaVersion != ProviderCacheSchemaVersion ||
				len(rebuilt.Discovery) != 0 || len(rebuilt.Options) != 0 {
				t.Fatalf("corrupt cache not rebuilt cleanly: %v raw=%s", err, rebuiltRaw)
			}
			noErrInternal(t, cache.SetDiscovery("p", DiscoveryCacheEntry{
				ConnFingerprint: "fp", FetchedAt: 1, Complete: true,
			}))
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var doc providerCacheFile
			if err := json.Unmarshal(raw, &doc); err != nil {
				t.Fatalf("rewritten cache invalid: %v", err)
			}
			if doc.SchemaVersion != ProviderCacheSchemaVersion || doc.Discovery["p"].ConnFingerprint != "fp" {
				t.Fatalf("rewritten cache = %#v", doc)
			}
		})
	}
}

func TestProviderCacheConcurrentPartitions(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	cache := newProviderCache(dir)
	cache.Load()
	var wg sync.WaitGroup
	writeErrors := make(chan error, 8)
	reportError := func(err error) {
		if err == nil {
			return
		}
		select {
		case writeErrors <- err:
		default:
		}
	}
	for worker := 0; worker < 8; worker++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			providerID := "prov-" + string(rune('a'+worker%2))
			for iteration := 0; iteration < 15; iteration++ {
				reportError(cache.SetDiscovery(providerID, DiscoveryCacheEntry{
					ConnFingerprint: "fp", FetchedAt: int64(iteration), Complete: true,
					Models: []DiscoveredModel{{ModelID: "m", NodeKind: NodeKindVideo, Binding: "protocol/minimax/video-v2"}},
				}))
				reportError(cache.SetOptions(providerID, "m", "voice_id", OptionsCacheEntry{
					ConnFingerprint: "fp", FetchedAt: int64(iteration), Options: []ParamOption{{Value: "v"}},
				}))
				_, _ = cache.GetDiscovery(providerID, "fp")
				_, _ = cache.GetOptions(providerID, "m", "voice_id", "fp")
				if iteration%5 == 0 {
					reportError(cache.PurgeProvider(providerID))
				}
			}
		}(worker)
	}
	wg.Wait()
	close(writeErrors)
	for writeErr := range writeErrors {
		t.Fatal(writeErr)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "provider_cache.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc providerCacheFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("concurrent cache file invalid: %v", err)
	}
}

func TestProviderConnFingerprintDelegatesToConnectionFingerprint(t *testing.T) {
	t.Parallel()
	registry := NewRegistry()
	provider := Provider{ID: "prov-1", PresetID: "", BaseURL: "https://relay.example.com/v1", APIKey: "secret-key"}
	want := Connection{BaseURL: "https://relay.example.com/v1", APIKey: "secret-key"}.Fingerprint()
	got := providerConnFingerprint(registry, provider)
	if got != want {
		t.Fatalf("fingerprint = %q, want %q", got, want)
	}
	if strings.Contains(got, provider.APIKey) || strings.Contains(got, "relay.example.com") {
		t.Fatalf("fingerprint leaked raw values: %q", got)
	}
	changed := provider
	changed.APIKey = "another-key"
	if providerConnFingerprint(registry, changed) == got {
		t.Fatal("api key change must change fingerprint")
	}
}

func noErrInternal(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
