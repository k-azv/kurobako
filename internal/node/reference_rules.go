package node

import (
	"maps"
	"slices"
	"sort"
	"strconv"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func schemaModeSpec(caps generation.Capabilities, modeID string) (generation.ModeSpec, bool) {
	for _, mode := range caps.Modes {
		if mode.ID == modeID {
			return mode, true
		}
	}
	return generation.ModeSpec{}, false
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

func exceedsConfigRoleMax(role string, roleCounts map[string]int, rules map[string]generation.RoleRule) bool {
	rule, ok := rules[role]
	return ok && rule.Max > 0 && roleCounts[role]+1 > rule.Max
}

func applyDedicatedImageRoleOrder(references []ReferenceSlot, kinds []string, mode generation.ModeSpec) []ReferenceSlot {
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
		if remapped[index].Kind == "design_sheet" {
			continue
		}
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

func remapReferencesForMode(references []ReferenceSlot, kinds []string, mode generation.ModeSpec) []ReferenceSlot {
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
		if slot.Kind == "design_sheet" || index >= len(kinds) {
			continue
		}
		kind := kinds[index]
		if kind == "" || slot.Role == "" || !canAssignConfigRole(slot.Role, kind, mode, roleCounts) {
			continue
		}
		assigned[index] = true
		assignedRoles[index] = slot.Role
		roleCounts[slot.Role]++
	}
	for pass := 0; pass < 2; pass++ {
		requiredPass := pass == 0
		for index := range references {
			if references[index].Kind == "design_sheet" || index >= len(kinds) || kinds[index] == "" || assigned[index] {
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
				if !canAssignConfigRole(candidate, kinds[index], mode, roleCounts) {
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

func canAssignConfigRole(role, kind string, mode generation.ModeSpec, roleCounts map[string]int) bool {
	roleKnown, kindCompatible := configRoleCompatible(role, kind, mode, true)
	if !roleKnown || !kindCompatible {
		return false
	}
	if exceedsConfigRoleMax(role, roleCounts, mode.RoleRules) {
		return false
	}
	return !referenceRoleExclusive(role, roleCounts, mode.RoleRules)
}

func configRoleCompatible(role, kind string, mode generation.ModeSpec, enforceRuleKinds bool) (roleKnown, kindCompatible bool) {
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

func buildConfigReferenceAdmission(mode generation.ModeSpec, inputs []generation.Input) ConfigReferenceAdmission {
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
	kinds := map[string]ConfigReferenceKindAdmission{}
	for _, kind := range []string{"image", "video", "audio", "text"} {
		kindAdmission := ConfigReferenceKindAdmission{
			Accepted: acceptedSet[kind],
			Used:     kindCounts[kind],
		}
		if limit, hasLimit := mode.Limits[kind]; hasLimit {
			kindAdmission.HasLimit = true
			kindAdmission.Limit = limit
		}
		if kindAdmission.Accepted {
			for _, candidate := range roles {
				if canAssignConfigRole(candidate, kind, mode, roleCounts) {
					kindAdmission.DefaultRole = candidate
					break
				}
			}
			kindAdmission.RoleAvailable = kindAdmission.DefaultRole != ""
		}
		kinds[kind] = kindAdmission
	}
	admission := ConfigReferenceAdmission{
		Ready:               true,
		Kinds:               kinds,
		MediaUsed:           kindCounts["image"] + kindCounts["video"] + kindCounts["audio"],
		DesignSheetAccepted: isDesignSheetModeAllowed(mode),
	}
	if admission.DesignSheetAccepted {
		admission.ReferenceAcceptedKinds = slices.Clone(mode.Roles["reference"])
	}
	if mode.MaxTotalMedia > 0 {
		admission.HasMediaLimit = true
		admission.MediaLimit = mode.MaxTotalMedia
	}
	return admission
}

func evaluateReferenceAdmission(admission ConfigReferenceAdmission, kind string, reservedKinds map[string]int) ConfigReferenceAdmissionResult {
	result, _ := evaluateReferenceAdmissionResult(admission, kind, reservedKinds)
	return result
}

const (
	admissionReasonNotLoaded         = "not_loaded"
	admissionReasonTextNotAccepted   = "text_not_accepted"
	admissionReasonMediaNotAccepted  = "media_not_accepted"
	admissionReasonKindLimitReached  = "kind_limit_reached"
	admissionReasonMediaLimitReached = "media_limit_reached"
	admissionReasonNoAvailableRole   = "no_available_role"
)

func evaluateReferenceAdmissionResult(admission ConfigReferenceAdmission, kind string, reservedKinds map[string]int) (ConfigReferenceAdmissionResult, *platform.AppError) {
	if !admission.Ready {
		return ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: admissionReasonNotLoaded},
			platform.NewAppError("node_config_not_loaded", nil)
	}
	kindAdmission, ok := admission.Kinds[kind]
	if !ok || !kindAdmission.Accepted {
		if kind == "text" {
			return ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: admissionReasonTextNotAccepted},
				platform.NewAppError("reference_text_not_accepted", nil)
		}
		return ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: admissionReasonMediaNotAccepted},
			platform.NewAppError("reference_media_kind_not_accepted", nil)
	}
	reservedCount := reservedKinds[kind]
	if reservedCount < 0 {
		reservedCount = 0
	}
	if kindAdmission.HasLimit && kindAdmission.Used+reservedCount+1 > kindAdmission.Limit {
		return ConfigReferenceAdmissionResult{
			Allowed:      false,
			ReasonCode:   admissionReasonKindLimitReached,
			ReasonParams: map[string]string{"limit": strconv.Itoa(kindAdmission.Limit), "kind": kind},
		}, platform.NewAppError("reference_kind_limit_exceeded", map[string]string{
			"max": strconv.Itoa(kindAdmission.Limit), "kind": kind,
		})
	}
	if isReferenceMediaKind(kind) && admission.HasMediaLimit {
		reservedMedia := 0
		for _, mediaKind := range []string{"image", "video", "audio"} {
			if count := reservedKinds[mediaKind]; count > 0 {
				reservedMedia += count
			}
		}
		if admission.MediaUsed+reservedMedia+1 > admission.MediaLimit {
			return ConfigReferenceAdmissionResult{
				Allowed:      false,
				ReasonCode:   admissionReasonMediaLimitReached,
				ReasonParams: map[string]string{"limit": strconv.Itoa(admission.MediaLimit)},
			}, platform.NewAppError("reference_media_limit_exceeded", map[string]string{
				"max": strconv.Itoa(admission.MediaLimit),
			})
		}
	}
	if !kindAdmission.RoleAvailable || kindAdmission.DefaultRole == "" {
		return ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: admissionReasonNoAvailableRole},
			platform.NewAppError("no_available_reference_role", nil)
	}
	return ConfigReferenceAdmissionResult{Allowed: true, Role: kindAdmission.DefaultRole}, nil
}

func dedicatedImageRoleOrder(mode generation.ModeSpec) []string {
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

func selectCompatibleInputMode(caps generation.Capabilities, sourceTypes []string) string {
	if len(caps.Modes) == 0 {
		return ""
	}
	kindCounts := map[string]int{}
	for _, kind := range sourceTypes {
		if kind == "" {
			continue
		}
		kindCounts[kind]++
	}
	presentKinds := make([]string, 0, len(kindCounts))
	presentMediaKinds := make([]string, 0, len(kindCounts))
	totalMedia := 0
	for kind, count := range kindCounts {
		presentKinds = append(presentKinds, kind)
		if isReferenceMediaKind(kind) {
			presentMediaKinds = append(presentMediaKinds, kind)
			totalMedia += count
		}
	}
	sort.Strings(presentKinds)
	sort.Strings(presentMediaKinds)

	// 第 1 级：按 Modes 声明顺序选首个同时满足类型覆盖、单项/总媒体上限与必填角色联合分配的模式
	for _, mode := range caps.Modes {
		if modeCoversAllKinds(mode, presentKinds) &&
			modeWithinLimits(mode, kindCounts, totalMedia) &&
			canSatisfyRequiredRoles(mode, kindCounts, presentKinds) {
			return mode.ID
		}
	}
	// 第 2a 级：忽略上限与必填下限，选首个覆盖全部源类型的模式
	for _, mode := range caps.Modes {
		if modeCoversAllKinds(mode, presentKinds) {
			return mode.ID
		}
	}
	// 第 2b 级：退而选首个接受任一出现媒体源类型的模式
	if len(presentMediaKinds) > 0 {
		for _, mode := range caps.Modes {
			for _, kind := range presentMediaKinds {
				if modeAcceptsKind(mode, kind) {
					return mode.ID
				}
			}
		}
	}
	// 第 3 级：兜底首个声明模式
	return caps.Modes[0].ID
}

func modeAcceptsKind(mode generation.ModeSpec, kind string) bool {
	for role := range mode.Roles {
		if _, compatible := configRoleCompatible(role, kind, mode, true); compatible {
			return true
		}
	}
	return false
}

func modeCoversAllKinds(mode generation.ModeSpec, kinds []string) bool {
	for _, kind := range kinds {
		if !modeAcceptsKind(mode, kind) {
			return false
		}
	}
	return true
}

func modeWithinLimits(mode generation.ModeSpec, kindCounts map[string]int, totalMedia int) bool {
	for kind, count := range kindCounts {
		if limit, hasLimit := mode.Limits[kind]; hasLimit && count > limit {
			return false
		}
	}
	return mode.MaxTotalMedia <= 0 || totalMedia <= mode.MaxTotalMedia
}

func canSatisfyRequiredRoles(mode generation.ModeSpec, kindCounts map[string]int, presentKinds []string) bool {
	requiredRoles := make([]string, 0, len(mode.RoleRules))
	for role, rule := range mode.RoleRules {
		if rule.Min <= 0 {
			continue
		}
		if _, exists := mode.Roles[role]; !exists {
			return false
		}
		if rule.Max > 0 && rule.Min > rule.Max {
			return false
		}
		requiredRoles = append(requiredRoles, role)
	}
	sort.Strings(requiredRoles)
	for i, left := range requiredRoles {
		for _, right := range requiredRoles[i+1:] {
			if slices.Contains(mode.RoleRules[left].ExclusiveWith, right) ||
				slices.Contains(mode.RoleRules[right].ExclusiveWith, left) {
				return false
			}
		}
	}
	demands := make([]string, 0, len(requiredRoles))
	for _, role := range requiredRoles {
		for range mode.RoleRules[role].Min {
			demands = append(demands, role)
		}
	}
	remaining := maps.Clone(kindCounts)
	var assign func(index int) bool
	assign = func(index int) bool {
		if index == len(demands) {
			return true
		}
		role := demands[index]
		for _, kind := range presentKinds {
			if remaining[kind] <= 0 {
				continue
			}
			if _, compatible := configRoleCompatible(role, kind, mode, true); !compatible {
				continue
			}
			remaining[kind]--
			if assign(index + 1) {
				return true
			}
			remaining[kind]++
		}
		return false
	}
	return assign(0)
}
