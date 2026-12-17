package generation

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
)

const (
	ParameterGroupExpression           = "expression"
	ParameterGroupGenerateOptimization = "generate_optimization"
	ParameterGroupOutputSpec           = "output_spec"
	ParameterGroupGeneration           = "generation"
)

const (
	ConstraintCodeDuration2K                        = "duration_2k"
	ConstraintCodeDuration1080P                     = "duration_1080p"
	ConstraintCodeFastPretreatmentRequiresOptimizer = "fast_pretreatment_requires_optimizer"
	ConstraintCodeUnsupportedCombination            = "unsupported_combination"
)

type resolvedProviderModel struct {
	view          ProviderModelView
	entry         ModelEntry
	explicit      bool
	builtin       *PresetBuiltinModel
	isPureBuiltin bool
	media         *ResolvedMediaBinding
	llm           LLMProtocol
}

func isEmptyTextOverrides(overrides *TextOverrides) bool {
	if overrides == nil {
		return true
	}
	return overrides.Vision == nil && overrides.Reasoning == nil && overrides.MaxOutputTokens == nil
}

func (service *Service) deriveBindingNodeKind(binding Binding, raw string) (string, error) {
	switch binding.Kind {
	case BindingKindModel:
		model, ok := service.registry.BuiltinMediaModel(raw)
		if !ok {
			return "", fmt.Errorf("builtin media model %s not registered", raw)
		}
		return model.NodeKind, nil
	case BindingKindProtocol:
		protocol, ok := service.registry.MediaProtocol(raw)
		if !ok {
			return "", fmt.Errorf("media protocol %s not registered", raw)
		}
		return protocol.Spec().NodeKind, nil
	case BindingKindLLM:
		if _, ok := service.registry.LLMProtocol(raw); !ok {
			return "", fmt.Errorf("llm protocol %s not registered", raw)
		}
		return NodeKindText, nil
	default:
		return "", fmt.Errorf("unknown binding kind")
	}
}

func (service *Service) normalizeProviderModelsLocked(
	presetID string,
	inputs []ProviderModelInput,
	existing []ModelEntry,
	discovery *DiscoveryCacheEntry,
) ([]ModelEntry, error) {
	builtins := map[string]PresetBuiltinModel{}
	if presetID != "" {
		preset, ok := service.registry.Preset(presetID)
		if !ok {
			return nil, invalidProviderConfigError("provider_invalid_preset")
		}
		for _, builtin := range preset.BuiltinModels {
			builtins[builtin.ModelID] = builtin
		}
	}
	existingByID := make(map[string]ModelEntry, len(existing))
	for _, entry := range existing {
		existingByID[entry.ModelID] = entry
	}
	discoveredBindings := map[string]string{}
	if discovery != nil {
		for _, discovered := range discovery.Models {
			if discovered.ModelID != "" {
				if _, exists := discoveredBindings[discovered.ModelID]; !exists {
					discoveredBindings[discovered.ModelID] = discovered.Binding
				}
			}
		}
	}
	seen := map[string]bool{}
	result := make([]ModelEntry, 0, len(inputs))
	for _, input := range inputs {
		modelID := strings.TrimSpace(input.ModelID)
		if modelID == "" {
			return nil, invalidProviderConfigError("provider_config_invalid")
		}
		if seen[modelID] {
			return nil, ErrProviderModelIDDuplicate
		}
		seen[modelID] = true
		_, existed := existingByID[modelID]
		entry, pureBuiltin, err := service.normalizeProviderModelInputLocked(input, modelID, builtins, existingByID, discoveredBindings)
		if err != nil {
			return nil, err
		}
		if pureBuiltin {
			if !entry.Enabled {
				continue
			}
			result = append(result, ModelEntry{
				ModelID:  entry.ModelID,
				NodeKind: entry.NodeKind,
				Source:   ModelSourceBuiltin,
				Enabled:  true,
			})
			continue
		}
		if !existed && entry.Source == ModelSourceRemote && !entry.Enabled {
			continue
		}
		result = append(result, entry)
	}
	return result, nil
}

func (service *Service) normalizeProviderModelInputLocked(
	input ProviderModelInput,
	modelID string,
	builtins map[string]PresetBuiltinModel,
	existingByID map[string]ModelEntry,
	discoveredBindings map[string]string,
) (ModelEntry, bool, error) {
	builtin, hasBuiltin := builtins[modelID]
	existingEntry, existed := existingByID[modelID]
	existingKind := ""
	if existed {
		existingKind = existingEntry.NodeKind
	} else if hasBuiltin {
		existingKind = builtin.NodeKind
	}

	inputBinding := strings.TrimSpace(input.Binding)
	if inputBinding == "" && !existed && input.Source == ModelSourceRemote {
		inputBinding = discoveredBindings[modelID]
	}
	inputKind := strings.TrimSpace(input.NodeKind)
	inputAlias := strings.TrimSpace(input.Alias)
	overrides := cloneTextOverrides(input.TextOverrides)
	source := input.Source
	if source == "" {
		if existed {
			source = existingEntry.Source
		} else if hasBuiltin && (inputBinding == "" || inputBinding == builtin.Binding) && inputAlias == "" && isEmptyTextOverrides(overrides) {
			source = ModelSourceBuiltin
		} else {
			source = ModelSourceManual
		}
	}

	existingEffectiveBinding := ""
	if existed {
		existingEffectiveBinding = existingEntry.Binding
		if existingEffectiveBinding == "" && hasBuiltin && existingEntry.Source == ModelSourceBuiltin {
			existingEffectiveBinding = builtin.Binding
		}
	}
	effectiveBinding := inputBinding
	if effectiveBinding == "" && source == ModelSourceBuiltin && hasBuiltin {
		effectiveBinding = builtin.Binding
	}
	rebound := existed && existingEffectiveBinding != effectiveBinding
	if existed && existingEntry.Source == ModelSourceRemote && rebound {
		source = ModelSourceManual
	}
	if !existed && source == ModelSourceRemote && effectiveBinding != "" {
		if discoveredBinding := discoveredBindings[modelID]; discoveredBinding != "" && discoveredBinding != effectiveBinding {
			source = ModelSourceManual
		}
	}
	if !validModelSource(source) {
		return ModelEntry{}, false, invalidProviderConfigError("provider_config_invalid")
	}

	var derivedKind string
	var bindingErr error
	if effectiveBinding != "" {
		parsed, parseErr := ParseBinding(effectiveBinding)
		bindingErr = parseErr
		if bindingErr == nil {
			derivedKind, bindingErr = service.deriveBindingNodeKind(parsed, effectiveBinding)
		}
	} else {
		bindingErr = errors.New("model binding is required")
	}

	reEnabled := existed && !existingEntry.Enabled && input.Enabled

	nodeKind := inputKind
	if nodeKind == "" {
		if derivedKind != "" {
			nodeKind = derivedKind
		} else if existed {
			nodeKind = existingEntry.NodeKind
		} else if hasBuiltin {
			nodeKind = builtin.NodeKind
		}
	}
	if !validNodeKind(nodeKind) {
		if existingKind != "" && nodeKind != "" && nodeKind != existingKind {
			return ModelEntry{}, false, providerModelRebindMismatchError()
		}
		return ModelEntry{}, false, invalidProviderConfigError("provider_config_invalid")
	}
	if existingKind != "" {
		if nodeKind != existingKind {
			return ModelEntry{}, false, providerModelRebindMismatchError()
		}
		if derivedKind != "" && derivedKind != existingKind {
			return ModelEntry{}, false, providerModelRebindMismatchError()
		}
		if inputKind != "" && inputKind != existingKind {
			return ModelEntry{}, false, providerModelRebindMismatchError()
		}
	}

	strict := !existed || rebound || reEnabled ||
		(inputKind != "" && existed && inputKind != existingEntry.NodeKind)
	if strict {
		if effectiveBinding == "" || bindingErr != nil {
			return ModelEntry{}, false, providerModelBindingInvalidError(bindingErr)
		}
		if derivedKind != nodeKind {
			if existingKind != "" && derivedKind != existingKind {
				return ModelEntry{}, false, providerModelRebindMismatchError()
			}
			return ModelEntry{}, false, providerModelBindingInvalidError(fmt.Errorf("binding kind %s mismatches node kind %s", derivedKind, nodeKind))
		}
	} else if effectiveBinding != "" && bindingErr == nil && derivedKind != "" && derivedKind != nodeKind {
		if existingKind != "" && derivedKind != existingKind {
			return ModelEntry{}, false, providerModelRebindMismatchError()
		}
		return ModelEntry{}, false, providerModelBindingInvalidError(fmt.Errorf("binding kind %s mismatches node kind %s", derivedKind, nodeKind))
	}
	if overrides != nil {
		if nodeKind != NodeKindText {
			return ModelEntry{}, false, invalidProviderConfigError("provider_config_invalid")
		}
		if overrides.MaxOutputTokens != nil && *overrides.MaxOutputTokens <= 0 {
			return ModelEntry{}, false, invalidProviderConfigError("provider_config_invalid")
		}
	}

	pureBuiltin := false
	if hasBuiltin && source == ModelSourceBuiltin && nodeKind == builtin.NodeKind &&
		(inputBinding == "" || inputBinding == builtin.Binding) && inputAlias == "" && overrides == nil {
		pureBuiltin = true
		effectiveBinding = builtin.Binding
	}
	persistedBinding := effectiveBinding
	if pureBuiltin {
		persistedBinding = ""
	}
	return ModelEntry{
		ModelID:       modelID,
		NodeKind:      nodeKind,
		Source:        source,
		Enabled:       input.Enabled,
		Alias:         inputAlias,
		Binding:       persistedBinding,
		TextOverrides: overrides,
	}, pureBuiltin, nil
}

func (service *Service) resolvedModels(provider Provider) []resolvedProviderModel {
	return resolveProviderModels(service.registry, provider, service.activeDiscoveryFor(provider))
}

func resolveProviderModels(reg *Registry, provider Provider, activeDiscovery *DiscoveryCacheEntry) []resolvedProviderModel {
	if reg == nil {
		return []resolvedProviderModel{}
	}
	discoveryByID := map[string]DiscoveredModel{}
	if activeDiscovery != nil {
		for _, model := range activeDiscovery.Models {
			if model.ModelID == "" {
				continue
			}
			if _, exists := discoveryByID[model.ModelID]; !exists {
				discoveryByID[model.ModelID] = model
			}
		}
	}
	explicitIndex := make(map[string]int, len(provider.Models))
	for index, entry := range provider.Models {
		if _, exists := explicitIndex[entry.ModelID]; !exists {
			explicitIndex[entry.ModelID] = index
		}
	}
	usedExplicit := make([]bool, len(provider.Models))
	seen := map[string]bool{}
	result := make([]resolvedProviderModel, 0, len(provider.Models)+len(discoveryByID))
	if provider.PresetID != "" {
		if preset, ok := reg.Preset(provider.PresetID); ok {
			for _, builtin := range preset.BuiltinModels {
				builtinCopy := builtin
				seen[builtinCopy.ModelID] = true
				var explicit *ModelEntry
				if index, exists := explicitIndex[builtinCopy.ModelID]; exists {
					entry := cloneModelEntry(provider.Models[index])
					explicit = &entry
					usedExplicit[index] = true
				}
				var discovery *DiscoveredModel
				if model, ok := discoveryByID[builtinCopy.ModelID]; ok {
					copy := model
					discovery = &copy
				}
				result = append(result, buildResolvedProviderModel(reg, &builtinCopy, explicit, discovery, activeDiscovery))
			}
		}
	}
	for index, entry := range provider.Models {
		if usedExplicit[index] {
			continue
		}
		entryCopy := cloneModelEntry(entry)
		var discovery *DiscoveredModel
		if model, ok := discoveryByID[entryCopy.ModelID]; ok {
			copy := model
			discovery = &copy
		}
		seen[entryCopy.ModelID] = true
		result = append(result, buildResolvedProviderModel(reg, nil, &entryCopy, discovery, activeDiscovery))
	}
	if activeDiscovery != nil {
		for _, model := range activeDiscovery.Models {
			if model.ModelID == "" || seen[model.ModelID] {
				continue
			}
			seen[model.ModelID] = true
			modelCopy := model
			result = append(result, buildResolvedProviderModel(reg, nil, nil, &modelCopy, activeDiscovery))
		}
	}
	return result
}

func buildResolvedProviderModel(reg *Registry, builtin *PresetBuiltinModel, explicit *ModelEntry, discovery *DiscoveredModel, activeDiscovery *DiscoveryCacheEntry) resolvedProviderModel {
	explicitPresent := explicit != nil
	entry := ModelEntry{}
	switch {
	case explicitPresent:
		entry = cloneModelEntry(*explicit)
	case builtin != nil:
		entry = ModelEntry{
			ModelID:  builtin.ModelID,
			NodeKind: builtin.NodeKind,
			Source:   ModelSourceBuiltin,
			Enabled:  false,
		}
	case discovery != nil:
		entry = ModelEntry{
			ModelID:  discovery.ModelID,
			NodeKind: discovery.NodeKind,
			Source:   ModelSourceRemote,
			Enabled:  false,
			Binding:  discovery.Binding,
		}
	}
	if entry.ModelID == "" && builtin != nil {
		entry.ModelID = builtin.ModelID
	}
	if entry.NodeKind == "" && builtin != nil {
		entry.NodeKind = builtin.NodeKind
	}
	if entry.Source == "" {
		if builtin != nil {
			entry.Source = ModelSourceBuiltin
		} else {
			entry.Source = ModelSourceManual
		}
	}
	entry.Alias = strings.TrimSpace(entry.Alias)
	binding := entry.Binding
	if binding == "" && builtin != nil && entry.Source == ModelSourceBuiltin {
		binding = builtin.Binding
	}
	isPureBuiltin := builtin != nil && entry.Source == ModelSourceBuiltin &&
		(entry.Binding == "" || entry.Binding == builtin.Binding) &&
		entry.Alias == "" && isEmptyTextOverrides(entry.TextOverrides)
	inDiscovery := discovery != nil

	view := ProviderModelView{
		ModelID:       entry.ModelID,
		Alias:         entry.Alias,
		NodeKind:      entry.NodeKind,
		Source:        entry.Source,
		Enabled:       explicitPresent && entry.Enabled,
		Binding:       binding,
		BindingStatus: BindingStatusUnavailable,
		Stale: entry.Source == ModelSourceRemote && explicitPresent && entry.Enabled &&
			activeDiscovery != nil && activeDiscovery.Complete && !inDiscovery,
	}
	resolved := resolvedProviderModel{
		view:          view,
		entry:         entry,
		explicit:      explicitPresent,
		builtin:       builtin,
		isPureBuiltin: isPureBuiltin,
	}

	if binding != "" {
		parsed, parseErr := ParseBinding(binding)
		if parseErr == nil {
			switch entry.NodeKind {
			case NodeKindText:
				if parsed.Kind == BindingKindLLM {
					if llmProtocol, ok := reg.LLMProtocol(binding); ok {
						resolved.llm = llmProtocol
						resolved.view.BindingStatus = BindingStatusResolved
						resolved.view.BindingDisplayName = llmProtocol.Spec().DisplayName
					}
				}
			default:
				if parsed.Kind == BindingKindModel || parsed.Kind == BindingKindProtocol {
					if mediaResolved, err := reg.ResolveMedia(binding); err == nil && mediaResolved.NodeKind == entry.NodeKind {
						mediaCopy := mediaResolved
						resolved.media = &mediaCopy
						resolved.view.BindingStatus = BindingStatusResolved
						preferProtocol := parsed.Kind == BindingKindModel && mediaResolved.BuiltinModel != nil &&
							entry.ModelID == mediaResolved.BuiltinModel.ModelID
						resolved.view.BindingDisplayName = mediaBindingDisplayName(mediaResolved, preferProtocol)
					}
				}
			}
		}
	}
	if resolved.view.BindingStatus == BindingStatusUnavailable {
		rawBinding := entry.Binding
		if rawBinding == "" {
			rawBinding = binding
		}
		resolved.view.BindingDisplayName = rawBinding
	}

	displayName := entry.Alias
	if displayName == "" && entry.NodeKind == NodeKindText {
		if meta, ok := reg.LookupTextModel(entry.ModelID); ok && strings.TrimSpace(meta.DisplayName) != "" {
			displayName = strings.TrimSpace(meta.DisplayName)
		}
	}
	if displayName == "" && builtin != nil {
		displayName = strings.TrimSpace(builtin.DisplayName)
	}
	if displayName == "" && discovery != nil {
		displayName = strings.TrimSpace(discovery.DisplayName)
	}
	if displayName == "" {
		displayName = entry.ModelID
	}
	resolved.view.DisplayName = displayName

	if entry.NodeKind == NodeKindText {
		meta, _ := reg.LookupTextModel(entry.ModelID)
		textCaps := &TextCapabilitiesView{
			Vision:          meta.Vision,
			Reasoning:       meta.Reasoning,
			MaxOutputTokens: meta.MaxOutputTokens,
		}
		if overrides := cloneTextOverrides(entry.TextOverrides); overrides != nil {
			if overrides.Vision != nil {
				textCaps.Vision = *overrides.Vision
			}
			if overrides.Reasoning != nil {
				textCaps.Reasoning = *overrides.Reasoning
			}
			if overrides.MaxOutputTokens != nil {
				textCaps.MaxOutputTokens = *overrides.MaxOutputTokens
			}
			textCaps.Overrides = overrides
		}
		resolved.view.TextCapabilities = textCaps
	}

	canConfigure := entry.NodeKind == NodeKindText ||
		resolved.view.BindingStatus == BindingStatusUnavailable ||
		(explicitPresent && !isPureBuiltin)
	resolved.view.CanConfigure = canConfigure
	resolved.view.CanDelete = explicitPresent && !isPureBuiltin
	return resolved
}

func mediaBindingDisplayName(resolved ResolvedMediaBinding, preferProtocol bool) string {
	if !preferProtocol && resolved.BuiltinModel != nil {
		if name := strings.TrimSpace(resolved.BuiltinModel.DisplayName); name != "" {
			return name
		}
		return resolved.BuiltinModel.ModelID
	}
	if protocol := resolved.Protocol; protocol != nil {
		if name := strings.TrimSpace(protocol.Spec().DisplayName); name != "" {
			return name
		}
	}
	if resolved.BuiltinModel != nil {
		if name := strings.TrimSpace(resolved.BuiltinModel.DisplayName); name != "" {
			return name
		}
		return resolved.BuiltinModel.ModelID
	}
	if name := strings.TrimSpace(resolved.DisplayName); name != "" {
		return name
	}
	return resolved.Binding.String()
}

func (service *Service) modelCapabilitiesFor(provider Provider, resolved resolvedProviderModel) (ModelCapabilities, bool) {
	if !resolved.view.Enabled || resolved.view.BindingStatus != BindingStatusResolved {
		return ModelCapabilities{}, false
	}
	if resolved.view.NodeKind == NodeKindText {
		protocolID := ""
		if parsed, err := ParseBinding(resolved.view.Binding); err == nil && parsed.Kind == BindingKindLLM {
			protocolID = parsed.Target
		}
		return textTransitionalCapabilities(provider, resolved, protocolID), true
	}
	if resolved.media == nil {
		return ModelCapabilities{}, false
	}
	caps := resolved.media.Capabilities
	model := ModelCapabilities{
		ID:             resolved.view.ModelID,
		Label:          resolved.view.DisplayName,
		ProviderID:     provider.ID,
		ProviderName:   provider.Name,
		PresetID:       provider.PresetID,
		Protocol:       "",
		NodeKind:       resolved.view.NodeKind,
		SupportsCancel: false,
		Modes:          make([]InputMode, 0, len(caps.Modes)),
		Parameters:     make([]Parameter, 0, len(caps.Parameters)),
		Constraints:    make([]ParameterConstraint, 0, len(caps.Constraints)),
	}
	if canceller, ok := resolved.media.Protocol.(TaskCanceller); ok && canceller.CancelCapability() != CancelCapabilityNone {
		model.SupportsCancel = true
	}
	for _, mode := range caps.Modes {
		converted := InputMode{
			ID:                 mode.ID,
			Roles:              map[string][]string{},
			RoleRules:          map[string]RoleRule{},
			RoleMeta:           map[string]RoleMetadata{},
			Limits:             map[string]int{},
			MaxTotalMedia:      mode.MaxTotalMedia,
			ParameterOverrides: map[string]ParameterOverride{},
		}
		for role, kinds := range mode.Roles {
			converted.Roles[role] = slices.Clone(kinds)
		}
		for role, rule := range mode.RoleRules {
			rule.Kinds = slices.Clone(rule.Kinds)
			rule.ExclusiveWith = slices.Clone(rule.ExclusiveWith)
			converted.RoleRules[role] = rule
		}
		for role, meta := range mode.RoleMeta {
			converted.RoleMeta[role] = meta
		}
		for kind, limit := range mode.Limits {
			converted.Limits[kind] = limit
		}
		for key, override := range mode.ParamOverrides {
			converted.ParameterOverrides[key] = ParameterOverride{
				Disabled: override.Hidden || override.Locked,
				Options:  convertParamOptions(override.Options),
				Default:  override.Default,
			}
		}
		model.Modes = append(model.Modes, converted)
	}
	for _, parameter := range caps.Parameters {
		kind := string(parameter.Kind)
		switch parameter.Kind {
		case ParamKindSearchableSelect:
			kind = "dynamic_option"
		case ParamKindSelect:
			kind = "select"
		case ParamKindToggle:
			kind = "toggle"
		}
		placement := parameter.Placement
		if placement != ParamPlacementPrimary {
			placement = ParamPlacementPopover
		}
		options := convertParamOptions(parameter.Options)
		if parameter.Kind == ParamKindSearchableSelect && parameter.DynamicOptions {
			options = []ParameterOption{}
		}
		model.Parameters = append(model.Parameters, Parameter{
			Key:            parameter.Key,
			Kind:           kind,
			Options:        options,
			Default:        parameter.Default,
			Advanced:       placement != ParamPlacementPrimary,
			Group:          parameter.Group,
			DynamicOptions: parameter.DynamicOptions,
		})
	}
	for _, constraint := range caps.Constraints {
		model.Constraints = append(model.Constraints, ParameterConstraint{
			WhenParam:     constraint.WhenParam,
			WhenValues:    slices.Clone(constraint.WhenValues),
			TargetParam:   constraint.TargetParam,
			AllowedValues: slices.Clone(constraint.AllowedValues),
			Disabled:      constraint.Disabled,
			Code:          constraint.Code,
			Params:        cloneParams(constraint.Params),
			Severity:      constraint.Severity,
		})
	}
	return model, true
}

func convertParamOptions(options []ParamOption) []ParameterOption {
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

func textTransitionalCapabilities(provider Provider, resolved resolvedProviderModel, protocolID string) ModelCapabilities {
	roles := map[string][]string{"reference": {"text", "image"}}
	roleMeta := map[string]RoleMetadata{"reference": {Fixed: false}}
	mode := InputMode{
		ID:                 "script",
		Roles:              roles,
		RoleRules:          map[string]RoleRule{},
		RoleMeta:           roleMeta,
		Limits:             map[string]int{"image": 5},
		ParameterOverrides: map[string]ParameterOverride{},
	}
	return ModelCapabilities{
		ID:             resolved.view.ModelID,
		Label:          resolved.view.DisplayName,
		ProviderID:     provider.ID,
		ProviderName:   provider.Name,
		PresetID:       provider.PresetID,
		Protocol:       protocolID,
		NodeKind:       NodeKindText,
		SupportsCancel: false,
		Modes:          []InputMode{mode},
		Parameters: []Parameter{{
			Key:      "temperature",
			Kind:     "select",
			Options:  []ParameterOption{{Value: "0.3"}, {Value: "0.7"}, {Value: "1.0"}},
			Default:  "0.7",
			Advanced: true,
			Group:    ParameterGroupGeneration,
		}},
		Constraints: []ParameterConstraint{},
	}
}

func (service *Service) ListModels(ctx context.Context, nodeKind string) ([]ModelCapabilities, error) {
	if err := service.ready(); err != nil {
		return nil, err
	}
	service.mu.RLock()
	providers := make([]Provider, 0, len(service.providers))
	for _, provider := range service.providers {
		providers = append(providers, cloneProvider(*provider))
	}
	service.mu.RUnlock()
	models := []ModelCapabilities{}
	for _, provider := range providers {
		for _, resolved := range service.resolvedModels(provider) {
			if resolved.view.NodeKind != nodeKind {
				continue
			}
			if model, ok := service.modelCapabilitiesFor(provider, resolved); ok {
				models = append(models, model)
			}
		}
	}
	return models, ctx.Err()
}

func (service *Service) ResolveProviderModel(ctx context.Context, providerID, modelID, nodeKind string) (ModelCapabilities, error) {
	if err := service.ready(); err != nil {
		return ModelCapabilities{}, err
	}
	provider, ok := service.providerCopy(providerID)
	if !ok {
		return ModelCapabilities{}, fmt.Errorf("%w: %s", ErrProviderNotFound, providerID)
	}
	if modelID == "" {
		return ModelCapabilities{}, fmt.Errorf("%w: %q", ErrModelNotFound, modelID)
	}
	for _, resolved := range service.resolvedModels(provider) {
		if resolved.view.ModelID != modelID {
			continue
		}
		model, ok := service.modelCapabilitiesFor(provider, resolved)
		if !ok {
			continue
		}
		if nodeKind != "" && nodeKind != model.NodeKind {
			return ModelCapabilities{}, fmt.Errorf("%w: %s/%s", ErrModelNodeKind, modelID, nodeKind)
		}
		return model, ctx.Err()
	}
	return ModelCapabilities{}, fmt.Errorf("%w: %s", ErrModelNotFound, modelID)
}

func (service *Service) RegistryCatalog() RegistryCatalog {
	catalog := RegistryCatalog{
		Presets:            []PresetInfo{},
		BuiltinMediaModels: []BuiltinMediaModelInfo{},
		MediaProtocols:     []MediaProtocolInfo{},
		LLMProtocols:       []LLMProtocolInfo{},
	}
	if service == nil || service.registry == nil {
		return catalog
	}
	for _, preset := range service.registry.Presets() {
		supported := make([]string, 0, len(preset.SupportedNodeKinds))
		for _, kind := range OrderedNodeKinds {
			if slices.Contains(preset.SupportedNodeKinds, kind) {
				supported = append(supported, kind)
			}
		}
		sites := make([]PresetSiteInfo, 0, len(preset.Sites))
		for _, site := range preset.Sites {
			sites = append(sites, PresetSiteInfo{ID: site.ID, BaseURL: site.BaseURL})
		}
		builtinModels := make([]PresetBuiltinModelInfo, 0, len(preset.BuiltinModels))
		for _, builtin := range preset.BuiltinModels {
			builtinCopy := builtin
			resolved := buildResolvedProviderModel(service.registry, &builtinCopy, nil, nil, nil)
			displayName := resolved.view.DisplayName
			if builtin.NodeKind == NodeKindText {
				if meta, ok := service.registry.LookupTextModel(builtin.ModelID); ok && strings.TrimSpace(meta.DisplayName) != "" {
					displayName = meta.DisplayName
				}
			}
			builtinModels = append(builtinModels, PresetBuiltinModelInfo{
				ModelID:            builtin.ModelID,
				DisplayName:        displayName,
				NodeKind:           builtin.NodeKind,
				Binding:            builtin.Binding,
				BindingDisplayName: resolved.view.BindingDisplayName,
				CanConfigure:       resolved.view.CanConfigure,
				TextCapabilities:   resolved.view.TextCapabilities,
			})
		}
		catalog.Presets = append(catalog.Presets, PresetInfo{
			ID:                 preset.ID,
			Name:               preset.Name,
			DefaultSiteID:      preset.DefaultSiteID,
			Sites:              sites,
			DefaultBaseURL:     preset.DefaultBaseURL,
			SupportsDiscovery:  preset.Discoverer != nil,
			SupportedNodeKinds: supported,
			BuiltinModels:      builtinModels,
		})
	}
	for _, model := range service.registry.BuiltinMediaModels() {
		protocolName := ""
		if protocol, ok := service.registry.MediaProtocol(model.ProtocolBinding); ok {
			protocolName = protocol.Spec().DisplayName
		}
		displayName := strings.TrimSpace(model.DisplayName)
		if displayName == "" {
			displayName = model.ModelID
		}
		catalog.BuiltinMediaModels = append(catalog.BuiltinMediaModels, BuiltinMediaModelInfo{
			Binding:         ModelBinding(model.VendorID, model.ModelID).String(),
			VendorID:        model.VendorID,
			VendorName:      model.VendorName,
			ModelID:         model.ModelID,
			DisplayName:     displayName,
			NodeKind:        model.NodeKind,
			ProtocolBinding: model.ProtocolBinding,
			ProtocolName:    protocolName,
		})
	}
	for _, protocol := range service.registry.MediaProtocols() {
		spec := protocol.Spec()
		vendorName := spec.VendorName
		if vendorName == "" {
			vendorName = spec.VendorID
		}
		displayName := spec.DisplayName
		if displayName == "" {
			displayName = spec.ProtocolID
		}
		catalog.MediaProtocols = append(catalog.MediaProtocols, MediaProtocolInfo{
			Binding:     ProtocolBinding(spec.VendorID, spec.ProtocolID).String(),
			VendorID:    spec.VendorID,
			VendorName:  vendorName,
			ProtocolID:  spec.ProtocolID,
			DisplayName: displayName,
			NodeKind:    spec.NodeKind,
		})
	}
	for _, protocol := range service.registry.LLMProtocols() {
		spec := protocol.Spec()
		displayName := spec.DisplayName
		if displayName == "" {
			displayName = spec.ProtocolID
		}
		catalog.LLMProtocols = append(catalog.LLMProtocols, LLMProtocolInfo{
			Binding:     LLMBinding(spec.ProtocolID).String(),
			DisplayName: displayName,
		})
	}
	return catalog
}
