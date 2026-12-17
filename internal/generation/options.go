package generation

import (
	"context"
	"fmt"
)

type DynamicOptionsResult struct {
	Options      []ParameterOption `json:"options"`
	FromCache    bool              `json:"from_cache"`
	CachedAt     int64             `json:"cached_at"`
	RefreshError string            `json:"refresh_error,omitempty"`
}

func (service *Service) ListOptions(ctx context.Context, providerID, paramKey string, refresh bool) (DynamicOptionsResult, error) {
	if err := service.ready(); err != nil {
		return DynamicOptionsResult{}, err
	}
	provider, ok := service.providerCopy(providerID)
	if !ok {
		return DynamicOptionsResult{}, fmt.Errorf("%w: %s", ErrProviderNotFound, providerID)
	}
	var target *resolvedProviderModel
	var paramSpec ParamSpec
	for _, resolved := range resolveProviderModels(service.registry, provider) {
		if !resolved.view.Enabled || resolved.view.BindingStatus != BindingStatusResolved || resolved.media == nil {
			continue
		}
		source, ok := resolved.media.Protocol.(DynamicOptionSource)
		if !ok {
			continue
		}
		candidate := resolved
		target = &candidate
		_ = source
		break
	}
	if target == nil {
		return DynamicOptionsResult{}, fmt.Errorf("%w: %s", ErrUnsupportedOptions, paramKey)
	}
	paramSpec, found := schemaParamByKey(target.media.Capabilities, paramKey)
	if !found || !paramSpec.DynamicOptions {
		return DynamicOptionsResult{}, fmt.Errorf("%w: %s", ErrUnsupportedOptions, paramKey)
	}
	if !refresh {
		return DynamicOptionsResult{Options: convertParamOptions(paramSpec.Options)}, nil
	}
	source, _ := target.media.Protocol.(DynamicOptionSource)
	conn := Connection{
		ProviderID: provider.ID,
		PresetID:   provider.PresetID,
		SiteID:     provider.SiteID,
		BaseURL:    effectiveBaseURL(service.registry, provider),
		APIKey:     provider.APIKey,
		ModelID:    target.view.ModelID,
		Client:     service.driverHTTPClient,
	}
	options, err := source.ListOptions(ctx, conn, target.view.ModelID, paramKey)
	if err != nil {
		return DynamicOptionsResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return DynamicOptionsResult{}, err
	}
	return DynamicOptionsResult{Options: convertDynamicOptions(options)}, nil
}

func convertDynamicOptions(options []ParamOption) []ParameterOption {
	result := make([]ParameterOption, 0, len(options))
	for _, option := range options {
		label := option.Label
		if label == "" {
			label = option.FallbackLabel
		}
		result = append(result, ParameterOption{Value: option.Value, Label: label})
	}
	return result
}
