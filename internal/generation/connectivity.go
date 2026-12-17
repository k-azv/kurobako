package generation

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/k-azv/kurobako/internal/platform"
)

type PingResult struct {
	OK                 bool `json:"ok"`
	DiscoverySupported bool `json:"discovery_supported"`
}

type PingProviderInput struct {
	ProviderID        string `json:"provider_id"`
	PresetID          string `json:"preset_id"`
	SiteID            string `json:"site_id"`
	BaseURL           string `json:"base_url"`
	APIKey            string `json:"api_key"`
	ReuseStoredAPIKey bool   `json:"reuse_stored_api_key"`
}

type DiscoverModelsResult struct {
	Models           []string `json:"models"`
	DiscoveredModels []string `json:"discovered_models"`
	Supported        bool     `json:"supported"`
	ReasonCode       string   `json:"reason_code,omitempty"`
}

func (service *Service) PingProvider(ctx context.Context, id string) (PingResult, error) {
	if err := service.ready(); err != nil {
		return PingResult{}, err
	}
	if service.isReadOnlyProtected() {
		return PingResult{}, ErrProviderStoreProtected
	}
	provider, ok := service.providerCopy(id)
	if !ok {
		return PingResult{}, fmt.Errorf("%w: %s", ErrProviderNotFound, id)
	}
	return service.pingProvider(ctx, provider)
}

func (service *Service) PingProviderInput(ctx context.Context, input PingProviderInput) (PingResult, error) {
	if err := service.ready(); err != nil {
		return PingResult{}, err
	}
	if service.isReadOnlyProtected() {
		return PingResult{}, ErrProviderStoreProtected
	}
	provider := Provider{
		PresetID: strings.TrimSpace(input.PresetID),
		SiteID:   strings.TrimSpace(input.SiteID),
		BaseURL:  strings.TrimSpace(input.BaseURL),
		APIKey:   strings.TrimSpace(input.APIKey),
	}
	if input.ReuseStoredAPIKey {
		if strings.TrimSpace(input.ProviderID) == "" {
			return PingResult{}, invalidProviderConfigError("provider_reuse_key_requires_saved")
		}
		stored, ok := service.providerCopy(input.ProviderID)
		if !ok {
			return PingResult{}, fmt.Errorf("%w: %s", ErrProviderNotFound, input.ProviderID)
		}
		provider.APIKey = stored.APIKey
	}
	siteID, baseURL, err := service.resolveProviderConnectionLocked(provider.PresetID, provider.SiteID, provider.BaseURL)
	if err != nil {
		return PingResult{}, err
	}
	provider.SiteID = siteID
	provider.BaseURL = baseURL
	return service.pingProvider(ctx, provider)
}

func (service *Service) pingProvider(ctx context.Context, provider Provider) (PingResult, error) {
	probes := service.collectProbes(provider)
	if len(probes) == 0 {
		return PingResult{OK: true, DiscoverySupported: false}, nil
	}
	conn := service.probeConnection(provider)
	for _, probe := range probes {
		result := probe.Ping(ctx, conn)
		if err := ctx.Err(); err != nil {
			return PingResult{}, err
		}
		if result.Status == ProbeStatusFailed {
			return PingResult{OK: false, DiscoverySupported: false}, probeError(result.Error)
		}
	}
	return PingResult{OK: true, DiscoverySupported: false}, nil
}

func (service *Service) collectProbes(provider Provider) []Prober {
	probes := []Prober{}
	seen := map[string]bool{}
	add := func(prober Prober) {
		if isNilValue(prober) {
			return
		}
		key := prober.ProbeSpec().ProbeKey
		if key == "" || seen[key] {
			return
		}
		seen[key] = true
		probes = append(probes, prober)
	}
	if provider.PresetID != "" {
		if preset, ok := service.registry.Preset(provider.PresetID); ok {
			if preset.Prober != nil {
				add(preset.Prober)
			}
		}
	}
	for _, resolved := range resolveProviderModels(service.registry, provider) {
		if !resolved.view.Enabled || resolved.view.BindingStatus != BindingStatusResolved {
			continue
		}
		if resolved.media != nil {
			if prober, ok := resolved.media.Protocol.(Prober); ok {
				add(prober)
			}
		}
		if resolved.llm != nil {
			if prober, ok := resolved.llm.(Prober); ok {
				add(prober)
			}
		}
	}
	return probes
}

func (service *Service) probeConnection(provider Provider) Connection {
	client := service.driverHTTPClient
	if provider.PresetID == "" {
		client = service.textHTTPClient
	}
	return Connection{
		ProviderID: provider.ID,
		PresetID:   provider.PresetID,
		SiteID:     provider.SiteID,
		BaseURL:    effectiveBaseURL(service.registry, provider),
		APIKey:     provider.APIKey,
		Client:     client,
	}
}

func probeError(err error) error {
	if err == nil {
		return platform.NewAppError("remote_business_error", nil)
	}
	if _, ok := platform.AsAppError(err); ok {
		return err
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil && taskErr.Code != "" {
		return errors.Join(platform.NewAppError(taskErr.Code, nil), taskErr)
	}
	return err
}

func (service *Service) DiscoverProviderModels(ctx context.Context, id string) (DiscoverModelsResult, error) {
	if err := service.ready(); err != nil {
		return DiscoverModelsResult{}, err
	}
	if service.isReadOnlyProtected() {
		return DiscoverModelsResult{}, ErrProviderStoreProtected
	}
	provider, ok := service.providerCopy(id)
	if !ok {
		return DiscoverModelsResult{}, fmt.Errorf("%w: %s", ErrProviderNotFound, id)
	}
	enabledIDs := []string{}
	for _, resolved := range resolveProviderModels(service.registry, provider) {
		if resolved.view.Enabled {
			enabledIDs = append(enabledIDs, resolved.view.ModelID)
		}
	}
	if provider.PresetID == "" {
		return DiscoverModelsResult{Models: enabledIDs, DiscoveredModels: []string{}, Supported: false, ReasonCode: "custom_unsupported"}, nil
	}
	preset, ok := service.registry.Preset(provider.PresetID)
	if !ok || preset.Discoverer == nil {
		return DiscoverModelsResult{Models: enabledIDs, DiscoveredModels: []string{}, Supported: false, ReasonCode: "discovery_unsupported"}, nil
	}
	result, err := preset.Discoverer.DiscoverModels(ctx, service.probeConnection(provider))
	if err != nil {
		return DiscoverModelsResult{}, err
	}
	discovered := make([]string, 0, len(result.Models))
	for _, model := range result.Models {
		if model.ModelID != "" {
			discovered = append(discovered, model.ModelID)
		}
	}
	combined := append([]string{}, enabledIDs...)
	for _, modelID := range discovered {
		found := false
		for _, existing := range combined {
			if existing == modelID {
				found = true
				break
			}
		}
		if !found {
			combined = append(combined, modelID)
		}
	}
	return DiscoverModelsResult{
		Models:           combined,
		DiscoveredModels: discovered,
		Supported:        true,
	}, nil
}
