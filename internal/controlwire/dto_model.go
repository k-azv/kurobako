package controlwire

const (
	OpModelList = "model.list"
	OpModelGet  = "model.get"

	DefaultMaxOptions = 20
)

type ModelListRequest struct {
	Kind       string `json:"kind,omitempty"`
	ProviderID string `json:"provider_id,omitempty"`
}

type ModelListItem struct {
	ProviderID        string   `json:"provider_id"`
	ProviderName      string   `json:"provider_name"`
	ModelID           string   `json:"model_id"`
	DisplayName       string   `json:"display_name"`
	NodeKind          string   `json:"node_kind"`
	InputModes        []string `json:"input_modes"`
	HasDynamicOptions bool     `json:"has_dynamic_options"`
}

type ModelListResult struct {
	Items         []ModelListItem `json:"items"`
	Total         int             `json:"total"`
	ProtectedMode bool            `json:"protected_mode"`
}

type ModelGetRequest struct {
	ProviderID string `json:"provider_id"`
	ModelID    string `json:"model_id"`
	Mode       string `json:"mode,omitempty"`
	OptionsKey string `json:"options_key,omitempty"`
	Refresh    bool   `json:"refresh,omitempty"`
	Search     string `json:"search,omitempty"`
	AllOptions bool   `json:"all_options,omitempty"`
}

type ModelRoleRule struct {
	Kinds         []string `json:"kinds"`
	Min           int      `json:"min"`
	Max           int      `json:"max"`
	ExclusiveWith []string `json:"exclusive_with,omitempty"`
}

type ModelRoleMeta struct {
	Fixed bool `json:"fixed"`
}

type ModelModeSchema struct {
	ID            string                   `json:"id"`
	Roles         map[string][]string      `json:"roles"`
	RoleRules     map[string]ModelRoleRule `json:"role_rules"`
	RoleMeta      map[string]ModelRoleMeta `json:"role_meta"`
	Limits        map[string]int           `json:"limits"`
	MaxTotalMedia int                      `json:"max_total_media,omitempty"`
}

type ModelParamOption struct {
	Value                string            `json:"value"`
	Disabled             bool              `json:"disabled,omitempty"`
	DisabledReasonCode   string            `json:"disabled_reason_code,omitempty"`
	DisabledReasonParams map[string]string `json:"disabled_reason_params,omitempty"`
}

type ModelParamSchema struct {
	Key                  string             `json:"key"`
	Kind                 string             `json:"kind"`
	DefaultValue         string             `json:"default_value"`
	Locked               bool               `json:"locked"`
	Disabled             bool               `json:"disabled"`
	DisabledReasonCode   string             `json:"disabled_reason_code,omitempty"`
	DisabledReasonParams map[string]string  `json:"disabled_reason_params,omitempty"`
	AllowCustomValue     bool               `json:"allow_custom_value"`
	DynamicOptions       bool               `json:"dynamic_options"`
	Options              []ModelParamOption `json:"options"`
	OptionsTotal         int                `json:"options_total"`
	OptionsTruncated     bool               `json:"options_truncated"`
}

type ModelParamConstraint struct {
	ModeIDs       []string          `json:"mode_ids,omitempty"`
	WhenParam     string            `json:"when_param"`
	WhenValues    []string          `json:"when_values"`
	TargetParam   string            `json:"target_param"`
	AllowedValues []string          `json:"allowed_values,omitempty"`
	Disabled      bool              `json:"disabled,omitempty"`
	Code          string            `json:"code,omitempty"`
	Params        map[string]string `json:"params,omitempty"`
	Severity      string            `json:"severity,omitempty"`
}

type ModelDynamicOption struct {
	Value string `json:"value"`
	Label string `json:"label,omitempty"`
}

type ModelDynamicOptions struct {
	ParamKey           string               `json:"param_key"`
	Source             string               `json:"source"`
	CachedAt           int64                `json:"cached_at"`
	AllowCustomValue   bool                 `json:"allow_custom_value"`
	Options            []ModelDynamicOption `json:"options"`
	OptionsTotal       int                  `json:"options_total"`
	OptionsTruncated   bool                 `json:"options_truncated"`
	RefreshErrorCode   string               `json:"refresh_error_code,omitempty"`
	RefreshErrorParams map[string]string    `json:"refresh_error_params,omitempty"`
}

type ModelDetail struct {
	Status           string                 `json:"status"`
	ProviderID       string                 `json:"provider_id"`
	ProviderName     string                 `json:"provider_name"`
	ModelID          string                 `json:"model_id"`
	DisplayName      string                 `json:"display_name"`
	NodeKind         string                 `json:"node_kind"`
	CancelCapability string                 `json:"cancel_capability"`
	ActiveMode       string                 `json:"active_mode"`
	Modes            []ModelModeSchema      `json:"modes"`
	Parameters       []ModelParamSchema     `json:"parameters"`
	Constraints      []ModelParamConstraint `json:"constraints"`
	DynamicOptions   *ModelDynamicOptions   `json:"dynamic_options,omitempty"`
}
