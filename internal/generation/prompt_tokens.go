package generation

import (
	"slices"
	"strings"
)

const (
	PromptTokenTypeText = "text"
	PromptTokenTypeRef  = "ref"
)

// PromptToken 是供应商无关的节点配置提示词片段；ref token 绑定 ReferenceSlot.id
type PromptToken struct {
	Type          string `json:"type"`
	Text          string `json:"text,omitempty"`
	SlotID        string `json:"slot_id,omitempty"`
	FallbackLabel string `json:"fallback_label,omitempty"`
}

// PromptTokensFromText 将纯文本包装为单一文本 token，供尚无结构化来源的边界使用
func PromptTokensFromText(text string) []PromptToken {
	if text == "" {
		return []PromptToken{}
	}
	return []PromptToken{{Type: PromptTokenTypeText, Text: text}}
}

func NormalizePromptTokens(tokens []PromptToken) []PromptToken {
	normalized := make([]PromptToken, 0, len(tokens))
	for _, token := range tokens {
		switch token.Type {
		case PromptTokenTypeText:
			if token.Text == "" {
				continue
			}
			normalized = append(normalized, PromptToken{Type: PromptTokenTypeText, Text: token.Text})
		case PromptTokenTypeRef:
			normalized = append(normalized, PromptToken{
				Type: PromptTokenTypeRef, SlotID: token.SlotID, FallbackLabel: token.FallbackLabel,
			})
		}
	}
	return normalized
}

func ClonePromptTokens(tokens []PromptToken) []PromptToken {
	if tokens == nil {
		return nil
	}
	return slices.Clone(tokens)
}

func PromptTokensEqual(left, right []PromptToken) bool {
	return slices.Equal(left, right)
}

// PromptTokensPlainText 仅拼接文本 token，引用 token 由供应商驱动编译时展开
func PromptTokensPlainText(tokens []PromptToken) string {
	var builder strings.Builder
	for _, token := range tokens {
		if token.Type == PromptTokenTypeText {
			builder.WriteString(token.Text)
		}
	}
	return builder.String()
}

func PromptTokensHasText(tokens []PromptToken) bool {
	for _, token := range tokens {
		if token.Type == PromptTokenTypeText && strings.TrimSpace(token.Text) != "" {
			return true
		}
	}
	return false
}

// PromptTokensHaveContent 判断提示词是否含有非空白文本或绑定到有效槽位的引用
func PromptTokensHaveContent(tokens []PromptToken, validSlots map[string]bool) bool {
	if PromptTokensHasText(tokens) {
		return true
	}
	for _, token := range tokens {
		if token.Type == PromptTokenTypeRef && validSlots[token.SlotID] {
			return true
		}
	}
	return false
}
