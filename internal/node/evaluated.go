package node

import (
	"context"
	"maps"
	"slices"
	"sort"
	"strings"

	"github.com/egoist/mygo/i18n"
	"github.com/k-azv/kurobako/internal/generation"
)

const (
	ModelStatusAvailable   = "available"
	ModelStatusDisabled    = "disabled"
	ModelStatusUnavailable = "unavailable"
)

type EvaluatedNodeConfig struct {
	ModelStatus              string                       `json:"model_status"`
	ProtectedMode            bool                         `json:"protected_mode"`
	ProviderName             string                       `json:"provider_name"`
	ModelDisplayName         string                       `json:"model_display_name"`
	ActiveMode               string                       `json:"active_mode"`
	Modes                    []EvaluatedMode              `json:"modes"`
	Parameters               []EvaluatedParam             `json:"parameters"`
	SummaryItems             []EvaluatedSummaryItem       `json:"summary_items"`
	InputPathIssues          []generation.ValidationIssue `json:"input_path_issues"`
	SubmitErrors             []generation.ValidationIssue `json:"submit_errors"`
	Warnings                 []generation.ValidationIssue `json:"warnings"`
	CanSubmit                bool                         `json:"can_submit"`
	HasImplicitPromptContent bool                         `json:"has_implicit_prompt_content,omitempty"`
}

type EvaluatedMode struct {
	ID            string                             `json:"id"`
	Roles         map[string][]string                `json:"roles"`
	RoleRules     map[string]generation.RoleRule     `json:"role_rules"`
	RoleMeta      map[string]generation.RoleMetadata `json:"role_meta"`
	Limits        map[string]int                     `json:"limits"`
	MaxTotalMedia int                                `json:"max_total_media,omitempty"`
}

type EvaluatedParam struct {
	Key                     string                       `json:"key"`
	Kind                    generation.ParamKind         `json:"kind"`
	Placement               generation.ParamPlacement    `json:"placement"`
	Group                   string                       `json:"group"`
	Label                   string                       `json:"label,omitempty"`
	FallbackLabel           string                       `json:"fallback_label,omitempty"`
	EffectiveValue          string                       `json:"effective_value"`
	DefaultValue            string                       `json:"default_value"`
	Locked                  bool                         `json:"locked"`
	LockSourceCode          string                       `json:"lock_source_code,omitempty"`
	LockSourceFallbackLabel string                       `json:"lock_source_fallback_label,omitempty"`
	Disabled                bool                         `json:"disabled"`
	DisabledReasonCode      string                       `json:"disabled_reason_code,omitempty"`
	DisabledReasonParams    map[string]string            `json:"disabled_reason_params,omitempty"`
	Options                 []EvaluatedParamOption       `json:"options"`
	DynamicOptions          bool                         `json:"dynamic_options"`
	AllowCustomValue        bool                         `json:"allow_custom_value"`
	Severity                string                       `json:"severity"`
	Issues                  []generation.ValidationIssue `json:"issues,omitempty"`
}

type EvaluatedParamOption struct {
	Value                string            `json:"value"`
	Label                string            `json:"label,omitempty"`
	FallbackLabel        string            `json:"fallback_label,omitempty"`
	Disabled             bool              `json:"disabled"`
	DisabledReasonCode   string            `json:"disabled_reason_code,omitempty"`
	DisabledReasonParams map[string]string `json:"disabled_reason_params,omitempty"`
}

type EvaluatedSummaryItem struct {
	ParamKey      string `json:"param_key"`
	Value         string `json:"value"`
	FallbackLabel string `json:"fallback_label,omitempty"`
	Locked        bool   `json:"locked"`
}

type evaluatedConfigResult struct {
	Evaluated        EvaluatedNodeConfig
	ProviderName     string
	OrderedImageMode bool
	Admission        ConfigReferenceAdmission
	PromptSlotIssues map[string]generation.ValidationIssue
	Resolved         generation.ResolvedNodeModel
	Mode             generation.ModeSpec
	ModeFound        bool
}

func emptyEvaluatedNodeConfig() EvaluatedNodeConfig {
	return EvaluatedNodeConfig{
		ModelStatus:     ModelStatusUnavailable,
		Modes:           []EvaluatedMode{},
		Parameters:      []EvaluatedParam{},
		SummaryItems:    []EvaluatedSummaryItem{},
		InputPathIssues: []generation.ValidationIssue{},
		SubmitErrors:    []generation.ValidationIssue{},
		Warnings:        []generation.ValidationIssue{},
	}
}

func emptyConfigReferenceAdmission() ConfigReferenceAdmission {
	return ConfigReferenceAdmission{Ready: false, Kinds: map[string]ConfigReferenceKindAdmission{}}
}

func (service *Service) evaluateConfig(ctx context.Context, nodeType string, config storedNodeConfig, inputs []generation.Input, extras evaluationDesignSheetExtras) (evaluatedConfigResult, error) {
	result := evaluatedConfigResult{
		Evaluated: emptyEvaluatedNodeConfig(),
		Admission: emptyConfigReferenceAdmission(),
	}
	if service.catalog == nil {
		return result, nil
	}
	resolved := service.catalog.ResolveModelForNode(ctx, config.ProviderID, config.ModelID, nodeType)
	result.Resolved = resolved
	result.Evaluated.ProviderName = resolved.ProviderName
	result.ProviderName = resolved.ProviderName
	result.Evaluated.ModelDisplayName = resolved.ModelDisplayName
	if result.Evaluated.ModelDisplayName == "" {
		result.Evaluated.ModelDisplayName = config.ModelID
	}

	errorSeen := map[string]bool{}
	warningSeen := map[string]bool{}
	addSubmitError := func(issue generation.ValidationIssue) {
		appendUniqueIssue(&result.Evaluated.SubmitErrors, errorSeen, issue)
	}
	addWarning := func(issue generation.ValidationIssue) {
		appendUniqueIssue(&result.Evaluated.Warnings, warningSeen, issue)
	}

	if resolved.ProtectedMode {
		result.Evaluated.ProtectedMode = true
		result.Evaluated.ModelStatus = ModelStatusUnavailable
		addSubmitError(generation.ValidationIssue{
			Severity: "error", Code: "provider_store_protected", Field: "provider_id",
		})
		return result, nil
	}
	if config.ProviderID == "" || config.ModelID == "" {
		result.Evaluated.ModelStatus = ModelStatusUnavailable
		if config.ProviderID == "" {
			addSubmitError(generation.ValidationIssue{
				Severity: "error", Code: "provider_required", Field: "provider_id",
			})
		}
		if config.ModelID == "" {
			addSubmitError(generation.ValidationIssue{
				Severity: "error", Code: "model_required", Field: "model_id",
			})
		}
		return result, nil
	}
	switch resolved.Status {
	case generation.ResolvedModelStatusDisabled:
		result.Evaluated.ModelStatus = ModelStatusDisabled
		addSubmitError(generation.ValidationIssue{
			Severity: "error", Code: "model_disabled", Field: "model_id",
		})
	case generation.ResolvedModelStatusAvailable:
		if resolved.NodeKindMismatch {
			result.Evaluated.ModelStatus = ModelStatusUnavailable
			addSubmitError(generation.ValidationIssue{
				Severity: "error", Code: "node_kind_mismatch", Field: "model_id",
			})
			return result, nil
		}
		result.Evaluated.ModelStatus = ModelStatusAvailable
	default:
		result.Evaluated.ModelStatus = ModelStatusUnavailable
		if !resolved.ProviderExists {
			addSubmitError(generation.ValidationIssue{
				Severity: "error", Code: "provider_unavailable", Field: "provider_id",
			})
		} else {
			addSubmitError(generation.ValidationIssue{
				Severity: "error", Code: "model_unavailable", Field: "model_id",
			})
		}
		if resolved.NodeKindMismatch {
			addSubmitError(generation.ValidationIssue{
				Severity: "error", Code: "node_kind_mismatch", Field: "model_id",
			})
		}
		return result, nil
	}

	caps := resolved.Capabilities
	mode, modeFound := schemaModeSpec(caps, config.InputMode)
	result.Mode = mode
	result.ModeFound = modeFound
	result.Evaluated.Modes = projectEvaluatedModes(caps.Modes)
	if modeFound {
		result.Evaluated.ActiveMode = mode.ID
	} else if result.Evaluated.ModelStatus == ModelStatusAvailable {
		addSubmitError(generation.ValidationIssue{
			Severity: "error", Code: "input_mode_invalid", Field: "input_mode",
		})
	}
	result.Evaluated.Parameters = projectEvaluatedParameters(caps, mode, modeFound, config.Params)
	if modeFound {
		result.OrderedImageMode = len(dedicatedImageRoleOrder(mode)) > 0
		result.Admission = buildConfigReferenceAdmission(mode, inputs)
		result.PromptSlotIssues = generation.PromptRefSlotIssues(inputs, mode)
	}
	if len(extras.slotProblems) > 0 {
		if result.PromptSlotIssues == nil {
			result.PromptSlotIssues = make(map[string]generation.ValidationIssue, len(extras.slotProblems))
		}
		for slotID, problem := range extras.slotProblems {
			if !modeFound && problem.errorCode != designSheetCodeMissing {
				continue
			}
			result.PromptSlotIssues[slotID] = generation.ValidationIssue{
				Severity: "error",
				Code:     "prompt_ref_invalid",
				Field:    "prompt",
				Params:   map[string]string{"reason": problem.promptReason},
			}
		}
	}
	result.Evaluated.HasImplicitPromptContent = modeFound && len(extras.implicitDescriptions) > 0
	result.Evaluated.SummaryItems = projectSummaryItems(nodeType, result.Evaluated.Parameters)

	if result.Evaluated.ModelStatus == ModelStatusAvailable {
		for _, problem := range extras.slotProblems {
			if !modeFound && problem.errorCode != designSheetCodeMissing {
				continue
			}
			addSubmitError(generation.ValidationIssue{
				Severity: "error", Code: problem.errorCode, Field: "references",
			})
		}
		for _, issue := range service.inputPathIssues(resolved, inputs) {
			result.Evaluated.InputPathIssues = append(result.Evaluated.InputPathIssues, issue)
			addSubmitError(issue)
		}
		evalPrompt := config.Prompt
		if len(extras.slotProblems) > 0 || len(extras.implicitDescriptions) > 0 {
			evalPrompt = make([]generation.PromptToken, 0, len(config.Prompt)+len(extras.implicitDescriptions))
			for _, token := range config.Prompt {
				if token.Type == generation.PromptTokenTypeRef {
					if problem, invalid := extras.slotProblems[token.SlotID]; invalid && (modeFound || problem.errorCode == designSheetCodeMissing) {
						continue
					}
				}
				evalPrompt = append(evalPrompt, token)
			}
			if modeFound {
				for _, description := range extras.implicitDescriptions {
					evalPrompt = append(evalPrompt, generation.PromptToken{
						Type: generation.PromptTokenTypeText, Text: description,
					})
				}
			}
		}
		effectiveParams := generation.EffectiveParamValues(caps, mode.ID, config.Params)
		issues := generation.ValidateSchemaInputs(caps, mode.ID, evalPrompt, inputs, effectiveParams, true)
		if modeFound && resolved.ExtraValidator != nil {
			reader := generation.NewParamReader(caps, mode.ID, effectiveParams)
			issues = append(issues, resolved.ExtraValidator.ValidateExtra(ctx, generation.ExtraValidationRequest{
				ModelID:         config.ModelID,
				InputMode:       mode.ID,
				Prompt:          evalPrompt,
				Params:          reader,
				Inputs:          inputs,
				ForSubmit:       true,
				HasFileUploader: resolved.HasFileUploader,
			})...)
		}
		for _, issue := range issues {
			if issue.Severity == "warning" {
				addWarning(issue)
			} else {
				issue.Severity = "error"
				addSubmitError(issue)
			}
		}
	}
	attachParameterIssues(result.Evaluated.Parameters, result.Evaluated.SubmitErrors, result.Evaluated.Warnings)
	result.Evaluated.CanSubmit = !result.Evaluated.ProtectedMode &&
		result.Evaluated.ModelStatus == ModelStatusAvailable &&
		len(result.Evaluated.SubmitErrors) == 0
	return result, nil
}

func (service *Service) inputPathIssues(resolved generation.ResolvedNodeModel, inputs []generation.Input) []generation.ValidationIssue {
	issues := []generation.ValidationIssue{}
	seenPurpose := map[string]bool{}
	for _, input := range inputs {
		if input.Empty || !isReferenceMediaKind(input.Kind) {
			continue
		}
		for _, requirement := range resolved.UploadSupport {
			if !requirement.Required || !slices.Contains(requirement.InputKinds, input.Kind) {
				continue
			}
			if resolved.HasFileUploader != nil && resolved.HasFileUploader(requirement.Purpose) {
				continue
			}
			if seenPurpose[requirement.Purpose] {
				continue
			}
			seenPurpose[requirement.Purpose] = true
			issues = append(issues, generation.ValidationIssue{
				Severity: "error",
				Code:     "provider_file_uploader_required",
				Field:    "references",
				Params:   map[string]string{"purpose": requirement.Purpose, "kind": input.Kind},
			})
		}
	}
	return issues
}

func projectEvaluatedModes(modes []generation.ModeSpec) []EvaluatedMode {
	result := make([]EvaluatedMode, 0, len(modes))
	for _, mode := range modes {
		roles := make(map[string][]string, len(mode.Roles))
		for role, kinds := range mode.Roles {
			roles[role] = slices.Clone(kinds)
		}
		rules := make(map[string]generation.RoleRule, len(mode.RoleRules))
		for role, rule := range mode.RoleRules {
			rule.Kinds = slices.Clone(rule.Kinds)
			rule.ExclusiveWith = slices.Clone(rule.ExclusiveWith)
			rules[role] = rule
		}
		meta := maps.Clone(mode.RoleMeta)
		if meta == nil {
			meta = map[string]generation.RoleMetadata{}
		}
		limits := maps.Clone(mode.Limits)
		if limits == nil {
			limits = map[string]int{}
		}
		result = append(result, EvaluatedMode{
			ID:            mode.ID,
			Roles:         roles,
			RoleRules:     rules,
			RoleMeta:      meta,
			Limits:        limits,
			MaxTotalMedia: mode.MaxTotalMedia,
		})
	}
	return result
}

func resolveLocalizedLabel(labels map[string]string, activeLocale, fallback string) string {
	if len(labels) > 0 {
		if locale := strings.TrimSpace(activeLocale); locale != "" {
			if value := strings.TrimSpace(labels[locale]); value != "" {
				return value
			}
		}
		if value := strings.TrimSpace(labels["en"]); value != "" {
			return value
		}
	}
	return strings.TrimSpace(fallback)
}

func projectEvaluatedParameters(
	caps generation.Capabilities,
	mode generation.ModeSpec,
	modeFound bool,
	rawParams map[string]string,
) []EvaluatedParam {
	activeLocale := i18n.Locale()
	result := make([]EvaluatedParam, 0, len(caps.Parameters))
	for _, parameter := range caps.Parameters {
		override, hasOverride := mode.ParamOverrides[parameter.Key]
		if !modeFound {
			hasOverride = false
		}
		if hasOverride && override.Hidden {
			continue
		}
		placement := parameter.Placement
		if placement != generation.ParamPlacementPrimary {
			placement = generation.ParamPlacementPopover
		}
		defaultValue := parameter.Default
		if hasOverride && (override.Default != "" || override.Locked) {
			defaultValue = override.Default
		}
		effectiveValue := defaultValue
		if raw := strings.TrimSpace(rawParams[parameter.Key]); raw != "" && !(hasOverride && override.Locked) {
			effectiveValue = raw
		}
		baseOptions := parameter.Options
		if hasOverride && len(override.Options) > 0 {
			baseOptions = override.Options
		}
		options := make([]EvaluatedParamOption, 0, len(baseOptions))
		for _, option := range baseOptions {
			optionLabel := strings.TrimSpace(option.Label)
			if optionLabel == "" {
				optionLabel = resolveLocalizedLabel(option.Labels, activeLocale, option.FallbackLabel)
			}
			options = append(options, EvaluatedParamOption{
				Value:         option.Value,
				Label:         optionLabel,
				FallbackLabel: option.FallbackLabel,
			})
		}
		evaluated := EvaluatedParam{
			Key:              parameter.Key,
			Kind:             parameter.Kind,
			Placement:        placement,
			Group:            parameter.Group,
			Label:            resolveLocalizedLabel(parameter.Labels, activeLocale, parameter.FallbackLabel),
			FallbackLabel:    parameter.FallbackLabel,
			EffectiveValue:   effectiveValue,
			DefaultValue:     defaultValue,
			Locked:           hasOverride && override.Locked,
			Options:          options,
			DynamicOptions:   parameter.DynamicOptions,
			AllowCustomValue: parameter.AllowCustomValue,
			Severity:         "none",
		}
		if evaluated.Kind == "" {
			evaluated.Kind = generation.ParamKindSelect
		}
		if evaluated.Locked {
			evaluated.LockSourceCode = override.LockSourceCode
			evaluated.LockSourceFallbackLabel = override.LockSourceFallbackLabel
		}
		if modeFound {
			applyParamConstraints(&evaluated, caps, mode, rawParams)
		}
		result = append(result, evaluated)
	}
	return result
}

func applyParamConstraints(evaluated *EvaluatedParam, caps generation.Capabilities, mode generation.ModeSpec, rawParams map[string]string) {
	for _, constraint := range caps.Constraints {
		if len(constraint.ModeIDs) > 0 && !slices.Contains(constraint.ModeIDs, mode.ID) {
			continue
		}
		if constraint.TargetParam != evaluated.Key {
			continue
		}
		whenValue := generation.EffectiveSchemaParamValue(caps, mode, rawParams, constraint.WhenParam)
		if !slices.Contains(constraint.WhenValues, whenValue) {
			continue
		}
		if constraint.Severity == "warning" {
			continue
		}
		code := constraint.Code
		if code == "" {
			code = generation.ConstraintCodeUnsupportedCombination
		}
		reasonParams := cloneStringMap(constraint.Params)
		if constraint.Disabled {
			evaluated.Disabled = true
			if evaluated.DisabledReasonCode == "" {
				evaluated.DisabledReasonCode = code
				evaluated.DisabledReasonParams = reasonParams
			}
			continue
		}
		if len(constraint.AllowedValues) == 0 {
			continue
		}
		allDisabled := len(evaluated.Options) > 0
		for index := range evaluated.Options {
			if slices.Contains(constraint.AllowedValues, evaluated.Options[index].Value) {
				allDisabled = false
				continue
			}
			evaluated.Options[index].Disabled = true
			if evaluated.Options[index].DisabledReasonCode == "" {
				evaluated.Options[index].DisabledReasonCode = code
				evaluated.Options[index].DisabledReasonParams = reasonParams
			}
		}
		if allDisabled && !evaluated.Disabled {
			evaluated.Disabled = true
			if evaluated.DisabledReasonCode == "" {
				evaluated.DisabledReasonCode = code
				evaluated.DisabledReasonParams = reasonParams
			}
		}
	}
}

func projectSummaryItems(nodeType string, parameters []EvaluatedParam) []EvaluatedSummaryItem {
	items := []EvaluatedSummaryItem{}
	if nodeType != generation.NodeKindImage && nodeType != generation.NodeKindVideo {
		return items
	}
	byKey := make(map[string]EvaluatedParam, len(parameters))
	for _, parameter := range parameters {
		byKey[parameter.Key] = parameter
	}
	priority := []string{generation.ParamKeyAspectRatio, generation.ParamKeyResolution, generation.ParamKeyDuration}
	if nodeType == generation.NodeKindImage {
		priority = priority[:2]
	}
	appendItem := func(parameter EvaluatedParam) {
		item := EvaluatedSummaryItem{
			ParamKey: parameter.Key,
			Value:    parameter.EffectiveValue,
			Locked:   parameter.Locked,
		}
		for _, option := range parameter.Options {
			if option.Value == parameter.EffectiveValue {
				item.FallbackLabel = option.FallbackLabel
				break
			}
		}
		items = append(items, item)
	}
	for _, key := range priority {
		if parameter, ok := byKey[key]; ok {
			appendItem(parameter)
		}
	}
	if len(items) == 0 {
		for _, parameter := range parameters {
			if parameter.Placement != generation.ParamPlacementPopover || parameter.Kind != generation.ParamKindSelect {
				continue
			}
			appendItem(parameter)
			if len(items) == 2 {
				break
			}
		}
	}
	return items
}

func attachParameterIssues(parameters []EvaluatedParam, submitErrors, warnings []generation.ValidationIssue) {
	all := make([]generation.ValidationIssue, 0, len(submitErrors)+len(warnings))
	all = append(all, submitErrors...)
	all = append(all, warnings...)
	for index := range parameters {
		key := parameters[index].Key
		field := "params." + key
		seen := map[string]bool{}
		for _, issue := range all {
			if issue.Field != field {
				continue
			}
			appendUniqueIssue(&parameters[index].Issues, seen, issue)
		}
		severity := "none"
		for _, issue := range parameters[index].Issues {
			if issue.Severity == "warning" {
				if severity == "none" {
					severity = "warning"
				}
				continue
			}
			severity = "invalid"
			break
		}
		parameters[index].Severity = severity
	}
}

func appendUniqueIssue(issues *[]generation.ValidationIssue, seen map[string]bool, issue generation.ValidationIssue) {
	key := validationIssueKey(issue)
	if seen[key] {
		return
	}
	seen[key] = true
	*issues = append(*issues, issue)
}

func validationIssueKey(issue generation.ValidationIssue) string {
	var builder strings.Builder
	builder.WriteString(issue.Severity)
	builder.WriteByte('|')
	builder.WriteString(issue.Code)
	builder.WriteByte('|')
	builder.WriteString(issue.Field)
	if len(issue.Params) > 0 {
		keys := make([]string, 0, len(issue.Params))
		for key := range issue.Params {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			builder.WriteByte('|')
			builder.WriteString(key)
			builder.WriteByte('=')
			builder.WriteString(issue.Params[key])
		}
	}
	return builder.String()
}

func cloneEvaluatedNodeConfig(evaluated EvaluatedNodeConfig) EvaluatedNodeConfig {
	clone := evaluated
	clone.Modes = make([]EvaluatedMode, len(evaluated.Modes))
	for index, mode := range evaluated.Modes {
		roles := make(map[string][]string, len(mode.Roles))
		for role, kinds := range mode.Roles {
			roles[role] = slices.Clone(kinds)
		}
		rules := make(map[string]generation.RoleRule, len(mode.RoleRules))
		for role, rule := range mode.RoleRules {
			rule.Kinds = slices.Clone(rule.Kinds)
			rule.ExclusiveWith = slices.Clone(rule.ExclusiveWith)
			rules[role] = rule
		}
		clone.Modes[index] = EvaluatedMode{
			ID:            mode.ID,
			Roles:         roles,
			RoleRules:     rules,
			RoleMeta:      maps.Clone(mode.RoleMeta),
			Limits:        maps.Clone(mode.Limits),
			MaxTotalMedia: mode.MaxTotalMedia,
		}
	}
	clone.Parameters = make([]EvaluatedParam, len(evaluated.Parameters))
	for index, parameter := range evaluated.Parameters {
		parameter.Options = slices.Clone(parameter.Options)
		for optionIndex := range parameter.Options {
			parameter.Options[optionIndex].DisabledReasonParams = cloneStringMap(parameter.Options[optionIndex].DisabledReasonParams)
		}
		parameter.DisabledReasonParams = cloneStringMap(parameter.DisabledReasonParams)
		parameter.Issues = cloneValidationIssues(parameter.Issues)
		clone.Parameters[index] = parameter
	}
	clone.SummaryItems = slices.Clone(evaluated.SummaryItems)
	clone.InputPathIssues = cloneValidationIssues(evaluated.InputPathIssues)
	clone.SubmitErrors = cloneValidationIssues(evaluated.SubmitErrors)
	clone.Warnings = cloneValidationIssues(evaluated.Warnings)
	return clone
}
