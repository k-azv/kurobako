package minimax

import (
	"fmt"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
)

type Options struct {
	DataDir string
	Now     func() time.Time
}

// Register 单点注册 MiniMax 六套媒体协议、全部内置媒体模型与预设，不注册文本 LLM 协议
func Register(reg *generation.Registry, opts Options) error {
	if reg == nil {
		return fmt.Errorf("minimax: registry is required")
	}
	protocols := []generation.MediaProtocol{
		&videoV1Protocol{},
		&videoV2Protocol{},
		&imageProtocol{},
		&imageV1Protocol{},
		&ttsProtocol{},
		&musicProtocol{},
	}
	for _, protocol := range protocols {
		if err := reg.RegisterMediaProtocol(protocol); err != nil {
			return err
		}
	}
	for _, model := range builtinMediaModels() {
		if err := reg.RegisterBuiltinMediaModel(model); err != nil {
			return err
		}
	}
	return reg.RegisterPreset(presetDefinition(opts))
}
