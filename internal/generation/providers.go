package generation

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

// Provider is the persisted provider record stored in providers.json. APIKey
// is used only for outbound HTTP requests in this package and is never
// returned to the frontend unmasked through a service binding.
type Provider struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	Track            string   `json:"track"`
	PresetID         string   `json:"preset_id"`
	SiteID           string   `json:"site_id"`
	Protocol         string   `json:"protocol"`
	BaseURL          string   `json:"base_url"`
	APIKey           string   `json:"api_key"`
	ManualModels     []string `json:"manual_models"`
	DiscoveredModels []string `json:"discovered_models"`
	CreatedAt        int64    `json:"created_at"`
	UpdatedAt        int64    `json:"updated_at"`
}

// ProviderSummary is the redacted provider view returned to the interface.
type ProviderSummary struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	Track            string   `json:"track"`
	PresetID         string   `json:"preset_id"`
	SiteID           string   `json:"site_id"`
	Protocol         string   `json:"protocol"`
	BaseURL          string   `json:"base_url"`
	HasAPIKey        bool     `json:"has_api_key"`
	APIKeyMasked     string   `json:"api_key_masked"`
	EffectiveBaseURL string   `json:"effective_base_url"`
	ManualModels     []string `json:"manual_models"`
	DiscoveredModels []string `json:"discovered_models"`
	Models           []string `json:"models"`
	LockedByTasks    bool     `json:"locked_by_tasks"`
	CreatedAt        int64    `json:"created_at"`
	UpdatedAt        int64    `json:"updated_at"`
}

// CreateProviderInput configures a new provider instance.
type CreateProviderInput struct {
	Name         string   `json:"name"`
	Track        string   `json:"track"`
	PresetID     string   `json:"preset_id"`
	SiteID       string   `json:"site_id"`
	Protocol     string   `json:"protocol"`
	BaseURL      string   `json:"base_url"`
	APIKey       string   `json:"api_key"`
	ManualModels []string `json:"manual_models"`
}

// UpdateProviderInput replaces provider fields. KeepAPIKey retains the stored
// credential; ClearAPIKey removes it; a non-empty APIKey replaces it. An
// APIKey change while non-terminal tasks exist requires ConfirmSameAccount.
type UpdateProviderInput struct {
	ID                 string   `json:"id"`
	Name               string   `json:"name"`
	Track              string   `json:"track"`
	PresetID           string   `json:"preset_id"`
	SiteID             string   `json:"site_id"`
	Protocol           string   `json:"protocol"`
	BaseURL            string   `json:"base_url"`
	APIKey             string   `json:"api_key"`
	KeepAPIKey         bool     `json:"keep_api_key"`
	ClearAPIKey        bool     `json:"clear_api_key"`
	ManualModels       []string `json:"manual_models"`
	ConfirmSameAccount bool     `json:"confirm_same_account"`
}

// PingProviderInput tests an unsaved provider draft. ReuseStoredAPIKey reads
// only the saved credential and uses every other field from this input.
type PingProviderInput struct {
	ProviderID        string `json:"provider_id"`
	Track             string `json:"track"`
	PresetID          string `json:"preset_id"`
	SiteID            string `json:"site_id"`
	Protocol          string `json:"protocol"`
	BaseURL           string `json:"base_url"`
	APIKey            string `json:"api_key"`
	ReuseStoredAPIKey bool   `json:"reuse_stored_api_key"`
}

// DiscoverModelsResult reports remote model discovery state.
type DiscoverModelsResult struct {
	Models           []string `json:"models"`
	DiscoveredModels []string `json:"discovered_models"`
	Supported        bool     `json:"supported"`
	Notice           string   `json:"notice,omitempty"`
}

var (
	// ErrProviderNotFound reports an unknown provider identifier.
	ErrProviderNotFound = errors.New("generation: provider not found")
	// ErrProviderNameConflict reports a duplicate display name.
	ErrProviderNameConflict = errors.New("generation: provider name already exists")
	// ErrProviderLocked reports a forbidden change while tasks are non-terminal.
	ErrProviderLocked = errors.New("generation: provider has non-terminal tasks")
	// ErrProviderKeyConfirmation reports a credential change without the
	// same-account confirmation required during non-terminal tasks.
	ErrProviderKeyConfirmation = errors.New("generation: provider api key change requires same-account confirmation")
	// ErrModelNotFound reports an unknown model identifier.
	ErrModelNotFound = errors.New("generation: model not found")
	// ErrProviderChanged reports a connection change during a remote call.
	ErrProviderChanged = errors.New("generation: provider configuration changed")
	// ErrUnsupportedOptions reports a dynamic option key without support.
	ErrUnsupportedOptions = errors.New("generation: dynamic options are not supported")
	// ErrInvalidProviderConfig reports invalid provider fields.
	ErrInvalidProviderConfig = errors.New("generation: invalid provider configuration")
)

type providerFile struct {
	Providers []Provider `json:"providers"`
}

// Service owns provider configuration, the capability catalog, validation and
// dynamic option caching. Provider data lives in the application user data
// directory, never in the project database.
type Service struct {
	mu               sync.RWMutex
	store            *platform.Store
	changes          *platform.Changes
	dataDir          string
	httpClient       *http.Client
	driverHTTPClient *http.Client

	providers []*Provider
	options   map[string]map[string]optionCacheEntry
	assets    *asset.Service
	tasks     *taskEngine

	outcomeMu      sync.RWMutex
	outcomeBuilder OutcomeStatementBuilder

	loadErr    error
	optionsErr error
}

// New loads provider and option state from dataDir. An empty dataDir keeps all
// state in memory and touches no files.
func New(store *platform.Store, changes *platform.Changes, dataDir string) *Service {
	service := &Service{
		store:            store,
		changes:          changes,
		dataDir:          dataDir,
		httpClient:       platform.NewHTTPClient(20 * time.Second),
		driverHTTPClient: platform.NewHTTPClient(0),
		options:          map[string]map[string]optionCacheEntry{},
	}
	service.tasks = newTaskEngine(service)
	if err := service.loadProviders(); err != nil {
		service.loadErr = err
	}
	if err := service.loadOptions(); err != nil {
		service.optionsErr = err
	}
	return service
}

func (service *Service) ready() error {
	if service.loadErr != nil {
		return fmt.Errorf("generation: load providers: %w", service.loadErr)
	}
	return nil
}

func (service *Service) withWrite(ctx context.Context, fn func(context.Context) error) error {
	if service.store == nil {
		return fn(ctx)
	}
	return service.store.WithWrite(ctx, fn)
}

func (service *Service) publishProvider(id, kind string) {
	if service.changes == nil {
		return
	}
	service.changes.Publish(platform.Change{Resource: platform.ProviderResource, ID: id, Kind: kind})
}

// ListProviders returns every configured provider with task locks resolved.
func (service *Service) ListProviders(ctx context.Context) ([]ProviderSummary, error) {
	if err := service.ready(); err != nil {
		return nil, err
	}
	providers := service.providerCopies()
	summaries := make([]ProviderSummary, 0, len(providers))
	for _, provider := range providers {
		summary, err := service.summaryFor(ctx, provider)
		if err != nil {
			return nil, err
		}
		summaries = append(summaries, summary)
	}
	return summaries, ctx.Err()
}

// GetProviderSummary returns one provider with task locks resolved.
func (service *Service) GetProviderSummary(ctx context.Context, id string) (ProviderSummary, error) {
	if err := service.ready(); err != nil {
		return ProviderSummary{}, err
	}
	provider, ok := service.providerCopy(id)
	if !ok {
		return ProviderSummary{}, fmt.Errorf("%w: %s", ErrProviderNotFound, id)
	}
	return service.summaryFor(ctx, provider)
}

// HasProvider reports whether the identifier is configured.
func (service *Service) HasProvider(_ context.Context, id string) bool {
	if id == "" || service.ready() != nil {
		return false
	}
	service.mu.RLock()
	defer service.mu.RUnlock()
	return service.findLocked(id) != nil
}

// HasNonTerminalProviderTasks reports whether any task still owns the provider.
func (service *Service) HasNonTerminalProviderTasks(ctx context.Context, providerID string) (bool, error) {
	return HasNonTerminalProviderTasks(ctx, service.store, providerID)
}

// CreateProvider validates and persists a new provider.
func (service *Service) CreateProvider(ctx context.Context, input CreateProviderInput) (ProviderSummary, error) {
	var summary ProviderSummary
	var createdID string
	err := service.withWrite(ctx, func(ctx context.Context) error {
		if err := service.ready(); err != nil {
			return err
		}
		service.mu.Lock()
		defer service.mu.Unlock()
		now := time.Now().UnixMilli()
		provider := &Provider{ID: rand.Text(), CreatedAt: now, UpdatedAt: now}
		if err := service.applyProviderFields(provider, input.Name, input.Track, input.PresetID, input.SiteID, input.Protocol, input.BaseURL, input.APIKey, input.ManualModels); err != nil {
			return err
		}
		if service.nameTakenLocked(provider.Name, "") {
			return fmt.Errorf("%w: %s", ErrProviderNameConflict, provider.Name)
		}
		next := append(service.providerPointersLocked(), provider)
		if err := service.persistProvidersLocked(next); err != nil {
			return err
		}
		service.providers = next
		createdID = provider.ID
		var err error
		summary, err = service.summaryFor(ctx, *provider)
		return err
	})
	if err != nil {
		return ProviderSummary{}, err
	}
	service.publishProvider(createdID, "created")
	return summary, nil
}

// UpdateProvider validates and persists provider changes.
func (service *Service) UpdateProvider(ctx context.Context, input UpdateProviderInput) (ProviderSummary, error) {
	var summary ProviderSummary
	var updatedID string
	err := service.withWrite(ctx, func(ctx context.Context) error {
		if err := service.ready(); err != nil {
			return err
		}
		service.mu.Lock()
		defer service.mu.Unlock()
		existing := service.findLocked(input.ID)
		if existing == nil {
			return fmt.Errorf("%w: %s", ErrProviderNotFound, input.ID)
		}
		if input.KeepAPIKey && input.ClearAPIKey {
			return fmt.Errorf("%w: keep_api_key and clear_api_key are mutually exclusive", ErrInvalidProviderConfig)
		}
		updated := *existing
		updated.ManualModels = append([]string(nil), existing.ManualModels...)
		updated.DiscoveredModels = append([]string(nil), existing.DiscoveredModels...)
		updated.UpdatedAt = time.Now().UnixMilli()
		apiKey := input.APIKey
		switch {
		case input.KeepAPIKey:
			apiKey = existing.APIKey
		case input.ClearAPIKey:
			apiKey = ""
		case strings.TrimSpace(input.APIKey) == "":
			apiKey = existing.APIKey
		}
		if err := service.applyProviderFields(&updated, input.Name, input.Track, input.PresetID, input.SiteID, input.Protocol, input.BaseURL, apiKey, input.ManualModels); err != nil {
			return err
		}
		if service.nameTakenLocked(updated.Name, updated.ID) {
			return fmt.Errorf("%w: %s", ErrProviderNameConflict, updated.Name)
		}
		locked, err := HasNonTerminalProviderTasks(ctx, service.store, updated.ID)
		if err != nil {
			return err
		}
		endpointChanged := providerEndpointChanged(*existing, updated)
		keyChanged := existing.APIKey != updated.APIKey
		if locked && endpointChanged {
			return fmt.Errorf("%w: 存在未终结任务时不能修改服务商站点、协议或连接配置", ErrProviderLocked)
		}
		if locked && keyChanged && !input.ConfirmSameAccount {
			return fmt.Errorf("%w: 存在未终结任务时轮换密钥需要确认仍为同一账号", ErrProviderKeyConfirmation)
		}
		if endpointChanged {
			updated.DiscoveredModels = nil
		}
		next := make([]*Provider, 0, len(service.providers))
		nextOptions := service.options
		optionsChanged := providerFingerprint(*existing) != providerFingerprint(updated)
		if optionsChanged {
			nextOptions = withoutProviderOptions(service.options, updated.ID)
		}
		for _, current := range service.providers {
			if current.ID == updated.ID {
				copy := updated
				next = append(next, &copy)
				continue
			}
			next = append(next, current)
		}
		if err := service.persistProvidersLocked(next); err != nil {
			return err
		}
		service.providers = next
		service.options = nextOptions
		if optionsChanged {
			_ = persistOptions(service.dataDir, nextOptions)
		}
		updatedID = updated.ID
		// Reuse the lock state read before commit so a committed update cannot
		// fail on a second task query.
		summary = service.summary(updated, locked)
		return nil
	})
	if err != nil {
		return ProviderSummary{}, err
	}
	service.publishProvider(updatedID, "updated")
	return summary, nil
}

// DeleteProvider removes a provider unless a task still depends on it.
func (service *Service) DeleteProvider(ctx context.Context, id string) error {
	var deleted bool
	err := service.withWrite(ctx, func(ctx context.Context) error {
		if err := service.ready(); err != nil {
			return err
		}
		service.mu.Lock()
		defer service.mu.Unlock()
		if service.findLocked(id) == nil {
			return fmt.Errorf("%w: %s", ErrProviderNotFound, id)
		}
		locked, err := HasNonTerminalProviderTasks(ctx, service.store, id)
		if err != nil {
			return err
		}
		if locked {
			return fmt.Errorf("%w: 存在未终结任务时不能删除服务商", ErrProviderLocked)
		}
		next := make([]*Provider, 0, len(service.providers))
		for _, provider := range service.providers {
			if provider.ID != id {
				next = append(next, provider)
			}
		}
		nextOptions := withoutProviderOptions(service.options, id)
		if err := service.persistProvidersLocked(next); err != nil {
			return err
		}
		service.providers = next
		service.options = nextOptions
		_ = persistOptions(service.dataDir, nextOptions)
		deleted = true
		return nil
	})
	if err != nil {
		return err
	}
	if deleted {
		service.publishProvider(id, "deleted")
	}
	return nil
}

func (service *Service) applyProviderFields(provider *Provider, name, track, presetID, siteID, protocol, baseURL, apiKey string, manualModels []string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return fmt.Errorf("%w: 服务商名称不能为空", ErrInvalidProviderConfig)
	}
	track = strings.TrimSpace(track)
	presetID = strings.TrimSpace(presetID)
	siteID = strings.TrimSpace(siteID)
	protocol = strings.TrimSpace(protocol)
	baseURL = strings.TrimSpace(baseURL)
	switch track {
	case TrackMedia:
		if presetID != PresetMiniMax {
			return fmt.Errorf("%w: 媒体服务商只能使用官方预设", ErrInvalidProviderConfig)
		}
		if protocol != "" {
			return fmt.Errorf("%w: 媒体官方预设不声明文本协议", ErrInvalidProviderConfig)
		}
		if _, ok := minimaxSite(siteID); !ok {
			return fmt.Errorf("%w: 未知服务站点 %q", ErrInvalidProviderConfig, siteID)
		}
		for _, modelID := range manualModels {
			if strings.TrimSpace(modelID) != "" {
				return fmt.Errorf("%w: 媒体官方预设不接受手动模型", ErrInvalidProviderConfig)
			}
		}
		manualModels = nil
	case TrackText:
		if presetID != "" && presetID != PresetMiniMax {
			return fmt.Errorf("%w: 未知官方预设 %q", ErrInvalidProviderConfig, presetID)
		}
		if presetID == PresetMiniMax {
			if _, ok := minimaxSite(siteID); !ok {
				return fmt.Errorf("%w: 未知服务站点 %q", ErrInvalidProviderConfig, siteID)
			}
		} else if siteID != "" {
			return fmt.Errorf("%w: 自定义服务商不使用预设站点", ErrInvalidProviderConfig)
		}
		if !validTextProtocol(protocol) {
			return fmt.Errorf("%w: 未知文本协议 %q", ErrInvalidProviderConfig, protocol)
		}
	default:
		return fmt.Errorf("%w: 未知服务商轨道 %q", ErrInvalidProviderConfig, track)
	}
	normalizedBaseURL, err := normalizeBaseURL(baseURL)
	if err != nil {
		return err
	}
	if track == TrackText && presetID == "" && normalizedBaseURL == "" {
		return fmt.Errorf("%w: 自定义文本服务商必须填写 Base URL", ErrInvalidProviderConfig)
	}
	provider.Name = name
	provider.Track = track
	provider.PresetID = presetID
	provider.SiteID = siteID
	provider.Protocol = protocol
	provider.BaseURL = normalizedBaseURL
	provider.APIKey = strings.TrimSpace(apiKey)
	provider.ManualModels = uniqueStrings(manualModels)
	if provider.ManualModels == nil {
		provider.ManualModels = []string{}
	}
	if provider.DiscoveredModels == nil {
		provider.DiscoveredModels = []string{}
	}
	return nil
}

func normalizeBaseURL(value string) (string, error) {
	if value == "" {
		return "", nil
	}
	parsed, err := url.Parse(value)
	if err != nil {
		return "", fmt.Errorf("%w: Base URL 无效", ErrInvalidProviderConfig)
	}
	if parsed.User != nil {
		return "", fmt.Errorf("%w: Base URL 不能包含用户信息", ErrInvalidProviderConfig)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", fmt.Errorf("%w: Base URL 只允许 http 或 https", ErrInvalidProviderConfig)
	}
	if parsed.Hostname() == "" {
		return "", fmt.Errorf("%w: Base URL 缺少主机名", ErrInvalidProviderConfig)
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("%w: Base URL 不能包含查询参数或片段", ErrInvalidProviderConfig)
	}
	return strings.TrimRight(value, "/"), nil
}

func providerEndpointChanged(left, right Provider) bool {
	return left.Track != right.Track ||
		left.PresetID != right.PresetID ||
		left.SiteID != right.SiteID ||
		left.Protocol != right.Protocol ||
		left.BaseURL != right.BaseURL
}

func (service *Service) nameTakenLocked(name, exceptID string) bool {
	for _, provider := range service.providers {
		if provider.ID != exceptID && provider.Name == name {
			return true
		}
	}
	return false
}

func (service *Service) findLocked(id string) *Provider {
	for _, provider := range service.providers {
		if provider.ID == id {
			return provider
		}
	}
	return nil
}

func (service *Service) providerCopy(id string) (Provider, bool) {
	service.mu.RLock()
	defer service.mu.RUnlock()
	provider := service.findLocked(id)
	if provider == nil {
		return Provider{}, false
	}
	return cloneProvider(*provider), true
}

func (service *Service) providerCopies() []Provider {
	service.mu.RLock()
	defer service.mu.RUnlock()
	providers := make([]Provider, 0, len(service.providers))
	for _, provider := range service.providers {
		providers = append(providers, cloneProvider(*provider))
	}
	return providers
}

func (service *Service) providerPointersLocked() []*Provider {
	next := make([]*Provider, 0, len(service.providers)+1)
	next = append(next, service.providers...)
	return next
}

func cloneProvider(provider Provider) Provider {
	provider.ManualModels = append([]string{}, provider.ManualModels...)
	provider.DiscoveredModels = append([]string{}, provider.DiscoveredModels...)
	return provider
}

func maskAPIKey(key string) string {
	if key == "" {
		return ""
	}
	if len(key) <= 12 {
		return "********"
	}
	return key[:4] + "********" + key[len(key)-4:]
}

func effectiveBaseURL(provider Provider) string {
	if provider.BaseURL != "" {
		return provider.BaseURL
	}
	if provider.PresetID == PresetMiniMax {
		if site, ok := minimaxSite(provider.SiteID); ok {
			return site.BaseURL
		}
	}
	return ""
}

func providerFingerprint(provider Provider) string {
	hash := sha256.New()
	for _, part := range []string{
		provider.PresetID,
		provider.SiteID,
		provider.Protocol,
		effectiveBaseURL(provider),
		provider.APIKey,
	} {
		_, _ = fmt.Fprintf(hash, "%d:%s\n", len(part), part)
	}
	return hex.EncodeToString(hash.Sum(nil))
}

func (service *Service) summaryFor(ctx context.Context, provider Provider) (ProviderSummary, error) {
	locked, err := HasNonTerminalProviderTasks(ctx, service.store, provider.ID)
	if err != nil {
		return ProviderSummary{}, err
	}
	return service.summary(provider, locked), nil
}

func (service *Service) summary(provider Provider, locked bool) ProviderSummary {
	return ProviderSummary{
		ID:               provider.ID,
		Name:             provider.Name,
		Track:            provider.Track,
		PresetID:         provider.PresetID,
		SiteID:           provider.SiteID,
		Protocol:         provider.Protocol,
		BaseURL:          provider.BaseURL,
		HasAPIKey:        provider.APIKey != "",
		APIKeyMasked:     maskAPIKey(provider.APIKey),
		EffectiveBaseURL: effectiveBaseURL(provider),
		ManualModels:     append([]string{}, provider.ManualModels...),
		DiscoveredModels: append([]string{}, provider.DiscoveredModels...),
		Models:           providerModelIDs(provider),
		LockedByTasks:    locked,
		CreatedAt:        provider.CreatedAt,
		UpdatedAt:        provider.UpdatedAt,
	}
}

func (service *Service) loadProviders() error {
	if service.dataDir == "" {
		return nil
	}
	path := filepath.Join(service.dataDir, "providers.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	decoded := providerFile{}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return fmt.Errorf("decode %s: %w", path, err)
	}
	providers := make([]*Provider, 0, len(decoded.Providers))
	seen := map[string]bool{}
	names := map[string]bool{}
	for index := range decoded.Providers {
		provider := decoded.Providers[index]
		if provider.ID == "" || seen[provider.ID] {
			return fmt.Errorf("invalid duplicate or empty provider id in %s", path)
		}
		if provider.Name == "" || names[provider.Name] {
			return fmt.Errorf("invalid duplicate or empty provider name in %s", path)
		}
		seen[provider.ID] = true
		names[provider.Name] = true
		provider.ManualModels = append([]string{}, provider.ManualModels...)
		provider.DiscoveredModels = append([]string{}, provider.DiscoveredModels...)
		if err := service.applyProviderFields(
			&provider,
			provider.Name,
			provider.Track,
			provider.PresetID,
			provider.SiteID,
			provider.Protocol,
			provider.BaseURL,
			provider.APIKey,
			provider.ManualModels,
		); err != nil {
			return fmt.Errorf("invalid provider configuration in %s: %w", path, err)
		}
		providers = append(providers, &provider)
	}
	service.providers = providers
	return nil
}

func (service *Service) persistProvidersLocked(providers []*Provider) error {
	if service.dataDir == "" {
		return nil
	}
	payload := providerFile{Providers: make([]Provider, 0, len(providers))}
	for _, provider := range providers {
		payload.Providers = append(payload.Providers, *provider)
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if err := writeFileAtomic(service.dataDir, "providers.json", encoded); err != nil {
		return fmt.Errorf("persist providers: %w", err)
	}
	return nil
}

func writeFileAtomic(dataDir, name string, content []byte) error {
	if dataDir == "" {
		return nil
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(dataDir, "."+name+".tmp-*")
	if err != nil {
		return err
	}
	path := temporary.Name()
	defer func() { _ = os.Remove(path) }()
	if _, err := temporary.Write(content); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Chmod(0o600); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(path, filepath.Join(dataDir, name))
}

// versionedBase appends one API version when the base URL does not already
// end with it.
func versionedBase(base, version string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(base), "/")
	if trimmed == "" {
		return ""
	}
	suffix := "/" + version
	if parsed, err := url.Parse(trimmed); err == nil {
		if strings.HasSuffix(strings.TrimRight(parsed.Path, "/"), suffix) {
			return trimmed
		}
	} else if strings.HasSuffix(trimmed, suffix) {
		return trimmed
	}
	return trimmed + suffix
}

func protocolBase(provider Provider) string {
	return protocolEndpointBase(provider.PresetID, effectiveBaseURL(provider))
}

func protocolEndpointBase(presetID, baseURL string) string {
	if presetID == PresetMiniMax {
		return versionedBase(baseURL, "v1")
	}
	return strings.TrimRight(strings.TrimSpace(baseURL), "/")
}
