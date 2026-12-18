package generation

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
)

// TextModelConfig 是 providers.json 中文本模型的能力关联与覆写配置；
// SameAs 非空时 Baseline 必非 nil，SameAs 为空（明确纯手动）时 Baseline 必为 nil
type TextModelConfig struct {
	SameAs    string            `json:"same_as,omitempty"`
	Baseline  *TextCapabilities `json:"baseline,omitempty"`
	Overrides *TextOverrides    `json:"overrides,omitempty"`
}

type TextCapabilities struct {
	Vision           bool              `json:"vision"`
	Reasoning        bool              `json:"reasoning"`
	SupportedEfforts []ReasoningEffort `json:"supported_efforts,omitempty"`
	DefaultEffort    ReasoningEffort   `json:"default_effort,omitempty"`
	MaxOutputTokens  int               `json:"max_output_tokens"`
}

type TextOverrides struct {
	Vision          *bool             `json:"vision,omitempty"`
	Reasoning       *bool             `json:"reasoning,omitempty"`
	DisabledEfforts []ReasoningEffort `json:"disabled_efforts,omitempty"`
	MaxOutputTokens *int              `json:"max_output_tokens,omitempty"`
}

// TextModelInput 是保存输入；Text == nil 表示首次直接启用尚未配置的模型，由后端执行一次初始化匹配，
// Text == &TextModelInput{} 表示明确纯手动配置
type TextModelInput struct {
	SameAs    string         `json:"same_as,omitempty"`
	Overrides *TextOverrides `json:"overrides,omitempty"`
}

type SameAsStatus string

const (
	SameAsStatusUnlinked SameAsStatus = ""
	SameAsStatusResolved SameAsStatus = "resolved"
	SameAsStatusMissing  SameAsStatus = "missing"
)

type TextModelView struct {
	SameAs       string               `json:"same_as,omitempty"`
	SameAsStatus SameAsStatus         `json:"same_as_status"`
	Baseline     *TextCapabilities    `json:"baseline,omitempty"`
	Overrides    *TextOverrides       `json:"overrides,omitempty"`
	Effective    TextCapabilitiesView `json:"effective"`
}

type TextCapabilitiesView struct {
	Vision           bool              `json:"vision"`
	Reasoning        bool              `json:"reasoning"`
	AvailableEfforts []ReasoningEffort `json:"available_efforts"`
	EnabledEfforts   []ReasoningEffort `json:"enabled_efforts"`
	DefaultEffort    ReasoningEffort   `json:"default_effort"`
	MaxOutputTokens  int               `json:"max_output_tokens"`
}

type ResolveTextModelInput struct {
	ModelID    string          `json:"model_id"`
	Text       *TextModelInput `json:"text,omitempty"`
	ProviderID string          `json:"provider_id,omitempty"`
}

type TextModelResolution struct {
	Text            TextModelView `json:"text"`
	DefaultProtocol string        `json:"default_protocol,omitempty"`
	DisplayName     string        `json:"display_name"`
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

func cloneTextCapabilities(capabilities *TextCapabilities) *TextCapabilities {
	if capabilities == nil {
		return nil
	}
	cloned := *capabilities
	cloned.SupportedEfforts = slices.Clone(capabilities.SupportedEfforts)
	return &cloned
}

func cloneTextOverrides(overrides *TextOverrides) *TextOverrides {
	if overrides == nil {
		return nil
	}
	cloned := &TextOverrides{
		Vision:          cloneBoolPointer(overrides.Vision),
		Reasoning:       cloneBoolPointer(overrides.Reasoning),
		DisabledEfforts: slices.Clone(overrides.DisabledEfforts),
		MaxOutputTokens: cloneIntPointer(overrides.MaxOutputTokens),
	}
	if cloned.Vision == nil && cloned.Reasoning == nil && len(cloned.DisabledEfforts) == 0 && cloned.MaxOutputTokens == nil {
		return nil
	}
	return cloned
}

func cloneTextModelConfig(config *TextModelConfig) *TextModelConfig {
	if config == nil {
		return nil
	}
	return &TextModelConfig{
		SameAs:    config.SameAs,
		Baseline:  cloneTextCapabilities(config.Baseline),
		Overrides: cloneTextOverrides(config.Overrides),
	}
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

// normalizeReasoningEffortList 将档位列表校验为 7 档规范枚举、去重并按 AllReasoningEfforts 顺序输出
func normalizeReasoningEffortList(raw []ReasoningEffort) ([]ReasoningEffort, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	selected := make(map[ReasoningEffort]bool, len(raw))
	for _, item := range raw {
		effort, ok := parseReasoningEffort(string(item))
		if !ok {
			return nil, fmt.Errorf("invalid reasoning effort %q", item)
		}
		selected[effort] = true
	}
	normalized := make([]ReasoningEffort, 0, len(selected))
	for _, effort := range AllReasoningEfforts {
		if selected[effort] {
			normalized = append(normalized, effort)
		}
	}
	return normalized, nil
}

func normalizeSupportedEfforts(supported []ReasoningEffort) []ReasoningEffort {
	if len(supported) == 0 {
		return slices.Clone(AllReasoningEfforts)
	}
	selected := make(map[ReasoningEffort]bool, len(supported))
	for _, item := range supported {
		if effort, ok := parseReasoningEffort(string(item)); ok {
			selected[effort] = true
		}
	}
	if len(selected) == 0 {
		return slices.Clone(AllReasoningEfforts)
	}
	normalized := make([]ReasoningEffort, 0, len(selected))
	for _, effort := range AllReasoningEfforts {
		if selected[effort] {
			normalized = append(normalized, effort)
		}
	}
	return normalized
}

func resolveDefaultReasoningEffort(declared ReasoningEffort, enabled []ReasoningEffort) ReasoningEffort {
	if len(enabled) == 0 {
		return ""
	}
	if effort, ok := parseReasoningEffort(string(declared)); ok && slices.Contains(enabled, effort) {
		return effort
	}
	if slices.Contains(enabled, ReasoningEffortHigh) {
		return ReasoningEffortHigh
	}
	if slices.Contains(enabled, ReasoningEffortMedium) {
		return ReasoningEffortMedium
	}
	for _, effort := range enabled {
		if effort != ReasoningEffortOff {
			return effort
		}
	}
	return enabled[0]
}

func isEmptyTextOverrides(overrides *TextOverrides) bool {
	if overrides == nil {
		return true
	}
	return overrides.Vision == nil && overrides.Reasoning == nil &&
		len(overrides.DisabledEfforts) == 0 && overrides.MaxOutputTokens == nil
}

func isEmptyTextModelInput(input *TextModelInput) bool {
	if input == nil {
		return true
	}
	return strings.TrimSpace(input.SameAs) == "" && isEmptyTextOverrides(input.Overrides)
}

func normalizeTextOverrides(raw *TextOverrides) (*TextOverrides, error) {
	if raw == nil {
		return nil, nil
	}
	if raw.MaxOutputTokens != nil && *raw.MaxOutputTokens <= 0 {
		return nil, errors.New("invalid max_output_tokens override")
	}
	disabled, err := normalizeReasoningEffortList(raw.DisabledEfforts)
	if err != nil {
		return nil, err
	}
	if raw.Vision == nil && raw.Reasoning == nil && raw.MaxOutputTokens == nil && len(disabled) == 0 {
		return nil, nil
	}
	return &TextOverrides{
		Vision:          cloneBoolPointer(raw.Vision),
		Reasoning:       cloneBoolPointer(raw.Reasoning),
		DisabledEfforts: disabled,
		MaxOutputTokens: cloneIntPointer(raw.MaxOutputTokens),
	}, nil
}

func validateTextCapabilities(capability TextCapabilities) (*TextCapabilities, error) {
	if capability.MaxOutputTokens < 0 {
		return nil, errors.New("invalid max_output_tokens")
	}
	supported, err := normalizeReasoningEffortList(capability.SupportedEfforts)
	if err != nil {
		return nil, err
	}
	var defaultEffort ReasoningEffort
	if capability.DefaultEffort != "" {
		parsed, ok := parseReasoningEffort(string(capability.DefaultEffort))
		if !ok {
			return nil, fmt.Errorf("invalid default_effort %q", capability.DefaultEffort)
		}
		defaultEffort = parsed
	}
	return &TextCapabilities{
		Vision:           capability.Vision,
		Reasoning:        capability.Reasoning,
		SupportedEfforts: supported,
		DefaultEffort:    defaultEffort,
		MaxOutputTokens:  capability.MaxOutputTokens,
	}, nil
}

func validateTextModelConfig(config TextModelConfig) (*TextModelConfig, error) {
	sameAs := strings.TrimSpace(config.SameAs)
	var baseline *TextCapabilities
	if sameAs == "" {
		if config.Baseline != nil {
			return nil, errors.New("text baseline without same_as")
		}
	} else {
		if config.Baseline == nil {
			return nil, errors.New("text same_as requires baseline")
		}
		normalized, err := validateTextCapabilities(*config.Baseline)
		if err != nil {
			return nil, err
		}
		baseline = normalized
	}
	overrides, err := normalizeTextOverrides(config.Overrides)
	if err != nil {
		return nil, err
	}
	return &TextModelConfig{SameAs: sameAs, Baseline: baseline, Overrides: overrides}, nil
}

func computeEffectiveTextCapabilities(baseline *TextCapabilities, overrides *TextOverrides) TextCapabilitiesView {
	vision := false
	reasoning := false
	maxOutputTokens := 0
	declaredDefault := ReasoningEffort("")
	available := normalizeSupportedEfforts(nil)
	if baseline != nil {
		vision = baseline.Vision
		reasoning = baseline.Reasoning
		maxOutputTokens = baseline.MaxOutputTokens
		declaredDefault = baseline.DefaultEffort
		available = normalizeSupportedEfforts(baseline.SupportedEfforts)
	}
	disabled := map[ReasoningEffort]bool{}
	if overrides != nil {
		for _, effort := range overrides.DisabledEfforts {
			disabled[effort] = true
		}
		if overrides.Vision != nil {
			vision = *overrides.Vision
		}
		if overrides.Reasoning != nil {
			reasoning = *overrides.Reasoning
		}
		if overrides.MaxOutputTokens != nil {
			maxOutputTokens = *overrides.MaxOutputTokens
		}
	}
	enabled := make([]ReasoningEffort, 0, len(available))
	for _, effort := range available {
		if !disabled[effort] {
			enabled = append(enabled, effort)
		}
	}
	if len(enabled) == 0 {
		enabled = slices.Clone(available)
	}
	return TextCapabilitiesView{
		Vision:           vision,
		Reasoning:        reasoning,
		AvailableEfforts: available,
		EnabledEfforts:   enabled,
		DefaultEffort:    resolveDefaultReasoningEffort(declaredDefault, enabled),
		MaxOutputTokens:  maxOutputTokens,
	}
}

func textCapabilitiesFromMetadata(metadata TextModelMetadata) *TextCapabilities {
	return &TextCapabilities{
		Vision:           metadata.Vision,
		Reasoning:        metadata.Reasoning,
		SupportedEfforts: slices.Clone(metadata.SupportedEfforts),
		DefaultEffort:    metadata.DefaultEffort,
		MaxOutputTokens:  metadata.MaxOutputTokens,
	}
}

// resolveTextModelDisplayName 是显示名称唯一真相源；same_as 绝不参与名称解析，仅文本模型查询 models.dev 显示名
func resolveTextModelDisplayName(reg *Registry, nodeKind, modelID, alias string, builtin *PresetBuiltinModel, discovery *DiscoveredModel) string {
	if name := strings.TrimSpace(alias); name != "" {
		return name
	}
	if builtin != nil {
		if name := strings.TrimSpace(builtin.DisplayName); name != "" {
			return name
		}
	}
	if discovery != nil {
		if name := strings.TrimSpace(discovery.DisplayName); name != "" {
			return name
		}
	}
	if nodeKind == NodeKindText && reg != nil {
		if metadata, _, ok := reg.LookupExactTextModel(modelID); ok {
			if name := strings.TrimSpace(metadata.DisplayName); name != "" {
				return name
			}
		}
	}
	return modelID
}

func initTextModelConfig(reg *Registry, modelID string) *TextModelConfig {
	config, _ := initTextModelConfigWithProtocol(reg, modelID)
	return config
}

func initTextModelConfigWithProtocol(reg *Registry, modelID string) (*TextModelConfig, string) {
	if reg == nil {
		return &TextModelConfig{}, ""
	}
	metadata, ok := reg.LookupTextModel(modelID)
	if !ok {
		return &TextModelConfig{}, ""
	}
	return &TextModelConfig{
		SameAs:   metadata.CanonicalID,
		Baseline: textCapabilitiesFromMetadata(metadata),
	}, metadata.DefaultProtocol
}

// resolveTextBaselineForSaveOrPreview 落实保存/预览基线来源决策表，并用同一次精确查询原子取得目录来源
func resolveTextBaselineForSaveOrPreview(
	reg *Registry,
	sameAs string,
	existing *TextModelConfig,
) (string, *TextCapabilities, SameAsStatus, string, error) {
	sameAs = strings.TrimSpace(sameAs)
	if sameAs == "" {
		return "", nil, SameAsStatusUnlinked, "", nil
	}
	keepingSameAs := existing != nil && existing.SameAs == sameAs && existing.Baseline != nil
	var (
		metadata TextModelMetadata
		source   TextCatalogSource
		found    bool
	)
	if reg != nil {
		metadata, source, found = reg.LookupExactTextModel(sameAs)
	}
	if found && keepingSameAs && source == TextCatalogSourceEmbedded {
		return existing.SameAs, cloneTextCapabilities(existing.Baseline), SameAsStatusResolved, metadata.DefaultProtocol, nil
	}
	if found {
		return metadata.CanonicalID, textCapabilitiesFromMetadata(metadata), SameAsStatusResolved, metadata.DefaultProtocol, nil
	}
	if keepingSameAs {
		return existing.SameAs, cloneTextCapabilities(existing.Baseline), SameAsStatusMissing, "", nil
	}
	return "", nil, "", "", ErrProviderModelSameAsInvalid
}

// refreshTextModelConfig 按保存/预览同一 baseline 决策表刷新既有文本配置并保留其 overrides
func refreshTextModelConfig(reg *Registry, existing *TextModelConfig) (*TextModelConfig, error) {
	canonical, baseline, _, _, err := resolveTextBaselineForSaveOrPreview(reg, existing.SameAs, existing)
	if err != nil {
		return nil, err
	}
	return &TextModelConfig{
		SameAs:    canonical,
		Baseline:  baseline,
		Overrides: cloneTextOverrides(existing.Overrides),
	}, nil
}

func sameAsStatusOf(reg *Registry, sameAs string) SameAsStatus {
	if sameAs == "" {
		return SameAsStatusUnlinked
	}
	if reg != nil {
		if _, _, found := reg.LookupExactTextModel(sameAs); found {
			return SameAsStatusResolved
		}
	}
	return SameAsStatusMissing
}

func buildTextModelView(sameAs string, status SameAsStatus, baseline *TextCapabilities, overrides *TextOverrides) TextModelView {
	return TextModelView{
		SameAs:       sameAs,
		SameAsStatus: status,
		Baseline:     cloneTextCapabilities(baseline),
		Overrides:    cloneTextOverrides(overrides),
		Effective:    computeEffectiveTextCapabilities(baseline, overrides),
	}
}

func textModelViewForConfig(reg *Registry, config *TextModelConfig) TextModelView {
	if config == nil {
		config = &TextModelConfig{}
	}
	return buildTextModelView(config.SameAs, sameAsStatusOf(reg, config.SameAs), config.Baseline, config.Overrides)
}

func textCapabilitiesEqual(left, right *TextCapabilities) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return left.Vision == right.Vision &&
		left.Reasoning == right.Reasoning &&
		left.DefaultEffort == right.DefaultEffort &&
		left.MaxOutputTokens == right.MaxOutputTokens &&
		slices.Equal(left.SupportedEfforts, right.SupportedEfforts)
}

// SyncTextModelBaselines 在 models.dev 索引刷新后同步所有已关联文本模型的持久化能力底板：
// 仅持 service.mu（不持 SQLite withWrite），来源为内嵌快照时跳过覆盖以防离线倒退，
// 只读保护态跳过内存与磁盘修改但始终发布资源变更通知使前端刷新引用状态与候选目录
func (service *Service) SyncTextModelBaselines() error {
	if service == nil {
		return nil
	}
	var persistErr error
	service.mu.Lock()
	if !service.isReadOnlyProtectedLocked() {
		next := make([]*Provider, 0, len(service.providers))
		changed := false
		for _, provider := range service.providers {
			cloned := cloneProvider(*provider)
			for index := range cloned.Models {
				entry := &cloned.Models[index]
				if entry.NodeKind != NodeKindText || entry.Text == nil || entry.Text.SameAs == "" || service.registry == nil {
					continue
				}
				metadata, source, found := service.registry.LookupExactTextModel(entry.Text.SameAs)
				if !found || source != TextCatalogSourceOnline {
					continue
				}
				fresh := textCapabilitiesFromMetadata(metadata)
				if textCapabilitiesEqual(entry.Text.Baseline, fresh) {
					continue
				}
				entry.Text.Baseline = fresh
				changed = true
			}
			next = append(next, &cloned)
		}
		if changed {
			if err := service.persistProvidersLocked(next); err != nil {
				persistErr = err
			} else {
				service.providers = next
			}
		}
	}
	service.mu.Unlock()
	service.publishProvider("", "models_dev_refreshed")
	return persistErr
}

func (service *Service) ResolveTextModel(_ context.Context, input ResolveTextModelInput) (TextModelResolution, error) {
	modelID := strings.TrimSpace(input.ModelID)
	if modelID == "" {
		return TextModelResolution{}, invalidProviderConfigError("provider_config_invalid")
	}
	providerID := strings.TrimSpace(input.ProviderID)
	var (
		existingConfig *TextModelConfig
		alias          string
		builtin        *PresetBuiltinModel
		discovery      *DiscoveredModel
	)
	if service != nil {
		service.mu.RLock()
		if !service.isReadOnlyProtectedLocked() && providerID != "" {
			if provider := service.findLocked(providerID); provider != nil {
				if preset, ok := service.registry.Preset(provider.PresetID); ok {
					for index := range preset.BuiltinModels {
						if preset.BuiltinModels[index].ModelID == modelID {
							copied := preset.BuiltinModels[index]
							builtin = &copied
							break
						}
					}
				}
				if active := service.activeDiscoveryFor(*provider); active != nil {
					for index := range active.Models {
						if active.Models[index].ModelID == modelID {
							copied := active.Models[index]
							discovery = &copied
							break
						}
					}
				}
				for index := range provider.Models {
					if provider.Models[index].ModelID != modelID {
						continue
					}
					entry := cloneModelEntry(provider.Models[index])
					alias = entry.Alias
					if entry.NodeKind == NodeKindText && entry.Text != nil {
						existingConfig = entry.Text
					}
					break
				}
			}
		}
		service.mu.RUnlock()
	}
	var reg *Registry
	if service != nil {
		reg = service.registry
	}
	displayName := resolveTextModelDisplayName(reg, NodeKindText, modelID, alias, builtin, discovery)
	var (
		canonicalSameAs string
		baseline        *TextCapabilities
		status          SameAsStatus
		overrides       *TextOverrides
		defaultProtocol string
	)
	if input.Text == nil {
		config, protocol := initTextModelConfigWithProtocol(reg, modelID)
		canonicalSameAs = config.SameAs
		baseline = config.Baseline
		overrides = config.Overrides
		defaultProtocol = protocol
		status = sameAsStatusOf(reg, canonicalSameAs)
	} else {
		normalizedOverrides, err := normalizeTextOverrides(input.Text.Overrides)
		if err != nil {
			return TextModelResolution{}, invalidProviderConfigError("provider_config_invalid")
		}
		canonical, resolvedBaseline, resolvedStatus, protocol, err := resolveTextBaselineForSaveOrPreview(reg, input.Text.SameAs, existingConfig)
		if err != nil {
			return TextModelResolution{}, err
		}
		canonicalSameAs = canonical
		baseline = resolvedBaseline
		status = resolvedStatus
		overrides = normalizedOverrides
		defaultProtocol = protocol
	}
	return TextModelResolution{
		Text:            buildTextModelView(canonicalSameAs, status, baseline, overrides),
		DefaultProtocol: defaultProtocol,
		DisplayName:     displayName,
	}, nil
}

// ListTextModelReferences 暴露 models.dev 标准模型候选清单；空目录返回空切片，避免前端列表收到 null
func (service *Service) ListTextModelReferences(_ context.Context) []TextModelReference {
	if service == nil || service.registry == nil {
		return []TextModelReference{}
	}
	references := service.registry.ListTextModelReferences()
	if references == nil {
		return []TextModelReference{}
	}
	return references
}
