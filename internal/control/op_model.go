package control

import (
	"context"
	"maps"
	"slices"
	"sort"
	"strings"

	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

var allModelNodeKinds = []string{
	generation.NodeKindText,
	generation.NodeKindImage,
	generation.NodeKindVideo,
	generation.NodeKindAudio,
}

func registerModelOps(s *Server) {
	registerOp(s, controlwire.OpModelList, s.handleModelList)
	registerOp(s, controlwire.OpModelGet, s.handleModelGet)
}

func (s *Server) requireCatalog() (*generation.Service, error) {
	if s.opts.Services == nil || s.opts.Services.Catalog == nil {
		return nil, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	return s.opts.Services.Catalog, nil
}

func (s *Server) handleModelList(ctx context.Context, req controlwire.ModelListRequest) (controlwire.ModelListResult, error) {
	catalog, err := s.requireCatalog()
	if err != nil {
		return controlwire.ModelListResult{}, err
	}
	kindFilter := strings.TrimSpace(req.Kind)
	var kinds []string
	if kindFilter == "" {
		kinds = allModelNodeKinds
	} else {
		switch kindFilter {
		case generation.NodeKindText, generation.NodeKindImage, generation.NodeKindVideo, generation.NodeKindAudio:
			kinds = []string{kindFilter}
		default:
			return controlwire.ModelListResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, nil)
		}
	}
	if catalog.StoreStatus() == generation.ProviderStoreStatusReadOnlyProtected {
		return controlwire.ModelListResult{
			Items:         []controlwire.ModelListItem{},
			Total:         0,
			ProtectedMode: true,
		}, nil
	}
	providerFilter := strings.TrimSpace(req.ProviderID)
	items := []controlwire.ModelListItem{}
	for _, kind := range kinds {
		models, err := catalog.ListModels(ctx, kind)
		if err != nil {
			return controlwire.ModelListResult{}, err
		}
		for _, m := range models {
			if providerFilter != "" && m.ProviderID != providerFilter {
				continue
			}
			resolved := catalog.ResolveModelForNode(ctx, m.ProviderID, m.ModelID, m.NodeKind)
			modes := make([]string, 0, len(resolved.Capabilities.Modes))
			for _, mode := range resolved.Capabilities.Modes {
				modes = append(modes, mode.ID)
			}
			hasDynamic := false
			for _, param := range resolved.Capabilities.Parameters {
				if param.DynamicOptions {
					hasDynamic = true
					break
				}
			}
			displayName := m.DisplayName
			if displayName == "" {
				displayName = m.ModelID
			}
			items = append(items, controlwire.ModelListItem{
				ProviderID:        m.ProviderID,
				ProviderName:      m.ProviderName,
				ModelID:           m.ModelID,
				DisplayName:       displayName,
				NodeKind:          m.NodeKind,
				InputModes:        modes,
				HasDynamicOptions: hasDynamic,
			})
		}
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].NodeKind != items[j].NodeKind {
			return items[i].NodeKind < items[j].NodeKind
		}
		if items[i].ProviderID != items[j].ProviderID {
			return items[i].ProviderID < items[j].ProviderID
		}
		return items[i].ModelID < items[j].ModelID
	})
	return controlwire.ModelListResult{
		Items:         items,
		Total:         len(items),
		ProtectedMode: false,
	}, nil
}

func (s *Server) handleModelGet(ctx context.Context, req controlwire.ModelGetRequest) (controlwire.ModelDetail, error) {
	catalog, err := s.requireCatalog()
	if err != nil {
		return controlwire.ModelDetail{}, err
	}
	providerID := strings.TrimSpace(req.ProviderID)
	modelID := strings.TrimSpace(req.ModelID)
	if providerID == "" || modelID == "" {
		return controlwire.ModelDetail{}, platform.NewAppError(controlwire.CodeInvalidArgs, nil)
	}
	optionsKey := strings.TrimSpace(req.OptionsKey)
	if optionsKey == "" && (req.Refresh || strings.TrimSpace(req.Search) != "") {
		return controlwire.ModelDetail{}, platform.NewAppError(controlwire.CodeInvalidArgs, nil)
	}

	resolved := catalog.ResolveModelForNode(ctx, providerID, modelID, "")
	if resolved.ProtectedMode {
		return controlwire.ModelDetail{}, generation.ErrProviderStoreProtected
	}
	if !resolved.ProviderExists {
		return controlwire.ModelDetail{}, generation.ErrProviderNotFound
	}
	if resolved.Status == generation.ResolvedModelStatusUnavailable && resolved.NodeKind == "" {
		return controlwire.ModelDetail{}, generation.ErrModelNotFound
	}

	caps := resolved.Capabilities
	requestedMode := strings.TrimSpace(req.Mode)
	var activeMode generation.ModeSpec
	modeFound := false
	if requestedMode != "" {
		for _, mode := range caps.Modes {
			if mode.ID == requestedMode {
				activeMode = mode
				modeFound = true
				break
			}
		}
		if !modeFound {
			return controlwire.ModelDetail{}, platform.NewAppError(controlwire.CodeInputModeInvalid, nil)
		}
	} else if len(caps.Modes) > 0 {
		activeMode = caps.Modes[0]
		modeFound = true
	}

	var dynamic *controlwire.ModelDynamicOptions
	if optionsKey != "" {
		optRes, err := catalog.ListOptions(ctx, providerID, modelID, optionsKey, req.Refresh)
		if err != nil {
			return controlwire.ModelDetail{}, err
		}
		dynamic = projectModelDynamicOptions(optionsKey, optRes, req.Search, req.AllOptions)
	}

	displayName := resolved.ModelDisplayName
	if displayName == "" {
		displayName = resolved.ModelID
	}
	return controlwire.ModelDetail{
		Status:           resolved.Status,
		ProviderID:       resolved.ProviderID,
		ProviderName:     resolved.ProviderName,
		ModelID:          resolved.ModelID,
		DisplayName:      displayName,
		NodeKind:         resolved.NodeKind,
		CancelCapability: string(resolved.CancelCapability),
		ActiveMode:       activeMode.ID,
		Modes:            projectModelModes(caps.Modes),
		Parameters:       projectModelParams(caps, activeMode, modeFound, req.AllOptions),
		Constraints:      projectModelConstraints(caps.Constraints),
		DynamicOptions:   dynamic,
	}, nil
}

func cloneModeSpecBase(
	rolesSrc map[string][]string,
	rulesSrc map[string]generation.RoleRule,
	limitsSrc map[string]int,
) (map[string][]string, map[string]controlwire.ModelRoleRule, map[string]int) {
	roles := make(map[string][]string, len(rolesSrc))
	for role, kinds := range rolesSrc {
		roles[role] = slices.Clone(kinds)
	}
	rules := make(map[string]controlwire.ModelRoleRule, len(rulesSrc))
	for role, rule := range rulesSrc {
		rules[role] = controlwire.ModelRoleRule{
			Kinds:         slices.Clone(rule.Kinds),
			Min:           rule.Min,
			Max:           rule.Max,
			ExclusiveWith: slices.Clone(rule.ExclusiveWith),
		}
	}
	limits := maps.Clone(limitsSrc)
	if limits == nil {
		limits = map[string]int{}
	}
	return roles, rules, limits
}

func truncateOptions[T any](items []T, allOptions bool) ([]T, int, bool) {
	total := len(items)
	if !allOptions && total > controlwire.DefaultMaxOptions {
		return items[:controlwire.DefaultMaxOptions], total, true
	}
	return items, total, false
}

func projectModelModes(modes []generation.ModeSpec) []controlwire.ModelModeSchema {
	out := make([]controlwire.ModelModeSchema, 0, len(modes))
	for _, mode := range modes {
		roles, rules, limits := cloneModeSpecBase(mode.Roles, mode.RoleRules, mode.Limits)
		meta := make(map[string]controlwire.ModelRoleMeta, len(mode.RoleMeta))
		for role, rm := range mode.RoleMeta {
			meta[role] = controlwire.ModelRoleMeta{Fixed: rm.Fixed}
		}
		out = append(out, controlwire.ModelModeSchema{
			ID:            mode.ID,
			Roles:         roles,
			RoleRules:     rules,
			RoleMeta:      meta,
			Limits:        limits,
			MaxTotalMedia: mode.MaxTotalMedia,
		})
	}
	return out
}

func projectModelParams(caps generation.Capabilities, mode generation.ModeSpec, modeFound, allOptions bool) []controlwire.ModelParamSchema {
	defaults := map[string]string{}
	if modeFound {
		defaults = generation.DefaultParamValues(caps, mode.ID)
	}
	out := make([]controlwire.ModelParamSchema, 0, len(caps.Parameters))
	for _, param := range caps.Parameters {
		override, hasOverride := mode.ParamOverrides[param.Key]
		if !modeFound {
			hasOverride = false
		}
		if hasOverride && override.Hidden {
			continue
		}
		defaultVal := param.Default
		if hasOverride && (override.Default != "" || override.Locked) {
			defaultVal = override.Default
		}
		baseOpts := param.Options
		if hasOverride && len(override.Options) > 0 {
			baseOpts = override.Options
		}
		opts := make([]controlwire.ModelParamOption, 0, len(baseOpts))
		for _, opt := range baseOpts {
			opts = append(opts, controlwire.ModelParamOption{Value: opt.Value})
		}
		kind := param.Kind
		if kind == "" {
			kind = generation.ParamKindSelect
		}
		schema := controlwire.ModelParamSchema{
			Key:              param.Key,
			Kind:             string(kind),
			DefaultValue:     defaultVal,
			Locked:           hasOverride && override.Locked,
			AllowCustomValue: param.AllowCustomValue,
			DynamicOptions:   param.DynamicOptions,
			Options:          opts,
		}
		if modeFound {
			applyModelParamConstraints(&schema, caps, mode, defaults)
		}
		schema.Options, schema.OptionsTotal, schema.OptionsTruncated = truncateOptions(schema.Options, allOptions)
		out = append(out, schema)
	}
	return out
}

func applyModelParamConstraints(schema *controlwire.ModelParamSchema, caps generation.Capabilities, mode generation.ModeSpec, defaults map[string]string) {
	for _, c := range caps.Constraints {
		if len(c.ModeIDs) > 0 && !slices.Contains(c.ModeIDs, mode.ID) {
			continue
		}
		if c.TargetParam != schema.Key || c.Severity == "warning" {
			continue
		}
		whenVal := generation.EffectiveSchemaParamValue(caps, mode, defaults, c.WhenParam)
		if !slices.Contains(c.WhenValues, whenVal) {
			continue
		}
		code := c.Code
		if code == "" {
			code = generation.ConstraintCodeUnsupportedCombination
		}
		params := maps.Clone(c.Params)
		if c.Disabled {
			schema.Disabled = true
			if schema.DisabledReasonCode == "" {
				schema.DisabledReasonCode = code
				schema.DisabledReasonParams = params
			}
			continue
		}
		if len(c.AllowedValues) == 0 {
			continue
		}
		allDisabled := len(schema.Options) > 0
		for i := range schema.Options {
			if slices.Contains(c.AllowedValues, schema.Options[i].Value) {
				allDisabled = false
				continue
			}
			schema.Options[i].Disabled = true
			if schema.Options[i].DisabledReasonCode == "" {
				schema.Options[i].DisabledReasonCode = code
				schema.Options[i].DisabledReasonParams = params
			}
		}
		if allDisabled && !schema.Disabled {
			schema.Disabled = true
			if schema.DisabledReasonCode == "" {
				schema.DisabledReasonCode = code
				schema.DisabledReasonParams = params
			}
		}
	}
}

func projectModelConstraints(constraints []generation.ParamConstraint) []controlwire.ModelParamConstraint {
	out := make([]controlwire.ModelParamConstraint, 0, len(constraints))
	for _, c := range constraints {
		out = append(out, controlwire.ModelParamConstraint{
			ModeIDs:       slices.Clone(c.ModeIDs),
			WhenParam:     c.WhenParam,
			WhenValues:    slices.Clone(c.WhenValues),
			TargetParam:   c.TargetParam,
			AllowedValues: slices.Clone(c.AllowedValues),
			Disabled:      c.Disabled,
			Code:          c.Code,
			Params:        maps.Clone(c.Params),
			Severity:      c.Severity,
		})
	}
	return out
}

func projectModelDynamicOptions(paramKey string, res generation.DynamicOptionsResult, search string, allOptions bool) *controlwire.ModelDynamicOptions {
	needle := strings.ToLower(strings.TrimSpace(search))
	filtered := make([]controlwire.ModelDynamicOption, 0, len(res.Options))
	for _, opt := range res.Options {
		if needle != "" {
			if !strings.Contains(strings.ToLower(opt.Value), needle) &&
				!strings.Contains(strings.ToLower(opt.Label), needle) &&
				!strings.Contains(strings.ToLower(opt.FallbackLabel), needle) {
				continue
			}
		}
		filtered = append(filtered, controlwire.ModelDynamicOption{
			Value: opt.Value,
			Label: opt.Label,
		})
	}
	filtered, total, truncated := truncateOptions(filtered, allOptions)
	out := &controlwire.ModelDynamicOptions{
		ParamKey:         paramKey,
		Source:           res.Source,
		CachedAt:         res.CachedAt,
		AllowCustomValue: res.AllowCustomValue,
		Options:          filtered,
		OptionsTotal:     total,
		OptionsTruncated: truncated,
	}
	if res.RefreshError != nil {
		out.RefreshErrorCode = res.RefreshError.Code
		out.RefreshErrorParams = maps.Clone(res.RefreshError.Params)
	}
	return out
}
