package controlwire

type TaskMediaInfo struct {
	MIMEType   string `json:"mime_type"`
	Width      int    `json:"width"`
	Height     int    `json:"height"`
	DurationMS int64  `json:"duration_ms,omitempty"`
	SizeBytes  int64  `json:"size_bytes"`
}

// TaskDetail 是 task list、task get、task wait 与 node submit 共用的白名单任务 DTO（不含回环临时 URL）
type TaskDetail struct {
	ID               string            `json:"id"`
	ProjectID        string            `json:"project_id"`
	NodeID           string            `json:"node_id"`
	NodeKind         string            `json:"node_kind"`
	TargetKind       string            `json:"target_kind"`
	DriverKind       string            `json:"driver_kind"`
	Operation        string            `json:"operation,omitempty"`
	SourceNodeID     string            `json:"source_node_id,omitempty"`
	OutputNodeID     string            `json:"output_node_id,omitempty"`
	BatchID          string            `json:"batch_id,omitempty"`
	BatchIndex       int               `json:"batch_index"`
	ProviderID       string            `json:"provider_id"`
	ModelID          string            `json:"model_id"`
	Status           string            `json:"status"`
	Progress         float64           `json:"progress"`
	CreatedAt        int64             `json:"created_at"`
	UpdatedAt        int64             `json:"updated_at"`
	FinishedAt       int64             `json:"finished_at,omitempty"`
	VersionID        string            `json:"version_id,omitempty"`
	VersionNumber    *int              `json:"version_number,omitempty"`
	AdoptedAsCurrent *bool             `json:"adopted_as_current,omitempty"`
	OutputAssetID    string            `json:"output_asset_id,omitempty"`
	OutputFilePath   string            `json:"output_file_path,omitempty"`
	ReadOnly         *bool             `json:"read_only,omitempty"`
	Media            *TaskMediaInfo    `json:"media,omitempty"`
	FinishReason     string            `json:"finish_reason,omitempty"`
	TextBody         *string           `json:"text_body,omitempty"`
	SubmitEvidence   string            `json:"submit_evidence,omitempty"`
	ErrorCode        string            `json:"error_code,omitempty"`
	ErrorParams      map[string]string `json:"error_params,omitempty"`
	AllowedActions   []string          `json:"allowed_actions,omitempty"`
}

type NodeSubmitRequest struct {
	NodeID string `json:"node_id"`
}

type NodeSubmitResult struct {
	NodeID    string       `json:"node_id"`
	ProjectID string       `json:"project_id"`
	BatchID   string       `json:"batch_id,omitempty"`
	Tasks     []TaskDetail `json:"tasks"`
}

type TaskListRequest struct {
	ProjectID string `json:"project_id,omitempty"`
	NodeID    string `json:"node_id,omitempty"`
	Status    string `json:"status,omitempty"`
	Limit     int    `json:"limit,omitempty"`
	Offset    int    `json:"offset,omitempty"`
}

type TaskListResult struct {
	Items   []TaskDetail `json:"items"`
	Total   int          `json:"total"`
	Limit   int          `json:"limit"`
	Offset  int          `json:"offset"`
	HasMore bool         `json:"has_more"`
}

type TaskGetRequest struct {
	TaskID  string `json:"task_id"`
	Refresh bool   `json:"refresh,omitempty"`
}

type TaskWaitRequest struct {
	TaskIDs   []string `json:"task_ids"`
	TimeoutMS int64    `json:"timeout_ms"`
}

type TaskWaitSummary struct {
	Total     int `json:"total"`
	Succeeded int `json:"succeeded"`
	Failed    int `json:"failed"`
	Cancelled int `json:"cancelled"`
	Abandoned int `json:"abandoned"`
	Uncertain int `json:"uncertain"`
	Active    int `json:"active"`
	Stalled   int `json:"stalled"`
}

type TaskWaitResult struct {
	Completed bool            `json:"completed"`
	TimedOut  bool            `json:"timed_out"`
	Summary   TaskWaitSummary `json:"summary"`
	Tasks     []TaskDetail    `json:"tasks"`
}

type TaskControlRequest struct {
	TaskIDs []string `json:"task_ids"`
}

type TaskCancelItem struct {
	Outcome string     `json:"outcome"`
	Task    TaskDetail `json:"task"`
}

type TaskCancelResult struct {
	Items []TaskCancelItem `json:"items"`
}

type TaskAbandonResult struct {
	Tasks []TaskDetail `json:"tasks"`
}

func SummarizeWaitTasks(tasks []TaskDetail, timedOut bool, stalledCount int) TaskWaitResult {
	summary := TaskWaitSummary{Total: len(tasks), Stalled: stalledCount}
	for _, task := range tasks {
		switch task.Status {
		case "succeeded":
			summary.Succeeded++
		case "failed":
			summary.Failed++
		case "cancelled":
			summary.Cancelled++
		case "abandoned":
			summary.Abandoned++
		case "uncertain":
			summary.Uncertain++
		case "":
			// 未取得状态时不得计入 active 或 completed
		default:
			summary.Active++
		}
	}
	if tasks == nil {
		tasks = []TaskDetail{}
	}
	settled := summary.Succeeded + summary.Failed + summary.Cancelled + summary.Abandoned
	completed := summary.Total > 0 && settled == summary.Total && summary.Stalled == 0
	return TaskWaitResult{
		Completed: completed,
		TimedOut:  timedOut,
		Summary:   summary,
		Tasks:     tasks,
	}
}
