package generation

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

const (
	probeTimeout         = 15 * time.Second
	probeConcurrency     = 4
	stagedDiscoveryTTL   = 10 * time.Minute
	stagedDiscoveryLimit = 32
)

type DraftAPIKeyMode string

const (
	DraftAPIKeyModeStored DraftAPIKeyMode = "stored"
	DraftAPIKeyModeInline DraftAPIKeyMode = "inline"
)

type DiscoverProviderModelsInput struct {
	ProviderID string          `json:"provider_id,omitempty"`
	PresetID   string          `json:"preset_id"`
	SiteID     string          `json:"site_id"`
	BaseURL    string          `json:"base_url"`
	APIKeyMode DraftAPIKeyMode `json:"api_key_mode"`
	APIKey     string          `json:"api_key,omitempty"`
}

type DiscoverModelsResult struct {
	Supported bool                `json:"supported"`
	Complete  bool                `json:"complete"`
	Models    []ProviderModelView `json:"models"`
	CachedAt  int64               `json:"cached_at"`
}

type DraftModelBindingInput struct {
	ModelID  string `json:"model_id,omitempty"`
	NodeKind string `json:"node_kind,omitempty"`
	Binding  string `json:"binding,omitempty"`
	Enabled  bool   `json:"enabled"`
}

type PingProviderInput struct {
	ProviderID string                   `json:"provider_id,omitempty"`
	PresetID   string                   `json:"preset_id"`
	SiteID     string                   `json:"site_id"`
	BaseURL    string                   `json:"base_url"`
	APIKeyMode DraftAPIKeyMode          `json:"api_key_mode"`
	APIKey     string                   `json:"api_key,omitempty"`
	Models     []DraftModelBindingInput `json:"models"`
}

type PingStatus string

const (
	PingStatusPassed      PingStatus = "passed"
	PingStatusPartial     PingStatus = "partial"
	PingStatusFailed      PingStatus = "failed"
	PingStatusUnsupported PingStatus = "unsupported"
)

type PingProbeItem struct {
	ProbeKey string                    `json:"probe_key"`
	Label    string                    `json:"label"`
	Status   PingStatus                `json:"status"`
	Error    *platform.AppErrorPayload `json:"error,omitempty"`
}

type PingResult struct {
	Status PingStatus      `json:"status"`
	Items  []PingProbeItem `json:"items"`
}

type stagedDiscoveryKey struct {
	presetID        string
	connFingerprint string
}

type stagedDiscoveryEntry struct {
	snapshot  DiscoveryCacheEntry
	expiresAt time.Time
	lastUsed  uint64
}

type collectedProbe struct {
	key    string
	label  string
	prober Prober
}

func (service *Service) DiscoverProviderModels(ctx context.Context, input DiscoverProviderModelsInput) (DiscoverModelsResult, error) {
	if err := service.ready(); err != nil {
		return DiscoverModelsResult{}, err
	}
	presetID := strings.TrimSpace(input.PresetID)
	service.mu.RLock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.RUnlock()
		return DiscoverModelsResult{}, ErrProviderStoreProtected
	}
	if presetID == "" {
		service.mu.RUnlock()
		return unsupportedDiscoverResult(), nil
	}
	preset, ok := service.registry.Preset(presetID)
	if !ok {
		service.mu.RUnlock()
		return DiscoverModelsResult{}, invalidProviderConfigError("provider_invalid_preset")
	}
	discoverer := preset.Discoverer
	if isNilValue(discoverer) {
		service.mu.RUnlock()
		return unsupportedDiscoverResult(), nil
	}
	conn, savedAtStart, err := service.resolveDraftTargetLocked(
		input.ProviderID, presetID, input.SiteID, input.BaseURL, input.APIKeyMode, input.APIKey,
	)
	service.mu.RUnlock()
	if err != nil {
		return DiscoverModelsResult{}, err
	}
	reqFP := conn.Fingerprint()
	targetedSaved := savedAtStart != nil && savedAtStart.PresetID == presetID &&
		providerConnFingerprint(service.registry, *savedAtStart) == reqFP

	discRes, err := discoverer.DiscoverModels(ctx, conn)
	if err != nil {
		return DiscoverModelsResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return DiscoverModelsResult{}, err
	}

	now := time.Now()
	fetchedAt := now.UnixMilli()
	if targetedSaved {
		providerID := strings.TrimSpace(input.ProviderID)
		service.mu.Lock()
		current := service.findLocked(providerID)
		if current == nil || current.PresetID != presetID ||
			providerConnFingerprint(service.registry, *current) != reqFP {
			service.mu.Unlock()
			return DiscoverModelsResult{}, fmt.Errorf("%w: %s", ErrProviderChanged, providerID)
		}
		var previous *DiscoveryCacheEntry
		if service.cache != nil {
			if existing, ok := service.cache.GetDiscovery(current.ID, reqFP); ok {
				previous = &existing
			}
		}
		merged := mergeDiscoverySnapshot(previous, discRes, reqFP, fetchedAt)
		if service.cache != nil {
			_ = service.cache.SetDiscovery(current.ID, merged)
		}
		views := service.modelViewsWithDiscovery(*current, &merged)
		id := current.ID
		service.mu.Unlock()
		service.publishProvider(id, "updated")
		return DiscoverModelsResult{
			Supported: true,
			Complete:  merged.Complete,
			Models:    views,
			CachedAt:  merged.FetchedAt,
		}, nil
	}

	service.mu.Lock()
	key := stagedDiscoveryKey{presetID: presetID, connFingerprint: reqFP}
	var previous *DiscoveryCacheEntry
	if existing, ok := service.getStagedDiscoveryLocked(key, now); ok {
		previous = &existing
	}
	merged := mergeDiscoverySnapshot(previous, discRes, reqFP, fetchedAt)
	service.setStagedDiscoveryLocked(key, merged, now)
	views := service.modelViewsWithDiscovery(Provider{PresetID: presetID}, &merged)
	service.mu.Unlock()
	return DiscoverModelsResult{
		Supported: true,
		Complete:  merged.Complete,
		Models:    views,
		CachedAt:  merged.FetchedAt,
	}, nil
}

func unsupportedDiscoverResult() DiscoverModelsResult {
	return DiscoverModelsResult{Supported: false, Complete: false, Models: []ProviderModelView{}, CachedAt: 0}
}

func mergeDiscoverySnapshot(previous *DiscoveryCacheEntry, result DiscoverResult, fingerprint string, fetchedAt int64) DiscoveryCacheEntry {
	var models []DiscoveredModel
	if result.Complete {
		models = mergeDiscoveredModels(nil, result.Models)
	} else {
		var base []DiscoveredModel
		if previous != nil && previous.ConnFingerprint == fingerprint {
			base = previous.Models
		}
		models = mergeDiscoveredModels(base, result.Models)
	}
	if models == nil {
		models = []DiscoveredModel{}
	}
	return DiscoveryCacheEntry{
		ConnFingerprint: fingerprint,
		FetchedAt:       fetchedAt,
		Complete:        result.Complete,
		Models:          models,
	}
}

func mergeDiscoveredModels(base []DiscoveredModel, incoming []DiscoveredModel) []DiscoveredModel {
	merged := make([]DiscoveredModel, 0, len(base)+len(incoming))
	index := make(map[string]int, len(base)+len(incoming))
	for _, model := range base {
		if model.ModelID == "" {
			continue
		}
		if _, exists := index[model.ModelID]; exists {
			continue
		}
		index[model.ModelID] = len(merged)
		merged = append(merged, model)
	}
	for _, model := range incoming {
		if model.ModelID == "" {
			continue
		}
		if position, exists := index[model.ModelID]; exists {
			merged[position] = model
			continue
		}
		index[model.ModelID] = len(merged)
		merged = append(merged, model)
	}
	return merged
}

func (service *Service) modelViewsWithDiscovery(provider Provider, snapshot *DiscoveryCacheEntry) []ProviderModelView {
	resolved := resolveProviderModels(service.registry, provider, snapshot)
	views := make([]ProviderModelView, 0, len(resolved))
	for _, model := range resolved {
		views = append(views, model.view)
	}
	return views
}

func (service *Service) pruneStagedDiscoveryLocked(now time.Time) {
	for key, entry := range service.stagedDiscovery {
		if !now.Before(entry.expiresAt) {
			delete(service.stagedDiscovery, key)
		}
	}
}

func (service *Service) getStagedDiscoveryLocked(key stagedDiscoveryKey, now time.Time) (DiscoveryCacheEntry, bool) {
	service.pruneStagedDiscoveryLocked(now)
	entry, ok := service.stagedDiscovery[key]
	if !ok {
		return DiscoveryCacheEntry{}, false
	}
	return cloneDiscoveryEntry(entry.snapshot), true
}

func (service *Service) setStagedDiscoveryLocked(key stagedDiscoveryKey, snapshot DiscoveryCacheEntry, now time.Time) {
	service.pruneStagedDiscoveryLocked(now)
	if service.stagedDiscovery == nil {
		service.stagedDiscovery = map[stagedDiscoveryKey]stagedDiscoveryEntry{}
	}
	service.stagedDiscoverySeq++
	service.stagedDiscovery[key] = stagedDiscoveryEntry{
		snapshot:  cloneDiscoveryEntry(snapshot),
		expiresAt: now.Add(stagedDiscoveryTTL),
		lastUsed:  service.stagedDiscoverySeq,
	}
	for len(service.stagedDiscovery) > stagedDiscoveryLimit {
		var oldestKey stagedDiscoveryKey
		var oldestUse uint64
		first := true
		for candidate, entry := range service.stagedDiscovery {
			if first || entry.lastUsed < oldestUse {
				oldestKey = candidate
				oldestUse = entry.lastUsed
				first = false
			}
		}
		delete(service.stagedDiscovery, oldestKey)
	}
}

func (service *Service) takeStagedDiscoveryLocked(key stagedDiscoveryKey, now time.Time) (DiscoveryCacheEntry, bool) {
	service.pruneStagedDiscoveryLocked(now)
	entry, ok := service.stagedDiscovery[key]
	if !ok {
		return DiscoveryCacheEntry{}, false
	}
	delete(service.stagedDiscovery, key)
	return cloneDiscoveryEntry(entry.snapshot), true
}

func (service *Service) stagedDiscoverySnapshotLocked(presetID, fingerprint string, now time.Time) *DiscoveryCacheEntry {
	if presetID == "" || fingerprint == "" {
		return nil
	}
	snapshot, ok := service.getStagedDiscoveryLocked(
		stagedDiscoveryKey{presetID: presetID, connFingerprint: fingerprint}, now,
	)
	if !ok {
		return nil
	}
	return &snapshot
}

func (service *Service) promoteStagedDiscoveryLocked(provider Provider, now time.Time) {
	if provider.PresetID == "" || service.cache == nil {
		return
	}
	fingerprint := providerConnFingerprint(service.registry, provider)
	snapshot, ok := service.takeStagedDiscoveryLocked(
		stagedDiscoveryKey{presetID: provider.PresetID, connFingerprint: fingerprint}, now,
	)
	if !ok {
		return
	}
	snapshot.ConnFingerprint = fingerprint
	_ = service.cache.SetDiscovery(provider.ID, snapshot)
}

func (service *Service) resolveDraftTargetLocked(
	providerID, presetID, siteID, baseURL string,
	apiKeyMode DraftAPIKeyMode,
	apiKey string,
) (Connection, *Provider, error) {
	providerID = strings.TrimSpace(providerID)
	presetID = strings.TrimSpace(presetID)
	siteID = strings.TrimSpace(siteID)
	baseURL = strings.TrimSpace(baseURL)
	var saved *Provider
	if providerID != "" {
		if existing := service.findLocked(providerID); existing != nil {
			snapshot := cloneProvider(*existing)
			saved = &snapshot
		}
	}
	resolvedSiteID, resolvedBaseURL, err := service.resolveProviderConnectionLocked(presetID, siteID, baseURL)
	if err != nil {
		return Connection{}, nil, err
	}
	draftBaseURL := effectiveBaseURL(service.registry, Provider{
		PresetID: presetID, SiteID: resolvedSiteID, BaseURL: resolvedBaseURL,
	})
	var apiKeyValue string
	switch apiKeyMode {
	case DraftAPIKeyModeStored:
		if providerID == "" {
			return Connection{}, nil, invalidProviderConfigError("provider_reuse_key_requires_saved")
		}
		if saved == nil {
			return Connection{}, nil, fmt.Errorf("%w: %s", ErrProviderNotFound, providerID)
		}
		if !sameOriginBaseURL(draftBaseURL, effectiveBaseURL(service.registry, *saved)) {
			return Connection{}, nil, invalidProviderConfigError("provider_reuse_key_origin_mismatch")
		}
		apiKeyValue = saved.APIKey
	case DraftAPIKeyModeInline:
		apiKeyValue = strings.TrimSpace(apiKey)
	default:
		return Connection{}, nil, invalidProviderConfigError("provider_config_invalid")
	}
	client := service.requestHTTPClient
	if presetID == "" {
		client = service.textHTTPClient
	}
	return Connection{
		ProviderID: providerID,
		PresetID:   presetID,
		SiteID:     resolvedSiteID,
		BaseURL:    draftBaseURL,
		APIKey:     apiKeyValue,
		Client:     client,
	}, saved, nil
}

func sameOriginBaseURL(left, right string) bool {
	parsed, err := url.Parse(strings.TrimSpace(left))
	if err != nil || parsed == nil || parsed.Hostname() == "" {
		return false
	}
	return (platform.CredentialScope{BaseURL: strings.TrimSpace(right)}).Allows(parsed)
}

func (service *Service) taskConnectionCredentials(provider Provider, snapshotBaseURL string) (string, string) {
	baseURL := strings.TrimSpace(snapshotBaseURL)
	currentBaseURL := strings.TrimSpace(effectiveBaseURL(service.registry, provider))
	if baseURL == "" {
		return currentBaseURL, provider.APIKey
	}
	if !sameOriginBaseURL(baseURL, currentBaseURL) {
		return baseURL, ""
	}
	return baseURL, provider.APIKey
}

func (service *Service) PingProvider(ctx context.Context, input PingProviderInput) (PingResult, error) {
	if err := service.ready(); err != nil {
		return PingResult{}, err
	}
	service.mu.RLock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.RUnlock()
		return PingResult{}, ErrProviderStoreProtected
	}
	conn, _, err := service.resolveDraftTargetLocked(
		input.ProviderID, input.PresetID, input.SiteID, input.BaseURL, input.APIKeyMode, input.APIKey,
	)
	service.mu.RUnlock()
	if err != nil {
		return PingResult{}, err
	}
	probes := service.collectDraftProbes(strings.TrimSpace(input.PresetID), input.Models)
	if len(probes) == 0 {
		return PingResult{Status: PingStatusUnsupported, Items: []PingProbeItem{}}, nil
	}
	if err := ctx.Err(); err != nil {
		return PingResult{}, err
	}
	outcomes := make([]ProbeResult, len(probes))
	sem := make(chan struct{}, probeConcurrency)
	var wait sync.WaitGroup
	for index := range probes {
		wait.Add(1)
		go func(index int) {
			defer wait.Done()
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				outcomes[index] = ProbeResult{Status: ProbeStatusFailed, Error: ctx.Err()}
				return
			}
			defer func() { <-sem }()
			probeCtx, cancel := context.WithTimeout(ctx, probeTimeout)
			defer cancel()
			outcomes[index] = probes[index].prober.Ping(probeCtx, conn)
		}(index)
	}
	wait.Wait()
	if err := ctx.Err(); err != nil {
		return PingResult{}, err
	}
	items := make([]PingProbeItem, 0, len(probes))
	passed, failed := 0, 0
	for index, probe := range probes {
		outcome := outcomes[index]
		status := outcome.Status
		if status == "" {
			if outcome.Error != nil {
				status = ProbeStatusFailed
			} else {
				status = ProbeStatusPassed
			}
		}
		item := PingProbeItem{ProbeKey: probe.key, Label: probe.label, Status: PingStatus(status)}
		switch status {
		case ProbeStatusPassed:
			passed++
		case ProbeStatusUnsupported:
			item.Status = PingStatusUnsupported
		default:
			failed++
			item.Status = PingStatusFailed
			item.Error = probeErrorPayload(outcome.Error, conn.APIKey)
		}
		items = append(items, item)
	}
	result := PingResult{Status: PingStatusUnsupported, Items: items}
	switch {
	case failed > 0 && passed > 0:
		result.Status = PingStatusPartial
	case failed > 0:
		result.Status = PingStatusFailed
	case passed > 0:
		result.Status = PingStatusPassed
	}
	return result, nil
}

func (service *Service) collectDraftProbes(presetID string, models []DraftModelBindingInput) []collectedProbe {
	probes := make([]collectedProbe, 0)
	seen := map[string]bool{}
	add := func(prober Prober) {
		if isNilValue(prober) {
			return
		}
		spec := prober.ProbeSpec()
		if spec.ProbeKey == "" || seen[spec.ProbeKey] {
			return
		}
		seen[spec.ProbeKey] = true
		probes = append(probes, collectedProbe{key: spec.ProbeKey, label: spec.Label, prober: prober})
	}
	if presetID != "" {
		if preset, ok := service.registry.Preset(presetID); ok && !isNilValue(preset.Prober) {
			add(preset.Prober)
		}
	}
	for _, model := range models {
		if !model.Enabled {
			continue
		}
		rawBinding := strings.TrimSpace(model.Binding)
		if rawBinding == "" {
			continue
		}
		binding, err := ParseBinding(rawBinding)
		if err != nil {
			continue
		}
		switch binding.Kind {
		case BindingKindLLM:
			protocol, ok := service.registry.LLMProtocol(rawBinding)
			if !ok {
				continue
			}
			if prober, ok := protocol.(Prober); ok {
				add(prober)
			}
		case BindingKindProtocol:
			protocol, ok := service.registry.MediaProtocol(rawBinding)
			if !ok {
				continue
			}
			if prober, ok := protocol.(Prober); ok {
				add(prober)
			}
		case BindingKindModel:
			builtin, ok := service.registry.BuiltinMediaModel(rawBinding)
			if !ok {
				continue
			}
			protocol, ok := service.registry.MediaProtocol(builtin.ProtocolBinding)
			if !ok {
				continue
			}
			if prober, ok := protocol.(Prober); ok {
				add(prober)
			}
		}
	}
	return probes
}

func probeErrorPayload(err error, apiKey string) *platform.AppErrorPayload {
	if err == nil {
		return nil
	}
	var appErr *platform.AppError
	if errors.As(err, &appErr) && appErr != nil {
		payload := appErr.Payload()
		if payload == nil {
			payload = &platform.AppErrorPayload{
				Code: "remote_request_failed", Params: map[string]string{"action": "ping"},
			}
		}
		return sanitizeAppErrorPayload(payload, apiKey)
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil && strings.TrimSpace(taskErr.Code) != "" {
		return &platform.AppErrorPayload{
			Code:   strings.TrimSpace(taskErr.Code),
			Params: sanitizeErrorParams(taskErr.Params, apiKey),
		}
	}
	return &platform.AppErrorPayload{
		Code: "remote_request_failed", Params: map[string]string{"action": "ping"},
	}
}

func sanitizeAppErrorPayload(payload *platform.AppErrorPayload, apiKey string) *platform.AppErrorPayload {
	cloned := &platform.AppErrorPayload{
		Code:   payload.Code,
		Params: sanitizeErrorParams(payload.Params, apiKey),
	}
	if len(payload.Issues) > 0 {
		cloned.Issues = make([]platform.ErrorIssue, len(payload.Issues))
		for index, issue := range payload.Issues {
			issue.Params = sanitizeErrorParams(issue.Params, apiKey)
			cloned.Issues[index] = issue
		}
	}
	return cloned
}

func sanitizeErrorParams(params map[string]string, apiKey string) map[string]string {
	if len(params) == 0 {
		return nil
	}
	cloned := make(map[string]string, len(params))
	for key, value := range params {
		if apiKey != "" {
			value = strings.ReplaceAll(value, apiKey, "[REDACTED]")
		}
		cloned[key] = value
	}
	return cloned
}
