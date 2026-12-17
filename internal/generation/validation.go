package generation

import (
	"context"
	"maps"
	"slices"
	"strconv"
	"strings"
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

type ValidationRequest struct {
	ProviderID string            `json:"provider_id"`
	ModelID    string            `json:"model_id"`
	NodeKind   string            `json:"node_kind"`
	InputMode  string            `json:"input_mode"`
	Prompt     []PromptToken     `json:"prompt"`
	Params     map[string]string `json:"params"`
	Inputs     []Input           `json:"inputs"`
	ForSubmit  bool              `json:"for_submit"`
}

func (service *Service) ValidateConfig(ctx context.Context, request ValidationRequest) (ValidationResult, error) {
	result := ValidationResult{Errors: []ValidationIssue{}, Warnings: []ValidationIssue{}}
	if err := service.ready(); err != nil {
		return result, err
	}
	addError := func(code, field string, params map[string]string) {
		result.Errors = append(result.Errors, ValidationIssue{Severity: "error", Code: code, Field: field, Params: params})
	}
	addWarning := func(code, field string, params map[string]string) {
		result.Warnings = append(result.Warnings, ValidationIssue{Severity: "warning", Code: code, Field: field, Params: params})
	}
	finish := func() (ValidationResult, error) {
		result.Valid = len(result.Errors) == 0
		return result, ctx.Err()
	}

	if request.ProviderID == "" {
		addError("provider_required", "provider_id", nil)
		return finish()
	}
	provider, ok := service.providerCopy(request.ProviderID)
	if !ok {
		addError("provider_unavailable", "provider_id", nil)
		return finish()
	}
	if request.ModelID == "" {
		addError("model_required", "model_id", nil)
		return finish()
	}
	model, found := resolveWithinProvider(service, provider, request.ModelID)
	if !found {
		addError("model_unavailable", "model_id", nil)
		return finish()
	}
	if request.NodeKind == "" {
		addError("node_kind_required", "node_kind", nil)
		return finish()
	}
	if model.NodeKind != request.NodeKind {
		addError("node_kind_mismatch", "model_id", nil)
		return finish()
	}
	mode, modeFound := findMode(model, request.InputMode)
	if !modeFound {
		addError("input_mode_invalid", "input_mode", nil)
		return finish()
	}

	roleCounts := map[string]int{}
	kindCounts := map[string]int{}
	mediaTotal := 0
	hasText := false
	for index, input := range request.Inputs {
		if request.ForSubmit && input.Empty {
			continue
		}
		slotParam := strconv.Itoa(index + 1)
		allowed, roleKnown := mode.Roles[input.Role]
		if !roleKnown {
			if knownRole(input.Role) {
				addError("input_role_invalid", "references", map[string]string{"slot": slotParam, "role": input.Role})
			} else {
				addError("input_role_invalid", "references", map[string]string{"slot": slotParam})
			}
			continue
		}
		if !slices.Contains(allowed, input.Kind) {
			addError("input_kind_incompatible", "references", map[string]string{
				"slot": slotParam, "kind": input.Kind, "role": input.Role,
			})
			continue
		}
		roleCounts[input.Role]++
		kindCounts[input.Kind]++
		switch input.Kind {
		case NodeKindText:
			hasText = true
		case NodeKindImage, NodeKindVideo, NodeKindAudio:
			mediaTotal++
		}
	}
	acceptedSlots := acceptedPromptRefSlots(request.Inputs, mode)
	for _, token := range request.Prompt {
		if token.Type != PromptTokenTypeRef {
			continue
		}
		if issue, invalid := promptRefIssue(token, request.Inputs, acceptedSlots); invalid {
			addError(issue.Code, issue.Field, issue.Params)
		}
	}
	roleRuleKeys := slices.Sorted(maps.Keys(mode.RoleRules))
	for _, role := range roleRuleKeys {
		rule := mode.RoleRules[role]
		if rule.Max > 0 && roleCounts[role] > rule.Max {
			addError("role_max_exceeded", "references", map[string]string{
				"role": role, "count": strconv.Itoa(roleCounts[role]), "max": strconv.Itoa(rule.Max),
			})
		}
	}
	reportedExclusive := map[string]bool{}
	for _, role := range roleRuleKeys {
		rule := mode.RoleRules[role]
		for _, other := range rule.ExclusiveWith {
			key := role + "\x00" + other
			if reportedExclusive[key] || reportedExclusive[other+"\x00"+role] {
				continue
			}
			if roleCounts[role] > 0 && roleCounts[other] > 0 {
				reportedExclusive[key] = true
				addError("role_exclusive", "references", map[string]string{"roleA": role, "roleB": other})
			}
		}
	}
	for _, kind := range slices.Sorted(maps.Keys(mode.Limits)) {
		limit := mode.Limits[kind]
		if kindCounts[kind] > limit {
			addError("limit_exceeded", "references", map[string]string{
				"kind": kind, "count": strconv.Itoa(kindCounts[kind]), "limit": strconv.Itoa(limit),
			})
		}
	}
	if mode.MaxTotalMedia > 0 && mediaTotal > mode.MaxTotalMedia {
		addError("limit_exceeded", "references", map[string]string{
			"count": strconv.Itoa(mediaTotal), "limit": strconv.Itoa(mode.MaxTotalMedia),
		})
	}
	if request.ForSubmit {
		for _, role := range roleRuleKeys {
			rule := mode.RoleRules[role]
			if rule.Min > 0 && roleCounts[role] < rule.Min {
				addError("role_required", "references", map[string]string{
					"min": strconv.Itoa(rule.Min), "role": role,
				})
			}
		}
		if !PromptTokensHaveContent(request.Prompt, acceptedSlots) && !hasText {
			addError("prompt_required", "prompt", nil)
		}
	}

	for _, parameter := range model.Parameters {
		options, disabled := effectiveParameterOptions(model, mode, parameter)
		if disabled {
			continue
		}
		value, present := request.Params[parameter.Key]
		if !present || strings.TrimSpace(value) == "" {
			continue
		}
		switch parameter.Kind {
		case "toggle":
			if value != "true" && value != "false" {
				addError("parameter_value_invalid", "params."+parameter.Key, map[string]string{
					"param": parameter.Key, "kind": parameter.Kind,
				})
			}
		case "dynamic_option":
			// 动态选项列表仅作辅助提示，任意非空值均放行
		default:
			if !slices.ContainsFunc(options, func(option ParameterOption) bool { return option.Value == value }) {
				addError("parameter_value_invalid", "params."+parameter.Key, map[string]string{
					"param": parameter.Key, "kind": parameter.Kind,
				})
			}
		}
	}
	unknownReported := false
	for _, key := range slices.Sorted(maps.Keys(request.Params)) {
		value := request.Params[key]
		if strings.TrimSpace(value) == "" {
			continue
		}
		if _, ok := parameterByKey(model, key); !ok && !unknownReported {
			addError("parameter_unknown", "params."+key, nil)
			unknownReported = true
		}
	}

	for _, constraint := range model.Constraints {
		whenValue := effectiveParamValue(model, mode, request.Params, constraint.WhenParam)
		if !slices.Contains(constraint.WhenValues, whenValue) {
			continue
		}
		code := constraint.Code
		if code == "" {
			code = ConstraintCodeUnsupportedCombination
		}
		field := "params." + constraint.TargetParam
		emit := addError
		if constraint.Severity == "warning" {
			emit = addWarning
		}
		if constraint.Disabled {
			emit(code, field, cloneParams(constraint.Params))
			continue
		}
		if len(constraint.AllowedValues) > 0 {
			targetValue := effectiveParamValue(model, mode, request.Params, constraint.TargetParam)
			if slices.Contains(constraint.AllowedValues, targetValue) {
				continue
			}
		}
		emit(code, field, cloneParams(constraint.Params))
	}
	return finish()
}

func cloneParams(params map[string]string) map[string]string {
	if len(params) == 0 {
		return nil
	}
	return maps.Clone(params)
}

// PromptRefSlotIssues 返回存在空来源或模式/配额冲突的槽位诊断，与 acceptedPromptRefSlots 共享同一规则源
func PromptRefSlotIssues(inputs []Input, mode InputMode) map[string]ValidationIssue {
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
			issues[input.SlotID] = promptRefSlotIssue(promptRefReasonUnavailableInMode)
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

// acceptedPromptRefSlots 返回会被提交冻结实际发送的槽位；空来源与当前模式拒绝的输入不在其中
func acceptedPromptRefSlots(inputs []Input, mode InputMode) map[string]bool {
	eligible := make([]bool, len(inputs))
	roleCounts := map[string]int{}
	kindCounts := map[string]int{}
	mediaCount := 0
	for index, input := range inputs {
		if input.Empty {
			continue
		}
		allowed, roleKnown := mode.Roles[input.Role]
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
	accepted := map[string]bool{}
	for index, input := range inputs {
		if !eligible[index] || input.SlotID == "" {
			continue
		}
		if rule := mode.RoleRules[input.Role]; rule.Max > 0 && roleCounts[input.Role] > rule.Max {
			continue
		}
		if limit, hasLimit := mode.Limits[input.Kind]; hasLimit && kindCounts[input.Kind] > limit {
			continue
		}
		if mode.MaxTotalMedia > 0 && mediaCount > mode.MaxTotalMedia && isMediaInputKind(input.Kind) {
			continue
		}
		if promptRoleExclusive(input.Role, roleCounts, mode.RoleRules) {
			continue
		}
		accepted[input.SlotID] = true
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

func resolveWithinProvider(service *Service, provider Provider, modelID string) (ModelCapabilities, bool) {
	for _, resolved := range resolveProviderModels(service.registry, provider) {
		if resolved.view.ModelID != modelID {
			continue
		}
		if model, ok := service.modelCapabilitiesFor(provider, resolved); ok {
			return model, true
		}
	}
	return ModelCapabilities{}, false
}

func effectiveParameterOptions(model ModelCapabilities, mode InputMode, parameter Parameter) ([]ParameterOption, bool) {
	override, ok := mode.ParameterOverrides[parameter.Key]
	if !ok {
		return parameter.Options, false
	}
	if override.Disabled {
		return nil, true
	}
	if len(override.Options) > 0 {
		return override.Options, false
	}
	return parameter.Options, false
}

func effectiveParamValue(model ModelCapabilities, mode InputMode, params map[string]string, key string) string {
	if override, ok := mode.ParameterOverrides[key]; ok && override.Disabled && override.Default != "" {
		return override.Default
	}
	if value, ok := params[key]; ok && strings.TrimSpace(value) != "" {
		return value
	}
	parameter, ok := parameterByKey(model, key)
	if !ok {
		return ""
	}
	if override, ok := mode.ParameterOverrides[key]; ok && override.Default != "" {
		return override.Default
	}
	return parameter.Default
}

func knownRole(role string) bool {
	return role == "first_frame" || role == "last_frame" || role == "reference"
}
