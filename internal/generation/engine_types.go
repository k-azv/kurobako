package generation

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type TaskStatus string

const (
	TaskStatusPending          TaskStatus = "pending"
	TaskStatusSubmitting       TaskStatus = "submitting"
	TaskStatusQueued           TaskStatus = "queued"
	TaskStatusRunning          TaskStatus = "running"
	TaskStatusArchiving        TaskStatus = "archiving"
	TaskStatusUncertain        TaskStatus = "uncertain"
	TaskStatusSucceeded        TaskStatus = "succeeded"
	TaskStatusPartialSucceeded TaskStatus = "partial_succeeded"
	TaskStatusFailed           TaskStatus = "failed"
	TaskStatusCancelled        TaskStatus = "cancelled"
	TaskStatusAbandoned        TaskStatus = "abandoned"
)

type ExecutionMode string

const (
	ExecutionModeSingle      ExecutionMode = "single"
	ExecutionModeNativeBatch ExecutionMode = "native_batch"
	ExecutionModeFanout      ExecutionMode = "fanout"
)

type taskStatusClass uint8

const (
	statusActive taskStatusClass = iota + 1
	statusUncertain
	statusTerminal
)

// uncertain 仍持有节点锁，但不计入 ActiveLocalTaskCount
var taskStatuses = [...]struct {
	status TaskStatus
	class  taskStatusClass
}{
	{TaskStatusPending, statusActive},
	{TaskStatusSubmitting, statusActive},
	{TaskStatusQueued, statusActive},
	{TaskStatusRunning, statusActive},
	{TaskStatusArchiving, statusActive},
	{TaskStatusUncertain, statusUncertain},
	{TaskStatusSucceeded, statusTerminal},
	{TaskStatusPartialSucceeded, statusTerminal},
	{TaskStatusFailed, statusTerminal},
	{TaskStatusCancelled, statusTerminal},
	{TaskStatusAbandoned, statusTerminal},
}

func isTerminalStatus(status TaskStatus) bool {
	return classifyTaskStatus(status) == statusTerminal
}

func isNonTerminalTaskStatus(status string) bool {
	class := classifyTaskStatus(TaskStatus(status))
	return class == statusActive || class == statusUncertain
}

func classifyTaskStatus(status TaskStatus) taskStatusClass {
	for _, entry := range taskStatuses {
		if entry.status == status {
			return entry.class
		}
	}
	return 0
}

func nonTerminalStatusList() string {
	return taskStatusSQL(statusActive, statusUncertain)
}

func candidateStatusList() string {
	quoted := make([]string, 0, len(taskStatuses)-1)
	for _, entry := range taskStatuses {
		if entry.status == TaskStatusPartialSucceeded {
			continue
		}
		quoted = append(quoted, "'"+string(entry.status)+"'")
	}
	return strings.Join(quoted, ",")
}

func taskStatusSQL(classes ...taskStatusClass) string {
	quoted := make([]string, 0, len(taskStatuses))
	for _, entry := range taskStatuses {
		if len(classes) == 0 || slicesContains(classes, entry.class) {
			quoted = append(quoted, "'"+string(entry.status)+"'")
		}
	}
	return strings.Join(quoted, ",")
}

func slicesContains(classes []taskStatusClass, target taskStatusClass) bool {
	for _, class := range classes {
		if class == target {
			return true
		}
	}
	return false
}

type SubmitEvidence string

const (
	SubmitEvidenceNotSent   SubmitEvidence = "not_sent"
	SubmitEvidenceRejected  SubmitEvidence = "rejected"
	SubmitEvidenceAccepted  SubmitEvidence = "accepted"
	SubmitEvidenceAmbiguous SubmitEvidence = "ambiguous"
)

func validSubmitEvidence(evidence SubmitEvidence) bool {
	switch evidence {
	case SubmitEvidenceNotSent, SubmitEvidenceRejected, SubmitEvidenceAccepted, SubmitEvidenceAmbiguous:
		return true
	default:
		return false
	}
}

type TaskAllowedAction string

const (
	TaskActionWithdraw     TaskAllowedAction = "withdraw"
	TaskActionCancel       TaskAllowedAction = "cancel"
	TaskActionStop         TaskAllowedAction = "stop"
	TaskActionRefresh      TaskAllowedAction = "refresh"
	TaskActionAbandon      TaskAllowedAction = "abandon"
	TaskActionRetryFailed  TaskAllowedAction = "retry_failed"
	TaskActionRetry        TaskAllowedAction = "retry"
	TaskActionOpenSettings TaskAllowedAction = "open_settings"
)

const (
	CodeProviderMissing            = "provider_missing"
	CodeLocalQueuedInterrupted     = "local_queued_interrupted"
	CodeTextStreamInterrupted      = "text_stream_interrupted"
	CodeTextInterruptedOnRestart   = "text_interrupted_on_restart"
	CodeSubmitInterruptedUncertain = "submit_interrupted_uncertain"
	CodeExecutionDriverUnavailable = "execution_driver_unavailable"
	CodeDirectOutputURLExpired     = "direct_output_url_expired"
	CodeInvalidOutputMedia         = "invalid_output_media"
	CodeSyncArchiveInterrupted     = "sync_archive_interrupted"
	CodeBatchOutputShortfall       = "batch_output_shortfall"
)

const (
	codeProviderUnavailable  = "provider_unavailable"
	codeTaskStateWriteFailed = "task_state_write_failed"
	codeSyncArchiveFailed    = "sync_archive_failed"
	codeRemoteTaskFailed     = "remote_task_failed"
	codeRemoteTaskNotFound   = "remote_task_not_found"
	codeCancelTimeout        = "cancel_timeout"
)

type CandidateSummary struct {
	ID             string              `json:"id"`
	CandidateIndex int                 `json:"candidate_index"`
	Status         TaskStatus          `json:"status"`
	SubmitEvidence SubmitEvidence      `json:"submit_evidence"`
	AllowedActions []TaskAllowedAction `json:"allowed_actions"`
	Progress       float64             `json:"progress"`
	ErrorCode      string              `json:"error_code"`
	ErrorParams    map[string]string   `json:"error_params"`
	OutputAssetID  string              `json:"output_asset_id"`
	VersionID      string              `json:"version_id"`
	VersionNumber  int                 `json:"version_number"`
	CreatedAt      int64               `json:"created_at"`
	UpdatedAt      int64               `json:"updated_at"`
	FinishedAt     int64               `json:"finished_at"`
}

type CandidateRecord struct {
	CandidateSummary
	TaskID        string
	RemoteTaskID  string
	RemoteMeta    PersistedRemoteMeta
	NextPollAt    int64
	PollFailCount int
}

func (record CandidateRecord) HasRemoteLocator() bool {
	if strings.TrimSpace(record.RemoteTaskID) != "" {
		return true
	}
	return record.RemoteMeta.DirectOutput != nil && strings.TrimSpace(record.RemoteMeta.DirectOutput.URL) != ""
}

type TaskSummary struct {
	ID               string              `json:"id"`
	ProjectID        string              `json:"project_id"`
	NodeID           string              `json:"node_id"`
	NodeKind         string              `json:"node_kind"`
	ProviderID       string              `json:"provider_id"`
	ModelID          string              `json:"model_id"`
	Status           TaskStatus          `json:"status"`
	SubmitEvidence   SubmitEvidence      `json:"submit_evidence"`
	CancelCapability CancelCapability    `json:"cancel_capability"`
	AllowedActions   []TaskAllowedAction `json:"allowed_actions"`
	ProtectedMode    bool                `json:"protected_mode"`
	RequestedCount   int                 `json:"requested_count"`
	ExecutionMode    ExecutionMode       `json:"execution_mode"`
	SucceededCount   int                 `json:"succeeded_count"`
	FailedCount      int                 `json:"failed_count"`
	CancelledCount   int                 `json:"cancelled_count"`
	UncertainCount   int                 `json:"uncertain_count"`
	AdoptedVersionID string              `json:"adopted_version_id"`
	Candidates       []CandidateSummary  `json:"candidates"`
	RemoteTaskID     string              `json:"remote_task_id"`
	Progress         float64             `json:"progress"`
	FinishReason     string              `json:"finish_reason"`
	ErrorCode        string              `json:"error_code"`
	ErrorParams      map[string]string   `json:"error_params"`
	OutputAssetID    string              `json:"output_asset_id"`
	CreatedAt        int64               `json:"created_at"`
	UpdatedAt        int64               `json:"updated_at"`
	FinishedAt       int64               `json:"finished_at"`
}

type CancelTaskResult struct {
	Outcome CancelOutcome `json:"outcome"`
	Task    TaskSummary   `json:"task"`
}

type ExecutionSnapshot struct {
	Version          int                         `json:"version"`
	ProviderID       string                      `json:"provider_id"`
	ProviderKind     string                      `json:"provider_kind"`
	PresetID         string                      `json:"preset_id,omitempty"`
	SiteID           string                      `json:"site_id,omitempty"`
	EffectiveBaseURL string                      `json:"effective_base_url"`
	ModelID          string                      `json:"model_id"`
	Binding          string                      `json:"binding"`
	NodeKind         string                      `json:"node_kind"`
	InputMode        string                      `json:"input_mode"`
	Params           map[string]string           `json:"params"`
	Prompt           []asset.ArchivedPromptToken `json:"prompt,omitempty"`
	Inputs           []FrozenInputDescriptor     `json:"inputs,omitempty"`
	CancelCapability CancelCapability            `json:"cancel_capability"`
	RequestedCount   int                         `json:"requested_count,omitempty"`
	ExecutionMode    ExecutionMode               `json:"execution_mode,omitempty"`
	UploadPurposes   []string                    `json:"upload_purposes,omitempty"`
	AllowedAuthHosts []string                    `json:"allowed_auth_hosts,omitempty"`
	LLMCapabilities  *FrozenLLMCapabilities      `json:"llm_capabilities,omitempty"`
}

type FrozenInputDescriptor struct {
	SlotIndex    int    `json:"slot_index"`
	Role         string `json:"role"`
	Kind         string `json:"kind"`
	Name         string `json:"name,omitempty"`
	AssetID      string `json:"asset_id,omitempty"`
	BlobID       string `json:"blob_id,omitempty"`
	MIMEType     string `json:"mime_type,omitempty"`
	TextBody     string `json:"text_body,omitempty"`
	SourceNodeID string `json:"source_node_id,omitempty"`
}

type FrozenLLMCapabilities struct {
	SupportsReasoning bool   `json:"supports_reasoning"`
	SupportsImages    bool   `json:"supports_images"`
	MaxOutputTokens   int    `json:"max_output_tokens,omitempty"`
	ReasoningModelID  string `json:"reasoning_model_id,omitempty"`
}

type PersistedRemoteMeta struct {
	HandleMeta   map[string]string      `json:"handle_meta,omitempty"`
	DirectOutput *PersistedDirectOutput `json:"direct_output,omitempty"`
}

type PersistedDirectOutput struct {
	URL              string   `json:"url"`
	Name             string   `json:"name,omitempty"`
	MIMEType         string   `json:"mime_type,omitempty"`
	AllowedAuthHosts []string `json:"allowed_auth_hosts,omitempty"`
}

type TaskRecord struct {
	TaskSummary
	InputMode     string
	Prompt        []asset.ArchivedPromptToken
	ParamsJSON    string
	Snapshot      ExecutionSnapshot
	RemoteMeta    PersistedRemoteMeta
	NextPollAt    int64
	PollFailCount int
	Candidates    []CandidateRecord
}

func (record TaskRecord) HasRemoteLocator() bool {
	for _, candidate := range record.Candidates {
		if candidate.HasRemoteLocator() {
			return true
		}
	}
	return false
}

// ActionProjectionContext 统一承载任务级与候选级 AllowedActions 投影所需的运行态上下文
type ActionProjectionContext struct {
	ProtectedMode   bool
	TextStopEnabled bool
	ProviderExists  bool
	NodeLocked      bool
}

// ProjectAllowedActions 是全仓唯一的任务级 AllowedActions 权威投影入口
func ProjectAllowedActions(task TaskRecord, pctx ActionProjectionContext) []TaskAllowedAction {
	if task.NodeKind == NodeKindText {
		switch task.Status {
		case TaskStatusPending:
			return []TaskAllowedAction{TaskActionWithdraw}
		case TaskStatusRunning:
			if pctx.TextStopEnabled {
				return []TaskAllowedAction{TaskActionStop}
			}
			return []TaskAllowedAction{}
		default:
			return []TaskAllowedAction{}
		}
	}
	return projectMediaTaskAllowedActions(task, pctx)
}

type EngineTestHooks struct {
	OnTaskClaimed          func(ctx context.Context, taskID, providerID string)
	OnStreamBatchPublished func(TextStreamEvent)
	OnBeforeAmbiguousWrite func(ctx context.Context, taskID string)
	OnBeforeSubmitHTTP     func(ctx context.Context, taskID string)
	OnBeforeArchiveCommit  func(ctx context.Context, taskID string)
}

type EngineOptions struct {
	GlobalSlotLimit        int
	PerProviderSlotLimit   int
	MaxPollWorkers         int
	Now                    func() time.Time
	After                  func(time.Duration) <-chan time.Time
	TextBatchInterval      time.Duration
	TextStreamTimeout      time.Duration
	CancelVerifyWindow     time.Duration
	PollMaxFailCount       int
	DownloadAttemptTimeout time.Duration
	Hooks                  *EngineTestHooks
}

// APIKey 不得写入任务记录或通知
type Connection struct {
	ProviderID string
	PresetID   string
	SiteID     string
	Protocol   string
	BaseURL    string
	APIKey     string
	ModelID    string
	Client     *http.Client
}

// Fingerprint 计算基于有效 BaseURL 与 APIKey 的长度前缀 SHA-256 指纹（用于缓存防串写与预上传缓存键）
func (connection Connection) Fingerprint() string {
	baseURL := strings.TrimRight(strings.TrimSpace(connection.BaseURL), "/")
	hash := sha256.New()
	for _, part := range []string{baseURL, connection.APIKey} {
		_, _ = fmt.Fprintf(hash, "%d:%s\n", len(part), part)
	}
	return hex.EncodeToString(hash.Sum(nil))
}

type ExecutionInput struct {
	SlotIndex int
	Role      string
	Kind      string
	Name      string
	AssetID   string
	BlobID    string
	Text      string
	Open      func(context.Context) (io.ReadCloser, error)
}

type RemoteStatus string

const (
	RemoteStatusQueued    RemoteStatus = "queued"
	RemoteStatusRunning   RemoteStatus = "running"
	RemoteStatusCompleted RemoteStatus = "completed"
	RemoteStatusFailed    RemoteStatus = "failed"
	RemoteStatusCancelled RemoteStatus = "cancelled"
	RemoteStatusNotFound  RemoteStatus = "not_found"
	RemoteStatusUnknown   RemoteStatus = "unknown"
)

type ErrorDisposition uint8

const (
	// FailureUnknown 语义模糊（如发包中途网络中断/超时/5xx），Submit 阶段保持 ambiguous 转 uncertain，绝不自动重发
	FailureUnknown ErrorDisposition = iota
	// FailureNotSent 严格发生于出站网络包发出之前（本地读盘/嗅探/编码/地址缺失），引擎可安全回落 failed(not_sent)
	FailureNotSent
	// FailureRejected 远端明确拒收（非模糊 4xx 或 HTTP 200 业务错），引擎落盘 failed(rejected)
	FailureRejected
	// FailureFileExpired 远端明确拒收预上传文件引用已过期，引擎清该条缓存并单次重传重提
	FailureFileExpired
	// FailureDirectURLExpired 同步直出下载 URL 返回 403/404/410 已过期，立即落盘 failed(direct_output_url_expired)
	FailureDirectURLExpired
)

type TaskError struct {
	Code        string            `json:"code"`
	Params      map[string]string `json:"params,omitempty"`
	Retryable   bool              `json:"retryable"`
	Disposition ErrorDisposition  `json:"-"`
	RetryAfter  time.Duration     `json:"-"`
}

func (operationErr *TaskError) Error() string {
	if operationErr == nil {
		return ""
	}
	return operationErr.Code
}

type FrozenInput struct {
	SlotIndex    int
	Role         string
	Kind         string
	Name         string
	AssetID      string
	BlobID       string
	SourceNodeID string
}

type TaskSubmission struct {
	ProjectID      string
	NodeID         string
	NodeKind       string
	ProviderID     string
	ModelID        string
	InputMode      string
	Prompt         []asset.ArchivedPromptToken
	Params         map[string]string
	Inputs         []FrozenInput
	CandidateCount int
	PreStatements  []sqlite.Statement
	PendingAssets  map[string]asset.AssetRecord
}

type MediaOutcome struct {
	ProjectID       string
	NodeID          string
	NodeKind        string
	VersionID       string
	OutputAssetID   string
	OutputProjectID string
	OutputKind      string
	AdoptAsCurrent  bool
}

type MediaOutcomePlan struct {
	Statements      []sqlite.Statement
	ArchiveBaseName string
	VersionNumber   int
	Changes         []platform.Change
}

type TextOutcome struct {
	ProjectID string
	NodeID    string
	Body      string
}

type TextOutcomePlan struct {
	Statements    []sqlite.Statement
	OutputAssetID string
	Changes       []platform.Change
	Overwrite     TextOverwriteSnapshot
}

type TextOverwriteSnapshot struct {
	ProjectID             string
	NodeID                string
	HadPrevNonEmptyBody   bool
	PrevAssetID           string
	PrevTextBody          string
	PrevSelectedVersionID string
	PrevTypeLocked        bool
	NextAssetID           string
	NextTextBody          string
	NextSelectedVersionID string
	NextTypeLocked        bool
}

// TextOverwriteUndoCoordinator 在 Level 0 项目撤销串行边界内执行终态正文提交，并在释放 taskMu 与 WithWrite 后登记撤销记录
type TextOverwriteUndoCoordinator interface {
	WithProjectExecLock(projectID string, fn func(record func(TextOverwriteSnapshot)) error) error
}

// 仅在调用方已持有 Store.WithWrite 时调用：只为该事务构建语句，不得自行开启事务或发布通知
type OutcomeStatementBuilder interface {
	BuildMediaOutcomeStatements(context.Context, MediaOutcome) (MediaOutcomePlan, error)
	BuildTextOutcomeStatements(context.Context, TextOutcome) (TextOutcomePlan, error)
}

// RetryNodeVerifier 在调用方已持有 Store.WithWrite 时跨模块校验重试目标节点的存在性、项目归属与类型一致性
type RetryNodeVerifier interface {
	VerifyRetryTargetNode(ctx context.Context, projectID, nodeID, expectedKind string) error
}

var (
	ErrNodeLocked                   = platform.NewAppError("node_locked", nil)
	ErrExecutionDriverUnavailable   = platform.NewAppError(CodeExecutionDriverUnavailable, nil)
	ErrTaskNotFound                 = platform.NewAppError("task_not_found", nil)
	ErrTaskStateConflict            = platform.NewAppError("task_state_conflict", nil)
	ErrTaskEngineNotStarted         = platform.NewAppError("task_engine_not_started", nil)
	ErrTaskEnginePaused             = platform.NewAppError("task_engine_paused", nil)
	ErrModelDisabled                = platform.NewAppError("model_disabled", nil)
	ErrOutcomeBuilderUnavailable    = errors.New("generation: outcome builder unavailable")
	ErrRetryNodeVerifierUnavailable = errors.New("generation: retry node verifier unavailable")
)
