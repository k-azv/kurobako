package generation

import (
	"maps"
	"slices"
	"strconv"
	"strings"
)

type ParamKind string

const (
	ParamKindSelect           ParamKind = "select"
	ParamKindToggle           ParamKind = "toggle"
	ParamKindSearchableSelect ParamKind = "searchable_select"
)

type ParamPlacement string

const (
	ParamPlacementPrimary ParamPlacement = "primary" // 底栏独立一级胶囊（如音频 voice_id）
	ParamPlacementPopover ParamPlacement = "popover" // 统一参数弹框（默认值）
)

// 标准参数辞典键：前端统一走 MyGo i18n；非标准私有参数须在 ParamSpec.FallbackLabel 提供可读回退展示名
const (
	ParamKeyAspectRatio     = "aspect_ratio"
	ParamKeyResolution      = "resolution"
	ParamKeyDuration        = "duration"
	ParamKeyVoiceID         = "voice_id"
	ParamKeySpeed           = "speed"
	ParamKeyVolume          = "volume"
	ParamKeyPitch           = "pitch"
	ParamKeyAudioFormat     = "audio_format"
	ParamKeySampleRate      = "sample_rate"
	ParamKeyBitrate         = "bitrate"
	ParamKeyReasoningEffort = "reasoning_effort"
)

func IsStandardParamKey(key string) bool {
	switch key {
	case ParamKeyAspectRatio, ParamKeyResolution, ParamKeyDuration, ParamKeyVoiceID,
		ParamKeySpeed, ParamKeyVolume, ParamKeyPitch, ParamKeyAudioFormat,
		ParamKeySampleRate, ParamKeyBitrate, ParamKeyReasoningEffort:
		return true
	default:
		return false
	}
}

type ParamOption struct {
	Value         string            `json:"value"`
	Label         string            `json:"label,omitempty"`          // 上游动态返回的可读展示名（如远端音色名）
	FallbackLabel string            `json:"fallback_label,omitempty"` // Schema 静态私有选项回退展示名
	Labels        map[string]string `json:"labels,omitempty"`         // 供应商静态多语言展示名（按 locale 索引）
}

type ParamSpec struct {
	Key              string            // 稳定参数键
	Kind             ParamKind         // select | toggle | searchable_select
	Placement        ParamPlacement    // primary | popover（空值规范化为 popover）
	FallbackLabel    string            // 私有参数必填可读默认展示名
	Labels           map[string]string `json:"labels,omitempty"` // 供应商静态多语言展示名（按 locale 索引）
	Options          []ParamOption     // 静态选项或动态参数的离线兜底选项
	Default          string            // 默认值
	Group            string            // 参数弹框内逻辑分组键（expression / generate_optimization / output_spec / generation）
	DynamicOptions   bool              // 是否支持 DynamicOptionSource 联网刷新
	AllowCustomValue bool              // 允许搜索无匹配时手输自定义非空值（如未合成过的克隆音色）
}

// ParamOverride 表达输入模式级裁剪与上游参考媒体接管锁定
type ParamOverride struct {
	Hidden                  bool          // true：本模式完全隐藏且不参与参数读取与校验（如 H3-Image 编辑模式隐藏 disable_prompt_enhanced）
	Locked                  bool          // true：保留展示但控件锁定为 Default（如首帧/首尾帧锁定 aspect_ratio=adaptive）
	LockSourceCode          string        // 稳定锁定来源 i18n 键（如 "follow_first_frame" / "follow_first_last_frame"）
	LockSourceFallbackLabel string        // 锁定来源回退展示名（如 "Follow first frame"）
	Options                 []ParamOption // 非空时替换本模式合法选项子集（如 text-to-video 隐藏 adaptive、Hailuo-02 首尾帧隐藏 512P）
	Default                 string        // 非空时替换本模式默认值
}

// ParamConstraint 表达同弹框跨参数互斥与自动吸附规则
type ParamConstraint struct {
	ModeIDs       []string          // 可选：限定生效的 InputMode ID，空表示对全部模式生效
	WhenParam     string            // 主参数键（如 resolution）
	WhenValues    []string          // 触发值集合（如 ["2K"]）
	TargetParam   string            // 受控目标参数键（如 duration）
	AllowedValues []string          // 目标参数允许的值子集（按优先吸附序排列，如 ["5", "8", "10"]）
	Disabled      bool              // true 表示命中 WhenValues 时整个目标参数被禁用
	Code          string            // 稳定结构化原因码（如 duration_2k / duration_1080p）
	Params        map[string]string // 可选结构化插值参数
	Severity      string            // "error"（默认）| "warning"
}

type ModeSpec struct {
	ID             string
	Roles          map[string][]string     // role -> allowed input kinds
	RoleRules      map[string]RoleRule     // 复用已有 RoleRule{Kinds, Min, Max, ExclusiveWith}
	RoleMeta       map[string]RoleMetadata // 复用已有 RoleMetadata{Fixed}
	Limits         map[string]int          // input kind -> max count
	MaxTotalMedia  int                     // 跨模态媒体总上限（0 表示不限）
	ParamOverrides map[string]ParamOverride
}

type Capabilities struct {
	Modes       []ModeSpec
	Parameters  []ParamSpec
	Constraints []ParamConstraint
}

// UploadRequirement 声明媒体协议对 Provider 级 FileUploader 的支持与依赖程度
type UploadRequirement struct {
	InputKinds []string         // 适用输入媒体类型（如 ["image", "video", "audio"]）
	Purpose    string           // 上游用途标识（如 "video_generation_input"）
	Required   bool             // false=可降级直传；true=强依赖预上传（缺失时求值视图报 provider_file_uploader_required）
	MaxBytes   map[string]int64 // 按媒体类型限额（用于引擎预上传校验）
}

func schemaMode(caps Capabilities, modeID string) (ModeSpec, bool) {
	for _, mode := range caps.Modes {
		if mode.ID == modeID {
			return mode, true
		}
	}
	return ModeSpec{}, false
}

func schemaParamByKey(caps Capabilities, key string) (ParamSpec, bool) {
	for _, param := range caps.Parameters {
		if param.Key == key {
			return param, true
		}
	}
	return ParamSpec{}, false
}

// DefaultParamValues 跳过 Hidden 参数，对 Locked 参数强制写入 override.Default，否则采用 override.Default 回退 param.Default
func DefaultParamValues(caps Capabilities, modeID string) map[string]string {
	values := map[string]string{}
	mode, hasMode := schemaMode(caps, modeID)
	for _, param := range caps.Parameters {
		override, hasOverride := mode.ParamOverrides[param.Key]
		if hasMode && hasOverride && override.Hidden {
			continue
		}
		value := param.Default
		if hasMode && hasOverride {
			if override.Locked {
				value = override.Default
			} else if override.Default != "" {
				value = override.Default
			}
		}
		if value != "" {
			values[param.Key] = value
		}
	}
	return values
}

// EffectiveParamValues 合并默认值与合法覆盖值，Locked 参数强制覆盖为锁定值，Hidden 参数一律剔除
func EffectiveParamValues(caps Capabilities, modeID string, raw map[string]string) map[string]string {
	values := DefaultParamValues(caps, modeID)
	mode, _ := schemaMode(caps, modeID)
	keys := slices.Sorted(maps.Keys(raw))
	for _, key := range keys {
		value := strings.TrimSpace(raw[key])
		if value == "" {
			continue
		}
		if _, exists := schemaParamByKey(caps, key); !exists {
			continue
		}
		if override, hasOverride := mode.ParamOverrides[key]; hasOverride && (override.Hidden || override.Locked) {
			continue
		}
		values[key] = value
	}
	return values
}

// ValidateSchemaInputs 复用三层基础规则的前两层：输入模式/角色/配额/@引用、参数取值与跨参数约束；不含协议自定义逻辑
func ValidateSchemaInputs(caps Capabilities, modeID string, prompt []PromptToken, inputs []Input, params map[string]string, forSubmit bool) []ValidationIssue {
	issues := []ValidationIssue{}
	addError := func(code, field string, params map[string]string) {
		issues = append(issues, ValidationIssue{Severity: "error", Code: code, Field: field, Params: params})
	}
	addWarning := func(code, field string, params map[string]string) {
		issues = append(issues, ValidationIssue{Severity: "warning", Code: code, Field: field, Params: params})
	}
	mode, found := schemaMode(caps, modeID)
	if !found {
		addError("input_mode_invalid", "input_mode", nil)
		return issues
	}

	roleCounts := map[string]int{}
	kindCounts := map[string]int{}
	mediaTotal := 0
	hasText := false
	for index, input := range inputs {
		if forSubmit && input.Empty {
			continue
		}
		// 纯描述设定卡仅保留槽位身份参与 @ 引用校验，不占角色/类型/配额，也不计作真实未引用文本输入
		if input.PromptContextOnly {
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
	acceptedSlots := acceptedPromptRefSlots(inputs, mode)
	for _, token := range prompt {
		if token.Type != PromptTokenTypeRef {
			continue
		}
		if issue, invalid := promptRefIssue(token, inputs, acceptedSlots); invalid {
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
	if forSubmit {
		for _, role := range roleRuleKeys {
			rule := mode.RoleRules[role]
			if rule.Min > 0 && roleCounts[role] < rule.Min {
				addError("role_required", "references", map[string]string{
					"min": strconv.Itoa(rule.Min), "role": role,
				})
			}
		}
		if !PromptTokensHaveContent(prompt, acceptedSlots) && !hasText {
			addError("prompt_required", "prompt", nil)
		}
	}

	for _, parameter := range caps.Parameters {
		override, hasOverride := mode.ParamOverrides[parameter.Key]
		if hasOverride && (override.Hidden || override.Locked) {
			continue
		}
		options := parameter.Options
		if hasOverride && len(override.Options) > 0 {
			options = override.Options
		}
		value, present := params[parameter.Key]
		if !present || strings.TrimSpace(value) == "" {
			continue
		}
		switch parameter.Kind {
		case ParamKindToggle:
			if value != "true" && value != "false" {
				addError("parameter_value_invalid", "params."+parameter.Key, map[string]string{
					"param": parameter.Key, "kind": string(parameter.Kind),
				})
			}
		case ParamKindSelect, ParamKindSearchableSelect:
			if slices.ContainsFunc(options, func(option ParamOption) bool { return option.Value == value }) {
				continue
			}
			if parameter.AllowCustomValue && strings.TrimSpace(value) != "" {
				continue
			}
			addError("parameter_value_invalid", "params."+parameter.Key, map[string]string{
				"param": parameter.Key, "kind": string(parameter.Kind),
			})
		default:
			addError("parameter_value_invalid", "params."+parameter.Key, map[string]string{
				"param": parameter.Key, "kind": string(parameter.Kind),
			})
		}
	}
	unknownReported := false
	for _, key := range slices.Sorted(maps.Keys(params)) {
		value := params[key]
		if strings.TrimSpace(value) == "" {
			continue
		}
		if _, ok := schemaParamByKey(caps, key); !ok && !unknownReported {
			addError("parameter_unknown", "params."+key, nil)
			unknownReported = true
		}
	}

	for _, constraint := range caps.Constraints {
		if len(constraint.ModeIDs) > 0 && !slices.Contains(constraint.ModeIDs, modeID) {
			continue
		}
		whenValue := EffectiveSchemaParamValue(caps, mode, params, constraint.WhenParam)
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
			targetValue := EffectiveSchemaParamValue(caps, mode, params, constraint.TargetParam)
			if slices.Contains(constraint.AllowedValues, targetValue) {
				continue
			}
		}
		emit(code, field, cloneParams(constraint.Params))
	}
	return issues
}

func EffectiveSchemaParamValue(caps Capabilities, mode ModeSpec, params map[string]string, key string) string {
	if override, ok := mode.ParamOverrides[key]; ok {
		if override.Hidden {
			return ""
		}
		if override.Locked {
			return override.Default
		}
	}
	if value, ok := params[key]; ok && strings.TrimSpace(value) != "" {
		return strings.TrimSpace(value)
	}
	parameter, ok := schemaParamByKey(caps, key)
	if !ok {
		return ""
	}
	if override, ok := mode.ParamOverrides[key]; ok && override.Default != "" {
		return override.Default
	}
	return parameter.Default
}

func cloneCapabilities(caps Capabilities) Capabilities {
	cloned := Capabilities{
		Modes:       make([]ModeSpec, len(caps.Modes)),
		Parameters:  make([]ParamSpec, len(caps.Parameters)),
		Constraints: make([]ParamConstraint, len(caps.Constraints)),
	}
	for index, mode := range caps.Modes {
		cloned.Modes[index] = cloneModeSpec(mode)
	}
	for index, parameter := range caps.Parameters {
		cloned.Parameters[index] = cloneParamSpec(parameter)
	}
	for index, constraint := range caps.Constraints {
		cloned.Constraints[index] = cloneParamConstraint(constraint)
	}
	return cloned
}

func cloneModeSpec(mode ModeSpec) ModeSpec {
	cloned := ModeSpec{
		ID:             mode.ID,
		Roles:          make(map[string][]string, len(mode.Roles)),
		RoleRules:      make(map[string]RoleRule, len(mode.RoleRules)),
		RoleMeta:       make(map[string]RoleMetadata, len(mode.RoleMeta)),
		Limits:         maps.Clone(mode.Limits),
		MaxTotalMedia:  mode.MaxTotalMedia,
		ParamOverrides: make(map[string]ParamOverride, len(mode.ParamOverrides)),
	}
	for role, kinds := range mode.Roles {
		cloned.Roles[role] = slices.Clone(kinds)
	}
	for role, rule := range mode.RoleRules {
		rule.Kinds = slices.Clone(rule.Kinds)
		rule.ExclusiveWith = slices.Clone(rule.ExclusiveWith)
		cloned.RoleRules[role] = rule
	}
	for role, meta := range mode.RoleMeta {
		cloned.RoleMeta[role] = meta
	}
	for key, override := range mode.ParamOverrides {
		cloned.ParamOverrides[key] = cloneParamOverride(override)
	}
	return cloned
}

func cloneSchemaParamOptions(options []ParamOption) []ParamOption {
	if options == nil {
		return nil
	}
	cloned := make([]ParamOption, len(options))
	for index, option := range options {
		option.Labels = maps.Clone(option.Labels)
		cloned[index] = option
	}
	return cloned
}

func cloneParamSpec(parameter ParamSpec) ParamSpec {
	parameter.Labels = maps.Clone(parameter.Labels)
	parameter.Options = cloneSchemaParamOptions(parameter.Options)
	return parameter
}

func cloneParamOverride(override ParamOverride) ParamOverride {
	override.Options = cloneSchemaParamOptions(override.Options)
	return override
}

func cloneParamConstraint(constraint ParamConstraint) ParamConstraint {
	constraint.ModeIDs = slices.Clone(constraint.ModeIDs)
	constraint.WhenValues = slices.Clone(constraint.WhenValues)
	constraint.AllowedValues = slices.Clone(constraint.AllowedValues)
	constraint.Params = cloneParams(constraint.Params)
	return constraint
}
