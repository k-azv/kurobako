package generation

import (
	"context"
	"slices"
)

const (
	ResolvedModelStatusAvailable   = "available"
	ResolvedModelStatusDisabled    = "disabled"
	ResolvedModelStatusUnavailable = "unavailable"
)

// ResolvedNodeModel 是节点侧只读模型状态投影；保护态下绝不抛错，保证历史配置与版本回放可读
type ResolvedNodeModel struct {
	ProtectedMode    bool
	Status           string
	ProviderExists   bool
	ProviderID       string
	ProviderName     string
	ModelID          string
	ModelDisplayName string
	NodeKind         string
	NodeKindMismatch bool
	Binding          string
	CancelCapability CancelCapability
	Capabilities     Capabilities
	UploadSupport    []UploadRequirement
	HasFileUploader  func(purpose string) bool
	ExtraValidator   ExtraValidator
}

func (service *Service) StoreStatus() ProviderStoreStatus {
	if service == nil {
		return ProviderStoreStatusReady
	}
	service.mu.RLock()
	defer service.mu.RUnlock()
	return service.storeStatus
}

func (service *Service) ResolveModelForNode(_ context.Context, providerID, modelID, expectedNodeKind string) ResolvedNodeModel {
	displayFallback := modelID
	if service == nil {
		return ResolvedNodeModel{
			Status: ResolvedModelStatusUnavailable, ProviderID: providerID, ModelID: modelID,
			ModelDisplayName: displayFallback, CancelCapability: CancelCapabilityNone,
		}
	}
	service.mu.RLock()
	protected := service.isReadOnlyProtectedLocked()
	var provider Provider
	providerExists := false
	if !protected {
		if found := service.findLocked(providerID); found != nil {
			provider = cloneProvider(*found)
			providerExists = true
		}
	}
	service.mu.RUnlock()
	if protected {
		return ResolvedNodeModel{
			ProtectedMode: true, Status: ResolvedModelStatusUnavailable,
			ProviderID: providerID, ModelID: modelID, ModelDisplayName: displayFallback,
			CancelCapability: CancelCapabilityNone,
		}
	}
	if !providerExists {
		return ResolvedNodeModel{
			Status:     ResolvedModelStatusUnavailable,
			ProviderID: providerID, ModelID: modelID, ModelDisplayName: displayFallback,
			CancelCapability: CancelCapabilityNone,
		}
	}
	for _, resolved := range service.resolvedModels(provider) {
		if resolved.view.ModelID != modelID {
			continue
		}
		return service.resolvedNodeModel(provider, resolved, expectedNodeKind)
	}
	return ResolvedNodeModel{
		Status: ResolvedModelStatusUnavailable, ProviderExists: true,
		ProviderID: provider.ID, ProviderName: provider.Name, ModelID: modelID,
		ModelDisplayName: displayFallback, CancelCapability: CancelCapabilityNone,
	}
}

func (service *Service) DefaultModelForKind(_ context.Context, nodeKind string) (ResolvedNodeModel, bool) {
	if service == nil {
		return ResolvedNodeModel{}, false
	}
	service.mu.RLock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.RUnlock()
		return ResolvedNodeModel{}, false
	}
	providers := make([]Provider, 0, len(service.providers))
	for _, provider := range service.providers {
		providers = append(providers, cloneProvider(*provider))
	}
	service.mu.RUnlock()
	for _, provider := range providers {
		for _, resolved := range service.resolvedModels(provider) {
			if resolved.view.NodeKind != nodeKind || !resolved.view.Enabled ||
				resolved.view.BindingStatus != BindingStatusResolved {
				continue
			}
			return service.resolvedNodeModel(provider, resolved, nodeKind), true
		}
	}
	return ResolvedNodeModel{}, false
}

func (service *Service) resolvedNodeModel(provider Provider, resolved resolvedProviderModel, expectedNodeKind string) ResolvedNodeModel {
	status := ResolvedModelStatusDisabled
	if resolved.view.BindingStatus != BindingStatusResolved {
		status = ResolvedModelStatusUnavailable
	} else if resolved.view.Enabled {
		status = ResolvedModelStatusAvailable
	}
	displayName := resolved.view.DisplayName
	if displayName == "" {
		displayName = resolved.view.ModelID
	}
	model := ResolvedNodeModel{
		Status:           status,
		ProviderExists:   true,
		ProviderID:       provider.ID,
		ProviderName:     provider.Name,
		ModelID:          resolved.view.ModelID,
		ModelDisplayName: displayName,
		NodeKind:         resolved.view.NodeKind,
		NodeKindMismatch: expectedNodeKind != "" && resolved.view.NodeKind != expectedNodeKind,
		Binding:          resolved.view.Binding,
		CancelCapability: CancelCapabilityNone,
	}
	if resolved.view.NodeKind == NodeKindText {
		model.Capabilities = textNodeCapabilities(resolved.view.TextCapabilities)
		if validator, ok := resolved.llm.(ExtraValidator); ok {
			model.ExtraValidator = validator
		}
	} else if resolved.media != nil {
		if model.Binding == "" {
			model.Binding = resolved.media.Binding.Raw
		}
		model.Capabilities = cloneCapabilities(resolved.media.Capabilities)
		spec := resolved.media.Protocol.Spec()
		model.UploadSupport = cloneUploadRequirements(spec.UploadSupport)
		if validator, ok := resolved.media.Protocol.(ExtraValidator); ok {
			model.ExtraValidator = validator
		}
		if canceller, ok := resolved.media.Protocol.(TaskCanceller); ok && !isNilValue(canceller) {
			switch capability := canceller.CancelCapability(); capability {
			case CancelCapabilityQueuedOnly, CancelCapabilityActive:
				model.CancelCapability = capability
			}
		}
	}
	if provider.PresetID != "" {
		if preset, ok := service.registry.Preset(provider.PresetID); ok && !isNilValue(preset.FileUploader) {
			uploader := preset.FileUploader
			model.HasFileUploader = func(purpose string) bool {
				return uploader.SupportsPurpose(purpose)
			}
		}
	}
	return model
}

func textNodeCapabilities(view *TextCapabilitiesView) Capabilities {
	vision := false
	reasoning := false
	if view != nil {
		vision = view.Vision
		reasoning = view.Reasoning
	}
	roles := map[string][]string{"reference": {"text"}}
	limits := map[string]int{}
	if vision {
		roles["reference"] = []string{"text", "image"}
		limits["image"] = 5
	}
	mode := ModeSpec{
		ID:             "script",
		Roles:          roles,
		RoleRules:      map[string]RoleRule{},
		RoleMeta:       map[string]RoleMetadata{"reference": {Fixed: false}},
		Limits:         limits,
		ParamOverrides: map[string]ParamOverride{},
	}
	parameters := []ParamSpec{}
	if reasoning {
		efforts := []string(nil)
		defaultEffort := ""
		if view != nil {
			efforts = view.EnabledEfforts
			defaultEffort = view.DefaultEffort
		}
		if len(efforts) == 0 {
			efforts = allReasoningEffortStrings()
		}
		if !slices.Contains(efforts, defaultEffort) {
			defaultEffort = resolveDefaultReasoningEffort("", efforts)
		}
		options := make([]ParamOption, 0, len(efforts))
		for _, effort := range efforts {
			options = append(options, ParamOption{Value: effort})
		}
		parameters = append(parameters, ParamSpec{
			Key:       ParamKeyReasoningEffort,
			Kind:      ParamKindSelect,
			Placement: ParamPlacementPrimary,
			Group:     ParameterGroupGeneration,
			Default:   defaultEffort,
			Options:   options,
		})
	}
	return Capabilities{
		Modes:       []ModeSpec{mode},
		Parameters:  parameters,
		Constraints: []ParamConstraint{},
	}
}

func cloneUploadRequirements(requirements []UploadRequirement) []UploadRequirement {
	if requirements == nil {
		return nil
	}
	cloned := make([]UploadRequirement, len(requirements))
	for index, requirement := range requirements {
		requirement.InputKinds = slices.Clone(requirement.InputKinds)
		if requirement.MaxBytes != nil {
			requirement.MaxBytes = make(map[string]int64, len(requirement.MaxBytes))
			for kind, limit := range requirements[index].MaxBytes {
				requirement.MaxBytes[kind] = limit
			}
		}
		cloned[index] = requirement
	}
	return cloned
}
