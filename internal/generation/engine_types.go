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
	TaskStatusPending    TaskStatus = "pending"
	TaskStatusSubmitting TaskStatus = "submitting"
	TaskStatusQueued     TaskStatus = "queued"
	TaskStatusRunning    TaskStatus = "running"
	TaskStatusArchiving  TaskStatus = "archiving"
	TaskStatusUncertain  TaskStatus = "uncertain"
	TaskStatusSucceeded  TaskStatus = "succeeded"
	TaskStatusFailed     TaskStatus = "failed"
	TaskStatusCancelled  TaskStatus = "cancelled"
	TaskStatusAbandoned  TaskStatus = "abandoned"
)

type TaskTargetKind string

const (
	TaskTargetNode    TaskTargetKind = "node"
	TaskTargetDerived TaskTargetKind = "derived"
)

type TaskDriverKind string

const (
	TaskDriverCloud TaskDriverKind = "cloud"
	TaskDriverLocal TaskDriverKind = "local"
)

const (
	MaxCandidateCount = 4
	minCandidateCount = 1

	DefaultRecentCompletedUnitLimit = 10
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

func terminalStatusList() string {
	return taskStatusSQL(statusTerminal)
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
	CodeLocalTranscodeFailed       = "local_transcode_failed"
)

const (
	codeProviderUnavailable  = "provider_unavailable"
	codeTaskStateWriteFailed = "task_state_write_failed"
	codeSyncArchiveFailed    = "sync_archive_failed"
	codeRemoteTaskFailed     = "remote_task_failed"
	codeRemoteTaskNotFound   = "remote_task_not_found"
	codeCancelTimeout        = "cancel_timeout"
)

type TaskSummary struct {
	ID                  string              `json:"id"`
	ProjectID           string              `json:"project_id"`
	NodeID              string              `json:"node_id"`
	NodeKind            string              `json:"node_kind"`
	TargetKind          TaskTargetKind      `json:"target_kind"`
	DriverKind          TaskDriverKind      `json:"driver_kind"`
	Operation           string              `json:"operation"`
	SourceNodeID        string              `json:"source_node_id"`
	DerivedParamsJSON   string              `json:"derived_params_json"`
	OutputNodeID        string              `json:"output_node_id"`
	BatchID             string              `json:"batch_id"`
	BatchIndex          int                 `json:"batch_index"`
	ProviderID          string              `json:"provider_id"`
	ModelID             string              `json:"model_id"`
	Status              TaskStatus          `json:"status"`
	SubmitEvidence      SubmitEvidence      `json:"submit_evidence"`
	CancelCapability    CancelCapability    `json:"cancel_capability"`
	AllowedActions      []TaskAllowedAction `json:"allowed_actions"`
	BatchAllowedActions []TaskAllowedAction `json:"batch_allowed_actions,omitempty"`
	ProtectedMode       bool                `json:"protected_mode"`
	RemoteTaskID        string              `json:"remote_task_id"`
	Progress            float64             `json:"progress"`
	FinishReason        string              `json:"finish_reason"`
	ErrorCode           string              `json:"error_code"`
	ErrorParams         map[string]string   `json:"error_params"`
	OutputAssetID       string              `json:"output_asset_id"`
	VersionID           string              `json:"version_id"`
	VersionNumber       int                 `json:"version_number"`
	CreatedAt           int64               `json:"created_at"`
	UpdatedAt           int64               `json:"updated_at"`
	FinishedAt          int64               `json:"finished_at"`
	HiddenAt            int64               `json:"hidden_at"`
}

type ProjectTasksSnapshot struct {
	ListTasks       []TaskSummary `json:"list_tasks"`
	NodeLatestTasks []TaskSummary `json:"node_latest_tasks"`
}

type BatchMemberError struct {
	TaskID string            `json:"task_id"`
	Code   string            `json:"code"`
	Params map[string]string `json:"params,omitempty"`
}

type BatchControlResult struct {
	BatchID string             `json:"batch_id"`
	Tasks   []TaskSummary      `json:"tasks"`
	Errors  []BatchMemberError `json:"errors,omitempty"`
}

type BatchCancelResult struct {
	BatchID string             `json:"batch_id"`
	Outcome CancelOutcome      `json:"outcome"`
	Tasks   []TaskSummary      `json:"tasks"`
	Errors  []BatchMemberError `json:"errors,omitempty"`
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
	UploadPurposes   []string                    `json:"upload_purposes,omitempty"`
	AllowedAuthHosts []string                    `json:"allowed_auth_hosts,omitempty"`
	LLMCapabilities  *FrozenLLMCapabilities      `json:"llm_capabilities,omitempty"`
	Local            *FrozenLocalSnapshot        `json:"local,omitempty"`
	SkipUndo         bool                        `json:"skip_undo,omitempty"`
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
	InputMode       string
	Prompt          []asset.ArchivedPromptToken
	ParamsJSON      string
	Snapshot        ExecutionSnapshot
	RemoteMeta      PersistedRemoteMeta
	NextPollAt      int64
	PollFailCount   int
	HasDirectOutput bool
}

func (record TaskRecord) HasRemoteLocator() bool {
	if strings.TrimSpace(record.RemoteTaskID) != "" {
		return true
	}
	if record.HasDirectOutput {
		return true
	}
	return record.RemoteMeta.DirectOutput != nil && strings.TrimSpace(record.RemoteMeta.DirectOutput.URL) != ""
}

// ActionProjectionContext 统一承载扁平任务 AllowedActions 投影所需的运行态上下文
type ActionProjectionContext struct {
	ProtectedMode         bool
	TextStopEnabled       bool
	ProviderExists        bool
	NodeLocked            bool
	PendingBatchCoalesced bool
	LocalRunnerAvailable  bool
}

func taskCancelable(record TaskRecord) bool {
	if strings.TrimSpace(record.RemoteTaskID) == "" {
		return false
	}
	switch record.Status {
	case TaskStatusQueued:
		return record.CancelCapability == CancelCapabilityQueuedOnly || record.CancelCapability == CancelCapabilityActive
	case TaskStatusRunning:
		return record.CancelCapability == CancelCapabilityActive
	default:
		return false
	}
}

func taskAllowsRetry(task TaskRecord, pctx ActionProjectionContext) bool {
	if task.Status != TaskStatusFailed {
		return false
	}
	if task.TargetKind != TaskTargetDerived && pctx.NodeLocked {
		return false
	}
	if task.DriverKind == TaskDriverLocal {
		return pctx.LocalRunnerAvailable
	}
	return !pctx.ProtectedMode && pctx.ProviderExists
}

// ProjectAllowedActions 是全仓唯一的任务级 AllowedActions 权威投影入口
func ProjectAllowedActions(task TaskRecord, pctx ActionProjectionContext) []TaskAllowedAction {
	if isTerminalStatus(task.Status) {
		if taskAllowsRetry(task, pctx) {
			return []TaskAllowedAction{TaskActionRetry}
		}
		return []TaskAllowedAction{}
	}
	if task.DriverKind == TaskDriverLocal {
		switch task.Status {
		case TaskStatusPending:
			return []TaskAllowedAction{TaskActionWithdraw}
		case TaskStatusQueued, TaskStatusRunning:
			return []TaskAllowedAction{TaskActionCancel}
		default:
			return []TaskAllowedAction{}
		}
	}
	if task.NodeKind == NodeKindText {
		switch task.Status {
		case TaskStatusPending:
			if pctx.ProtectedMode {
				return []TaskAllowedAction{TaskActionOpenSettings, TaskActionWithdraw}
			}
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
	if task.Status == TaskStatusPending {
		actions := make([]TaskAllowedAction, 0, 2)
		if task.DriverKind != TaskDriverLocal && pctx.ProtectedMode {
			actions = append(actions, TaskActionOpenSettings)
		}
		// 支持原生多输出的批次尚有 >=2 个 pending 兄弟时禁止单条拆分撤回，仅允许 WithdrawBatch 原子撤回
		if !pctx.PendingBatchCoalesced {
			actions = append(actions, TaskActionWithdraw)
		}
		return actions
	}
	suspended := task.DriverKind != TaskDriverLocal && (pctx.ProtectedMode || task.ErrorCode == CodeProviderMissing)
	actions := make([]TaskAllowedAction, 0, 3)
	switch task.Status {
	case TaskStatusSubmitting:
		if suspended {
			return []TaskAllowedAction{TaskActionOpenSettings}
		}
		return []TaskAllowedAction{}
	case TaskStatusQueued, TaskStatusRunning:
		if suspended {
			return []TaskAllowedAction{TaskActionOpenSettings, TaskActionAbandon}
		}
		if taskCancelable(task) {
			actions = append(actions, TaskActionCancel)
		}
		if task.HasRemoteLocator() {
			actions = append(actions, TaskActionRefresh)
		}
		actions = append(actions, TaskActionAbandon)
		return actions
	case TaskStatusArchiving:
		if !task.HasRemoteLocator() {
			if suspended {
				return []TaskAllowedAction{TaskActionOpenSettings}
			}
			return []TaskAllowedAction{}
		}
		if suspended {
			return []TaskAllowedAction{TaskActionOpenSettings, TaskActionAbandon}
		}
		return []TaskAllowedAction{TaskActionAbandon}
	case TaskStatusUncertain:
		if suspended {
			return []TaskAllowedAction{TaskActionOpenSettings, TaskActionAbandon}
		}
		if task.HasRemoteLocator() {
			actions = append(actions, TaskActionRefresh)
		}
		actions = append(actions, TaskActionAbandon)
		return actions
	default:
		return []TaskAllowedAction{}
	}
}

// ProjectBatchAllowedActions is the single authoritative projection for batch-level actions,
// matching WithdrawBatch, CancelBatch, RefreshBatch, AbandonBatch, and RetryBatchFailed.
func ProjectBatchAllowedActions(members []TaskRecord, pctxs []ActionProjectionContext) []TaskAllowedAction {
	if len(members) == 0 || len(members) != len(pctxs) {
		return []TaskAllowedAction{}
	}
	hasOpenSettings := false
	hasNonTerminal := false
	allNonTerminalPending := true
	hasCancelable := false
	hasRefreshable := false
	hasAbandonable := false
	allAbandonSafe := true
	hasRetryable := false
	for i, member := range members {
		actions := ProjectAllowedActions(member, pctxs[i])
		if slicesContainsAction(actions, TaskActionOpenSettings) {
			hasOpenSettings = true
		}
		if !isTerminalStatus(member.Status) {
			hasNonTerminal = true
			if member.Status != TaskStatusPending {
				allNonTerminalPending = false
			}
			if slicesContainsAction(actions, TaskActionCancel) ||
				member.Status == TaskStatusPending ||
				(member.Status == TaskStatusSubmitting && member.SubmitEvidence == SubmitEvidenceNotSent) {
				hasCancelable = true
			}
			if slicesContainsAction(actions, TaskActionRefresh) && member.HasRemoteLocator() {
				hasRefreshable = true
			}
			// Matches AbandonBatch: submitting and locator-less archiving block whole-batch abandon.
			if member.Status == TaskStatusSubmitting || (member.Status == TaskStatusArchiving && !member.HasRemoteLocator()) {
				allAbandonSafe = false
			}
			if slicesContainsAction(actions, TaskActionAbandon) {
				hasAbandonable = true
			}
			continue
		}
		if member.DriverKind != TaskDriverLocal && slicesContainsAction(actions, TaskActionRetry) {
			hasRetryable = true
		}
	}
	out := make([]TaskAllowedAction, 0, 4)
	if hasOpenSettings {
		out = append(out, TaskActionOpenSettings)
	}
	if hasNonTerminal {
		if allNonTerminalPending {
			out = append(out, TaskActionWithdraw)
		} else if hasCancelable {
			out = append(out, TaskActionCancel)
		}
		if hasRefreshable {
			out = append(out, TaskActionRefresh)
		}
		if allAbandonSafe && hasAbandonable {
			out = append(out, TaskActionAbandon)
		}
		return out
	}
	if hasRetryable {
		out = append(out, TaskActionRetryFailed)
	}
	return out
}

func slicesContainsAction(actions []TaskAllowedAction, target TaskAllowedAction) bool {
	for _, action := range actions {
		if action == target {
			return true
		}
	}
	return false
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
	LocalSlotLimit         int
	LocalTempRoot          string
	LocalProgressThrottle  time.Duration
	OnLocalTaskProgress    func(TaskProgressEvent)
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
	PendingBlobs   map[string]asset.Blob
	SkipUndo       bool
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

// LiveNodeLister 提供返回项目内仍存活画布节点 ID 的 SQL 子查询（单列，含一个 project_id 占位符），
// 供任务快照 CTE 在单次 SQLite WAL 快照内过滤已删除节点，避免跨两次查询产生撕裂
type LiveNodeLister interface {
	LiveNodeIDsSubquery() string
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
