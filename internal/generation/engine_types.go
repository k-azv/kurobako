package generation

import (
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

// TaskStatus is the persisted lifecycle state of one generation task.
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

// TaskSummary is the public persisted view of one generation task.
type TaskSummary struct {
	ID             string     `json:"id"`
	ProjectID      string     `json:"project_id"`
	NodeID         string     `json:"node_id"`
	NodeKind       string     `json:"node_kind"`
	ProviderID     string     `json:"provider_id"`
	ModelID        string     `json:"model_id"`
	Status         TaskStatus `json:"status"`
	RemoteTaskID   string     `json:"remote_task_id"`
	SupportsCancel bool       `json:"supports_cancel"`
	Progress       float64    `json:"progress"`
	ErrorMessage   string     `json:"error_message"`
	OutputAssetID  string     `json:"output_asset_id"`
	CreatedAt      int64      `json:"created_at"`
	UpdatedAt      int64      `json:"updated_at"`
	FinishedAt     int64      `json:"finished_at"`
}

// Connection is one immutable provider connection snapshot used for a remote
// request. APIKey must never be written to task records or notifications.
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

// ExecutionInput is one frozen direct input of a generation request.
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

// ExecutionRequest contains the persisted, effective facts of one task.
type ExecutionRequest struct {
	TaskID     string
	ProjectID  string
	NodeID     string
	NodeKind   string
	ProviderID string
	ModelID    string
	InputMode  string
	Prompt     string
	Params     map[string]string
	Inputs     []ExecutionInput
}

// SubmitMode identifies which execution path the driver selected.
type SubmitMode string

const (
	SubmitModeAsyncMedia SubmitMode = "async_media"
	SubmitModeSyncMedia  SubmitMode = "sync_media"
	SubmitModeText       SubmitMode = "text"
)

// RemoteStatus is the normalized remote task state reported by a driver.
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

// TaskError is a user-safe classified driver or transport error.
type TaskError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

func (operationErr *TaskError) Error() string {
	if operationErr == nil {
		return ""
	}
	return operationErr.Message
}

// RemoteOutput is a driver-owned locator for one completed remote artifact.
type RemoteOutput struct {
	ID       string            `json:"id"`
	Name     string            `json:"name"`
	MIMEType string            `json:"mime_type"`
	Values   map[string]string `json:"values,omitempty"`
}

// MediaOutput is one readable provider artifact. The engine owns Body and
// Release for the whole read, and only then closes the response lifecycle.
type MediaOutput struct {
	Body     io.ReadCloser
	Name     string
	MIMEType string
	Release  func()
}

// SubmitResult is the discriminated result of a driver submission.
type SubmitResult struct {
	Mode         SubmitMode
	RemoteTaskID string
	Status       RemoteStatus
	Progress     float64
	Output       *MediaOutput
	Error        *TaskError
}

// RemoteTask is the normalized result of one remote status query.
type RemoteTask struct {
	RemoteTaskID string
	Status       RemoteStatus
	Progress     float64
	Output       *RemoteOutput
	Error        *TaskError
}

// CancelResult reports whether a remote cancel request was accepted.
type CancelResult struct {
	Accepted bool
	Status   RemoteStatus
	Progress float64
	Error    *TaskError
}

// Driver implements one media preset model or one text protocol.
type Driver interface {
	Submit(context.Context, Connection, ExecutionRequest) (SubmitResult, error)
	GetTask(context.Context, Connection, string) (RemoteTask, error)
	Download(context.Context, Connection, string, *RemoteOutput) (*MediaOutput, error)
	Cancel(context.Context, Connection, string) (CancelResult, error)
	StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error
}

// TaskEngineOptions bound the process-local scheduler and remote stages.
type TaskEngineOptions struct {
	MaxProviderTasks int
	MaxGlobalTasks   int
	PollInterval     time.Duration
	// RequestTimeout limits individual media submission and status requests.
	RequestTimeout  time.Duration
	CancelTimeout   time.Duration
	DownloadTimeout time.Duration
}

// FrozenInput is one direct input materialized from a saved draft.
type FrozenInput struct {
	SlotIndex int
	Role      string
	Kind      string
	Name      string
	AssetID   string
	BlobID    string
}

// TaskSubmission is the complete, validated task request produced by node.
type TaskSubmission struct {
	ProjectID      string
	NodeID         string
	NodeKind       string
	ProviderID     string
	ModelID        string
	InputMode      string
	Prompt         string
	Params         map[string]string
	Inputs         []FrozenInput
	SupportsCancel bool
}

// MediaOutcome is the node-owned view of one archived media artifact.
type MediaOutcome struct {
	ProjectID       string
	NodeID          string
	NodeKind        string
	VersionID       string
	OutputAssetID   string
	OutputProjectID string
	OutputKind      string
}

// MediaOutcomePlan is the node-owned portion of a media archive transaction.
type MediaOutcomePlan struct {
	Statements    []sqlite.Statement
	VersionNumber int
	Changes       []platform.Change
}

// TextOutcome carries the complete streamed body for one atomic text update.
type TextOutcome struct {
	ProjectID string
	NodeID    string
	Body      string
}

// TextOutcomePlan is the node-owned portion of a text archive transaction.
type TextOutcomePlan struct {
	Statements    []sqlite.Statement
	OutputAssetID string
	Changes       []platform.Change
}

// OutcomeStatementBuilder builds node-domain statements for one generation
// archive. Implementations are called only while the caller already holds
// Store.WithWrite: they build statements for that caller-owned transaction,
// never open their own transaction, and never publish notifications.
type OutcomeStatementBuilder interface {
	BuildMediaOutcomeStatements(context.Context, MediaOutcome) (MediaOutcomePlan, error)
	BuildTextOutcomeStatements(context.Context, TextOutcome) (TextOutcomePlan, error)
}

var (
	// ErrNodeLocked reports a node write while a generation task is active.
	ErrNodeLocked = errors.New("generation: node has non-terminal tasks")
	// ErrDriverUnavailable reports that no adapter was registered for a model.
	ErrDriverUnavailable = errors.New("generation: execution driver unavailable")
	// ErrDriverConflict reports duplicate or invalid driver registration.
	ErrDriverConflict = errors.New("generation: execution driver already registered")
	// ErrTaskNotFound reports an unknown task identifier.
	ErrTaskNotFound = errors.New("generation: task not found")
	// ErrTaskStateConflict reports an operation rejected by the current state.
	ErrTaskStateConflict = errors.New("generation: task state conflict")
	// ErrTaskBusy reports that refresh cannot acquire its non-blocking slot.
	ErrTaskBusy = errors.New("generation: task is busy")
	// ErrTaskEngineNotStarted reports a submission before the worker loop starts.
	ErrTaskEngineNotStarted = errors.New("generation: task engine is not started")
	// ErrTaskEnginePaused rejects new work while quit is being prepared.
	ErrTaskEnginePaused = errors.New("generation: task engine paused for quit")
	// ErrTaskCannotCancel reports a task whose current state cannot be cancelled.
	ErrTaskCannotCancel = errors.New("generation: task cannot be cancelled")
	// ErrOutcomeBuilderUnavailable reports missing node outcome integration.
	ErrOutcomeBuilderUnavailable = errors.New("generation: outcome builder unavailable")
)
