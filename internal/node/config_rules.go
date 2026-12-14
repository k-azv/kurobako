package node

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func ParamStashKey(providerID, modelID string) string {
	return providerID + "|" + modelID
}

func assetReady(record asset.Asset) bool {
	return record.Status == "" || record.Status == asset.StatusReady
}

func storedConfigFromNodeConfig(config NodeConfig) storedNodeConfig {
	references := make([]ReferenceSlot, 0, len(config.References))
	for _, slot := range config.References {
		slot.Media = nil
		references = append(references, slot)
	}
	return storedNodeConfig{
		ProviderID: config.ProviderID,
		ModelID:    config.ModelID,
		InputMode:  config.InputMode,
		Prompt:     generation.NormalizePromptTokens(config.Prompt),
		Params:     cloneStringMap(config.Params),
		ParamStash: cloneStash(config.ParamStash),
		References: references,
	}
}

func nodeConfigFromStored(config storedNodeConfig) NodeConfig {
	view := NodeConfig{
		ProviderID: config.ProviderID,
		ModelID:    config.ModelID,
		InputMode:  config.InputMode,
		Prompt:     generation.ClonePromptTokens(config.Prompt),
		Params:     cloneStringMap(config.Params),
		ParamStash: cloneStash(config.ParamStash),
		References: cloneReferenceSlots(config.References),
	}
	normalizeNodeConfig(&view)
	return view
}

func decodeNodeConfig(raw string) (storedNodeConfig, error) {
	config := storedNodeConfig{}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return storedNodeConfig{}, err
	}
	config.Prompt = generation.NormalizePromptTokens(config.Prompt)
	config.Params = cloneStringMap(config.Params)
	config.ParamStash = cloneStash(config.ParamStash)
	config.References = append([]ReferenceSlot{}, config.References...)
	return config, nil
}

func cloneStringMap(values map[string]string) map[string]string {
	clone := make(map[string]string, len(values))
	for key, value := range values {
		clone[key] = value
	}
	return clone
}

func cloneStash(values map[string]map[string]string) map[string]map[string]string {
	clone := make(map[string]map[string]string, len(values))
	for key, entry := range values {
		clone[key] = cloneStringMap(entry)
	}
	return clone
}

func cloneReferenceSlot(slot ReferenceSlot) ReferenceSlot {
	if slot.Media != nil {
		media := *slot.Media
		slot.Media = &media
	}
	return slot
}

func cloneReferenceSlots(references []ReferenceSlot) []ReferenceSlot {
	clone := make([]ReferenceSlot, len(references))
	for index, slot := range references {
		clone[index] = cloneReferenceSlot(slot)
	}
	return clone
}

func cloneValidationIssues(issues []generation.ValidationIssue) []generation.ValidationIssue {
	if issues == nil {
		return nil
	}
	clone := make([]generation.ValidationIssue, len(issues))
	for index, issue := range issues {
		clone[index] = cloneValidationIssue(issue)
	}
	return clone
}

func cloneValidationIssue(issue generation.ValidationIssue) generation.ValidationIssue {
	issue.Params = cloneStringMap(issue.Params)
	if len(issue.Params) == 0 {
		issue.Params = nil
	}
	return issue
}

func cloneNodeConfig(config NodeConfig) NodeConfig {
	clone := config
	if config.ReferenceAdmission != nil {
		admission := *config.ReferenceAdmission
		if config.ReferenceAdmission.Kinds != nil {
			admission.Kinds = make(map[string]ConfigReferenceKindAdmission, len(config.ReferenceAdmission.Kinds))
			for kind, kindAdmission := range config.ReferenceAdmission.Kinds {
				admission.Kinds[kind] = kindAdmission
			}
		}
		clone.ReferenceAdmission = &admission
	}
	clone.Prompt = generation.ClonePromptTokens(config.Prompt)
	clone.Params = cloneStringMap(config.Params)
	clone.ParamStash = cloneStash(config.ParamStash)
	clone.References = cloneReferenceSlots(config.References)
	clone.Errors = cloneValidationIssues(config.Errors)
	clone.Warnings = cloneValidationIssues(config.Warnings)
	clone.SubmitErrors = cloneValidationIssues(config.SubmitErrors)
	if len(config.PromptSlotIssues) > 0 {
		clone.PromptSlotIssues = make(map[string]generation.ValidationIssue, len(config.PromptSlotIssues))
		for slotID, issue := range config.PromptSlotIssues {
			clone.PromptSlotIssues[slotID] = cloneValidationIssue(issue)
		}
	} else {
		clone.PromptSlotIssues = nil
	}
	normalizeNodeConfig(&clone)
	return clone
}

func normalizeNodeConfig(config *NodeConfig) {
	if config.Prompt == nil {
		config.Prompt = []generation.PromptToken{}
	}
	if config.Params == nil {
		config.Params = map[string]string{}
	}
	if config.ParamStash == nil {
		config.ParamStash = map[string]map[string]string{}
	}
	if config.References == nil {
		config.References = []ReferenceSlot{}
	}
	if config.Errors == nil {
		config.Errors = []generation.ValidationIssue{}
	}
	if config.Warnings == nil {
		config.Warnings = []generation.ValidationIssue{}
	}
}

func newReferenceSlotID() string {
	return rand.Text()
}

func validateUniqueReferenceSlotIDs(references []ReferenceSlot) error {
	seen := make(map[string]bool, len(references))
	for _, slot := range references {
		if slot.ID == "" {
			continue
		}
		if seen[slot.ID] {
			return platform.NewAppError("duplicate_reference_slot_id", nil)
		}
		seen[slot.ID] = true
	}
	return nil
}

// 补齐缺失的槽位身份并去重冲突身份，保留已有唯一身份不变
func allocateUniqueReferenceSlotID(references []ReferenceSlot, preferred string, skipIndex int) string {
	if preferred != "" {
		conflict := false
		for index, slot := range references {
			if index == skipIndex {
				continue
			}
			if slot.ID == preferred {
				conflict = true
				break
			}
		}
		if !conflict {
			return preferred
		}
	}
	used := make(map[string]bool, len(references))
	for index, slot := range references {
		if index != skipIndex && slot.ID != "" {
			used[slot.ID] = true
		}
	}
	for {
		candidate := newReferenceSlotID()
		if !used[candidate] {
			return candidate
		}
	}
}

func ensureReferenceSlotIDs(references []ReferenceSlot) []ReferenceSlot {
	out := make([]ReferenceSlot, len(references))
	seen := make(map[string]bool, len(references))
	for index, slot := range references {
		for slot.ID == "" || seen[slot.ID] {
			slot.ID = newReferenceSlotID()
		}
		seen[slot.ID] = true
		out[index] = slot
	}
	return out
}

func sanitizeReferenceSlots(references []ReferenceSlot) []ReferenceSlot {
	out := make([]ReferenceSlot, len(references))
	for index, slot := range references {
		slot.Media = nil
		if slot.Kind == "node_reference" {
			slot.AssetID = ""
		}
		out[index] = slot
	}
	return out
}

func slotRole(slot string) string {
	if index := strings.LastIndex(slot, ":"); index >= 0 && index+1 < len(slot) {
		return slot[index+1:]
	}
	if slot == "" {
		return "reference"
	}
	return slot
}

func mediaPreviewKind(media *asset.MediaPreview) string {
	if media == nil {
		return ""
	}
	switch {
	case strings.HasPrefix(media.MIMEType, "image/"):
		return "image"
	case strings.HasPrefix(media.MIMEType, "video/"):
		return "video"
	case strings.HasPrefix(media.MIMEType, "audio/"):
		return "audio"
	default:
		return ""
	}
}

// preparePlannedConfig 克隆前端传入的未提交编辑态并清空派生诊断字段，准备重新规划
func preparePlannedConfig(req PlanNodeConfigEditRequest) NodeConfig {
	config := cloneNodeConfig(req.Config)
	config.ProviderAvailable = false
	config.ProviderName = ""
	config.ModelAvailable = false
	config.OrderedImageMode = false
	config.ReferenceAdmission = nil
	config.Errors = []generation.ValidationIssue{}
	config.Warnings = []generation.ValidationIssue{}
	config.SubmitErrors = nil
	config.PromptSlotIssues = nil
	return config
}

func validateConfigSlotIndex(index, length int) error {
	if index < 0 || index >= length {
		return platform.NewAppError("reference_slot_out_of_range", nil)
	}
	return nil
}

func isConfigTextReference(slot ReferenceSlot, kind string) bool {
	return slot.Kind == "node_reference" && kind == "text"
}

func reorderConfigReferences(references []ReferenceSlot, kinds []string, positions []int, from, to int) {
	type resolvedSlot struct {
		slot ReferenceSlot
		kind string
	}
	media := make([]resolvedSlot, len(positions))
	for index, position := range positions {
		media[index] = resolvedSlot{slot: references[position], kind: kinds[position]}
	}
	moved := media[from]
	media = slices.Delete(media, from, from+1)
	media = slices.Insert(media, to, moved)
	for index, position := range positions {
		references[position] = media[index].slot
		kinds[position] = media[index].kind
	}
}

func selectSwitchModelInputMode(model generation.ModelCapabilities, config NodeConfig, requested string) string {
	if requested != "" {
		if _, ok := referenceInputMode(model, requested); ok {
			return requested
		}
	}
	if _, ok := referenceInputMode(model, config.InputMode); ok {
		return config.InputMode
	}
	if len(model.Modes) > 0 {
		return model.Modes[0].ID
	}
	return ""
}

func resolveSwitchModelParams(config NodeConfig, model generation.ModelCapabilities, mode generation.InputMode, modeFound bool, stashed map[string]string) map[string]string {
	params := map[string]string{}
	for _, parameter := range model.Parameters {
		override, overridden := mode.ParameterOverrides[parameter.Key]
		if modeFound && overridden && override.Disabled {
			if existing, ok := config.Params[parameter.Key]; ok {
				params[parameter.Key] = existing
			}
			continue
		}
		options := parameter.Options
		if modeFound && overridden && len(override.Options) > 0 {
			options = override.Options
		}
		if stashedValue, ok := stashed[parameter.Key]; ok && validConfigParameterValue(parameter, options, stashedValue) {
			params[parameter.Key] = stashedValue
			continue
		}
		if inherited, ok := config.Params[parameter.Key]; ok &&
			validConfigParameterValue(parameter, options, inherited) &&
			(!parameter.DynamicOptions || model.ProviderID == config.ProviderID) {
			params[parameter.Key] = inherited
			continue
		}
		defaultValue := parameter.Default
		if modeFound && overridden && override.Default != "" {
			defaultValue = override.Default
		}
		params[parameter.Key] = defaultValue
	}
	return params
}

func validConfigParameterValue(parameter generation.Parameter, options []generation.ParameterOption, value string) bool {
	if value == "" {
		return false
	}
	if len(options) == 0 {
		return parameter.DynamicOptions
	}
	return slices.ContainsFunc(options, func(option generation.ParameterOption) bool {
		return option.Value == value
	})
}

func switchModelResolveError(err error) error {
	switch {
	case errors.Is(err, generation.ErrProviderNotFound):
		return platform.WrapAppError("provider_unavailable_reselect", nil, err)
	case errors.Is(err, generation.ErrModelNotFound):
		return platform.WrapAppError("model_unavailable_reselect", nil, err)
	case errors.Is(err, generation.ErrModelNodeKind):
		return platform.WrapAppError("model_node_kind_mismatch", nil, err)
	default:
		return err
	}
}
