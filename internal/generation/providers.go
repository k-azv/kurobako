package generation

import (
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const ProviderConfigSchemaVersion = 1

type ModelSource string

const (
	ModelSourceBuiltin ModelSource = "builtin"
	ModelSourceRemote  ModelSource = "remote"
	ModelSourceManual  ModelSource = "manual"
)

type BindingStatus string

const (
	BindingStatusResolved    BindingStatus = "resolved"
	BindingStatusUnavailable BindingStatus = "unavailable"
)

type TextOverrides struct {
	Vision           *bool    `json:"vision,omitempty"`
	Reasoning        *bool    `json:"reasoning,omitempty"`
	ReasoningEfforts []string `json:"reasoning_efforts,omitempty"`
	MaxOutputTokens  *int     `json:"max_output_tokens,omitempty"`
}

func cloneTextOverrides(overrides *TextOverrides) *TextOverrides {
	if overrides == nil {
		return nil
	}
	cloned := &TextOverrides{
		Vision:           cloneBoolPointer(overrides.Vision),
		Reasoning:        cloneBoolPointer(overrides.Reasoning),
		ReasoningEfforts: slices.Clone(overrides.ReasoningEfforts),
		MaxOutputTokens:  cloneIntPointer(overrides.MaxOutputTokens),
	}
	if cloned.Vision == nil && cloned.Reasoning == nil && cloned.ReasoningEfforts == nil && cloned.MaxOutputTokens == nil {
		return nil
	}
	return cloned
}

func cloneBoolPointer(value *bool) *bool {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

func cloneIntPointer(value *int) *int {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

// ModelEntry 是 providers.json 中的单条模型配置；pure builtin 条目省略 binding 由 Registry 实时解析
type ModelEntry struct {
	ModelID       string         `json:"model_id"`
	NodeKind      string         `json:"node_kind"`
	Source        ModelSource    `json:"source"`
	Enabled       bool           `json:"enabled"`
	Alias         string         `json:"alias,omitempty"`
	Binding       string         `json:"binding,omitempty"`
	TextOverrides *TextOverrides `json:"text_overrides,omitempty"`
}

func cloneModelEntry(entry ModelEntry) ModelEntry {
	entry.TextOverrides = cloneTextOverrides(entry.TextOverrides)
	return entry
}

func cloneModelEntries(entries []ModelEntry) []ModelEntry {
	if entries == nil {
		return []ModelEntry{}
	}
	cloned := make([]ModelEntry, len(entries))
	for index, entry := range entries {
		cloned[index] = cloneModelEntry(entry)
	}
	return cloned
}

type ProviderModelInput struct {
	ModelID       string         `json:"model_id"`
	NodeKind      string         `json:"node_kind"`
	Source        ModelSource    `json:"source"`
	Enabled       bool           `json:"enabled"`
	Alias         string         `json:"alias,omitempty"`
	Binding       string         `json:"binding,omitempty"`
	TextOverrides *TextOverrides `json:"text_overrides,omitempty"`
}

type TextCapabilitiesView struct {
	Vision           bool           `json:"vision"`
	Reasoning        bool           `json:"reasoning"`
	AvailableEfforts []string       `json:"available_efforts,omitempty"`
	EnabledEfforts   []string       `json:"enabled_efforts,omitempty"`
	DefaultEffort    string         `json:"default_effort,omitempty"`
	MaxOutputTokens  int            `json:"max_output_tokens"`
	Overrides        *TextOverrides `json:"overrides,omitempty"`
}

type ProviderModelView struct {
	ModelID            string                `json:"model_id"`
	DisplayName        string                `json:"display_name"`
	Alias              string                `json:"alias,omitempty"`
	NodeKind           string                `json:"node_kind"`
	Source             ModelSource           `json:"source"`
	Enabled            bool                  `json:"enabled"`
	Binding            string                `json:"binding"`
	BindingStatus      BindingStatus         `json:"binding_status"`
	BindingDisplayName string                `json:"binding_display_name"`
	Stale              bool                  `json:"stale"`
	CanConfigure       bool                  `json:"can_configure"`
	CanDelete          bool                  `json:"can_delete"`
	TextCapabilities   *TextCapabilitiesView `json:"text_capabilities,omitempty"`
}

// Provider 是 providers.json 中的权威供应商记录；APIKey 仅用于出站请求，绝不通过绑定明文返回
type Provider struct {
	ID        string       `json:"id"`
	Name      string       `json:"name"`
	PresetID  string       `json:"preset_id,omitempty"`
	SiteID    string       `json:"site_id,omitempty"`
	BaseURL   string       `json:"base_url,omitempty"`
	APIKey    string       `json:"api_key,omitempty"`
	Models    []ModelEntry `json:"models,omitempty"`
	CreatedAt int64        `json:"created_at"`
	UpdatedAt int64        `json:"updated_at"`
}

func cloneProvider(provider Provider) Provider {
	provider.Models = cloneModelEntries(provider.Models)
	return provider
}

type ProviderConfigFile struct {
	SchemaVersion int        `json:"schema_version"`
	Providers     []Provider `json:"providers"`
}

type ProviderStoreStatus string

const (
	ProviderStoreStatusReady               ProviderStoreStatus = "ready"
	ProviderStoreStatusRecoveredFromBackup ProviderStoreStatus = "recovered_from_backup"
	ProviderStoreStatusReadOnlyProtected   ProviderStoreStatus = "read_only_protected"
)

type ProvidersState struct {
	Status     ProviderStoreStatus     `json:"status"`
	Providers  []ProviderSummary       `json:"providers"`
	Recovery   *ProviderRecoveryNotice `json:"recovery,omitempty"`
	Protection *ProviderProtectionInfo `json:"protection,omitempty"`
}

type ProviderRecoveryNotice struct {
	EventID           string `json:"event_id"`
	CorruptBackupPath string `json:"corrupt_backup_path"`
	CorruptFileID     string `json:"corrupt_file_id"`
	RecoveredAt       int64  `json:"recovered_at"`
}

func cloneRecoveryNotice(notice *ProviderRecoveryNotice) *ProviderRecoveryNotice {
	if notice == nil {
		return nil
	}
	cloned := *notice
	return &cloned
}

type ProviderProtectionInfo struct {
	ConfigPath string                   `json:"config_path"`
	BackupPath string                   `json:"backup_path"`
	Files      []ProviderProtectionFile `json:"files"`
}

type ProviderProtectionFile struct {
	FileID     string `json:"file_id"`
	Target     string `json:"target"`
	Path       string `json:"path"`
	Exists     bool   `json:"exists"`
	ParseError string `json:"parse_error,omitempty"`
}

func cloneProtectionInfo(info *ProviderProtectionInfo) *ProviderProtectionInfo {
	if info == nil {
		return nil
	}
	cloned := *info
	cloned.Files = append([]ProviderProtectionFile{}, info.Files...)
	return &cloned
}

type ProviderConfigBackupFile struct {
	FileID string `json:"file_id"`
	Path   string `json:"path"`
}

type ResetProvidersResult struct {
	Backups []ProviderConfigBackupFile `json:"backups"`
	State   ProvidersState             `json:"state"`
}

type ProviderConfigFileTarget struct {
	Kind   string `json:"kind"`
	FileID string `json:"file_id,omitempty"`
}

type ProviderSummary struct {
	ID                string              `json:"id"`
	Name              string              `json:"name"`
	PresetID          string              `json:"preset_id"`
	SiteID            string              `json:"site_id"`
	BaseURL           string              `json:"base_url"`
	EffectiveBaseURL  string              `json:"effective_base_url"`
	HasAPIKey         bool                `json:"has_api_key"`
	APIKeyMasked      string              `json:"api_key_masked"`
	ActiveTaskCount   int                 `json:"active_task_count"`
	SupportsDiscovery bool                `json:"supports_discovery"`
	Models            []ProviderModelView `json:"models"`
	CreatedAt         int64               `json:"created_at"`
	UpdatedAt         int64               `json:"updated_at"`
}

type UpdateAPIKeyMode string

const (
	UpdateAPIKeyModeKeep    UpdateAPIKeyMode = "keep"
	UpdateAPIKeyModeReplace UpdateAPIKeyMode = "replace"
	UpdateAPIKeyModeClear   UpdateAPIKeyMode = "clear"
)

type CreateProviderInput struct {
	Name     string               `json:"name"`
	PresetID string               `json:"preset_id"`
	SiteID   string               `json:"site_id"`
	BaseURL  string               `json:"base_url"`
	APIKey   string               `json:"api_key"`
	Models   []ProviderModelInput `json:"models"`
}

type UpdateProviderInput struct {
	ID         string               `json:"id"`
	Name       string               `json:"name"`
	PresetID   string               `json:"preset_id,omitempty"`
	SiteID     string               `json:"site_id"`
	BaseURL    string               `json:"base_url"`
	APIKeyMode UpdateAPIKeyMode     `json:"api_key_mode"`
	APIKey     string               `json:"api_key,omitempty"`
	Models     []ProviderModelInput `json:"models"`
}

type RegistryCatalog struct {
	Presets            []PresetInfo            `json:"presets"`
	BuiltinMediaModels []BuiltinMediaModelInfo `json:"builtin_media_models"`
	MediaProtocols     []MediaProtocolInfo     `json:"media_protocols"`
	LLMProtocols       []LLMProtocolInfo       `json:"llm_protocols"`
}

type PresetInfo struct {
	ID                 string                   `json:"id"`
	Name               string                   `json:"name"`
	DefaultSiteID      string                   `json:"default_site_id"`
	Sites              []PresetSiteInfo         `json:"sites"`
	DefaultBaseURL     string                   `json:"default_base_url"`
	SupportsDiscovery  bool                     `json:"supports_discovery"`
	SupportedNodeKinds []string                 `json:"supported_node_kinds"`
	BuiltinModels      []PresetBuiltinModelInfo `json:"builtin_models"`
}

type PresetSiteInfo struct {
	ID      string `json:"id"`
	BaseURL string `json:"base_url"`
}

type PresetBuiltinModelInfo struct {
	ModelID            string                `json:"model_id"`
	DisplayName        string                `json:"display_name"`
	NodeKind           string                `json:"node_kind"`
	Binding            string                `json:"binding"`
	BindingDisplayName string                `json:"binding_display_name"`
	CanConfigure       bool                  `json:"can_configure"`
	TextCapabilities   *TextCapabilitiesView `json:"text_capabilities,omitempty"`
}

type BuiltinMediaModelInfo struct {
	Binding         string `json:"binding"`
	Namespace       string `json:"namespace"`
	NamespaceName   string `json:"namespace_name"`
	ModelID         string `json:"model_id"`
	DisplayName     string `json:"display_name"`
	NodeKind        string `json:"node_kind"`
	ProtocolBinding string `json:"protocol_binding"`
	ProtocolName    string `json:"protocol_name"`
}

type MediaProtocolInfo struct {
	Binding       string   `json:"binding"`
	Namespace     string   `json:"namespace"`
	NamespaceName string   `json:"namespace_name"`
	ProtocolID    string   `json:"protocol_id"`
	DisplayName   string   `json:"display_name"`
	EndpointPath  string   `json:"endpoint_path"`
	ExampleModels []string `json:"example_models,omitempty"`
	NodeKind      string   `json:"node_kind"`
}

type LLMProtocolInfo struct {
	Binding     string `json:"binding"`
	DisplayName string `json:"display_name"`
}

var (
	ErrProviderNotFound                = platform.NewAppError("provider_not_found", nil)
	ErrProviderNameConflict            = platform.NewAppError("provider_name_conflict", nil)
	ErrProviderLocked                  = platform.NewAppError("provider_locked", nil)
	ErrModelNotFound                   = platform.NewAppError("model_not_found", nil)
	ErrProviderChanged                 = platform.NewAppError("provider_config_changed", nil)
	ErrUnsupportedOptions              = platform.NewAppError("provider_dynamic_options_unsupported", nil)
	ErrInvalidProviderConfig           = platform.NewAppError("provider_config_invalid", nil)
	ErrProviderStoreProtected          = platform.NewAppError("provider_store_protected", nil)
	ErrProviderIdentityImmutable       = platform.NewAppError("provider_identity_immutable", nil)
	ErrProviderConfigFileForbidden     = platform.NewAppError("provider_config_file_forbidden", nil)
	ErrProviderModelIDDuplicate        = platform.NewAppError("provider_model_id_duplicate", nil)
	ErrProviderModelBindingInvalid     = platform.NewAppError("provider_model_binding_invalid", nil)
	ErrProviderModelRebindKindMismatch = platform.NewAppError("provider_model_rebind_kind_mismatch", nil)
)

// Service owns the single generation runtime: registry, providers.json store,
// capability catalog, task engine and dynamic option queries.
type Service struct {
	mu                sync.RWMutex
	store             *platform.Store
	changes           *platform.Changes
	dataDir           string
	requestHTTPClient *http.Client
	textHTTPClient    *http.Client

	registry              *Registry
	cache                 *providerCache
	providers             []*Provider
	stagedDiscovery       map[stagedDiscoveryKey]stagedDiscoveryEntry
	stagedDiscoverySeq    uint64
	storeStatus           ProviderStoreStatus
	providerRescanPending bool
	recovery              *ProviderRecoveryNotice
	protection            *ProviderProtectionInfo
	registered            map[string]string
	assets                *asset.Service
	tasks                 *taskEngine
	outcomeMu             sync.RWMutex
	outcomeBuilder        OutcomeStatementBuilder
	overwriteMu           sync.RWMutex
	overwriteCoordinator  TextOverwriteUndoCoordinator
}

// New 仅构造内存态服务；providers.json 必须由调用方在 Registry 注册并 Freeze 后显式 LoadProviders
func New(store *platform.Store, changes *platform.Changes, dataDir string) *Service {
	service := &Service{
		store:             store,
		changes:           changes,
		dataDir:           dataDir,
		requestHTTPClient: platform.NewHTTPClient(0),
		textHTTPClient:    platform.NewHTTPClientWithResponseHeaderTimeout(60 * time.Second),
		registry:          NewRegistry(),
		cache:             newProviderCache(dataDir),
		providers:         []*Provider{},
		storeStatus:       ProviderStoreStatusReady,
		registered:        map[string]string{},
	}
	service.tasks = newTaskEngine(service)
	return service
}

func (service *Service) Registry() *Registry {
	if service == nil {
		return NewRegistry()
	}
	return service.registry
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

func (service *Service) publishProviderBatch(changes ...platform.Change) {
	if service.changes == nil {
		return
	}
	service.changes.PublishBatch(changes...)
}

func invalidProviderConfigError(code string) error {
	return platform.WrapAppError(code, nil, ErrInvalidProviderConfig)
}

func providerModelBindingInvalidError(cause error) error {
	return platform.WrapAppError("provider_model_binding_invalid", nil, cause)
}

func providerModelRebindMismatchError() error {
	return platform.WrapAppError("provider_model_rebind_kind_mismatch", nil, ErrInvalidProviderConfig)
}

func (service *Service) isReadOnlyProtectedLocked() bool {
	return service.storeStatus == ProviderStoreStatusReadOnlyProtected
}

func (service *Service) isReadOnlyProtected() bool {
	service.mu.RLock()
	defer service.mu.RUnlock()
	return service.isReadOnlyProtectedLocked()
}

func (service *Service) clearRecoveryAfterPersistLocked() {
	if service.storeStatus == ProviderStoreStatusRecoveredFromBackup {
		service.storeStatus = ProviderStoreStatusReady
	}
	if service.recovery != nil {
		service.recovery = nil
	}
}

func (service *Service) GetProvidersState(ctx context.Context) (ProvidersState, error) {
	service.mu.RLock()
	status := service.storeStatus
	providers := make([]Provider, 0, len(service.providers))
	if !service.isReadOnlyProtectedLocked() {
		for _, provider := range service.providers {
			providers = append(providers, cloneProvider(*provider))
		}
	}
	recovery := cloneRecoveryNotice(service.recovery)
	protection := cloneProtectionInfo(service.protection)
	service.mu.RUnlock()

	summaries := make([]ProviderSummary, 0, len(providers))
	for _, provider := range providers {
		summary, err := service.summarizeProvider(ctx, provider)
		if err != nil {
			return ProvidersState{}, err
		}
		summaries = append(summaries, summary)
	}
	if err := ctx.Err(); err != nil {
		return ProvidersState{}, err
	}
	return ProvidersState{
		Status:     status,
		Providers:  summaries,
		Recovery:   recovery,
		Protection: protection,
	}, nil
}

func (service *Service) ProviderSummaryByID(ctx context.Context, id string) (ProviderSummary, error) {
	provider, ok := service.providerCopy(id)
	if !ok {
		return ProviderSummary{}, fmt.Errorf("%w: %s", ErrProviderNotFound, id)
	}
	return service.summarizeProvider(ctx, provider)
}

func (service *Service) summarizeProvider(ctx context.Context, provider Provider) (ProviderSummary, error) {
	activeCount, err := countNonTerminalProviderTasks(ctx, service.store, provider.ID)
	if err != nil {
		return ProviderSummary{}, err
	}
	return service.summaryOf(provider, activeCount), nil
}

func (service *Service) summaryOf(provider Provider, activeTaskCount int) ProviderSummary {
	models := service.resolvedModels(provider)
	views := make([]ProviderModelView, 0, len(models))
	for _, model := range models {
		views = append(views, model.view)
	}
	return ProviderSummary{
		ID:                provider.ID,
		Name:              provider.Name,
		PresetID:          provider.PresetID,
		SiteID:            provider.SiteID,
		BaseURL:           provider.BaseURL,
		EffectiveBaseURL:  effectiveBaseURL(service.registry, provider),
		HasAPIKey:         provider.APIKey != "",
		APIKeyMasked:      maskAPIKey(provider.APIKey),
		ActiveTaskCount:   activeTaskCount,
		SupportsDiscovery: service.presetSupportsDiscovery(provider.PresetID),
		Models:            views,
		CreatedAt:         provider.CreatedAt,
		UpdatedAt:         provider.UpdatedAt,
	}
}

func (service *Service) presetSupportsDiscovery(presetID string) bool {
	if presetID == "" {
		return false
	}
	preset, ok := service.registry.Preset(presetID)
	return ok && preset.Discoverer != nil
}

func countNonTerminalProviderTasks(ctx context.Context, store *platform.Store, providerID string) (int, error) {
	if store == nil || providerID == "" {
		return 0, nil
	}
	rows, err := store.Query(ctx, `SELECT COUNT(*) FROM generation_tasks
		WHERE provider_id=? AND status IN (`+nonTerminalStatusList()+`)`, providerID)
	if err != nil {
		return 0, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		return 0, fmt.Errorf("generation: expected one provider task count row")
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		return 0, fmt.Errorf("generation: provider task count has type %T", rows.Values[0][0])
	}
	return int(count), nil
}

func (service *Service) CreateProvider(ctx context.Context, input CreateProviderInput) (ProviderSummary, error) {
	var summary ProviderSummary
	var createdID string
	err := service.withWrite(ctx, func(ctx context.Context) error {
		service.mu.Lock()
		defer service.mu.Unlock()
		if service.isReadOnlyProtectedLocked() {
			return ErrProviderStoreProtected
		}
		name := strings.TrimSpace(input.Name)
		if name == "" {
			return invalidProviderConfigError("provider_name_required")
		}
		if service.nameTakenLocked(name, "") {
			return fmt.Errorf("%w: %s", ErrProviderNameConflict, name)
		}
		presetID := strings.TrimSpace(input.PresetID)
		siteID, baseURL, err := service.resolveProviderConnectionLocked(presetID, input.SiteID, input.BaseURL)
		if err != nil {
			return err
		}
		apiKey := strings.TrimSpace(input.APIKey)
		nowTime := time.Now()
		connFingerprint := providerConnFingerprint(service.registry, Provider{
			PresetID: presetID, SiteID: siteID, BaseURL: baseURL, APIKey: apiKey,
		})
		discovery := service.stagedDiscoverySnapshotLocked(presetID, connFingerprint, nowTime)
		models, err := service.normalizeProviderModelsLocked(presetID, input.Models, nil, discovery)
		if err != nil {
			return err
		}
		now := nowTime.UnixMilli()
		provider := &Provider{
			ID:        rand.Text(),
			Name:      name,
			PresetID:  presetID,
			SiteID:    siteID,
			BaseURL:   baseURL,
			APIKey:    apiKey,
			Models:    models,
			CreatedAt: now,
			UpdatedAt: now,
		}
		next := make([]*Provider, 0, len(service.providers)+1)
		next = append(next, service.providers...)
		next = append(next, provider)
		if err := service.persistProvidersLocked(next); err != nil {
			return err
		}
		service.providers = next
		service.clearRecoveryAfterPersistLocked()
		service.promoteStagedDiscoveryLocked(*provider, nowTime)
		createdID = provider.ID
		summary = service.summaryOf(*provider, 0)
		return nil
	})
	if err != nil {
		return ProviderSummary{}, err
	}
	service.publishProvider(createdID, "created")
	return summary, nil
}

func (service *Service) UpdateProvider(ctx context.Context, input UpdateProviderInput) (ProviderSummary, error) {
	var summary ProviderSummary
	var updatedID string
	err := service.withWrite(ctx, func(ctx context.Context) error {
		service.mu.Lock()
		defer service.mu.Unlock()
		if service.isReadOnlyProtectedLocked() {
			return ErrProviderStoreProtected
		}
		existing := service.findLocked(input.ID)
		if existing == nil {
			return fmt.Errorf("%w: %s", ErrProviderNotFound, input.ID)
		}
		requestedPresetID := strings.TrimSpace(input.PresetID)
		if requestedPresetID != "" && requestedPresetID != existing.PresetID {
			return ErrProviderIdentityImmutable
		}
		name := strings.TrimSpace(input.Name)
		if name == "" {
			return invalidProviderConfigError("provider_name_required")
		}
		if service.nameTakenLocked(name, existing.ID) {
			return fmt.Errorf("%w: %s", ErrProviderNameConflict, name)
		}
		siteID, baseURL, err := service.resolveProviderConnectionLocked(existing.PresetID, input.SiteID, input.BaseURL)
		if err != nil {
			return err
		}
		apiKey, err := updateAPIKey(existing.APIKey, input.APIKeyMode, input.APIKey)
		if err != nil {
			return err
		}
		activeCount, err := countNonTerminalProviderTasks(ctx, service.store, existing.ID)
		if err != nil {
			return err
		}
		if activeCount > 0 && (siteID != existing.SiteID || baseURL != existing.BaseURL) {
			return ErrProviderLocked
		}
		oldFingerprint := providerConnFingerprint(service.registry, *existing)
		newFingerprint := providerConnFingerprint(service.registry, Provider{
			ID: existing.ID, PresetID: existing.PresetID, SiteID: siteID, BaseURL: baseURL, APIKey: apiKey,
		})
		nowTime := time.Now()
		var discovery *DiscoveryCacheEntry
		if existing.PresetID != "" {
			if newFingerprint == oldFingerprint {
				if service.cache != nil {
					if entry, ok := service.cache.GetDiscovery(existing.ID, newFingerprint); ok {
						discovery = &entry
					}
				}
			} else {
				discovery = service.stagedDiscoverySnapshotLocked(existing.PresetID, newFingerprint, nowTime)
			}
		}
		models, err := service.normalizeProviderModelsLocked(existing.PresetID, input.Models, existing.Models, discovery)
		if err != nil {
			return err
		}
		updated := cloneProvider(*existing)
		updated.Name = name
		updated.SiteID = siteID
		updated.BaseURL = baseURL
		updated.APIKey = apiKey
		updated.Models = models
		updated.UpdatedAt = nowTime.UnixMilli()
		next := make([]*Provider, 0, len(service.providers))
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
		service.clearRecoveryAfterPersistLocked()
		if oldFingerprint != newFingerprint && service.cache != nil {
			_ = service.cache.PurgeProvider(updated.ID)
		}
		service.promoteStagedDiscoveryLocked(updated, nowTime)
		updatedID = updated.ID
		summary = service.summaryOf(updated, activeCount)
		return nil
	})
	if err != nil {
		return ProviderSummary{}, err
	}
	service.publishProvider(updatedID, "updated")
	return summary, nil
}

// EnableProviderModel 供画布一键启用禁用模型：显式条目无损恢复，纯内置与有效远端快照写入启用项
func (service *Service) EnableProviderModel(ctx context.Context, providerID, modelID string) (ProviderSummary, error) {
	service.mu.Lock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.Unlock()
		return ProviderSummary{}, ErrProviderStoreProtected
	}
	existing := service.findLocked(providerID)
	if existing == nil {
		service.mu.Unlock()
		return ProviderSummary{}, fmt.Errorf("%w: %s", ErrProviderNotFound, providerID)
	}
	activeCount, err := countNonTerminalProviderTasks(ctx, service.store, existing.ID)
	if err != nil {
		service.mu.Unlock()
		return ProviderSummary{}, err
	}
	var target *resolvedProviderModel
	for _, resolved := range service.resolvedModels(*existing) {
		if resolved.view.ModelID == modelID {
			candidate := resolved
			target = &candidate
			break
		}
	}
	if target == nil {
		service.mu.Unlock()
		return ProviderSummary{}, fmt.Errorf("%w: %s", ErrModelNotFound, modelID)
	}
	if target.view.BindingStatus == BindingStatusUnavailable {
		service.mu.Unlock()
		return ProviderSummary{}, providerModelBindingInvalidError(fmt.Errorf("model %s binding unavailable", modelID))
	}
	if target.view.Enabled {
		summary := service.summaryOf(*existing, activeCount)
		service.mu.Unlock()
		return summary, nil
	}
	updated := cloneProvider(*existing)
	explicitIndex := -1
	for index := range updated.Models {
		if updated.Models[index].ModelID == modelID {
			explicitIndex = index
			break
		}
	}
	if explicitIndex >= 0 {
		updated.Models[explicitIndex].Enabled = true
	} else if target.builtin != nil && target.isPureBuiltin {
		updated.Models = append(updated.Models, ModelEntry{
			ModelID:  modelID,
			NodeKind: target.view.NodeKind,
			Source:   ModelSourceBuiltin,
			Enabled:  true,
		})
	} else {
		updated.Models = append(updated.Models, ModelEntry{
			ModelID:  modelID,
			NodeKind: target.view.NodeKind,
			Source:   ModelSourceRemote,
			Enabled:  true,
			Binding:  target.view.Binding,
		})
	}
	updated.UpdatedAt = time.Now().UnixMilli()
	next := make([]*Provider, 0, len(service.providers))
	for _, current := range service.providers {
		if current.ID == updated.ID {
			clone := updated
			next = append(next, &clone)
			continue
		}
		next = append(next, current)
	}
	if err := service.persistProvidersLocked(next); err != nil {
		service.mu.Unlock()
		return ProviderSummary{}, err
	}
	service.providers = next
	service.clearRecoveryAfterPersistLocked()
	summary := service.summaryOf(updated, activeCount)
	service.mu.Unlock()
	service.publishProvider(providerID, "updated")
	return summary, nil
}

func updateAPIKey(existing string, mode UpdateAPIKeyMode, inputKey string) (string, error) {
	switch mode {
	case UpdateAPIKeyModeKeep:
		return existing, nil
	case UpdateAPIKeyModeReplace:
		return strings.TrimSpace(inputKey), nil
	case UpdateAPIKeyModeClear:
		return "", nil
	default:
		return "", invalidProviderConfigError("provider_config_invalid")
	}
}

func (service *Service) DeleteProvider(ctx context.Context, id string) error {
	var deleted bool
	err := service.withWrite(ctx, func(ctx context.Context) error {
		service.mu.Lock()
		defer service.mu.Unlock()
		if service.isReadOnlyProtectedLocked() {
			return ErrProviderStoreProtected
		}
		if service.findLocked(id) == nil {
			return fmt.Errorf("%w: %s", ErrProviderNotFound, id)
		}
		activeCount, err := countNonTerminalProviderTasks(ctx, service.store, id)
		if err != nil {
			return err
		}
		if activeCount > 0 {
			return platform.WrapAppError("provider_locked_delete", nil, ErrProviderLocked)
		}
		next := make([]*Provider, 0, len(service.providers))
		for _, provider := range service.providers {
			if provider.ID != id {
				next = append(next, provider)
			}
		}
		if err := service.persistProvidersLocked(next); err != nil {
			return err
		}
		service.providers = next
		service.clearRecoveryAfterPersistLocked()
		if service.cache != nil {
			_ = service.cache.PurgeProvider(id)
		}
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

// resolveProviderConnectionLocked 校验预设/自定义站点与覆盖 BaseURL，并返回规范化后的连接字段
func (service *Service) resolveProviderConnectionLocked(presetID, siteID, baseURL string) (string, string, error) {
	presetID = strings.TrimSpace(presetID)
	siteID = strings.TrimSpace(siteID)
	baseURL = strings.TrimSpace(baseURL)
	if presetID != "" {
		preset, ok := service.registry.Preset(presetID)
		if !ok {
			return "", "", invalidProviderConfigError("provider_invalid_preset")
		}
		if baseURL != "" {
			if siteID != "" {
				return "", "", invalidProviderConfigError("provider_config_invalid")
			}
			normalized, err := normalizeBaseURL(baseURL)
			if err != nil {
				return "", "", err
			}
			return "", normalized, nil
		}
		if siteID != "" {
			if _, ok := presetSite(preset, siteID); !ok {
				return "", "", invalidProviderConfigError("provider_invalid_site")
			}
			return siteID, "", nil
		}
		if len(preset.Sites) > 1 {
			if preset.DefaultSiteID == "" {
				return "", "", invalidProviderConfigError("provider_invalid_site")
			}
			return preset.DefaultSiteID, "", nil
		}
		return "", "", nil
	}
	if siteID != "" {
		return "", "", invalidProviderConfigError("provider_custom_no_site")
	}
	if baseURL == "" {
		return "", "", invalidProviderConfigError("provider_base_url_required")
	}
	normalized, err := normalizeBaseURL(baseURL)
	if err != nil {
		return "", "", err
	}
	return "", normalized, nil
}

func presetSite(preset Preset, siteID string) (PresetSite, bool) {
	for _, site := range preset.Sites {
		if site.ID == siteID {
			return site, true
		}
	}
	return PresetSite{}, false
}

func normalizeBaseURL(value string) (string, error) {
	if value == "" {
		return "", nil
	}
	parsed, err := url.Parse(value)
	if err != nil {
		return "", invalidProviderConfigError("provider_base_url_invalid")
	}
	if parsed.User != nil {
		return "", invalidProviderConfigError("provider_base_url_has_userinfo")
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", invalidProviderConfigError("provider_base_url_scheme")
	}
	if parsed.Hostname() == "" {
		return "", invalidProviderConfigError("provider_base_url_missing_host")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", invalidProviderConfigError("provider_base_url_has_query_or_fragment")
	}
	return strings.TrimRight(value, "/"), nil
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

func maskAPIKey(key string) string {
	if key == "" {
		return ""
	}
	if len(key) <= 12 {
		return "********"
	}
	return key[:4] + "********" + key[len(key)-4:]
}

func effectiveBaseURL(registry *Registry, provider Provider) string {
	if provider.BaseURL != "" {
		return provider.BaseURL
	}
	if provider.PresetID == "" || registry == nil {
		return ""
	}
	preset, ok := registry.Preset(provider.PresetID)
	if !ok {
		return ""
	}
	if provider.SiteID != "" {
		if site, ok := presetSite(preset, provider.SiteID); ok {
			return site.BaseURL
		}
	}
	if preset.DefaultBaseURL != "" {
		return preset.DefaultBaseURL
	}
	if preset.DefaultSiteID != "" {
		if site, ok := presetSite(preset, preset.DefaultSiteID); ok {
			return site.BaseURL
		}
	}
	if len(preset.Sites) == 1 {
		return preset.Sites[0].BaseURL
	}
	return ""
}
