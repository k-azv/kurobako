package generation

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"
)

type ValidationIssue struct {
	Severity string `json:"severity"`
	Code     string `json:"code"`
	Message  string `json:"message"`
	Field    string `json:"field"`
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

func (service *Service) ValidateDraft(ctx context.Context, request ValidationRequest) (ValidationResult, error) {
	result := ValidationResult{Errors: []ValidationIssue{}, Warnings: []ValidationIssue{}}
	if err := service.ready(); err != nil {
		return result, err
	}
	addError := func(code, field, message string) {
		result.Errors = append(result.Errors, ValidationIssue{Severity: "error", Code: code, Message: message, Field: field})
	}
	addWarning := func(code, field, message string) {
		result.Warnings = append(result.Warnings, ValidationIssue{Severity: "warning", Code: code, Message: message, Field: field})
	}
	finish := func() (ValidationResult, error) {
		result.Valid = len(result.Errors) == 0
		return result, ctx.Err()
	}

	if request.ProviderID == "" {
		addError("provider_required", "provider_id", "尚未选择服务商")
		return finish()
	}
	provider, ok := service.providerCopy(request.ProviderID)
	if !ok {
		addError("provider_unavailable", "provider_id", "原服务商已被删除或不可用")
		return finish()
	}
	if request.ModelID == "" {
		addError("model_required", "model_id", "尚未选择模型")
		return finish()
	}
	model, found := resolveWithinProvider(service, provider, request.ModelID)
	if !found {
		addError("model_unavailable", "model_id", "所选模型在当前服务商下不可用")
		return finish()
	}
	if request.NodeKind == "" {
		addError("node_kind_required", "node_kind", "缺少节点类型")
		return finish()
	}
	if model.NodeKind != request.NodeKind {
		addError("node_kind_mismatch", "model_id", "所选模型与节点类型不匹配")
		return finish()
	}
	mode, modeFound := findMode(model, request.InputMode)
	if !modeFound {
		addError("input_mode_invalid", "input_mode", "所选模型不支持该输入模式")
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
		allowed, roleKnown := mode.Roles[input.Role]
		if !roleKnown {
			if knownRole(input.Role) {
				addError("input_role_invalid", "references", fmt.Sprintf("参考素材 %d 不支持用作%s", index+1, roleLabel(input.Role)))
			} else {
				addError("input_role_invalid", "references", fmt.Sprintf("参考素材 %d 的用途不受当前输入模式支持", index+1))
			}
			continue
		}
		if !slices.Contains(allowed, input.Kind) {
			addError("input_kind_incompatible", "references", fmt.Sprintf("参考素材 %d（%s）不能用作%s", index+1, inputKindLabel(input.Kind), roleLabel(input.Role)))
			continue
		}
		if input.Empty {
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
		if message := promptRefIssue(token, request.Inputs, acceptedSlots); message != "" {
			addError("prompt_ref_invalid", "prompt", message)
		}
	}
	roleRuleKeys := slices.Sorted(maps.Keys(mode.RoleRules))
	for _, role := range roleRuleKeys {
		rule := mode.RoleRules[role]
		if rule.Max > 0 && roleCounts[role] > rule.Max {
			addError("role_max_exceeded", "references", fmt.Sprintf("%s参考数量 %d 超出上限 %d", roleLabel(role), roleCounts[role], rule.Max))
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
				addError("role_exclusive", "references", fmt.Sprintf("%s与%s不能同时使用", roleLabel(role), roleLabel(other)))
			}
		}
	}
	for _, kind := range slices.Sorted(maps.Keys(mode.Limits)) {
		limit := mode.Limits[kind]
		if kindCounts[kind] > limit {
			addError("limit_exceeded", "references", fmt.Sprintf("%s参考数量 %d 超出上限 %d", inputKindLabel(kind), kindCounts[kind], limit))
		}
	}
	if mode.MaxTotalMedia > 0 && mediaTotal > mode.MaxTotalMedia {
		addError("limit_exceeded", "references", fmt.Sprintf("参考媒体总数 %d 超出上限 %d", mediaTotal, mode.MaxTotalMedia))
	}
	if request.ForSubmit {
		for _, role := range roleRuleKeys {
			rule := mode.RoleRules[role]
			if rule.Min > 0 && roleCounts[role] < rule.Min {
				addError("role_required", "references", fmt.Sprintf("提交前需要至少 %d 个%s参考", rule.Min, roleLabel(role)))
			}
		}
		if !PromptTokensHaveContent(request.Prompt, acceptedSlots) && !hasText {
			addError("prompt_required", "prompt", "提交前需要填写提示词或提供文本参考")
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
				addError("parameter_value_invalid", "params."+parameter.Key, fmt.Sprintf("%s只支持开启或关闭", parameter.Label))
			}
		case "dynamic_option":
			// 动态选项列表仅作辅助提示，任意非空值均放行
		default:
			if !slices.ContainsFunc(options, func(option ParameterOption) bool { return option.Value == value }) {
				addError("parameter_value_invalid", "params."+parameter.Key, fmt.Sprintf("%s当前设置不受当前模型支持", parameter.Label))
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
			addError("parameter_unknown", "params."+key, "包含当前模型不支持的参数")
			unknownReported = true
		}
	}

	for _, constraint := range model.Constraints {
		whenValue := effectiveParamValue(model, mode, request.Params, constraint.WhenParam)
		if !slices.Contains(constraint.WhenValues, whenValue) {
			continue
		}
		message := constraint.Message
		if message == "" {
			message = "参数组合不受当前模型支持"
		}
		if constraint.Disabled {
			if constraint.Severity == "warning" {
				addWarning("constraint_violation", "params."+constraint.TargetParam, message)
			} else {
				addError("constraint_violation", "params."+constraint.TargetParam, message)
			}
			continue
		}
		if len(constraint.AllowedValues) > 0 {
			targetValue := effectiveParamValue(model, mode, request.Params, constraint.TargetParam)
			if slices.Contains(constraint.AllowedValues, targetValue) {
				continue
			}
		}
		if constraint.Severity == "warning" {
			addWarning("constraint_violation", "params."+constraint.TargetParam, message)
		} else {
			addError("constraint_violation", "params."+constraint.TargetParam, message)
		}
	}
	return finish()
}

// PromptRefSlotIssues 返回存在空来源或模式/配额冲突的槽位诊断文案，与 acceptedPromptRefSlots 共享同一规则源
func PromptRefSlotIssues(inputs []Input, mode InputMode) map[string]string {
	accepted := acceptedPromptRefSlots(inputs, mode)
	issues := map[string]string{}
	for _, input := range inputs {
		if input.SlotID == "" {
			continue
		}
		if input.Empty {
			issues[input.SlotID] = "提示词引用的参考内容为空，请补全来源内容或移除该引用"
			continue
		}
		if !accepted[input.SlotID] {
			issues[input.SlotID] = "提示词引用的参考在当前输入模式下不可用，请移除或重新选择"
		}
	}
	if len(issues) == 0 {
		return nil
	}
	return issues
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

func promptRefIssue(token PromptToken, inputs []Input, acceptedSlots map[string]bool) string {
	if token.SlotID == "" {
		return "提示词引用缺少参考槽位，请移除后重新插入"
	}
	matched := false
	for _, input := range inputs {
		if input.SlotID != token.SlotID {
			continue
		}
		matched = true
		if input.Empty {
			return "提示词引用的参考内容为空，请补全来源内容或移除该引用"
		}
	}
	if !matched {
		return "提示词引用的参考已被移除，请移除该引用后重新选择"
	}
	if !acceptedSlots[token.SlotID] {
		return "提示词引用的参考在当前输入模式下不可用，请移除或重新选择"
	}
	return ""
}

func resolveWithinProvider(service *Service, provider Provider, modelID string) (ModelCapabilities, bool) {
	for _, kind := range nodeKinds {
		for _, model := range service.capabilitiesFor(provider, kind) {
			if model.ID == modelID {
				return model, true
			}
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

func inputKindLabel(kind string) string {
	switch kind {
	case NodeKindImage:
		return "图片"
	case NodeKindVideo:
		return "视频"
	case NodeKindAudio:
		return "音频"
	case NodeKindText:
		return "文本"
	default:
		return "该类型素材"
	}
}

func knownRole(role string) bool {
	return role == "first_frame" || role == "last_frame" || role == "reference"
}

func roleLabel(role string) string {
	switch role {
	case "first_frame":
		return "首帧"
	case "last_frame":
		return "尾帧"
	case "reference":
		return "参考"
	default:
		return "当前用途"
	}
}
