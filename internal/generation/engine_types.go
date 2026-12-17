package generation

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type TaskStatus string

const (
	TaskStatusLocalQueued          TaskStatus = "local_queued"
	TaskStatusSubmitting           TaskStatus = "submitting"
	TaskStatusQueued               TaskStatus = "queued"
	TaskStatusRunning              TaskStatus = "running"
	TaskStatusDownloadingArchiving TaskStatus = "downloading_archiving"
	TaskStatusUncertain            TaskStatus = "uncertain"
	TaskStatusSucceeded            TaskStatus = "succeeded"
	TaskStatusFailed               TaskStatus = "failed"
	TaskStatusCancelled            TaskStatus = "cancelled"
	TaskStatusAbandoned            TaskStatus = "abandoned"
)

type taskStatusClass uint8

const (
	statusActive taskStatusClass = iota + 1
	statusUncertain
	statusTerminal
)

// A task awaiting reconciliation still holds its locks, but it does not
// count as active work when the application quits.
var taskStatuses = [...]struct {
	status TaskStatus
	class  taskStatusClass
}{
	{TaskStatusLocalQueued, statusActive},
	{TaskStatusSubmitting, statusActive},
	{TaskStatusQueued, statusActive},
	{TaskStatusRunning, statusActive},
	{TaskStatusDownloadingArchiving, statusActive},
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

func taskStatusSQL(classes ...taskStatusClass) string {
	quoted := make([]string, 0, len(taskStatuses))
	for _, entry := range taskStatuses {
		if len(classes) == 0 || slices.Contains(classes, entry.class) {
			quoted = append(quoted, "'"+string(entry.status)+"'")
		}
	}
	return strings.Join(quoted, ",")
}

type TaskSummary struct {
	ID             string            `json:"id"`
	ProjectID      string            `json:"project_id"`
	NodeID         string            `json:"node_id"`
	NodeKind       string            `json:"node_kind"`
	ProviderID     string            `json:"provider_id"`
	ModelID        string            `json:"model_id"`
	Status         TaskStatus        `json:"status"`
	RemoteTaskID   string            `json:"remote_task_id"`
	SupportsCancel bool              `json:"supports_cancel"`
	Progress       float64           `json:"progress"`
	ErrorCode      string            `json:"error_code"`
	ErrorParams    map[string]string `json:"error_params,omitempty"`
	OutputAssetID  string            `json:"output_asset_id"`
	CreatedAt      int64             `json:"created_at"`
	UpdatedAt      int64             `json:"updated_at"`
	FinishedAt     int64             `json:"finished_at"`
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

type ExecutionRequest struct {
	TaskID     string
	ProjectID  string
	NodeID     string
	NodeKind   string
	ProviderID string
	ModelID    string
	InputMode  string
	Prompt     []asset.ArchivedPromptToken
	Params     map[string]string
	Inputs     []ExecutionInput
}

type SubmitMode string

const (
	SubmitModeAsyncMedia SubmitMode = "async_media"
	SubmitModeSyncMedia  SubmitMode = "sync_media"
	SubmitModeText       SubmitMode = "text"
)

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

type RemoteOutput struct {
	ID       string            `json:"id"`
	Name     string            `json:"name"`
	MIMEType string            `json:"mime_type"`
	Values   map[string]string `json:"values,omitempty"`
}

// 引擎在完整读取期间持有 Body 与 Release，读取结束后再释放响应生命周期
type MediaOutput struct {
	Body     io.ReadCloser
	Name     string
	MIMEType string
	Release  func()
}

type SubmitResult struct {
	Mode         SubmitMode
	RemoteTaskID string
	Status       RemoteStatus
	Progress     float64
	Output       *MediaOutput
	Error        *TaskError
}

type RemoteTask struct {
	RemoteTaskID string
	Status       RemoteStatus
	Progress     float64
	Output       *RemoteOutput
	Error        *TaskError
}

type CancelResult struct {
	Accepted bool
	Status   RemoteStatus
	Progress float64
	Error    *TaskError
}

type Driver interface {
	Submit(context.Context, Connection, ExecutionRequest) (SubmitResult, error)
	GetTask(context.Context, Connection, string) (RemoteTask, error)
	Download(context.Context, Connection, string, *RemoteOutput) (*MediaOutput, error)
	Cancel(context.Context, Connection, string) (CancelResult, error)
	StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error
}

type TaskEngineOptions struct {
	MaxProviderTasks int
	MaxGlobalTasks   int
	PollInterval     time.Duration
	RequestTimeout   time.Duration
	CancelTimeout    time.Duration
	DownloadTimeout  time.Duration
}

type FrozenInput struct {
	SlotIndex int
	Role      string
	Kind      string
	Name      string
	AssetID   string
	BlobID    string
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
	SupportsCancel bool
}

type MediaOutcome struct {
	ProjectID       string
	NodeID          string
	NodeKind        string
	VersionID       string
	OutputAssetID   string
	OutputProjectID string
	OutputKind      string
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
}

// 仅在调用方已持有 Store.WithWrite 时调用：只为该事务构建语句，不得自行开启事务或发布通知
type OutcomeStatementBuilder interface {
	BuildMediaOutcomeStatements(context.Context, MediaOutcome) (MediaOutcomePlan, error)
	BuildTextOutcomeStatements(context.Context, TextOutcome) (TextOutcomePlan, error)
}

var (
	ErrNodeLocked                = platform.NewAppError("node_locked", nil)
	ErrDriverUnavailable         = platform.NewAppError("execution_driver_unavailable", nil)
	ErrDriverConflict            = platform.NewAppError("execution_driver_busy", nil)
	ErrTaskNotFound              = platform.NewAppError("task_not_found", nil)
	ErrTaskStateConflict         = platform.NewAppError("task_state_conflict", nil)
	ErrTaskBusy                  = platform.NewAppError("task_busy", nil)
	ErrTaskEngineNotStarted      = platform.NewAppError("task_engine_not_started", nil)
	ErrTaskEnginePaused          = platform.NewAppError("task_engine_paused", nil)
	ErrTaskCannotCancel          = platform.NewAppError("task_cannot_cancel", nil)
	ErrOutcomeBuilderUnavailable = errors.New("generation: outcome builder unavailable")
)
