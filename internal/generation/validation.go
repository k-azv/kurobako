package generation

import (
	"context"
	"fmt"
	"slices"
	"strings"
)

// ValidationIssue is one graded draft validation finding.
type ValidationIssue struct {
	Severity string `json:"severity"`
	Code     string `json:"code"`
	Message  string `json:"message"`
	Field    string `json:"field"`
}

// ValidationResult separates blocking errors from informational warnings.
type ValidationResult struct {
	Valid    bool              `json:"valid"`
	Errors   []ValidationIssue `json:"errors"`
	Warnings []ValidationIssue `json:"warnings"`
}

// ValidationRequest describes a draft to validate. Drafts remain saveable;
// only errors block submission.
type ValidationRequest struct {
	ProviderID string            `json:"provider_id"`
	ModelID    string            `json:"model_id"`
	NodeKind   string            `json:"node_kind"`
	InputMode  string            `json:"input_mode"`
	Prompt     string            `json:"prompt"`
	Params     map[string]string `json:"params"`
	Inputs     []Input           `json:"inputs"`
	ForSubmit  bool              `json:"for_submit"`
}

// ValidateDraft grades a draft against the resolved model capabilities.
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
	satisfiedRoleCounts := map[string]int{}
	kindCounts := map[string]int{}
	hasText := false
	for index, input := range request.Inputs {
		allowed, roleKnown := mode.Roles[input.Role]
		if !roleKnown {
			addError("input_role_invalid", "references", fmt.Sprintf("参考素材 %d 的用途 %s 不受当前输入模式支持", index+1, input.Role))
			continue
		}
		if !slices.Contains(allowed, input.Kind) {
			addError("input_kind_incompatible", "references", fmt.Sprintf("参考素材 %d 的类型 %s 与用途 %s 不兼容", index+1, input.Kind, input.Role))
			continue
		}
		roleCounts[input.Role]++
		kindCounts[input.Kind]++
		if input.Empty {
			message := fmt.Sprintf("引用的参考节点 %d 尚未包含可用内容", index+1)
			if request.ForSubmit {
				addError("input_empty", "references", message)
			} else {
				addWarning("input_empty", "references", message)
			}
			continue
		}
		satisfiedRoleCounts[input.Role]++
		if input.Kind == NodeKindText {
			hasText = true
		}
	}
	for role, rule := range mode.RoleRules {
		if rule.Max > 0 && roleCounts[role] > rule.Max {
			addError("role_max_exceeded", "references", fmt.Sprintf("%s参考数量 %d 超出上限 %d", roleLabel(role), roleCounts[role], rule.Max))
		}
	}
	reportedExclusive := map[string]bool{}
	for role, rule := range mode.RoleRules {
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
	for kind, limit := range mode.Limits {
		if kindCounts[kind] > limit {
			addError("limit_exceeded", "references", fmt.Sprintf("%s参考数量 %d 超出上限 %d", inputKindLabel(kind), kindCounts[kind], limit))
		}
	}
	if request.ForSubmit {
		for role, rule := range mode.RoleRules {
			if rule.Min > 0 && satisfiedRoleCounts[role] < rule.Min {
				addError("role_required", "references", fmt.Sprintf("提交前需要至少 %d 个%s参考", rule.Min, roleLabel(role)))
			}
		}
		if strings.TrimSpace(request.Prompt) == "" && !hasText {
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
			// Any selected non-empty identifier stays valid; the dynamic list
			// only informs the selection.
		default:
			if !slices.ContainsFunc(options, func(option ParameterOption) bool { return option.Value == value }) {
				addError("parameter_value_invalid", "params."+parameter.Key, fmt.Sprintf("%s的值 %s 不受当前模型支持", parameter.Label, value))
			}
		}
	}
	for key, value := range request.Params {
		if strings.TrimSpace(value) == "" {
			continue
		}
		if _, ok := parameterByKey(model, key); !ok {
			addError("parameter_unknown", "params."+key, "当前模型不支持参数 "+key)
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
		return kind
	}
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
		return role
	}
}
