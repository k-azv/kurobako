package node

import (
	"slices"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

// 切换模型或供应商时静默换框重置：目标支持当前输入模式则保留，否则回落目标默认模式并裁剪不兼容槽位，参数不跨模型继承
func applyCleanModelSwitch(
	current storedNodeConfig,
	target generation.ResolvedNodeModel,
	kinds []string,
	requestedMode string,
	designSheets map[string]DesignSheetData,
) (storedNodeConfig, error) {
	if err := modelSwitchTargetError(target); err != nil {
		return storedNodeConfig{}, err
	}
	modeID := selectSwitchModelInputMode(target.Capabilities, current.InputMode, requestedMode)
	mode, ok := schemaModeSpec(target.Capabilities, modeID)
	if !ok {
		return storedNodeConfig{}, platform.NewAppError("input_mode_unsupported", nil)
	}
	params := generation.DefaultParamValues(target.Capabilities, mode.ID)
	params = autoSnapParamsForMode(target.Capabilities, mode, params, nil, true)
	return storedNodeConfig{
		ProviderID:     target.ProviderID,
		ModelID:        target.ModelID,
		InputMode:      mode.ID,
		CandidateCount: normalizeCandidateCountValue(current.CandidateCount),
		Prompt:         generation.ClonePromptTokens(current.Prompt),
		Params:         params,
		References:     pruneReferencesForMode(current.References, kinds, mode, designSheets),
	}, nil
}

func modelSwitchTargetError(target generation.ResolvedNodeModel) error {
	if target.ProtectedMode {
		return generation.ErrProviderStoreProtected
	}
	if !target.ProviderExists {
		return platform.WrapAppError("provider_unavailable_reselect", nil, generation.ErrProviderNotFound)
	}
	if target.NodeKindMismatch {
		return platform.WrapAppError("model_node_kind_mismatch", nil, generation.ErrModelNodeKind)
	}
	if target.Status == generation.ResolvedModelStatusDisabled {
		return platform.NewAppError("model_disabled", nil)
	}
	if target.Status != generation.ResolvedModelStatusAvailable {
		return platform.WrapAppError("model_unavailable_reselect", nil, generation.ErrModelNotFound)
	}
	if len(target.Capabilities.Modes) == 0 {
		return platform.NewAppError("input_mode_unsupported", nil)
	}
	return nil
}

func selectSwitchModelInputMode(caps generation.Capabilities, currentMode, requestedMode string) string {
	if requestedMode != "" {
		if _, ok := schemaModeSpec(caps, requestedMode); ok {
			return requestedMode
		}
	}
	if _, ok := schemaModeSpec(caps, currentMode); ok {
		return currentMode
	}
	if len(caps.Modes) > 0 {
		return caps.Modes[0].ID
	}
	return ""
}

func pruneReferencesForMode(references []ReferenceSlot, kinds []string, mode generation.ModeSpec, designSheets map[string]DesignSheetData) []ReferenceSlot {
	kept := make([]ReferenceSlot, 0, len(references))
	keptKinds := make([]string, 0, len(references))
	roleCounts := map[string]int{}
	kindCounts := map[string]int{}
	totalMedia := 0
	for index, slot := range references {
		if slot.Kind == "design_sheet" {
			proj := projectDesignSheetSlot(slot, designSheetPtr(designSheets, slot.DesignSheetID), mode, true)
			admission, _, nextRoles, nextKinds, nextMedia := checkDesignSheetQuota(roleCounts, kindCounts, totalMedia, proj, mode)
			if !admission.Allowed {
				continue
			}
			roleCounts, kindCounts, totalMedia = nextRoles, nextKinds, nextMedia
			slot.SourceNodeID = ""
			slot.AssetID = ""
			slot.Role = "reference"
			slot.Media = nil
			slot.DesignSheet = nil
			kept = append(kept, slot)
			keptKinds = append(keptKinds, "design_sheet")
			continue
		}
		kind := ""
		if index < len(kinds) {
			kind = kinds[index]
		}
		role := slot.Role
		if role == "" {
			role = "reference"
		}
		if kind == "" {
			continue
		}
		roleKnown, kindCompatible := configRoleCompatible(role, kind, mode, true)
		if !roleKnown || !kindCompatible {
			continue
		}
		if exceedsConfigRoleMax(role, roleCounts, mode.RoleRules) ||
			referenceRoleExclusive(role, roleCounts, mode.RoleRules) {
			continue
		}
		if limit, hasLimit := mode.Limits[kind]; hasLimit && kindCounts[kind]+1 > limit {
			continue
		}
		if mode.MaxTotalMedia > 0 && isReferenceMediaKind(kind) && totalMedia+1 > mode.MaxTotalMedia {
			continue
		}
		roleCounts[role]++
		kindCounts[kind]++
		if isReferenceMediaKind(kind) {
			totalMedia++
		}
		slot.Role = role
		kept = append(kept, slot)
		keptKinds = append(keptKinds, kind)
	}
	if len(dedicatedImageRoleOrder(mode)) > 0 {
		kept = applyDedicatedImageRoleOrder(kept, keptKinds, mode)
	}
	return slices.Clip(kept)
}

func referenceSlotsEqual(left, right []ReferenceSlot) bool {
	return slices.EqualFunc(SanitizeReferenceSlots(left), SanitizeReferenceSlots(right), ReferenceSlotEqual)
}
