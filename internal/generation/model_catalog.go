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
		existingByID[entry.ModelID] = cloneModelEntry(entry)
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
		if entry.NodeKind != NodeKindText && !existed && entry.Source == ModelSourceRemote && !entry.Enabled {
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
	source := input.Source
	if source == "" {
		if existed {
			source = existingEntry.Source
		} else if hasBuiltin && (inputBinding == "" || inputBinding == builtin.Binding) && inputAlias == "" && isEmptyTextModelInput(input.Text) {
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
	if nodeKind != NodeKindText && input.Text != nil {
		return ModelEntry{}, false, invalidProviderConfigError("provider_config_invalid")
	}
	var textConfig *TextModelConfig
	if nodeKind == NodeKindText {
		var existingText *TextModelConfig
		if existed && existingEntry.NodeKind == NodeKindText {
			existingText = existingEntry.Text
		}
		switch {
		case input.Text == nil && existingText != nil:
			refreshed, err := refreshTextModelConfig(service.registry, existingText)
			if err != nil {
				return ModelEntry{}, false, err
			}
			textConfig = refreshed
		case input.Text == nil:
			textConfig = initTextModelConfig(service.registry, modelID)
		default:
			overrides, err := normalizeTextOverrides(input.Text.Overrides)
			if err != nil {
				return ModelEntry{}, false, invalidProviderConfigError("provider_config_invalid")
			}
			canonical, baseline, _, _, err := resolveTextBaselineForSaveOrPreview(service.registry, input.Text.SameAs, existingText)
			if err != nil {
				return ModelEntry{}, false, err
			}
			textConfig = &TextModelConfig{SameAs: canonical, Baseline: baseline, Overrides: overrides}
		}
		if textConfig == nil {
			textConfig = &TextModelConfig{}
		}
	}

	pureBuiltin := false
	if nodeKind != NodeKindText && hasBuiltin && source == ModelSourceBuiltin && nodeKind == builtin.NodeKind &&
		(inputBinding == "" || inputBinding == builtin.Binding) && inputAlias == "" && input.Text == nil {
		pureBuiltin = true
		effectiveBinding = builtin.Binding
	}
	persistedBinding := effectiveBinding
	if pureBuiltin {
		persistedBinding = ""
	}
	return ModelEntry{
		ModelID:  modelID,
		NodeKind: nodeKind,
		Source:   source,
		Enabled:  input.Enabled,
		Alias:    inputAlias,
		Binding:  persistedBinding,
		Text:     textConfig,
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
	isPureBuiltin := builtin != nil && entry.NodeKind != NodeKindText && entry.Source == ModelSourceBuiltin &&
		(entry.Binding == "" || entry.Binding == builtin.Binding) &&
		entry.Alias == "" && entry.Text == nil
	inDiscovery := discovery != nil

	view := ProviderModelView{
		ModelID:       entry.ModelID,
		Alias:         entry.Alias,
		NodeKind:      entry.NodeKind,
		Source:        entry.Source,
		Enabled:       explicitPresent && entry.Enabled,
		Configured:    explicitPresent,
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

	resolved.view.DisplayName = resolveTextModelDisplayName(reg, entry.NodeKind, entry.ModelID, entry.Alias, builtin, discovery)

	if entry.NodeKind == NodeKindText {
		textConfig := entry.Text
		if textConfig == nil {
			textConfig = initTextModelConfig(reg, entry.ModelID)
		}
		textView := textModelViewForConfig(reg, textConfig)
		resolved.view.Text = &textView
	}

	canConfigure := entry.NodeKind == NodeKindText ||
		resolved.view.BindingStatus == BindingStatusUnavailable ||
		(explicitPresent && !isPureBuiltin)
	resolved.view.CanConfigure = canConfigure
	if entry.NodeKind == NodeKindText {
		resolved.view.CanDelete = explicitPresent && builtin == nil
	} else {
		resolved.view.CanDelete = explicitPresent && !isPureBuiltin
	}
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

func (service *Service) collectEnabledModels(
	filter func(resolvedProviderModel) bool,
) (protectedMode bool, models []ModelSummary) {
	if service == nil {
		return false, []ModelSummary{}
	}
	service.mu.RLock()
	if service.isReadOnlyProtectedLocked() {
		service.mu.RUnlock()
		return true, []ModelSummary{}
	}
	providers := make([]Provider, 0, len(service.providers))
	for _, provider := range service.providers {
		providers = append(providers, cloneProvider(*provider))
	}
	service.mu.RUnlock()
	models = []ModelSummary{}
	for _, provider := range providers {
		for _, resolved := range service.resolvedModels(provider) {
			if !resolved.view.Enabled || resolved.view.BindingStatus != BindingStatusResolved || !filter(resolved) {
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
	return false, models
}

func sortPreferredModelFirst(models []ModelSummary, preferredModelID string) {
	slices.SortStableFunc(models, func(a, b ModelSummary) int {
		aPreferred := a.ModelID == preferredModelID
		bPreferred := b.ModelID == preferredModelID
		switch {
		case aPreferred && !bPreferred:
			return -1
		case !aPreferred && bPreferred:
			return 1
		default:
			return 0
		}
	})
}

func (service *Service) ListModels(_ context.Context, nodeKind string) ([]ModelSummary, error) {
	_, models := service.collectEnabledModels(func(resolved resolvedProviderModel) bool {
		return resolved.view.NodeKind == nodeKind
	})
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
			builtinModels = append(builtinModels, PresetBuiltinModelInfo{
				ModelID:            builtin.ModelID,
				DisplayName:        resolved.view.DisplayName,
				NodeKind:           builtin.NodeKind,
				Binding:            builtin.Binding,
				BindingDisplayName: resolved.view.BindingDisplayName,
				CanConfigure:       resolved.view.CanConfigure,
				Text:               resolved.view.Text,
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
