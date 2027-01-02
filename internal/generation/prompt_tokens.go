package generation

import (
	"slices"
	"strings"
	"unicode"

	"github.com/k-azv/kurobako/internal/platform"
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

// FormatPromptTokens 与 ParsePromptTokens 构成 @{<slot_id>} / \@{ 的无损双向编解码：
// 紧邻 @{ 前的连续反斜杠按奇偶计数（奇数表示字面 @{，偶数表示字面反斜杠后接引用），无关反斜杠原样保留
func FormatPromptTokens(tokens []PromptToken) string {
	normalized := NormalizePromptTokens(tokens)
	if len(normalized) == 0 {
		return ""
	}
	var out strings.Builder
	for i, token := range normalized {
		switch token.Type {
		case PromptTokenTypeText:
			text := token.Text
			nextIsRef := i+1 < len(normalized) && normalized[i+1].Type == PromptTokenTypeRef
			writeEscapedPromptText(&out, text, nextIsRef)
		case PromptTokenTypeRef:
			out.WriteString("@{")
			out.WriteString(token.SlotID)
			out.WriteByte('}')
		}
	}
	return out.String()
}

func writeEscapedPromptText(out *strings.Builder, text string, nextIsRef bool) {
	for i := 0; i < len(text); {
		if text[i] == '\\' {
			start := i
			for i < len(text) && text[i] == '\\' {
				i++
			}
			count := i - start
			if strings.HasPrefix(text[i:], "@{") {
				for range count*2 + 1 {
					out.WriteByte('\\')
				}
				out.WriteString("@{")
				i += 2
				continue
			}
			if i == len(text) && nextIsRef {
				for range count * 2 {
					out.WriteByte('\\')
				}
				continue
			}
			out.WriteString(text[start:i])
			continue
		}
		if strings.HasPrefix(text[i:], "@{") {
			out.WriteString(`\@{`)
			i += 2
			continue
		}
		out.WriteByte(text[i])
		i++
	}
}

func ParsePromptTokens(raw string) ([]PromptToken, error) {
	if raw == "" {
		return []PromptToken{}, nil
	}
	var (
		tokens  []PromptToken
		textBuf strings.Builder
	)
	flushText := func() {
		if textBuf.Len() == 0 {
			return
		}
		tokens = append(tokens, PromptToken{Type: PromptTokenTypeText, Text: textBuf.String()})
		textBuf.Reset()
	}
	for i := 0; i < len(raw); {
		if raw[i] == '\\' {
			start := i
			for i < len(raw) && raw[i] == '\\' {
				i++
			}
			count := i - start
			if strings.HasPrefix(raw[i:], "@{") {
				for range count / 2 {
					textBuf.WriteByte('\\')
				}
				if count%2 == 1 {
					textBuf.WriteString("@{")
					i += 2
					continue
				}
				// Even backslash count: literal backslashes flushed, proceed to parse @{<slot_id>}.
			} else {
				textBuf.WriteString(raw[start:i])
				continue
			}
		}
		if strings.HasPrefix(raw[i:], "@{") {
			closeOffset := strings.IndexByte(raw[i+2:], '}')
			if closeOffset < 0 {
				return nil, platform.NewAppError("invalid_prompt_ref_syntax", map[string]string{"reason": "unclosed"})
			}
			slotID := raw[i+2 : i+2+closeOffset]
			if slotID == "" {
				return nil, platform.NewAppError("invalid_prompt_ref_syntax", map[string]string{"reason": "empty_slot_id"})
			}
			if strings.IndexFunc(slotID, unicode.IsSpace) >= 0 {
				return nil, platform.NewAppError("invalid_prompt_ref_syntax", map[string]string{"reason": "invalid_slot_id"})
			}
			flushText()
			tokens = append(tokens, PromptToken{Type: PromptTokenTypeRef, SlotID: slotID})
			i = i + 2 + closeOffset + 1
			continue
		}
		textBuf.WriteByte(raw[i])
		i++
	}
	flushText()
	if tokens == nil {
		return []PromptToken{}, nil
	}
	return tokens, nil
}
