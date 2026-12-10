package node

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

func ParamStashKey(providerID, modelID string) string {
	return providerID + "|" + modelID
}

func assetReady(record asset.Asset) bool {
	return record.Status == "" || record.Status == asset.StatusReady
}

func configFromDraft(draft NodeDraft) nodeConfig {
	references := make([]ReferenceSlot, 0, len(draft.References))
	for _, slot := range draft.References {
		slot.Media = nil
		references = append(references, slot)
	}
	return nodeConfig{
		ProviderID: draft.ProviderID,
		ModelID:    draft.ModelID,
		InputMode:  draft.InputMode,
		Prompt:     generation.NormalizePromptTokens(draft.Prompt),
		Params:     cloneStringMap(draft.Params),
		ParamStash: cloneStash(draft.ParamStash),
		References: references,
	}
}

func draftFromConfig(config nodeConfig) NodeDraft {
	return NodeDraft{
		ProviderID: config.ProviderID,
		ModelID:    config.ModelID,
		InputMode:  config.InputMode,
		Prompt:     generation.ClonePromptTokens(config.Prompt),
		Params:     cloneStringMap(config.Params),
		ParamStash: cloneStash(config.ParamStash),
		References: append([]ReferenceSlot(nil), config.References...),
	}
}

func decodeNodeConfig(raw string) (nodeConfig, error) {
	config := nodeConfig{}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return nodeConfig{}, err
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

func cloneNodeDraft(draft NodeDraft) NodeDraft {
	clone := draft
	if draft.ReferenceAdmission != nil {
		admission := *draft.ReferenceAdmission
		if draft.ReferenceAdmission.Kinds != nil {
			admission.Kinds = make(map[string]DraftReferenceKindAdmission, len(draft.ReferenceAdmission.Kinds))
			for kind, kindAdmission := range draft.ReferenceAdmission.Kinds {
				admission.Kinds[kind] = kindAdmission
			}
		}
		clone.ReferenceAdmission = &admission
	}
	clone.Prompt = generation.ClonePromptTokens(draft.Prompt)
	clone.Params = cloneStringMap(draft.Params)
	clone.ParamStash = cloneStash(draft.ParamStash)
	clone.References = cloneReferenceSlots(draft.References)
	clone.Errors = append([]string(nil), draft.Errors...)
	clone.Warnings = append([]string(nil), draft.Warnings...)
	clone.SubmitErrors = append([]generation.ValidationIssue(nil), draft.SubmitErrors...)
	if len(draft.PromptSlotIssues) > 0 {
		clone.PromptSlotIssues = cloneStringMap(draft.PromptSlotIssues)
	} else {
		clone.PromptSlotIssues = nil
	}
	normalizeDraft(&clone)
	return clone
}

func normalizeDraft(draft *NodeDraft) {
	if draft.Prompt == nil {
		draft.Prompt = []generation.PromptToken{}
	}
	if draft.Params == nil {
		draft.Params = map[string]string{}
	}
	if draft.ParamStash == nil {
		draft.ParamStash = map[string]map[string]string{}
	}
	if draft.References == nil {
		draft.References = []ReferenceSlot{}
	}
	if draft.Errors == nil {
		draft.Errors = []string{}
	}
	if draft.Warnings == nil {
		draft.Warnings = []string{}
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
			return fmt.Errorf("node: 参考槽位 ID 重复: %s", slot.ID)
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

// preparePlannedDraft 克隆前端传入的未提交编辑态并清空派生诊断字段，准备重新规划
func preparePlannedDraft(req PlanNodeDraftEditRequest) NodeDraft {
	draft := cloneNodeDraft(req.Draft)
	draft.ProviderAvailable = false
	draft.ProviderName = ""
	draft.ModelAvailable = false
	draft.OrderedImageMode = false
	draft.ReferenceAdmission = nil
	draft.Errors = []string{}
	draft.Warnings = []string{}
	draft.SubmitErrors = nil
	draft.PromptSlotIssues = nil
	return draft
}

func validateDraftSlotIndex(index, length int) error {
	if index < 0 || index >= length {
		return fmt.Errorf("node: 参考槽位超出范围")
	}
	return nil
}

func isDraftTextReference(slot ReferenceSlot, kind string) bool {
	return slot.Kind == "node_reference" && kind == "text"
}

func reorderDraftReferences(references []ReferenceSlot, kinds []string, positions []int, from, to int) {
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

func selectSwitchModelInputMode(model generation.ModelCapabilities, draft NodeDraft, requested string) string {
	if requested != "" {
		if _, ok := referenceInputMode(model, requested); ok {
			return requested
		}
	}
	if _, ok := referenceInputMode(model, draft.InputMode); ok {
		return draft.InputMode
	}
	if len(model.Modes) > 0 {
		return model.Modes[0].ID
	}
	return ""
}

func resolveSwitchModelParams(draft NodeDraft, model generation.ModelCapabilities, mode generation.InputMode, modeFound bool, stashed map[string]string) map[string]string {
	params := map[string]string{}
	for _, parameter := range model.Parameters {
		override, overridden := mode.ParameterOverrides[parameter.Key]
		if modeFound && overridden && override.Disabled {
			if existing, ok := draft.Params[parameter.Key]; ok {
				params[parameter.Key] = existing
			}
			continue
		}
		options := parameter.Options
		if modeFound && overridden && len(override.Options) > 0 {
			options = override.Options
		}
		if stashedValue, ok := stashed[parameter.Key]; ok && validDraftParameterValue(parameter, options, stashedValue) {
			params[parameter.Key] = stashedValue
			continue
		}
		if inherited, ok := draft.Params[parameter.Key]; ok &&
			validDraftParameterValue(parameter, options, inherited) &&
			(!parameter.DynamicOptions || model.ProviderID == draft.ProviderID) {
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

func validDraftParameterValue(parameter generation.Parameter, options []generation.ParameterOption, value string) bool {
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
		return fmt.Errorf("node: 所选服务商不可用: %w", err)
	case errors.Is(err, generation.ErrModelNotFound):
		return fmt.Errorf("node: 所选模型不可用: %w", err)
	case errors.Is(err, generation.ErrModelNodeKind):
		return fmt.Errorf("node: 所选模型与节点类型不匹配: %w", err)
	default:
		return err
	}
}
