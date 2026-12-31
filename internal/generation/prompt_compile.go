package generation

import (
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
)

func executionPromptRefError(code string, params map[string]string) error {
	return &TaskError{Code: code, Params: params, Retryable: false}
}

// compileExecutionPrompt 按冻结槽位索引解析引用 token；文本引用原地展开，其余引用交给驱动渲染
func compileExecutionPrompt(
	prompt []asset.ArchivedPromptToken,
	inputs []ExecutionInput,
	render func(ExecutionInput) (string, error),
) (string, map[int]bool, error) {
	bySlot := make(map[int]ExecutionInput, len(inputs))
	for _, input := range inputs {
		bySlot[input.SlotIndex] = input
	}
	var builder strings.Builder
	referenced := map[int]bool{}
	for _, token := range prompt {
		switch token.Type {
		case asset.ArchivedPromptTokenTypeText:
			builder.WriteString(token.Text)
		case asset.ArchivedPromptTokenTypeRef:
			if token.SlotIndex == nil {
				return "", nil, executionPromptRefError("prompt_ref_slot_missing", nil)
			}
			input, ok := bySlot[*token.SlotIndex]
			if !ok {
				return "", nil, executionPromptRefError("prompt_ref_input_missing",
					map[string]string{"slotIndex": strconv.Itoa(*token.SlotIndex)})
			}
			if input.Kind == NodeKindText {
				builder.WriteString(strings.TrimSpace(input.Text))
				referenced[input.SlotIndex] = true
				continue
			}
			rendered, err := render(input)
			if err != nil {
				return "", nil, err
			}
			builder.WriteString(rendered)
		}
	}
	return builder.String(), referenced, nil
}
