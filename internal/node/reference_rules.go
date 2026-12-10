package node

import (
	"fmt"
	"slices"
	"sort"

	"github.com/k-azv/kurobako/internal/generation"
)

func referenceInputMode(model generation.ModelCapabilities, modeID string) (generation.InputMode, bool) {
	for _, mode := range model.Modes {
		if mode.ID == modeID {
			return mode, true
		}
	}
	return generation.InputMode{}, false
}

func referenceRoleExclusive(role string, counts map[string]int, rules map[string]generation.RoleRule) bool {
	for occupied, count := range counts {
		if count == 0 || occupied == role {
			continue
		}
		if slices.Contains(rules[role].ExclusiveWith, occupied) ||
			slices.Contains(rules[occupied].ExclusiveWith, role) {
			return true
		}
	}
	return false
}

func exceedsDraftRoleMax(role string, roleCounts map[string]int, rules map[string]generation.RoleRule) bool {
	rule, ok := rules[role]
	return ok && rule.Max > 0 && roleCounts[role]+1 > rule.Max
}

func applyDedicatedImageRoleOrder(references []ReferenceSlot, kinds []string, mode generation.InputMode) []ReferenceSlot {
	remapped := cloneReferenceSlots(references)
	roles := dedicatedImageRoleOrder(mode)
	if len(roles) == 0 {
		return remapped
	}
	capacity := len(roles)
	if limit, hasLimit := mode.Limits["image"]; hasLimit && limit < capacity {
		capacity = limit
	}
	imageIndex := 0
	for index := range remapped {
		kind := ""
		if index < len(kinds) {
			kind = kinds[index]
		}
		if kind != "image" {
			continue
		}
		remapped[index].Role = "reference"
		if imageIndex < capacity {
			remapped[index].Role = roles[imageIndex]
		}
		imageIndex++
	}
	return remapped
}

func remapReferencesForMode(references []ReferenceSlot, kinds []string, mode generation.InputMode) []ReferenceSlot {
	if len(dedicatedImageRoleOrder(mode)) > 0 {
		return applyDedicatedImageRoleOrder(references, kinds, mode)
	}
	assigned := make([]bool, len(references))
	assignedRoles := make([]string, len(references))
	roleCounts := map[string]int{}
	roles := make([]string, 0, len(mode.Roles))
	for role := range mode.Roles {
		roles = append(roles, role)
	}
	slices.Sort(roles)
	for index, slot := range references {
		if index >= len(kinds) {
			continue
		}
		kind := kinds[index]
		if kind == "" || slot.Role == "" || !canAssignDraftRole(slot.Role, kind, mode, roleCounts) {
			continue
		}
		assigned[index] = true
		assignedRoles[index] = slot.Role
		roleCounts[slot.Role]++
	}
	for pass := 0; pass < 2; pass++ {
		requiredPass := pass == 0
		for index := range references {
			if index >= len(kinds) || kinds[index] == "" || assigned[index] {
				continue
			}
			for _, candidate := range roles {
				rule := mode.RoleRules[candidate]
				if requiredPass {
					if roleCounts[candidate] >= rule.Min {
						continue
					}
				} else if rule.Min > 0 && roleCounts[candidate] < rule.Min {
					continue
				}
				if !canAssignDraftRole(candidate, kinds[index], mode, roleCounts) {
					continue
				}
				assigned[index] = true
				assignedRoles[index] = candidate
				roleCounts[candidate]++
				break
			}
		}
	}
	remapped := cloneReferenceSlots(references)
	for index := range remapped {
		if assigned[index] {
			remapped[index].Role = assignedRoles[index]
		}
	}
	return remapped
}

func canAssignDraftRole(role, kind string, mode generation.InputMode, roleCounts map[string]int) bool {
	roleKnown, kindCompatible := draftRoleCompatible(role, kind, mode, true)
	if !roleKnown || !kindCompatible {
		return false
	}
	if exceedsDraftRoleMax(role, roleCounts, mode.RoleRules) {
		return false
	}
	return !referenceRoleExclusive(role, roleCounts, mode.RoleRules)
}

func draftRoleCompatible(role, kind string, mode generation.InputMode, enforceRuleKinds bool) (roleKnown, kindCompatible bool) {
	kinds, ok := mode.Roles[role]
	if !ok {
		return false, false
	}
	if !slices.Contains(kinds, kind) {
		return true, false
	}
	if enforceRuleKinds {
		if rule, ok := mode.RoleRules[role]; ok && !slices.Contains(rule.Kinds, kind) {
			return true, false
		}
	}
	return true, true
}

func countInputsByRoleAndKind(inputs []generation.Input, defaultEmptyRole string) (map[string]int, map[string]int) {
	roleCounts := map[string]int{}
	kindCounts := map[string]int{}
	for _, input := range inputs {
		if input.Empty {
			continue
		}
		role := input.Role
		if role == "" {
			role = defaultEmptyRole
		}
		if role != "" {
			roleCounts[role]++
		}
		if input.Kind != "" {
			kindCounts[input.Kind]++
		}
	}
	return roleCounts, kindCounts
}

func isReferenceMediaKind(kind string) bool {
	return kind == "image" || kind == "video" || kind == "audio"
}

func buildDraftReferenceAdmission(mode generation.InputMode, inputs []generation.Input) DraftReferenceAdmission {
	acceptedSet := map[string]bool{}
	for _, kinds := range mode.Roles {
		for _, kind := range kinds {
			acceptedSet[kind] = true
		}
	}
	roleCounts, kindCounts := countInputsByRoleAndKind(inputs, "")
	roles := make([]string, 0, len(mode.Roles))
	for role := range mode.Roles {
		roles = append(roles, role)
	}
	slices.Sort(roles)
	kinds := map[string]DraftReferenceKindAdmission{}
	for _, kind := range []string{"image", "video", "audio", "text"} {
		kindAdmission := DraftReferenceKindAdmission{
			Accepted: acceptedSet[kind],
			Used:     kindCounts[kind],
		}
		if limit, hasLimit := mode.Limits[kind]; hasLimit {
			kindAdmission.HasLimit = true
			kindAdmission.Limit = limit
		}
		if kindAdmission.Accepted {
			for _, candidate := range roles {
				if canAssignDraftRole(candidate, kind, mode, roleCounts) {
					kindAdmission.DefaultRole = candidate
					break
				}
			}
			kindAdmission.RoleAvailable = kindAdmission.DefaultRole != ""
		}
		kinds[kind] = kindAdmission
	}
	admission := DraftReferenceAdmission{
		Ready:     true,
		Kinds:     kinds,
		MediaUsed: kindCounts["image"] + kindCounts["video"] + kindCounts["audio"],
	}
	if mode.MaxTotalMedia > 0 {
		admission.HasMediaLimit = true
		admission.MediaLimit = mode.MaxTotalMedia
	}
	return admission
}

func evaluateReferenceAdmission(admission DraftReferenceAdmission, kind string, reservedKinds map[string]int) DraftReferenceAdmissionResult {
	if !admission.Ready {
		return DraftReferenceAdmissionResult{Allowed: false, Reason: "节点配置尚未加载"}
	}
	kindAdmission, ok := admission.Kinds[kind]
	if !ok || !kindAdmission.Accepted {
		if kind == "text" {
			return DraftReferenceAdmissionResult{Allowed: false, Reason: "当前输入模式不接受文本参考"}
		}
		return DraftReferenceAdmissionResult{Allowed: false, Reason: "当前输入模式不接受该媒体类型"}
	}
	reservedCount := reservedKinds[kind]
	if reservedCount < 0 {
		reservedCount = 0
	}
	if kindAdmission.HasLimit && kindAdmission.Used+reservedCount+1 > kindAdmission.Limit {
		return DraftReferenceAdmissionResult{
			Allowed: false,
			Reason:  fmt.Sprintf("该输入模式最多支持 %d 个%s参考", kindAdmission.Limit, referenceKindLabel(kind)),
		}
	}
	if isReferenceMediaKind(kind) && admission.HasMediaLimit {
		reservedMedia := 0
		for _, mediaKind := range []string{"image", "video", "audio"} {
			if count := reservedKinds[mediaKind]; count > 0 {
				reservedMedia += count
			}
		}
		if admission.MediaUsed+reservedMedia+1 > admission.MediaLimit {
			return DraftReferenceAdmissionResult{
				Allowed: false,
				Reason:  fmt.Sprintf("该输入模式最多支持 %d 个参考媒体", admission.MediaLimit),
			}
		}
	}
	if !kindAdmission.RoleAvailable || kindAdmission.DefaultRole == "" {
		return DraftReferenceAdmissionResult{Allowed: false, Reason: "没有可用的参考角色"}
	}
	return DraftReferenceAdmissionResult{Allowed: true, Role: kindAdmission.DefaultRole}
}

func dedicatedImageRoleOrder(mode generation.InputMode) []string {
	if slices.Contains(mode.Roles["reference"], "image") {
		return nil
	}
	roles := make([]string, 0, len(mode.Roles))
	for role, kinds := range mode.Roles {
		if role != "reference" && slices.Contains(kinds, "image") {
			roles = append(roles, role)
		}
	}
	preferred := []string{"first_frame", "last_frame"}
	ordered := make([]string, 0, len(roles))
	for _, role := range preferred {
		if slices.Contains(roles, role) {
			ordered = append(ordered, role)
		}
	}
	extras := make([]string, 0, len(roles))
	for _, role := range roles {
		if !slices.Contains(preferred, role) {
			extras = append(extras, role)
		}
	}
	sort.Strings(extras)
	return append(ordered, extras...)
}

func referenceKindLabel(kind string) string {
	switch kind {
	case "image":
		return "图片"
	case "video":
		return "视频"
	case "audio":
		return "音频"
	case "text":
		return "文本"
	default:
		return kind
	}
}

func referenceRoleLabel(role string) string {
	switch role {
	case "first_frame":
		return "首帧"
	case "last_frame":
		return "尾帧"
	case "reference":
		return "参考"
	default:
		return role
	}
}
