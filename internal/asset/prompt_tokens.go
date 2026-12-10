package asset

import (
	"encoding/json"
	"strings"
)

const (
	ArchivedPromptTokenTypeText = "text"
	ArchivedPromptTokenTypeRef  = "ref"
)

// ArchivedPromptToken 绑定所属容器的 slot_index；未随附件保存或缺失时 SlotIndex 为 -1（detached），文本 token 为 nil
type ArchivedPromptToken struct {
	Type          string `json:"type"`
	Text          string `json:"text,omitempty"`
	SlotIndex     *int   `json:"slot_index,omitempty"`
	FallbackLabel string `json:"fallback_label,omitempty"`
}

func NewArchivedTextToken(text string) ArchivedPromptToken {
	return ArchivedPromptToken{Type: ArchivedPromptTokenTypeText, Text: text}
}

func NewArchivedRefToken(slotIndex int, fallbackLabel string) ArchivedPromptToken {
	index := slotIndex
	return ArchivedPromptToken{Type: ArchivedPromptTokenTypeRef, SlotIndex: &index, FallbackLabel: fallbackLabel}
}

func ArchivedPromptTokensFromText(text string) []ArchivedPromptToken {
	if text == "" {
		return []ArchivedPromptToken{}
	}
	return []ArchivedPromptToken{NewArchivedTextToken(text)}
}

func ArchivedPromptTokensPlainText(tokens []ArchivedPromptToken) string {
	var builder strings.Builder
	for _, token := range tokens {
		if token.Type == ArchivedPromptTokenTypeText {
			builder.WriteString(token.Text)
		}
	}
	return builder.String()
}

func CloneArchivedPromptTokens(tokens []ArchivedPromptToken) []ArchivedPromptToken {
	if tokens == nil {
		return nil
	}
	clone := make([]ArchivedPromptToken, len(tokens))
	for index, token := range tokens {
		if token.SlotIndex != nil {
			slotIndex := *token.SlotIndex
			token.SlotIndex = &slotIndex
		}
		clone[index] = token
	}
	return clone
}

func ArchivedPromptTokensEqual(left, right []ArchivedPromptToken) bool {
	if len(left) != len(right) {
		return false
	}
	for index := range left {
		if left[index].Type != right[index].Type ||
			left[index].Text != right[index].Text ||
			left[index].FallbackLabel != right[index].FallbackLabel {
			return false
		}
		leftIndex, rightIndex := left[index].SlotIndex, right[index].SlotIndex
		if (leftIndex == nil) != (rightIndex == nil) {
			return false
		}
		if leftIndex != nil && *leftIndex != *rightIndex {
			return false
		}
	}
	return true
}

func EncodeArchivedPromptTokens(tokens []ArchivedPromptToken) (string, error) {
	if tokens == nil {
		tokens = []ArchivedPromptToken{}
	}
	encoded, err := json.Marshal(tokens)
	if err != nil {
		return "", err
	}
	return string(encoded), nil
}

func DecodeArchivedPromptTokens(raw string) ([]ArchivedPromptToken, error) {
	if strings.TrimSpace(raw) == "" {
		return []ArchivedPromptToken{}, nil
	}
	tokens := []ArchivedPromptToken{}
	if err := json.Unmarshal([]byte(raw), &tokens); err != nil {
		return nil, err
	}
	return tokens, nil
}
