package generation

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

const ProviderCacheSchemaVersion = 1

type providerCacheFile struct {
	SchemaVersion int                            `json:"schema_version"`
	Discovery     map[string]DiscoveryCacheEntry `json:"discovery"`
	Options       map[string]OptionsCacheEntry   `json:"options"`
}

type DiscoveryCacheEntry struct {
	ConnFingerprint string            `json:"conn_fingerprint"`
	FetchedAt       int64             `json:"fetched_at"`
	Complete        bool              `json:"complete"`
	Models          []DiscoveredModel `json:"models"`
}

type OptionsCacheEntry struct {
	ConnFingerprint string        `json:"conn_fingerprint"`
	FetchedAt       int64         `json:"fetched_at"`
	Options         []ParamOption `json:"options"`
}

// providerCache 是可重建缓存：单锁串行管理 discovery 与 options 双分区，持久化失败或损坏绝不影响 providers.json
type providerCache struct {
	mu      sync.Mutex
	dataDir string
	loaded  bool
	file    providerCacheFile
}

func newProviderCache(dataDir string) *providerCache {
	return &providerCache{dataDir: dataDir, file: emptyProviderCacheFile()}
}

func emptyProviderCacheFile() providerCacheFile {
	return providerCacheFile{
		SchemaVersion: ProviderCacheSchemaVersion,
		Discovery:     map[string]DiscoveryCacheEntry{},
		Options:       map[string]OptionsCacheEntry{},
	}
}

func (cache *providerCache) Load() {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.loadLocked()
}

func (cache *providerCache) loadLocked() {
	cache.loaded = true
	cache.file = emptyProviderCacheFile()
	if cache.dataDir == "" {
		return
	}
	raw, err := os.ReadFile(filepath.Join(cache.dataDir, providerCacheFileName))
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			_ = cache.persistLocked()
		}
		return
	}
	decoded := providerCacheFile{}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		_ = cache.persistLocked()
		return
	}
	if decoded.SchemaVersion != ProviderCacheSchemaVersion {
		_ = cache.persistLocked()
		return
	}
	file := emptyProviderCacheFile()
	for providerID, entry := range decoded.Discovery {
		file.Discovery[providerID] = cloneDiscoveryEntry(entry)
	}
	for key, entry := range decoded.Options {
		file.Options[key] = cloneOptionsEntry(entry)
	}
	cache.file = file
}

func (cache *providerCache) ensureLoadedLocked() {
	if !cache.loaded {
		cache.loadLocked()
	}
}

func cloneDiscoveryEntry(entry DiscoveryCacheEntry) DiscoveryCacheEntry {
	entry.Models = slices.Clone(entry.Models)
	return entry
}

func cloneOptionsEntry(entry OptionsCacheEntry) OptionsCacheEntry {
	entry.Options = slices.Clone(entry.Options)
	return entry
}

func optionsCacheKey(providerID, modelID, paramKey string) string {
	return providerID + "\x00" + modelID + "\x00" + paramKey
}

func (cache *providerCache) GetDiscovery(providerID, connFingerprint string) (DiscoveryCacheEntry, bool) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.ensureLoadedLocked()
	entry, ok := cache.file.Discovery[providerID]
	if !ok || entry.ConnFingerprint == "" || entry.ConnFingerprint != connFingerprint {
		return DiscoveryCacheEntry{}, false
	}
	return cloneDiscoveryEntry(entry), true
}

func (cache *providerCache) SetDiscovery(providerID string, entry DiscoveryCacheEntry) error {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.ensureLoadedLocked()
	cache.file.Discovery[providerID] = cloneDiscoveryEntry(entry)
	return cache.persistLocked()
}

func (cache *providerCache) GetOptions(providerID, modelID, paramKey, connFingerprint string) (OptionsCacheEntry, bool) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.ensureLoadedLocked()
	entry, ok := cache.file.Options[optionsCacheKey(providerID, modelID, paramKey)]
	if !ok || entry.ConnFingerprint == "" || entry.ConnFingerprint != connFingerprint {
		return OptionsCacheEntry{}, false
	}
	return cloneOptionsEntry(entry), true
}

func (cache *providerCache) SetOptions(providerID, modelID, paramKey string, entry OptionsCacheEntry) error {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.ensureLoadedLocked()
	cache.file.Options[optionsCacheKey(providerID, modelID, paramKey)] = cloneOptionsEntry(entry)
	return cache.persistLocked()
}

func (cache *providerCache) PurgeProvider(providerID string) error {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.ensureLoadedLocked()
	delete(cache.file.Discovery, providerID)
	prefix := providerID + "\x00"
	for key := range cache.file.Options {
		if strings.HasPrefix(key, prefix) {
			delete(cache.file.Options, key)
		}
	}
	return cache.persistLocked()
}

func (cache *providerCache) ClearAll() error {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.loaded = true
	cache.file = emptyProviderCacheFile()
	return cache.persistLocked()
}

func (cache *providerCache) persistLocked() error {
	if cache.dataDir == "" {
		return nil
	}
	payload := providerCacheFile{
		SchemaVersion: ProviderCacheSchemaVersion,
		Discovery:     cache.file.Discovery,
		Options:       cache.file.Options,
	}
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(cache.dataDir, providerCacheFileName, append(encoded, '\n'))
}

func providerConnFingerprint(registry *Registry, provider Provider) string {
	return Connection{
		BaseURL: effectiveBaseURL(registry, provider),
		APIKey:  provider.APIKey,
	}.Fingerprint()
}

func (service *Service) activeDiscoveryFor(provider Provider) *DiscoveryCacheEntry {
	if service.cache == nil {
		return nil
	}
	entry, ok := service.cache.GetDiscovery(provider.ID, providerConnFingerprint(service.registry, provider))
	if !ok {
		return nil
	}
	return &entry
}
