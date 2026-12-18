package generation

import (
	"fmt"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
)

type PresetSite struct {
	ID      string `json:"id"`
	BaseURL string `json:"base_url"`
}

type PresetBuiltinModel struct {
	ModelID     string `json:"model_id"`
	DisplayName string `json:"display_name,omitempty"`
	NodeKind    string `json:"node_kind"`
	Binding     string `json:"binding"` // 媒体：model/<v>/<m> 或 protocol/<v>/<p>；文本：llm/<p>
}

type Preset struct {
	ID                 string
	Name               string
	DefaultSiteID      string
	Sites              []PresetSite
	DefaultBaseURL     string               // 单站无站点选择时使用；多站由 DefaultSiteID 推导
	SupportedNodeKinds []string             // 须为 OrderedNodeKinds 的有序子序列
	BuiltinModels      []PresetBuiltinModel // 完整全模态内置目录（供 0 勾选草稿直接浏览）
	Prober             Prober               // 可选：账号级探针
	Discoverer         ModelDiscoverer      // 可选：远端目录发现
	FileUploader       FileUploader         // 可选：预上传能力
}

type BuiltinMediaModel struct {
	Namespace       string
	NamespaceName   string
	ModelID         string
	DisplayName     string
	NodeKind        string // video | image | audio
	ProtocolBinding string // 必填 canonical "protocol/<namespace>/<protocol_id>"
	Capabilities    Capabilities
}

type ResolvedMediaBinding struct {
	Binding      Binding
	NodeKind     string
	DisplayName  string
	Protocol     MediaProtocol
	Capabilities Capabilities
	BuiltinModel *BuiltinMediaModel // 仅 model/* 绑定非 nil
}

// Registry 是全局唯一静态真源：先注册后 Freeze，冻结后拒绝一切写操作，查询按注册顺序返回防御性拷贝
type Registry struct {
	mu     sync.RWMutex
	frozen atomic.Bool

	presets        map[string]Preset
	presetOrder    []string
	builtinModels  map[string]BuiltinMediaModel
	modelOrder     []BuiltinMediaModel
	mediaProtocols map[string]MediaProtocol
	protocolOrder  []MediaProtocol
	llmProtocols   map[string]LLMProtocol
	llmOrder       []LLMProtocol
	textLookup     TextMetadataLookup
}

func NewRegistry() *Registry {
	return &Registry{
		presets:        map[string]Preset{},
		builtinModels:  map[string]BuiltinMediaModel{},
		mediaProtocols: map[string]MediaProtocol{},
		llmProtocols:   map[string]LLMProtocol{},
	}
}

func registryFrozenError() error {
	return fmt.Errorf("generation: registry is frozen")
}

func isNilValue(value any) bool {
	if value == nil {
		return true
	}
	rv := reflect.ValueOf(value)
	switch rv.Kind() {
	case reflect.Ptr, reflect.Interface, reflect.Map, reflect.Slice, reflect.Func:
		return rv.IsNil()
	default:
		return false
	}
}

func (registry *Registry) RegisterMediaProtocol(protocol MediaProtocol) error {
	if isNilValue(protocol) {
		return fmt.Errorf("generation: media protocol is required")
	}
	spec := protocol.Spec()
	if !validBindingIdentifier(spec.Namespace) || !validBindingIdentifier(spec.ProtocolID) {
		return fmt.Errorf("generation: media protocol identity invalid (%q/%q)", spec.Namespace, spec.ProtocolID)
	}
	if !isMediaNodeKind(spec.NodeKind) {
		return fmt.Errorf("generation: media protocol %s/%s node kind %q invalid", spec.Namespace, spec.ProtocolID, spec.NodeKind)
	}
	key := ProtocolBinding(spec.Namespace, spec.ProtocolID).String()
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.frozen.Load() {
		return registryFrozenError()
	}
	if _, exists := registry.mediaProtocols[key]; exists {
		return fmt.Errorf("generation: media protocol %s already registered", key)
	}
	registry.mediaProtocols[key] = protocol
	registry.protocolOrder = append(registry.protocolOrder, protocol)
	return nil
}

func (registry *Registry) RegisterBuiltinMediaModel(model BuiltinMediaModel) error {
	if !validBindingIdentifier(model.Namespace) || strings.TrimSpace(model.NamespaceName) == "" ||
		!validModelID(model.ModelID) || !isMediaNodeKind(model.NodeKind) {
		return fmt.Errorf("generation: builtin media model identity invalid (%q/%q)", model.Namespace, model.ModelID)
	}
	binding, err := ParseBinding(model.ProtocolBinding)
	if err != nil || binding.Kind != BindingKindProtocol || binding.String() != model.ProtocolBinding {
		return fmt.Errorf("generation: builtin media model %s protocol binding %q invalid", model.ModelID, model.ProtocolBinding)
	}
	key := ModelBinding(model.Namespace, model.ModelID).String()
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.frozen.Load() {
		return registryFrozenError()
	}
	if _, exists := registry.builtinModels[key]; exists {
		return fmt.Errorf("generation: builtin media model %s already registered", key)
	}
	model.Capabilities = cloneCapabilities(model.Capabilities)
	registry.builtinModels[key] = model
	registry.modelOrder = append(registry.modelOrder, model)
	return nil
}

func (registry *Registry) RegisterLLMProtocol(protocol LLMProtocol) error {
	if isNilValue(protocol) {
		return fmt.Errorf("generation: llm protocol is required")
	}
	spec := protocol.Spec()
	if !validBindingIdentifier(spec.ProtocolID) {
		return fmt.Errorf("generation: llm protocol identity invalid (%q)", spec.ProtocolID)
	}
	key := LLMBinding(spec.ProtocolID).String()
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.frozen.Load() {
		return registryFrozenError()
	}
	if _, exists := registry.llmProtocols[key]; exists {
		return fmt.Errorf("generation: llm protocol %s already registered", key)
	}
	registry.llmProtocols[key] = protocol
	registry.llmOrder = append(registry.llmOrder, protocol)
	return nil
}

func (registry *Registry) RegisterPreset(preset Preset) error {
	if !validBindingIdentifier(preset.ID) || strings.TrimSpace(preset.Name) == "" {
		return fmt.Errorf("generation: preset identity invalid (%q/%q)", preset.ID, preset.Name)
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.frozen.Load() {
		return registryFrozenError()
	}
	if _, exists := registry.presets[preset.ID]; exists {
		return fmt.Errorf("generation: preset %q already registered", preset.ID)
	}
	stored := clonePreset(preset)
	registry.presets[preset.ID] = stored
	registry.presetOrder = append(registry.presetOrder, preset.ID)
	return nil
}

func (registry *Registry) RegisterTextMetadataLookup(lookup TextMetadataLookup) error {
	if isNilValue(lookup) {
		return fmt.Errorf("generation: text metadata lookup is required")
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.frozen.Load() {
		return registryFrozenError()
	}
	if registry.textLookup != nil {
		return fmt.Errorf("generation: text metadata lookup already registered")
	}
	registry.textLookup = lookup
	return nil
}

// Freeze 校验所有绑定引用与预设站点一致性后锁定写状态；重复调用幂等
func (registry *Registry) Freeze() error {
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.frozen.Load() {
		return nil
	}
	if err := registry.validateLocked(); err != nil {
		return err
	}
	registry.frozen.Store(true)
	return nil
}

func (registry *Registry) validateLocked() error {
	for _, model := range registry.modelOrder {
		binding, err := ParseBinding(model.ProtocolBinding)
		if err != nil || binding.Kind != BindingKindProtocol {
			return fmt.Errorf("generation: builtin model %s has invalid protocol binding %q", model.ModelID, model.ProtocolBinding)
		}
		protocol, ok := registry.mediaProtocols[binding.String()]
		if !ok {
			return fmt.Errorf("generation: builtin model %s references unregistered protocol %s", model.ModelID, model.ProtocolBinding)
		}
		if protocol.Spec().NodeKind != model.NodeKind {
			return fmt.Errorf("generation: builtin model %s node kind %q mismatches protocol %s kind %q",
				model.ModelID, model.NodeKind, model.ProtocolBinding, protocol.Spec().NodeKind)
		}
	}
	for _, presetID := range registry.presetOrder {
		if err := registry.validatePresetLocked(registry.presets[presetID]); err != nil {
			return err
		}
	}
	return nil
}

func (registry *Registry) validatePresetLocked(preset Preset) error {
	siteIDs := make(map[string]struct{}, len(preset.Sites))
	for _, site := range preset.Sites {
		if site.ID == "" {
			return fmt.Errorf("generation: preset %s has empty site ID", preset.ID)
		}
		if _, exists := siteIDs[site.ID]; exists {
			return fmt.Errorf("generation: preset %s has duplicate site %q", preset.ID, site.ID)
		}
		if !validPresetBaseURL(site.BaseURL) {
			return fmt.Errorf("generation: preset %s site %q has invalid base URL %q", preset.ID, site.ID, site.BaseURL)
		}
		siteIDs[site.ID] = struct{}{}
	}
	if len(preset.Sites) == 0 {
		if preset.DefaultSiteID != "" {
			return fmt.Errorf("generation: preset %s default site %q has no sites", preset.ID, preset.DefaultSiteID)
		}
		if !validPresetBaseURL(preset.DefaultBaseURL) {
			return fmt.Errorf("generation: preset %s default base URL %q invalid", preset.ID, preset.DefaultBaseURL)
		}
	} else {
		if _, ok := siteIDs[preset.DefaultSiteID]; !ok {
			return fmt.Errorf("generation: preset %s default site %q invalid", preset.ID, preset.DefaultSiteID)
		}
		if preset.DefaultBaseURL != "" && !validPresetBaseURL(preset.DefaultBaseURL) {
			return fmt.Errorf("generation: preset %s default base URL %q invalid", preset.ID, preset.DefaultBaseURL)
		}
	}
	if !validOrderedNodeKinds(preset.SupportedNodeKinds) {
		return fmt.Errorf("generation: preset %s supported node kinds %v invalid", preset.ID, preset.SupportedNodeKinds)
	}
	for _, builtin := range preset.BuiltinModels {
		if strings.TrimSpace(builtin.ModelID) == "" {
			return fmt.Errorf("generation: preset %s has builtin model without ID", preset.ID)
		}
		binding, err := ParseBinding(builtin.Binding)
		if err != nil {
			return fmt.Errorf("generation: preset %s builtin model %s binding invalid: %w", preset.ID, builtin.ModelID, err)
		}
		if !validNodeKind(builtin.NodeKind) {
			return fmt.Errorf("generation: preset %s builtin model %s node kind %q invalid", preset.ID, builtin.ModelID, builtin.NodeKind)
		}
		if builtin.NodeKind == NodeKindText {
			if binding.Kind != BindingKindLLM {
				return fmt.Errorf("generation: preset %s text model %s must bind llm/*", preset.ID, builtin.ModelID)
			}
			if _, ok := registry.llmProtocols[binding.String()]; !ok {
				return fmt.Errorf("generation: preset %s text model %s references unregistered %s", preset.ID, builtin.ModelID, builtin.Binding)
			}
			continue
		}
		if binding.Kind != BindingKindModel && binding.Kind != BindingKindProtocol {
			return fmt.Errorf("generation: preset %s media model %s must bind model/* or protocol/*", preset.ID, builtin.ModelID)
		}
		resolved, err := registry.resolveMediaBinding(binding)
		if err != nil {
			return fmt.Errorf("generation: preset %s builtin model %s: %w", preset.ID, builtin.ModelID, err)
		}
		if resolved.NodeKind != builtin.NodeKind {
			return fmt.Errorf("generation: preset %s builtin model %s node kind %q mismatches binding kind %q",
				preset.ID, builtin.ModelID, builtin.NodeKind, resolved.NodeKind)
		}
	}
	return nil
}

func isMediaNodeKind(kind string) bool {
	return kind == NodeKindVideo || kind == NodeKindImage || kind == NodeKindAudio
}

func validPresetBaseURL(raw string) bool {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.User != nil {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	return parsed.Hostname() != ""
}

func validOrderedNodeKinds(kinds []string) bool {
	last := -1
	for _, kind := range kinds {
		index := slices.Index(OrderedNodeKinds, kind)
		if index <= last {
			return false
		}
		last = index
	}
	return true
}

func (registry *Registry) readGuard() func() {
	if registry.frozen.Load() {
		return func() {}
	}
	registry.mu.RLock()
	return registry.mu.RUnlock
}

func (registry *Registry) Preset(id string) (Preset, bool) {
	defer registry.readGuard()()
	preset, ok := registry.presets[id]
	if !ok {
		return Preset{}, false
	}
	return clonePreset(preset), true
}

func (registry *Registry) Presets() []Preset {
	defer registry.readGuard()()
	presets := make([]Preset, 0, len(registry.presetOrder))
	for _, id := range registry.presetOrder {
		presets = append(presets, clonePreset(registry.presets[id]))
	}
	return presets
}

func (registry *Registry) BuiltinMediaModel(binding string) (BuiltinMediaModel, bool) {
	parsed, err := ParseBinding(binding)
	if err != nil || parsed.Kind != BindingKindModel {
		return BuiltinMediaModel{}, false
	}
	defer registry.readGuard()()
	model, ok := registry.builtinModels[parsed.String()]
	if !ok {
		return BuiltinMediaModel{}, false
	}
	return cloneBuiltinMediaModel(model), true
}

func (registry *Registry) BuiltinMediaModels() []BuiltinMediaModel {
	defer registry.readGuard()()
	models := make([]BuiltinMediaModel, 0, len(registry.modelOrder))
	for _, model := range registry.modelOrder {
		models = append(models, cloneBuiltinMediaModel(model))
	}
	return models
}

func (registry *Registry) MediaProtocol(binding string) (MediaProtocol, bool) {
	parsed, err := ParseBinding(binding)
	if err != nil || parsed.Kind != BindingKindProtocol {
		return nil, false
	}
	defer registry.readGuard()()
	protocol, ok := registry.mediaProtocols[parsed.String()]
	return protocol, ok
}

func (registry *Registry) MediaProtocols() []MediaProtocol {
	defer registry.readGuard()()
	return slices.Clone(registry.protocolOrder)
}

func (registry *Registry) LLMProtocol(binding string) (LLMProtocol, bool) {
	parsed, err := ParseBinding(binding)
	if err != nil || parsed.Kind != BindingKindLLM {
		return nil, false
	}
	defer registry.readGuard()()
	protocol, ok := registry.llmProtocols[parsed.String()]
	return protocol, ok
}

func (registry *Registry) LLMProtocols() []LLMProtocol {
	defer registry.readGuard()()
	return slices.Clone(registry.llmOrder)
}

func (registry *Registry) ResolveMedia(binding string) (ResolvedMediaBinding, error) {
	parsed, err := ParseBinding(binding)
	if err != nil {
		return ResolvedMediaBinding{}, err
	}
	defer registry.readGuard()()
	return registry.resolveMediaBinding(parsed)
}

func (registry *Registry) resolveMediaBinding(binding Binding) (ResolvedMediaBinding, error) {
	switch binding.Kind {
	case BindingKindModel:
		model, ok := registry.builtinModels[binding.String()]
		if !ok {
			return ResolvedMediaBinding{}, fmt.Errorf("generation: builtin media model %s not registered", binding.String())
		}
		protocol, ok := registry.mediaProtocols[model.ProtocolBinding]
		if !ok {
			return ResolvedMediaBinding{}, fmt.Errorf("generation: builtin media model %s protocol %s not registered", model.ModelID, model.ProtocolBinding)
		}
		modelCopy := cloneBuiltinMediaModel(model)
		return ResolvedMediaBinding{
			Binding: binding, NodeKind: model.NodeKind, DisplayName: model.DisplayName,
			Protocol: protocol, Capabilities: cloneCapabilities(model.Capabilities), BuiltinModel: &modelCopy,
		}, nil
	case BindingKindProtocol:
		protocol, ok := registry.mediaProtocols[binding.String()]
		if !ok {
			return ResolvedMediaBinding{}, fmt.Errorf("generation: media protocol %s not registered", binding.String())
		}
		spec := protocol.Spec()
		return ResolvedMediaBinding{
			Binding: binding, NodeKind: spec.NodeKind, DisplayName: spec.DisplayName,
			Protocol: protocol, Capabilities: cloneCapabilities(spec.CommonCapabilities),
		}, nil
	default:
		return ResolvedMediaBinding{}, fmt.Errorf("generation: binding %s is not a media binding", binding.String())
	}
}

func (registry *Registry) ResolveLLM(binding string) (LLMProtocol, error) {
	parsed, err := ParseBinding(binding)
	if err != nil {
		return nil, err
	}
	if parsed.Kind != BindingKindLLM {
		return nil, fmt.Errorf("generation: binding %s is not an llm binding", binding)
	}
	defer registry.readGuard()()
	protocol, ok := registry.llmProtocols[parsed.String()]
	if !ok {
		return nil, fmt.Errorf("generation: llm protocol %s not registered", parsed.String())
	}
	return protocol, nil
}

func (registry *Registry) textMetadataLookup() TextMetadataLookup {
	registry.mu.RLock()
	defer registry.mu.RUnlock()
	return registry.textLookup
}

func (registry *Registry) LookupTextModel(modelID string) (TextModelMetadata, bool) {
	lookup := registry.textMetadataLookup()
	if isNilValue(lookup) {
		return TextModelMetadata{}, false
	}
	metadata, ok := lookup.LookupTextModel(modelID)
	if !ok {
		return TextModelMetadata{}, false
	}
	metadata.SupportedEfforts = slices.Clone(metadata.SupportedEfforts)
	return metadata, true
}

func (registry *Registry) LookupExactTextModel(canonicalID string) (TextModelMetadata, TextCatalogSource, bool) {
	lookup := registry.textMetadataLookup()
	if isNilValue(lookup) {
		return TextModelMetadata{}, "", false
	}
	metadata, source, ok := lookup.LookupExactTextModel(canonicalID)
	if !ok {
		return TextModelMetadata{}, source, false
	}
	metadata.SupportedEfforts = slices.Clone(metadata.SupportedEfforts)
	return metadata, source, true
}

func (registry *Registry) ListTextModelReferences() []TextModelReference {
	lookup := registry.textMetadataLookup()
	if isNilValue(lookup) {
		return nil
	}
	return slices.Clone(lookup.ListTextModelReferences())
}

func clonePreset(preset Preset) Preset {
	preset.Sites = slices.Clone(preset.Sites)
	preset.SupportedNodeKinds = slices.Clone(preset.SupportedNodeKinds)
	preset.BuiltinModels = slices.Clone(preset.BuiltinModels)
	return preset
}

func cloneBuiltinMediaModel(model BuiltinMediaModel) BuiltinMediaModel {
	model.Capabilities = cloneCapabilities(model.Capabilities)
	return model
}
