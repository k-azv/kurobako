package generation

import (
	"fmt"
	"strings"

	"github.com/k-azv/kurobako/internal/platform"
)

type BindingKind string

const (
	BindingKindModel    BindingKind = "model"
	BindingKindProtocol BindingKind = "protocol"
	BindingKindLLM      BindingKind = "llm"
)

const (
	BindingLLMOpenAIChat        = "llm/" + ProtocolOpenAIChat
	BindingLLMOpenAIResponses   = "llm/" + ProtocolOpenAIResponses
	BindingLLMAnthropicMessages = "llm/" + ProtocolAnthropicMessages
	BindingLLMGoogleGemini      = "llm/" + ProtocolGoogleGemini
)

// OrderedNodeKinds 定义全应用统一的模型类型展示与校验顺序：视频 / 图片 / 音频 / 文本
var OrderedNodeKinds = []string{NodeKindVideo, NodeKindImage, NodeKindAudio, NodeKindText}

type Binding struct {
	Raw       string
	Kind      BindingKind
	Namespace string
	Target    string
}

func ModelBinding(namespace, modelID string) Binding {
	return Binding{
		Raw:       "model/" + namespace + "/" + modelID,
		Kind:      BindingKindModel,
		Namespace: namespace,
		Target:    modelID,
	}
}

func ProtocolBinding(namespace, protocolID string) Binding {
	return Binding{
		Raw:       "protocol/" + namespace + "/" + protocolID,
		Kind:      BindingKindProtocol,
		Namespace: namespace,
		Target:    protocolID,
	}
}

func LLMBinding(protocolID string) Binding {
	return Binding{
		Raw:    "llm/" + protocolID,
		Kind:   BindingKindLLM,
		Target: protocolID,
	}
}

func (binding Binding) String() string {
	return binding.Raw
}

func (binding Binding) IsZero() bool {
	return binding == Binding{}
}

// ParseBinding 解析 model/<namespace>/<model_id>、protocol/<namespace>/<protocol_id> 与 llm/<protocol> 三类绑定语法
func ParseBinding(raw string) (Binding, error) {
	if err := validateBindingRaw(raw); err != nil {
		return Binding{}, err
	}
	if strings.HasPrefix(raw, "model/") {
		parts := strings.SplitN(raw, "/", 3)
		if len(parts) != 3 || !validBindingIdentifier(parts[1]) || !validModelID(parts[2]) {
			return Binding{}, bindingInvalidError(raw, "malformed model binding")
		}
		return Binding{Raw: raw, Kind: BindingKindModel, Namespace: parts[1], Target: parts[2]}, nil
	}
	if strings.HasPrefix(raw, "protocol/") {
		parts := strings.Split(raw, "/")
		if len(parts) != 3 || !validBindingIdentifier(parts[1]) || !validBindingIdentifier(parts[2]) {
			return Binding{}, bindingInvalidError(raw, "malformed protocol binding")
		}
		return Binding{Raw: raw, Kind: BindingKindProtocol, Namespace: parts[1], Target: parts[2]}, nil
	}
	if strings.HasPrefix(raw, "llm/") {
		parts := strings.Split(raw, "/")
		if len(parts) != 2 || !validBindingIdentifier(parts[1]) {
			return Binding{}, bindingInvalidError(raw, "malformed llm binding")
		}
		return Binding{Raw: raw, Kind: BindingKindLLM, Target: parts[1]}, nil
	}
	return Binding{}, bindingInvalidError(raw, "unknown binding kind")
}

func bindingInvalidError(raw, reason string) error {
	return platform.WrapAppError("provider_model_binding_invalid", nil, fmt.Errorf("binding %q: %s", raw, reason))
}

func validateBindingRaw(raw string) error {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return bindingInvalidError(raw, "empty or untrimmed binding")
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return bindingInvalidError(raw, "control character")
		}
	}
	return nil
}

func validBindingIdentifier(value string) bool {
	if value == "" || len(value) > 128 {
		return false
	}
	for index := 0; index < len(value); index++ {
		ch := value[index]
		isSmall := ch >= 'a' && ch <= 'z'
		isDigit := ch >= '0' && ch <= '9'
		if isSmall || isDigit {
			continue
		}
		if index > 0 && (ch == '_' || ch == '-') {
			continue
		}
		return false
	}
	return true
}

func validModelID(modelID string) bool {
	if modelID == "" || strings.TrimSpace(modelID) != modelID {
		return false
	}
	if strings.Contains(modelID, "..") {
		return false
	}
	for _, segment := range strings.Split(modelID, "/") {
		if segment == "" || strings.TrimSpace(segment) != segment {
			return false
		}
	}
	return true
}
