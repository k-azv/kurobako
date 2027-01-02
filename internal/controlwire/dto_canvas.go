package controlwire

const (
	OpCanvasGet          = "canvas.get"
	OpCanvasGroupCreate  = "canvas.group.create"
	OpCanvasGroupUpdate  = "canvas.group.update"
	OpCanvasGroupUngroup = "canvas.group.ungroup"
)

type CanvasGetRequest struct {
	ProjectID string `json:"project_id"`
	GroupID   string `json:"group_id,omitempty"`
	Type      string `json:"type,omitempty"`
	Search    string `json:"search,omitempty"`
}

type CanvasProjectSummary struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	UpdatedAt int64  `json:"updated_at"`
}

type CanvasSummary struct {
	NodeCount  int `json:"node_count"`
	GroupCount int `json:"group_count"`
	EdgeCount  int `json:"edge_count"`
}

type CanvasGroupSummary struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Color         string   `json:"color"`
	MemberNodeIDs []string `json:"member_node_ids"`
}

type CanvasMediaSpec struct {
	MIMEType   string `json:"mime_type"`
	Width      int    `json:"width"`
	Height     int    `json:"height"`
	DurationMS int64  `json:"duration_ms,omitempty"`
	SizeBytes  int64  `json:"size_bytes"`
}

type CanvasConfigSummary struct {
	ProviderID       string `json:"provider_id"`
	ModelID          string `json:"model_id"`
	InputMode        string `json:"input_mode"`
	Revision         int    `json:"revision"`
	CanSubmit        bool   `json:"can_submit"`
	SubmitErrorCount int    `json:"submit_error_count"`
}

type CanvasLatestTaskSummary struct {
	ID        string   `json:"id"`
	Status    string   `json:"status"`
	Progress  *float64 `json:"progress,omitempty"`
	ErrorCode string   `json:"error_code,omitempty"`
}

type CanvasNodeSummary struct {
	ID                string                   `json:"id"`
	Name              string                   `json:"name"`
	Type              string                   `json:"type"`
	TypeLocked        bool                     `json:"type_locked"`
	GroupID           string                   `json:"group_id,omitempty"`
	X                 float64                  `json:"x"`
	Y                 float64                  `json:"y"`
	Width             float64                  `json:"width"`
	Height            float64                  `json:"height"`
	TextPreview       *string                  `json:"text_preview,omitempty"`
	TextTruncated     *bool                    `json:"text_truncated,omitempty"`
	TextLength        *int                     `json:"text_length,omitempty"`
	CurrentAssetID    string                   `json:"current_asset_id,omitempty"`
	Media             *CanvasMediaSpec         `json:"media,omitempty"`
	SelectedVersionID string                   `json:"selected_version_id,omitempty"`
	VersionCount      int                      `json:"version_count"`
	ConfigSummary     *CanvasConfigSummary     `json:"config_summary,omitempty"`
	LatestTask        *CanvasLatestTaskSummary `json:"latest_task,omitempty"`
}

type CanvasEdgeSummary struct {
	SourceNodeID string `json:"source_node_id"`
	TargetNodeID string `json:"target_node_id"`
	SlotID       string `json:"slot_id"`
	Role         string `json:"role"`
}

type CanvasGetResult struct {
	Project CanvasProjectSummary `json:"project"`
	Summary CanvasSummary        `json:"summary"`
	Groups  []CanvasGroupSummary `json:"groups"`
	Nodes   []CanvasNodeSummary  `json:"nodes"`
	Edges   []CanvasEdgeSummary  `json:"edges"`
}

type CanvasGroupCreateRequest struct {
	ProjectID string   `json:"project_id"`
	NodeIDs   []string `json:"node_ids"`
	Name      string   `json:"name,omitempty"`
	Color     string   `json:"color,omitempty"`
}

type CanvasGroupUpdateRequest struct {
	ProjectID     string   `json:"project_id,omitempty"`
	GroupID       string   `json:"group_id"`
	HasName       bool     `json:"has_name,omitempty"`
	Name          string   `json:"name,omitempty"`
	HasColor      bool     `json:"has_color,omitempty"`
	Color         string   `json:"color,omitempty"`
	AddNodeIDs    []string `json:"add_node_ids,omitempty"`
	RemoveNodeIDs []string `json:"remove_node_ids,omitempty"`
}

type CanvasGroupUngroupRequest struct {
	ProjectID string `json:"project_id,omitempty"`
	GroupID   string `json:"group_id"`
}

type CanvasGroupResult struct {
	ID            string   `json:"id"`
	ProjectID     string   `json:"project_id"`
	Name          string   `json:"name"`
	Color         string   `json:"color"`
	MemberNodeIDs []string `json:"member_node_ids"`
	Changed       bool     `json:"changed"`
}

type CanvasGroupUngroupResult struct {
	ID            string   `json:"id"`
	ProjectID     string   `json:"project_id"`
	Name          string   `json:"name"`
	MemberNodeIDs []string `json:"member_node_ids"`
	Ungrouped     bool     `json:"ungrouped"`
}
