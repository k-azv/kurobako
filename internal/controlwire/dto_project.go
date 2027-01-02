package controlwire

const (
	OpProjectList      = "project.list"
	OpProjectGet       = "project.get"
	OpProjectCreate    = "project.create"
	OpProjectUpdate    = "project.update"
	OpProjectDuplicate = "project.duplicate"
	OpProjectExport    = "project.export"
	OpProjectDelete    = "project.delete"
)

type ProjectViewport struct {
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	Zoom float64 `json:"zoom"`
}

type ProjectSummary struct {
	ID             string          `json:"id"`
	Name           string          `json:"name"`
	Viewport       ProjectViewport `json:"viewport"`
	NodeCount      int             `json:"node_count"`
	AssetCount     int             `json:"asset_count"`
	CreatedAt      int64           `json:"created_at"`
	UpdatedAt      int64           `json:"updated_at"`
	PinnedAt       *int64          `json:"pinned_at,omitempty"`
	CoverMediaKind string          `json:"cover_media_kind,omitempty"`
}

type ProjectListRequest struct {
	Limit  int `json:"limit,omitempty"`
	Offset int `json:"offset,omitempty"`
}

type ProjectListResult struct {
	Items   []ProjectSummary `json:"items"`
	Total   int              `json:"total"`
	Limit   int              `json:"limit"`
	Offset  int              `json:"offset"`
	HasMore bool             `json:"has_more"`
}

type ProjectGetRequest struct {
	ProjectID string `json:"project_id"`
}

type ProjectCreateRequest struct {
	Name string `json:"name"`
}

type ProjectUpdateRequest struct {
	ProjectID string `json:"project_id"`
	Name      string `json:"name"`
}

type ProjectDuplicateRequest struct {
	ProjectID string `json:"project_id"`
}

type ProjectExportRequest struct {
	ProjectID string   `json:"project_id"`
	Source    string   `json:"source,omitempty"`
	TargetDir string   `json:"target_dir"`
	IDs       []string `json:"ids,omitempty"`
}

type ProjectExportItemResult struct {
	ID          string            `json:"id"`
	DisplayName string            `json:"display_name"`
	Status      string            `json:"status"`
	FileName    string            `json:"file_name,omitempty"`
	FilePath    string            `json:"file_path,omitempty"`
	DedupOfID   string            `json:"dedup_of_id,omitempty"`
	ErrorCode   string            `json:"error_code,omitempty"`
	ErrorParams map[string]string `json:"error_params,omitempty"`
}

type ProjectExportResult struct {
	JobID          string                    `json:"job_id"`
	TargetDir      string                    `json:"target_dir"`
	TotalSelected  int                       `json:"total_selected"`
	PlannedFiles   int                       `json:"planned_files"`
	ExportedCount  int                       `json:"exported_count"`
	DedupedCount   int                       `json:"deduped_count"`
	FailedCount    int                       `json:"failed_count"`
	CancelledCount int                       `json:"cancelled_count"`
	Items          []ProjectExportItemResult `json:"items"`
}

type ProjectDeleteRequest struct {
	ProjectID string `json:"project_id"`
	Apply     bool   `json:"apply,omitempty"`
}

type ProjectDeleteResult struct {
	DryRun         bool   `json:"dry_run"`
	Deleted        bool   `json:"deleted"`
	ProjectID      string `json:"project_id"`
	Name           string `json:"name"`
	NodeCount      int    `json:"node_count"`
	AssetCount     int    `json:"asset_count"`
	HasActiveTasks bool   `json:"has_active_tasks"`
	CanDelete      bool   `json:"can_delete"`
	UndoCleared    bool   `json:"undo_cleared"`
}
