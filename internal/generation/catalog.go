package generation

import "github.com/k-azv/kurobako/internal/platform"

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

type RoleRule struct {
	Kinds         []string `json:"kinds"`
	Min           int      `json:"min"`
	Max           int      `json:"max"`
	ExclusiveWith []string `json:"exclusive_with"`
}

type RoleMetadata struct {
	Fixed bool `json:"fixed"`
}

type Input struct {
	Kind              string `json:"kind"`
	Role              string `json:"role"`
	SlotID            string `json:"slot_id,omitempty"`
	Empty             bool   `json:"empty,omitempty"`
	PromptContextOnly bool   `json:"prompt_context_only,omitempty"`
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
