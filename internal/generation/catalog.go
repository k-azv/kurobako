package generation

import (
	"sort"
	"strings"

	"github.com/k-azv/kurobako/internal/platform"
)

const (
	ProtocolOpenAIChat        = "openai_chat"
	ProtocolOpenAIResponses   = "openai_responses"
	ProtocolAnthropicMessages = "anthropic_messages"
	ProtocolGoogleGemini      = "google_gemini"
)

const (
	NodeKindText  = "text"
	NodeKindImage = "image"
	NodeKindVideo = "video"
	NodeKindAudio = "audio"
)

var nodeKinds = []string{NodeKindText, NodeKindImage, NodeKindVideo, NodeKindAudio}

// ParameterOption 仅以 Value 作为稳定选项标识；Label 只为远端动态选项（如服务商音色名）保留
type ParameterOption struct {
	Value string `json:"value"`
	Label string `json:"label,omitempty"`
}

type Parameter struct {
	Key            string            `json:"key"`
	Kind           string            `json:"kind"`
	Options        []ParameterOption `json:"options"`
	Default        string            `json:"default"`
	Advanced       bool              `json:"advanced"`
	Group          string            `json:"group,omitempty"`
	DynamicOptions bool              `json:"dynamic_options"`
}

type RoleRule struct {
	Kinds         []string `json:"kinds"`
	Min           int      `json:"min"`
	Max           int      `json:"max"`
	ExclusiveWith []string `json:"exclusive_with"`
}

type RoleMetadata struct {
	Fixed bool `json:"fixed"`
}

type ParameterOverride struct {
	Disabled bool              `json:"disabled"`
	Options  []ParameterOption `json:"options"`
	Default  string            `json:"default"`
}

type ParameterConstraint struct {
	WhenParam     string            `json:"when_param"`
	WhenValues    []string          `json:"when_values"`
	TargetParam   string            `json:"target_param"`
	AllowedValues []string          `json:"allowed_values"`
	Disabled      bool              `json:"disabled"`
	Code          string            `json:"code"`
	Params        map[string]string `json:"params,omitempty"`
	Severity      string            `json:"severity"`
}

type InputMode struct {
	ID                 string                       `json:"id"`
	Roles              map[string][]string          `json:"roles"`
	RoleRules          map[string]RoleRule          `json:"role_rules"`
	RoleMeta           map[string]RoleMetadata      `json:"role_meta"`
	Limits             map[string]int               `json:"limits"`
	MaxTotalMedia      int                          `json:"max_total_media,omitempty"`
	ParameterOverrides map[string]ParameterOverride `json:"parameter_overrides"`
}

type ModelCapabilities struct {
	ID             string                `json:"id"`
	Label          string                `json:"label"`
	ProviderID     string                `json:"provider_id"`
	ProviderName   string                `json:"provider_name"`
	PresetID       string                `json:"preset_id"`
	Protocol       string                `json:"protocol"`
	NodeKind       string                `json:"node_kind"`
	SupportsCancel bool                  `json:"supports_cancel"`
	Modes          []InputMode           `json:"modes"`
	Parameters     []Parameter           `json:"parameters"`
	Constraints    []ParameterConstraint `json:"constraints"`
}

type Input struct {
	Kind   string `json:"kind"`
	Role   string `json:"role"`
	SlotID string `json:"slot_id,omitempty"`
	Empty  bool   `json:"empty,omitempty"`
}

func DefaultParams(model ModelCapabilities, modeID string) map[string]string {
	overrides := map[string]ParameterOverride{}
	for _, mode := range model.Modes {
		if mode.ID == modeID {
			overrides = mode.ParameterOverrides
			break
		}
	}
	params := map[string]string{}
	for _, parameter := range model.Parameters {
		if override, ok := overrides[parameter.Key]; ok && override.Disabled {
			continue
		}
		value := parameter.Default
		if override, ok := overrides[parameter.Key]; ok && override.Default != "" {
			value = override.Default
		}
		if value != "" {
			params[parameter.Key] = value
		}
	}
	return params
}

func uniqueStrings(values []string) []string {
	result := make([]string, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		duplicate := false
		for _, existing := range result {
			if existing == value {
				duplicate = true
				break
			}
		}
		if !duplicate {
			result = append(result, value)
		}
	}
	return result
}

func findMode(model ModelCapabilities, modeID string) (InputMode, bool) {
	for _, mode := range model.Modes {
		if mode.ID == modeID {
			return mode, true
		}
	}
	return InputMode{}, false
}

func parameterByKey(model ModelCapabilities, key string) (Parameter, bool) {
	for _, parameter := range model.Parameters {
		if parameter.Key == key {
			return parameter, true
		}
	}
	return Parameter{}, false
}

func validNodeKind(kind string) bool {
	for _, candidate := range nodeKinds {
		if candidate == kind {
			return true
		}
	}
	return false
}

var ErrModelNodeKind = platform.NewAppError("model_node_kind_mismatch", nil)

func EffectiveParams(model ModelCapabilities, modeID string, overrides map[string]string) map[string]string {
	params := DefaultParams(model, modeID)
	mode, _ := findMode(model, modeID)
	keys := make([]string, 0, len(overrides))
	for key := range overrides {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		value := strings.TrimSpace(overrides[key])
		if value == "" {
			continue
		}
		if _, exists := parameterByKey(model, key); !exists {
			continue
		}
		if override, exists := mode.ParameterOverrides[key]; exists && override.Disabled {
			continue
		}
		params[key] = value
	}
	return params
}
