package generation

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

const (
	DynamicOptionsSourceRemote  = "remote"
	DynamicOptionsSourceCache   = "cache"
	DynamicOptionsSourceBuiltin = "builtin"
)

type DynamicOptionsResult struct {
	Options          []ParamOption      `json:"options"`
	Source           string             `json:"source"`
	CachedAt         int64              `json:"cached_at"`
	RefreshError     *platform.AppError `json:"refresh_error,omitempty"`
	AllowCustomValue bool               `json:"allow_custom_value"`
}

type optionsTarget struct {
	provider           Provider
	paramSpec          ParamSpec
	source             DynamicOptionSource
	connFingerprint    string
	optionsFingerprint string
	remoteModelID      string
}

func (service *Service) resolveOptionsTargetLocked(providerID, modelID, paramKey string) (optionsTarget, error) {
	provider := service.findLocked(providerID)
	if provider == nil {
		return optionsTarget{}, fmt.Errorf("%w: %s", ErrProviderNotFound, providerID)
	}
	var matched *resolvedProviderModel
	for _, resolved := range service.resolvedModels(*provider) {
		if resolved.view.ModelID == modelID {
			candidate := resolved
			matched = &candidate
			break
		}
	}
	if matched == nil {
		return optionsTarget{}, fmt.Errorf("%w: %s", ErrModelNotFound, modelID)
	}
	if matched.media == nil {
		return optionsTarget{}, fmt.Errorf("%w: %s", ErrUnsupportedOptions, paramKey)
	}
	paramSpec, found := schemaParamByKey(matched.media.Capabilities, paramKey)
	if !found || !paramSpec.DynamicOptions {
		return optionsTarget{}, fmt.Errorf("%w: %s", ErrUnsupportedOptions, paramKey)
	}
	source, ok := matched.media.Protocol.(DynamicOptionSource)
	if !ok || isNilValue(source) {
		return optionsTarget{}, fmt.Errorf("%w: %s", ErrUnsupportedOptions, paramKey)
	}
	bindingRaw := matched.view.Binding
	if bindingRaw == "" {
		bindingRaw = matched.media.Binding.Raw
	}
	connFingerprint := providerConnFingerprint(service.registry, *provider)
	remoteModelID := matched.view.ModelID
	if parsed, err := ParseBinding(bindingRaw); err == nil && parsed.Kind == BindingKindModel {
		remoteModelID = parsed.Target
	}
	return optionsTarget{
		provider:           cloneProvider(*provider),
		paramSpec:          cloneParamSpec(paramSpec),
		source:             source,
		connFingerprint:    connFingerprint,
		optionsFingerprint: connFingerprint + "|" + bindingRaw,
		remoteModelID:      remoteModelID,
	}, nil
}

func cloneParamOptions(options []ParamOption) []ParamOption {
	if len(options) == 0 {
		return []ParamOption{}
	}
	return slices.Clone(options)
}

func optionsConnection(service *Service, provider Provider, remoteModelID string) Connection {
	return Connection{
		ProviderID: provider.ID,
		PresetID:   provider.PresetID,
		SiteID:     provider.SiteID,
		BaseURL:    effectiveBaseURL(service.registry, provider),
		APIKey:     provider.APIKey,
		ModelID:    remoteModelID,
		Client:     service.requestHTTPClient,
	}
}

func optionsRefreshErrorPayload(err error) *platform.AppError {
	if err == nil {
		return nil
	}
	if appErr, ok := platform.AsAppError(err); ok {
		clone := &platform.AppError{Code: appErr.Code}
		if len(appErr.Params) > 0 {
			clone.Params = make(map[string]string, len(appErr.Params))
			for key, value := range appErr.Params {
				clone.Params[key] = value
			}
		}
		if len(appErr.Issues) > 0 {
			clone.Issues = make([]platform.ErrorIssue, len(appErr.Issues))
			for index, issue := range appErr.Issues {
				clone.Issues[index] = platform.ErrorIssue{Code: issue.Code, Field: issue.Field}
				if len(issue.Params) > 0 {
					clone.Issues[index].Params = make(map[string]string, len(issue.Params))
					for key, value := range issue.Params {
						clone.Issues[index].Params[key] = value
					}
				}
			}
		}
		return clone
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil && taskErr.Code != "" {
		return platform.NewAppError(taskErr.Code, taskErr.Params)
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return platform.NewAppError("request_timeout", nil)
	case errors.Is(err, context.Canceled):
		return platform.NewAppError("canceled", nil)
	default:
		return platform.NewAppError("internal_error", nil)
	}
}

func (service *Service) ListOptions(
	ctx context.Context,
	providerID, modelID, paramKey string,
	refresh bool,
) (DynamicOptionsResult, error) {
	if err := service.ready(); err != nil {
		return DynamicOptionsResult{}, err
	}
	service.mu.RLock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.RUnlock()
		return DynamicOptionsResult{}, ErrProviderStoreProtected
	}
	target, err := service.resolveOptionsTargetLocked(providerID, modelID, paramKey)
	service.mu.RUnlock()
	if err != nil {
		return DynamicOptionsResult{}, err
	}
	builtinOptions := cloneParamOptions(target.paramSpec.Options)
	if !refresh {
		if service.cache != nil {
			if entry, ok := service.cache.GetOptions(providerID, modelID, paramKey, target.optionsFingerprint); ok && len(entry.Options) > 0 {
				return DynamicOptionsResult{
					Options:          cloneParamOptions(entry.Options),
					Source:           DynamicOptionsSourceCache,
					CachedAt:         entry.FetchedAt,
					AllowCustomValue: target.paramSpec.AllowCustomValue,
				}, nil
			}
		}
		return DynamicOptionsResult{
			Options:          builtinOptions,
			Source:           DynamicOptionsSourceBuiltin,
			CachedAt:         0,
			AllowCustomValue: target.paramSpec.AllowCustomValue,
		}, nil
	}

	conn := optionsConnection(service, target.provider, target.remoteModelID)
	remoteOptions, remoteErr := target.source.ListOptions(ctx, conn, modelID, paramKey)
	if remoteErr == nil && len(remoteOptions) == 0 {
		remoteErr = platform.NewAppError("empty_options", nil)
	}
	if remoteErr != nil {
		if err := ctx.Err(); err != nil {
			return DynamicOptionsResult{}, err
		}
		service.mu.RLock()
		drifted := service.optionsTargetDriftedLocked(providerID, modelID, paramKey, target)
		service.mu.RUnlock()
		if drifted {
			return DynamicOptionsResult{}, fmt.Errorf("%w: %s", ErrProviderChanged, providerID)
		}
		refreshErr := optionsRefreshErrorPayload(remoteErr)
		if service.cache != nil {
			if entry, ok := service.cache.GetOptions(providerID, modelID, paramKey, target.optionsFingerprint); ok && len(entry.Options) > 0 {
				return DynamicOptionsResult{
					Options:          cloneParamOptions(entry.Options),
					Source:           DynamicOptionsSourceCache,
					CachedAt:         entry.FetchedAt,
					RefreshError:     refreshErr,
					AllowCustomValue: target.paramSpec.AllowCustomValue,
				}, nil
			}
		}
		return DynamicOptionsResult{
			Options:          builtinOptions,
			Source:           DynamicOptionsSourceBuiltin,
			CachedAt:         0,
			RefreshError:     refreshErr,
			AllowCustomValue: target.paramSpec.AllowCustomValue,
		}, nil
	}
	if err := ctx.Err(); err != nil {
		return DynamicOptionsResult{}, err
	}

	var cachedAt int64
	service.mu.Lock()
	if service.optionsTargetDriftedLocked(providerID, modelID, paramKey, target) {
		service.mu.Unlock()
		return DynamicOptionsResult{}, fmt.Errorf("%w: %s", ErrProviderChanged, providerID)
	}
	if !service.isReadOnlyProtectedLocked() && service.cache != nil {
		now := time.Now().UnixMilli()
		if err := service.cache.SetOptions(providerID, modelID, paramKey, OptionsCacheEntry{
			ConnFingerprint: target.optionsFingerprint,
			FetchedAt:       now,
			Options:         cloneParamOptions(remoteOptions),
		}); err == nil {
			cachedAt = now
		}
	}
	service.mu.Unlock()
	return DynamicOptionsResult{
		Options:          cloneParamOptions(remoteOptions),
		Source:           DynamicOptionsSourceRemote,
		CachedAt:         cachedAt,
		AllowCustomValue: target.paramSpec.AllowCustomValue,
	}, nil
}

func (service *Service) optionsTargetDriftedLocked(
	providerID, modelID, paramKey string,
	target optionsTarget,
) bool {
	current, err := service.resolveOptionsTargetLocked(providerID, modelID, paramKey)
	if err != nil {
		return true
	}
	return current.optionsFingerprint != target.optionsFingerprint || current.remoteModelID != target.remoteModelID
}
