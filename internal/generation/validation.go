package generation

import (
	"maps"
	"slices"
)

const (
	promptRefReasonMissingSlotID     = "missing_slot_id"
	promptRefReasonEmpty             = "empty"
	promptRefReasonMissingSlot       = "missing_slot"
	promptRefReasonUnavailableInMode = "unavailable_in_mode"
)

type ValidationIssue struct {
	Severity string            `json:"severity"`
	Code     string            `json:"code"`
	Field    string            `json:"field"`
	Params   map[string]string `json:"params,omitempty"`
}

type ValidationResult struct {
	Valid    bool              `json:"valid"`
	Errors   []ValidationIssue `json:"errors"`
	Warnings []ValidationIssue `json:"warnings"`
}

func cloneParams(params map[string]string) map[string]string {
	if len(params) == 0 {
		return nil
	}
	return maps.Clone(params)
}

// PromptRefSlotIssues 返回存在空来源或模式/配额冲突的槽位诊断，与 acceptedPromptRefSlots 共享同一规则源
func PromptRefSlotIssues(inputs []Input, mode ModeSpec) map[string]ValidationIssue {
	accepted := acceptedPromptRefSlots(inputs, mode)
	issues := map[string]ValidationIssue{}
	for _, input := range inputs {
		if input.SlotID == "" {
			continue
		}
		if input.Empty {
			issues[input.SlotID] = promptRefSlotIssue(promptRefReasonEmpty)
			continue
		}
		if !accepted[input.SlotID] {
			if _, exists := issues[input.SlotID]; !exists {
				issues[input.SlotID] = promptRefSlotIssue(promptRefReasonUnavailableInMode)
			}
		}
	}
	if len(issues) == 0 {
		return nil
	}
	return issues
}

func promptRefSlotIssue(reason string) ValidationIssue {
	return ValidationIssue{
		Severity: "error",
		Code:     "prompt_ref_invalid",
		Field:    "prompt",
		Params:   map[string]string{"reason": reason},
	}
}

// acceptedPromptRefSlots 返回会被提交冻结实际发送的槽位；同一 SlotID 展开出多项时按全有或全无汇总
func acceptedPromptRefSlots(inputs []Input, mode ModeSpec) map[string]bool {
	eligible := make([]bool, len(inputs))
	roleCounts := map[string]int{}
	kindCounts := map[string]int{}
	mediaCount := 0
	for index, input := range inputs {
		if input.Empty {
			continue
		}
		allowed, roleKnown := mode.Roles[input.Role]
		if input.PromptContextOnly {
			if roleKnown && slices.Contains(allowed, NodeKindText) {
				eligible[index] = true
			}
			continue
		}
		if !roleKnown || !slices.Contains(allowed, input.Kind) {
			continue
		}
		eligible[index] = true
		roleCounts[input.Role]++
		kindCounts[input.Kind]++
		if isMediaInputKind(input.Kind) {
			mediaCount++
		}
	}
	slotSeen := map[string]bool{}
	slotRejected := map[string]bool{}
	for index, input := range inputs {
		if input.SlotID == "" {
			continue
		}
		slotSeen[input.SlotID] = true
		if !eligible[index] {
			slotRejected[input.SlotID] = true
			continue
		}
		if input.PromptContextOnly {
			continue
		}
		if rule := mode.RoleRules[input.Role]; rule.Max > 0 && roleCounts[input.Role] > rule.Max {
			slotRejected[input.SlotID] = true
			continue
		}
		if limit, hasLimit := mode.Limits[input.Kind]; hasLimit && kindCounts[input.Kind] > limit {
			slotRejected[input.SlotID] = true
			continue
		}
		if mode.MaxTotalMedia > 0 && mediaCount > mode.MaxTotalMedia && isMediaInputKind(input.Kind) {
			slotRejected[input.SlotID] = true
			continue
		}
		if promptRoleExclusive(input.Role, roleCounts, mode.RoleRules) {
			slotRejected[input.SlotID] = true
			continue
		}
	}
	accepted := map[string]bool{}
	for slotID := range slotSeen {
		if !slotRejected[slotID] {
			accepted[slotID] = true
		}
	}
	return accepted
}

func isMediaInputKind(kind string) bool {
	return kind == NodeKindImage || kind == NodeKindVideo || kind == NodeKindAudio
}

func promptRoleExclusive(role string, roleCounts map[string]int, rules map[string]RoleRule) bool {
	for occupied, count := range roleCounts {
		if count == 0 || occupied == role {
			continue
		}
		if slices.Contains(rules[role].ExclusiveWith, occupied) || slices.Contains(rules[occupied].ExclusiveWith, role) {
			return true
		}
	}
	return false
}

func promptRefIssue(token PromptToken, inputs []Input, acceptedSlots map[string]bool) (ValidationIssue, bool) {
	if token.SlotID == "" {
		return promptRefSlotIssue(promptRefReasonMissingSlotID), true
	}
	matched := false
	for _, input := range inputs {
		if input.SlotID != token.SlotID {
			continue
		}
		matched = true
		if input.Empty {
			return promptRefSlotIssue(promptRefReasonEmpty), true
		}
	}
	if !matched {
		return promptRefSlotIssue(promptRefReasonMissingSlot), true
	}
	if !acceptedSlots[token.SlotID] {
		return promptRefSlotIssue(promptRefReasonUnavailableInMode), true
	}
	return ValidationIssue{}, false
}

func knownRole(role string) bool {
	return role == "first_frame" || role == "last_frame" || role == "reference"
}
