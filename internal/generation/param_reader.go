package generation

import (
	"slices"
	"strconv"
	"sync"
)

// ParamReader 提供受控只读类型安全参数读取器；消费追踪严格限定在 Submit 阶段，ValidateExtra 使用非追踪实例
type ParamReader struct {
	declared map[string]ParamSpec
	values   map[string]string
	tracking bool

	mu         sync.Mutex
	readKeys   map[string]struct{}
	undeclared map[string]struct{}
}

// NewParamReader 构造非追踪只读读取器（专供 ValidateExtra，不计入 Submit 零死参数覆盖）
func NewParamReader(caps Capabilities, modeID string, effective map[string]string) *ParamReader {
	return newParamReader(caps, modeID, effective, false)
}

// NewTrackedParamReader 构造追踪型只读读取器（专供 Submit 与 Conformance 零死参数门禁）
func NewTrackedParamReader(caps Capabilities, modeID string, effective map[string]string) *ParamReader {
	return newParamReader(caps, modeID, effective, true)
}

func newParamReader(caps Capabilities, modeID string, effective map[string]string, tracking bool) *ParamReader {
	mode, _ := schemaMode(caps, modeID)
	declared := make(map[string]ParamSpec, len(caps.Parameters))
	for _, parameter := range caps.Parameters {
		if override, ok := mode.ParamOverrides[parameter.Key]; ok && override.Hidden {
			continue
		}
		declared[parameter.Key] = cloneParamSpec(parameter)
	}
	return &ParamReader{
		declared:   declared,
		values:     EffectiveParamValues(caps, modeID, effective),
		tracking:   tracking,
		readKeys:   map[string]struct{}{},
		undeclared: map[string]struct{}{},
	}
}

// Declared 仅作能力探查，不记录消费、也不触发未声明读取违规
func (reader *ParamReader) Declared(key string) bool {
	if reader == nil {
		return false
	}
	_, ok := reader.declared[key]
	return ok
}

func (reader *ParamReader) String(key string) (string, error) {
	if err := reader.recordRead(key); err != nil {
		return "", err
	}
	return reader.values[key], nil
}

func (reader *ParamReader) Bool(key string) (bool, error) {
	if err := reader.recordRead(key); err != nil {
		return false, err
	}
	switch reader.values[key] {
	case "true":
		return true, nil
	case "false":
		return false, nil
	default:
		return false, paramReadError("param_value_invalid", key)
	}
}

func (reader *ParamReader) Int(key string) (int, error) {
	if err := reader.recordRead(key); err != nil {
		return 0, err
	}
	parsed, err := strconv.Atoi(reader.values[key])
	if err != nil {
		return 0, paramReadError("param_value_invalid", key)
	}
	return parsed, nil
}

func (reader *ParamReader) Float64(key string) (float64, error) {
	if err := reader.recordRead(key); err != nil {
		return 0, err
	}
	parsed, err := strconv.ParseFloat(reader.values[key], 64)
	if err != nil {
		return 0, paramReadError("param_value_invalid", key)
	}
	return parsed, nil
}

func (reader *ParamReader) recordRead(key string) error {
	if reader == nil {
		return paramReadError("param_undeclared", key)
	}
	_, declared := reader.declared[key]
	reader.mu.Lock()
	defer reader.mu.Unlock()
	if !declared {
		if reader.tracking {
			reader.undeclared[key] = struct{}{}
		}
		return paramReadError("param_undeclared", key)
	}
	if reader.tracking {
		reader.readKeys[key] = struct{}{}
	}
	return nil
}

func paramReadError(code, key string) error {
	return &TaskError{Code: code, Params: map[string]string{"param": key}, Retryable: false, Disposition: FailureNotSent}
}

// UnreadKeys 返回当前模型+模式下已声明但 Submit 阶段未读取的参数键（稳定字典序）
func (reader *ParamReader) UnreadKeys() []string {
	if reader == nil {
		return nil
	}
	reader.mu.Lock()
	defer reader.mu.Unlock()
	unread := make([]string, 0, len(reader.declared))
	for key := range reader.declared {
		if _, read := reader.readKeys[key]; !read {
			unread = append(unread, key)
		}
	}
	if len(unread) == 0 {
		return nil
	}
	slices.Sort(unread)
	return unread
}

// UndeclaredReads 返回追踪阶段读取到的未声明/隐藏参数键（稳定字典序）
func (reader *ParamReader) UndeclaredReads() []string {
	if reader == nil {
		return nil
	}
	reader.mu.Lock()
	defer reader.mu.Unlock()
	if len(reader.undeclared) == 0 {
		return nil
	}
	keys := make([]string, 0, len(reader.undeclared))
	for key := range reader.undeclared {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

// ConsumedKeys 返回追踪阶段实际读取的已声明参数键（稳定字典序）
func (reader *ParamReader) ConsumedKeys() []string {
	if reader == nil {
		return nil
	}
	reader.mu.Lock()
	defer reader.mu.Unlock()
	if len(reader.readKeys) == 0 {
		return nil
	}
	keys := make([]string, 0, len(reader.readKeys))
	for key := range reader.readKeys {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}
