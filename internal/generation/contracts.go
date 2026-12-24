package generation

import (
	"context"
	"io"
	"iter"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
)

type MediaInput struct {
	SlotIndex   int
	Role        string
	Kind        string // text | image | video | audio
	Name        string
	BlobID      string
	Text        string
	UploadedRef string // 仅由调度引擎在 Submit 前通过 FileUploader 填充（如 mm_file://<id>）
	Open        func(context.Context) (io.ReadCloser, error)
}

// SubmitRequest 暴露受控只读 ParamReader；协议不得持有裸参数 map
type SubmitRequest struct {
	ModelID   string                      // 实际发往远端的模型 ID（Same as 场景下为用户自定义模型名）
	InputMode string                      // 选定输入模式 ID
	Prompt    []asset.ArchivedPromptToken // 冻结结构化提示词 token
	Params    *ParamReader                // 受控只读追踪参数读取器
	Inputs    []MediaInput                // 已冻结（且按需预上传）的参考输入
	Count     int                         // native_batch 时为 requested_count，其余为 1
}

type DirectOutput struct {
	Body             io.ReadCloser // 同步内存字节流（与 URL 二选一；由引擎负责 defer Close）
	URL              string        // 同步直出产物下载 URL（与 Body 二选一；Submit 严禁在内部下载，交由引擎同事务落盘 archiving）
	Name             string
	MIMEType         string
	AllowedAuthHosts []string // 仅同源或白名单厂商域名允许带凭据，第三方 CDN 留空
}

type DirectOutputItem struct {
	Index  int
	Direct *DirectOutput
	Error  *TaskError
}

// RemoteHandle 纯持久化远端任务身份，不携带瞬态调度字段
type RemoteHandle struct {
	ID   string            `json:"id"`
	Meta map[string]string `json:"meta,omitempty"`
}

type SubmitOutcome struct {
	Direct        *DirectOutput      // 同步直出（单输出快捷返回）
	DirectItems   []DirectOutputItem // 同步直出多条候选（含单条错误或不足数槽位）
	Remote        *RemoteHandle      // 异步句柄
	InitialStatus RemoteStatus       // 异步初始态（空值默认 RemoteStatusQueued）
	NextPollAfter time.Duration      // 瞬态首次轮询间隔（<=0 走引擎默认 2s→3s→5s 阶梯）
}

type MediaProtocolSpec struct {
	Namespace          string
	NamespaceName      string
	ProtocolID         string
	DisplayName        string
	EndpointPath       string
	NodeKind           string // video | image | audio
	MaxNativeBatch     int    // <=1 表示仅支持单输出
	CommonCapabilities Capabilities
	UploadSupport      []UploadRequirement
	AllowedAuthHosts   []string
}

// MediaProtocol 最小执行核心：Submit 严禁触碰 FileUploader、预上传缓存与 submit_evidence
type MediaProtocol interface {
	Spec() MediaProtocolSpec
	Submit(ctx context.Context, conn Connection, req SubmitRequest) (SubmitOutcome, error)
}

type PollResult struct {
	Status        RemoteStatus
	Progress      float64
	UpdatedMeta   map[string]string
	NextPollAfter time.Duration // 瞬态下次轮询间隔（<=0 走引擎默认阶梯）
	Error         *TaskError
}

type ArtifactStream struct {
	Body     io.ReadCloser
	Name     string
	MIMEType string
}

// AsyncPoller 提供无状态状态轮询与产物下载；返回的 Body 由调度引擎统一 defer Close
type AsyncPoller interface {
	Poll(ctx context.Context, conn Connection, handle RemoteHandle) (PollResult, error)
	Download(ctx context.Context, conn Connection, handle RemoteHandle) (*ArtifactStream, error)
}

type CancelCapability string

const (
	CancelCapabilityNone       CancelCapability = "none"
	CancelCapabilityQueuedOnly CancelCapability = "queued_only"
	CancelCapabilityActive     CancelCapability = "active"
)

type CancelOutcome string

const (
	CancelOutcomeCancelled          CancelOutcome = "cancelled"
	CancelOutcomeAccepted           CancelOutcome = "accepted"
	CancelOutcomeAlreadyCompleted   CancelOutcome = "already_completed"
	CancelOutcomeUnsupportedInState CancelOutcome = "unsupported_in_state"
)

type CancelResponse struct {
	Outcome      CancelOutcome
	RemoteStatus RemoteStatus
	Progress     float64
	UpdatedMeta  map[string]string
	Error        *TaskError
}

// TaskCanceller 声明三值取消能力与四态取消核验结果
type TaskCanceller interface {
	CancelCapability() CancelCapability
	Cancel(ctx context.Context, conn Connection, handle RemoteHandle) (CancelResponse, error)
}

// DynamicOptionSource 4 参通用动态选项拉取
type DynamicOptionSource interface {
	ListOptions(ctx context.Context, conn Connection, modelID, paramKey string) ([]ParamOption, error)
}

type ProbeStatus string

const (
	ProbeStatusPassed      ProbeStatus = "passed"
	ProbeStatusFailed      ProbeStatus = "failed"
	ProbeStatusUnsupported ProbeStatus = "unsupported"
)

type ProbeSpec struct {
	ProbeKey string
	Label    string
}

type ProbeResult struct {
	Status ProbeStatus
	Error  error
}

// Prober 免费只读连通探针；ProbeKey 供账号级去重并发
type Prober interface {
	ProbeSpec() ProbeSpec
	Ping(ctx context.Context, conn Connection) ProbeResult
}

// ExtraValidationRequest 跨输入/多参数/上传前置条件高阶校验；Params 必为非追踪只读 ParamReader
type ExtraValidationRequest struct {
	ModelID         string
	InputMode       string
	Prompt          []PromptToken
	Params          *ParamReader
	Inputs          []Input
	ForSubmit       bool
	HasFileUploader func(purpose string) bool
}

// ExtraValidator 承载协议自定义高阶校验；其参数读取不计入 Submit 零死参数覆盖
type ExtraValidator interface {
	ValidateExtra(ctx context.Context, req ExtraValidationRequest) []ValidationIssue
}

type DiscoveredModel struct {
	ModelID     string `json:"model_id"`
	DisplayName string `json:"display_name,omitempty"`
	NodeKind    string `json:"node_kind"`
	Binding     string `json:"binding"`
}

type DiscoverResult struct {
	Models   []DiscoveredModel
	Complete bool
}

// ModelDiscoverer 严禁把不完整结果误标为 Complete
type ModelDiscoverer interface {
	DiscoverModels(ctx context.Context, conn Connection) (DiscoverResult, error)
}

type FileUploadInput struct {
	BlobID   string
	Kind     string // image | video | audio
	Name     string
	Purpose  string
	MaxBytes int64
	Open     func(context.Context) (io.ReadCloser, error)
}

// FileUploader 与 Prober / ModelDiscoverer 平级，仅由调度引擎在 Submit 前协调
type FileUploader interface {
	SupportsPurpose(purpose string) bool
	Upload(ctx context.Context, conn Connection, input FileUploadInput) (string, error)
	// Invalidate 仅当缓存中当前条目等于 expectedRef（或 expectedRef 为空）时才删除，防止迟到过期响应误删新引用
	Invalidate(ctx context.Context, conn Connection, blobID, purpose, expectedRef string) error
}

type ReasoningEffort string

const (
	ReasoningEffortOff     ReasoningEffort = "off"
	ReasoningEffortMinimal ReasoningEffort = "minimal"
	ReasoningEffortLow     ReasoningEffort = "low"
	ReasoningEffortMedium  ReasoningEffort = "medium"
	ReasoningEffortHigh    ReasoningEffort = "high"
	ReasoningEffortXHigh   ReasoningEffort = "xhigh"
	ReasoningEffortMax     ReasoningEffort = "max"
)

var AllReasoningEfforts = []ReasoningEffort{
	ReasoningEffortOff,
	ReasoningEffortMinimal,
	ReasoningEffortLow,
	ReasoningEffortMedium,
	ReasoningEffortHigh,
	ReasoningEffortXHigh,
	ReasoningEffortMax,
}

type TextImageAttachment struct {
	MIMEType string // image/png | image/jpeg | image/gif | image/webp
	Data     []byte
}

type LLMMessage struct {
	Role   string // system | user | assistant
	Text   string
	Images []TextImageAttachment
}

// LLMRequest 严格不含 Temperature / TopP；显式用 ReasoningEnabled + ReasoningEffort 区分关闭思考与关闭档位
type LLMRequest struct {
	ModelID          string
	ReasoningModelID string // 决定推理参数格式的模型身份，为空时协议层回退 ModelID
	Messages         []LLMMessage
	ReasoningEnabled bool
	ReasoningEffort  ReasoningEffort
	MaxOutputTokens  int // <=0 时协议层执行安全兜底（如 Anthropic 16384）
}

type StreamEventKind string

const (
	EventTextDelta      StreamEventKind = "text_delta"
	EventReasoningDelta StreamEventKind = "reasoning_delta"
	EventKeepalive      StreamEventKind = "keepalive"
	EventDone           StreamEventKind = "done"
)

type FinishReason string

const (
	FinishReasonStop          FinishReason = "stop"
	FinishReasonLength        FinishReason = "length"
	FinishReasonContentFilter FinishReason = "content_filter"
	FinishReasonToolCalls     FinishReason = "tool_calls"
	FinishReasonOther         FinishReason = "other"
)

type TokenUsage struct {
	InputTokens     int `json:"input_tokens,omitempty"`
	OutputTokens    int `json:"output_tokens,omitempty"`
	ReasoningTokens int `json:"reasoning_tokens,omitempty"`
}

type StreamEvent struct {
	Kind         StreamEventKind
	Text         string
	Reasoning    string
	FinishReason FinishReason
	Usage        *TokenUsage
}

type LLMProtocolSpec struct {
	ProtocolID  string // openai_chat | openai_responses | anthropic_messages | google_gemini
	DisplayName string
}

// LLMProtocol 独立文本流式接口，支持按需断言 Prober 可选接口
type LLMProtocol interface {
	Spec() LLMProtocolSpec
	Stream(ctx context.Context, conn Connection, req LLMRequest) iter.Seq2[StreamEvent, error]
}

type TextCatalogSource string

const (
	TextCatalogSourceEmbedded TextCatalogSource = "embedded"
	TextCatalogSourceOnline   TextCatalogSource = "online"
)

type TextModelReference struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type TextModelMetadata struct {
	CanonicalID      string
	DisplayName      string
	Vision           bool
	Reasoning        bool
	SupportedEfforts []ReasoningEffort
	DefaultEffort    ReasoningEffort
	MaxOutputTokens  int
	DefaultProtocol  string
}

// TextMetadataLookup 由 llm 子包向 Registry 注册，避免核心根包反向导入 llm 包
type TextMetadataLookup interface {
	LookupTextModel(modelID string) (TextModelMetadata, bool)
	// LookupExactTextModel 仅按规范 ID 精确查询（去除空白与大小写折叠，不做去前缀或归一化），与当前索引来源原子返回
	LookupExactTextModel(canonicalID string) (TextModelMetadata, TextCatalogSource, bool)
	// ListTextModelReferences 返回按 strings.ToLower(ID) 排序的防御性拷贝
	ListTextModelReferences() []TextModelReference
}
