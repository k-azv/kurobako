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
	ConstraintCodeDuration2K             = "duration_2k"
	ConstraintCodeDuration1080P          = "duration_1080p"
	ConstraintCodeUnsupportedCombination = "unsupported_combination"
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
	return overrides.Vision == nil && overrides.Reasoning == nil && overrides.ReasoningEfforts == nil && overrides.MaxOutputTokens == nil
}

func parseReasoningEffort(raw string) (ReasoningEffort, bool) {
	switch effort := ReasoningEffort(strings.TrimSpace(raw)); effort {
	case ReasoningEffortOff,
		ReasoningEffortMinimal,
		ReasoningEffortLow,
		ReasoningEffortMedium,
		ReasoningEffortHigh,
		ReasoningEffortXHigh,
		ReasoningEffortMax:
		return effort, true
	default:
		return "", false
	}
}

func normalizeReasoningEffortsOverride(raw []string) ([]string, error) {
	if raw == nil {
		return nil, nil
	}
	selected := make(map[ReasoningEffort]bool, len(raw))
	for _, item := range raw {
		effort, ok := parseReasoningEffort(item)
		if !ok {
			return nil, fmt.Errorf("invalid reasoning effort %q", item)
		}
		selected[effort] = true
	}
	if len(selected) == 0 {
		return nil, errors.New("reasoning_efforts must contain at least one effort")
	}
	normalized := make([]string, 0, len(selected))
	for _, effort := range AllReasoningEfforts {
		if selected[effort] {
			normalized = append(normalized, string(effort))
		}
	}
	return normalized, nil
}

func allReasoningEffortStrings() []string {
	values := make([]string, len(AllReasoningEfforts))
	for index, effort := range AllReasoningEfforts {
		values[index] = string(effort)
	}
	return values
}

func normalizeSupportedEfforts(supported []ReasoningEffort) []string {
	if len(supported) == 0 {
		return allReasoningEffortStrings()
	}
	seen := make(map[ReasoningEffort]bool, len(supported))
	for _, item := range supported {
		if effort, ok := parseReasoningEffort(string(item)); ok {
			seen[effort] = true
		}
	}
	if len(seen) == 0 {
		return allReasoningEffortStrings()
	}
	result := make([]string, 0, len(seen))
	for _, effort := range AllReasoningEfforts {
		if seen[effort] {
			result = append(result, string(effort))
		}
	}
	return result
}

func resolveEnabledEfforts(available, overrideEfforts []string) []string {
	if len(overrideEfforts) == 0 {
		return slices.Clone(available)
	}
	wanted := make(map[string]bool, len(overrideEfforts))
	for _, item := range overrideEfforts {
		if effort, ok := parseReasoningEffort(item); ok {
			wanted[string(effort)] = true
		}
	}
	filtered := make([]string, 0, len(available))
	for _, effort := range available {
		if wanted[effort] {
			filtered = append(filtered, effort)
		}
	}
	if len(filtered) == 0 {
		return slices.Clone(available)
	}
	return filtered
}

func resolveDefaultReasoningEffort(metaDefault ReasoningEffort, enabled []string) string {
	if len(enabled) == 0 {
		return ""
	}
	if effort, ok := parseReasoningEffort(string(metaDefault)); ok && slices.Contains(enabled, string(effort)) {
		return string(effort)
	}
	if slices.Contains(enabled, string(ReasoningEffortHigh)) {
		return string(ReasoningEffortHigh)
	}
	if slices.Contains(enabled, string(ReasoningEffortMedium)) {
		return string(ReasoningEffortMedium)
	}
	for _, effort := range enabled {
		if effort != string(ReasoningEffortOff) {
			return effort
		}
	}
	return enabled[0]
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
		if existed {
			nodeKind = existingEntry.NodeKind
		} else if derivedKind != "" {
			nodeKind = derivedKind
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
	if existed && inputKind != "" && inputKind != existingKind {
		return ModelEntry{}, false, providerModelRebindMismatchError()
	}
	if !existed && hasBuiltin && existingKind != "" && nodeKind != existingKind {
		return ModelEntry{}, false, providerModelRebindMismatchError()
	}

	strict := !existed || rebound || reEnabled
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
	}
	if overrides != nil {
		if nodeKind != NodeKindText {
			return ModelEntry{}, false, invalidProviderConfigError("provider_config_invalid")
		}
		if overrides.MaxOutputTokens != nil && *overrides.MaxOutputTokens <= 0 {
			return ModelEntry{}, false, invalidProviderConfigError("provider_config_invalid")
		}
		if overrides.ReasoningEfforts != nil {
			normalized, err := normalizeReasoningEffortsOverride(overrides.ReasoningEfforts)
			if err != nil {
				return ModelEntry{}, false, invalidProviderConfigError("provider_config_invalid")
			}
			overrides.ReasoningEfforts = normalized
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
		availableEfforts := normalizeSupportedEfforts(meta.SupportedEfforts)
		overrides := cloneTextOverrides(entry.TextOverrides)
		var overrideEfforts []string
		if overrides != nil {
			overrideEfforts = overrides.ReasoningEfforts
		}
		enabledEfforts := resolveEnabledEfforts(availableEfforts, overrideEfforts)
		defaultEffort := resolveDefaultReasoningEffort(meta.DefaultEffort, enabledEfforts)
		textCaps := &TextCapabilitiesView{
			Vision:           meta.Vision,
			Reasoning:        meta.Reasoning,
			AvailableEfforts: availableEfforts,
			EnabledEfforts:   enabledEfforts,
			DefaultEffort:    defaultEffort,
			MaxOutputTokens:  meta.MaxOutputTokens,
		}
		if overrides != nil {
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

// ModelSummary 是轻量模型选择器摘要，不携带参数与约束规则表
type ModelSummary struct {
	ProviderID         string `json:"provider_id"`
	ProviderName       string `json:"provider_name"`
	ModelID            string `json:"model_id"`
	DisplayName        string `json:"display_name"`
	NodeKind           string `json:"node_kind"`
	BindingDisplayName string `json:"binding_display_name"`
}

func (service *Service) ListModels(ctx context.Context, nodeKind string) ([]ModelSummary, error) {
	service.mu.RLock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.RUnlock()
		return []ModelSummary{}, nil
	}
	providers := make([]Provider, 0, len(service.providers))
	for _, provider := range service.providers {
		providers = append(providers, cloneProvider(*provider))
	}
	service.mu.RUnlock()
	models := []ModelSummary{}
	for _, provider := range providers {
		for _, resolved := range service.resolvedModels(provider) {
			if resolved.view.NodeKind != nodeKind || !resolved.view.Enabled ||
				resolved.view.BindingStatus != BindingStatusResolved {
				continue
			}
			displayName := resolved.view.DisplayName
			if displayName == "" {
				displayName = resolved.view.ModelID
			}
			models = append(models, ModelSummary{
				ProviderID:         provider.ID,
				ProviderName:       provider.Name,
				ModelID:            resolved.view.ModelID,
				DisplayName:        displayName,
				NodeKind:           resolved.view.NodeKind,
				BindingDisplayName: resolved.view.BindingDisplayName,
			})
		}
	}
	return models, nil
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
	exampleModelsByProtocol := map[string][]string{}
	for _, model := range service.registry.BuiltinMediaModels() {
		protocolName := ""
		if protocol, ok := service.registry.MediaProtocol(model.ProtocolBinding); ok {
			protocolName = protocol.Spec().DisplayName
		}
		displayName := strings.TrimSpace(model.DisplayName)
		if displayName == "" {
			displayName = model.ModelID
		}
		exampleModelsByProtocol[model.ProtocolBinding] = append(exampleModelsByProtocol[model.ProtocolBinding], model.ModelID)
		catalog.BuiltinMediaModels = append(catalog.BuiltinMediaModels, BuiltinMediaModelInfo{
			Binding:         ModelBinding(model.Namespace, model.ModelID).String(),
			Namespace:       model.Namespace,
			NamespaceName:   model.NamespaceName,
			ModelID:         model.ModelID,
			DisplayName:     displayName,
			NodeKind:        model.NodeKind,
			ProtocolBinding: model.ProtocolBinding,
			ProtocolName:    protocolName,
		})
	}
	for _, protocol := range service.registry.MediaProtocols() {
		spec := protocol.Spec()
		namespaceName := spec.NamespaceName
		if namespaceName == "" {
			namespaceName = spec.Namespace
		}
		displayName := spec.DisplayName
		if displayName == "" {
			displayName = spec.ProtocolID
		}
		binding := ProtocolBinding(spec.Namespace, spec.ProtocolID).String()
		catalog.MediaProtocols = append(catalog.MediaProtocols, MediaProtocolInfo{
			Binding:       binding,
			Namespace:     spec.Namespace,
			NamespaceName: namespaceName,
			ProtocolID:    spec.ProtocolID,
			DisplayName:   displayName,
			EndpointPath:  spec.EndpointPath,
			ExampleModels: slices.Clone(exampleModelsByProtocol[binding]),
			NodeKind:      spec.NodeKind,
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
