package generation

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
)

const mediaSniffLimit = 512

func CompilePrompt(prompt []asset.ArchivedPromptToken, inputs []MediaInput) (string, error) {
	return CompilePromptWithLabels(prompt, inputs, func(input MediaInput, number int) string {
		return fmt.Sprintf("{{%s %d}}", input.Kind, number)
	})
}

// 编号按请求中各类型的输入顺序分配，提示词中的引用顺序和重复次数不影响编号
func CompilePromptWithLabels(prompt []asset.ArchivedPromptToken, inputs []MediaInput, format func(MediaInput, int) string) (string, error) {
	labels := map[int]string{}
	counts := map[string]int{}
	var blocks []string
	for _, input := range inputs {
		switch input.Kind {
		case NodeKindText, NodeKindImage, NodeKindVideo, NodeKindAudio:
			counts[input.Kind]++
			label := format(input, counts[input.Kind])
			labels[input.SlotIndex] = label
			if input.Kind == NodeKindText {
				blocks = append(blocks, label+"\n"+strings.TrimSpace(input.Text))
			}
		}
	}
	compiled, _, err := compilePromptTokens(prompt, inputs, labels)
	if err != nil {
		return "", err
	}
	if text := strings.TrimSpace(compiled); text != "" {
		blocks = append([]string{text}, blocks...)
	}
	return strings.Join(blocks, "\n\n"), nil
}

// CompileTextPrompt 仅允许文本输入参与提示词；引用任何媒体输入返回 prompt_ref_unsupported_model
func CompileTextPrompt(prompt []asset.ArchivedPromptToken, inputs []MediaInput) (string, error) {
	compiled, referenced, err := compilePromptTokens(prompt, inputs, nil)
	if err != nil {
		return "", err
	}
	return joinCompiledPrompt(compiled, unreferencedPromptText(inputs, referenced)), nil
}

func compilePromptTokens(prompt []asset.ArchivedPromptToken, inputs []MediaInput, labels map[int]string) (string, map[int]bool, error) {
	bySlot := make(map[int]MediaInput, len(inputs))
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
				return "", nil, promptRuntimeError("prompt_ref_slot_missing", nil)
			}
			input, ok := bySlot[*token.SlotIndex]
			if !ok {
				return "", nil, promptRuntimeError("prompt_ref_input_missing", map[string]string{"slotIndex": strconv.Itoa(*token.SlotIndex)})
			}
			if labels == nil && input.Kind == NodeKindText {
				builder.WriteString(strings.TrimSpace(input.Text))
				referenced[input.SlotIndex] = true
				continue
			}
			label, ok := labels[input.SlotIndex]
			if !ok {
				return "", nil, promptRuntimeError("prompt_ref_unsupported_model", map[string]string{"slotIndex": strconv.Itoa(*token.SlotIndex)})
			}
			builder.WriteString(label)
		}
	}
	return builder.String(), referenced, nil
}

func unreferencedPromptText(inputs []MediaInput, referenced map[int]bool) string {
	parts := make([]string, 0, len(inputs))
	for _, input := range inputs {
		if input.Kind != NodeKindText || referenced[input.SlotIndex] {
			continue
		}
		if text := strings.TrimSpace(input.Text); text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n")
}

func joinCompiledPrompt(compiled, appended string) string {
	parts := make([]string, 0, 2)
	if prompt := strings.TrimSpace(compiled); prompt != "" {
		parts = append(parts, prompt)
	}
	if appended != "" {
		parts = append(parts, appended)
	}
	return strings.Join(parts, "\n")
}

func promptRuntimeError(code string, params map[string]string) error {
	return &TaskError{Code: code, Params: params, Retryable: false, Disposition: FailureNotSent}
}

// SniffMediaMIME 根据文件魔数识别受支持媒体类型，缺失魔数时回退扩展名
func SniffMediaMIME(data []byte, name string) string {
	head := data
	if len(head) > mediaSniffLimit {
		head = head[:mediaSniffLimit]
	}
	switch {
	case bytes.HasPrefix(head, []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}):
		return "image/png"
	case len(head) >= 3 && head[0] == 0xff && head[1] == 0xd8 && head[2] == 0xff:
		return "image/jpeg"
	case bytes.HasPrefix(head, []byte("GIF87a")) || bytes.HasPrefix(head, []byte("GIF89a")):
		return "image/gif"
	case len(head) >= 12 && bytes.Equal(head[0:4], []byte("RIFF")) && bytes.Equal(head[8:12], []byte("WEBP")):
		return "image/webp"
	case len(head) >= 12 && bytes.Equal(head[0:4], []byte("RIFF")) && bytes.Equal(head[8:12], []byte("WAVE")):
		return "audio/wav"
	case bytes.HasPrefix(head, []byte("fLaC")):
		return "audio/flac"
	case bytes.HasPrefix(head, []byte("OggS")):
		return "audio/ogg"
	case bytes.HasPrefix(head, []byte("ID3")) || (len(head) >= 2 && head[0] == 0xff && (head[1]&0xe0) == 0xe0 && (head[1]&0x06) != 0):
		return "audio/mpeg"
	case len(head) >= 12 && bytes.Equal(head[4:8], []byte("ftyp")):
		if bytes.Equal(head[8:12], []byte("qt  ")) {
			return "video/quicktime"
		}
		return "video/mp4"
	}
	switch strings.ToLower(filepath.Ext(strings.TrimSpace(name))) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".mp4":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".wav":
		return "audio/wav"
	case ".mp3":
		return "audio/mpeg"
	case ".flac":
		return "audio/flac"
	case ".ogg":
		return "audio/ogg"
	default:
		return ""
	}
}

// ReadMediaInput 读取并校验输入媒体字节与 MIME；所有失败均为 FailureNotSent 本地准备错误
func ReadMediaInput(ctx context.Context, input MediaInput, maxBytes int64) ([]byte, string, error) {
	if input.Open == nil {
		return nil, "", promptRuntimeError("input_unreadable", nil)
	}
	reader, err := input.Open(ctx)
	if err != nil {
		return nil, "", promptRuntimeError("input_unreadable", nil)
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, maxBytes+1))
	if err != nil {
		return nil, "", promptRuntimeError("input_unreadable", nil)
	}
	if len(data) == 0 {
		return nil, "", promptRuntimeError("input_empty", nil)
	}
	if int64(len(data)) > maxBytes {
		return nil, "", promptRuntimeError("input_too_large", map[string]string{
			"maxMiB": strconv.FormatInt(maxBytes/(1<<20), 10),
		})
	}
	mimeType := SniffMediaMIME(data, input.Name)
	if mimeType == "" || (input.Kind != "" && !strings.HasPrefix(mimeType, input.Kind+"/")) {
		return nil, "", promptRuntimeError("input_format_unsupported", nil)
	}
	return data, mimeType, nil
}
