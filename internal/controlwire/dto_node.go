package controlwire

const (
	OpNodeGet           = "node.get"
	OpNodeCreate        = "node.create"
	OpNodeUpdate        = "node.update"
	OpNodeDelete        = "node.delete"
	OpNodeRefAdd        = "node.ref.add"
	OpNodeRefUpdate     = "node.ref.update"
	OpNodeRefRemove     = "node.ref.remove"
	OpNodeVersionList   = "node.version.list"
	OpNodeVersionSelect = "node.version.select"
	OpNodeVersionDelete = "node.version.delete"
	OpNodeExtractFrame  = "node.extract_frame"
)

type NodeGetRequest struct {
	NodeID        string `json:"node_id"`
	IncludeSchema bool   `json:"include_schema,omitempty"`
	AllOptions    bool   `json:"all_options,omitempty"`
}

type NodeMediaDetail struct {
	MIMEType        string  `json:"mime_type"`
	Width           int     `json:"width"`
	Height          int     `json:"height"`
	DurationMS      int64   `json:"duration_ms,omitempty"`
	VideoDurationMS int64   `json:"video_duration_ms,omitempty"`
	FPS             float64 `json:"fps,omitempty"`
	SizeBytes       int64   `json:"size_bytes"`
	FilePath        string  `json:"file_path,omitempty"`
	ReadOnly        bool    `json:"read_only"`
}

type NodeDesignSheetSummary struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Missing   bool   `json:"missing"`
	ItemCount int    `json:"item_count"`
}

type NodeReferenceDetail struct {
	SlotID        string                  `json:"slot_id"`
	Kind          string                  `json:"kind"`
	Role          string                  `json:"role"`
	SourceNodeID  string                  `json:"source_node_id,omitempty"`
	AssetID       string                  `json:"asset_id,omitempty"`
	DesignSheetID string                  `json:"design_sheet_id,omitempty"`
	Media         *NodeMediaDetail        `json:"media,omitempty"`
	DesignSheet   *NodeDesignSheetSummary `json:"design_sheet,omitempty"`
}

type NodeValidationIssue struct {
	Severity string            `json:"severity"`
	Code     string            `json:"code"`
	Field    string            `json:"field,omitempty"`
	Params   map[string]string `json:"params,omitempty"`
}

type NodeConfigValidation struct {
	ModelStatus      string                         `json:"model_status"`
	CanSubmit        bool                           `json:"can_submit"`
	SubmitErrors     []NodeValidationIssue          `json:"submit_errors"`
	Warnings         []NodeValidationIssue          `json:"warnings"`
	PromptSlotIssues map[string]NodeValidationIssue `json:"prompt_slot_issues,omitempty"`
}

type NodeConfigDetail struct {
	Revision       int                   `json:"revision"`
	ProviderID     string                `json:"provider_id"`
	ProviderName   string                `json:"provider_name"`
	ModelID        string                `json:"model_id"`
	InputMode      string                `json:"input_mode"`
	CandidateCount int                   `json:"candidate_count"`
	Prompt         string                `json:"prompt"`
	Params         map[string]string     `json:"params"`
	References     []NodeReferenceDetail `json:"references"`
	Validation     NodeConfigValidation  `json:"validation"`
}

type NodeModeRoleRule struct {
	Kinds         []string `json:"kinds"`
	Min           int      `json:"min"`
	Max           int      `json:"max"`
	ExclusiveWith []string `json:"exclusive_with,omitempty"`
}

type NodeModeSchema struct {
	ID            string                      `json:"id"`
	Roles         map[string][]string         `json:"roles"`
	RoleRules     map[string]NodeModeRoleRule `json:"role_rules"`
	Limits        map[string]int              `json:"limits"`
	MaxTotalMedia int                         `json:"max_total_media,omitempty"`
}

type NodeReferenceKindAdmission struct {
	Accepted      bool   `json:"accepted"`
	Used          int    `json:"used"`
	HasLimit      bool   `json:"has_limit"`
	Limit         int    `json:"limit"`
	RoleAvailable bool   `json:"role_available"`
	DefaultRole   string `json:"default_role,omitempty"`
}

type NodeReferenceAdmissionSchema struct {
	Ready                  bool                                  `json:"ready"`
	Kinds                  map[string]NodeReferenceKindAdmission `json:"kinds"`
	MediaUsed              int                                   `json:"media_used,omitempty"`
	HasMediaLimit          bool                                  `json:"has_media_limit,omitempty"`
	MediaLimit             int                                   `json:"media_limit,omitempty"`
	DesignSheetAccepted    bool                                  `json:"design_sheet_accepted,omitempty"`
	ReferenceAcceptedKinds []string                              `json:"reference_accepted_kinds,omitempty"`
}

type NodeParamOptionSchema struct {
	Value                string            `json:"value"`
	Disabled             bool              `json:"disabled,omitempty"`
	DisabledReasonCode   string            `json:"disabled_reason_code,omitempty"`
	DisabledReasonParams map[string]string `json:"disabled_reason_params,omitempty"`
}

type NodeParamSchema struct {
	Key                  string                  `json:"key"`
	Kind                 string                  `json:"kind"`
	EffectiveValue       string                  `json:"effective_value"`
	DefaultValue         string                  `json:"default_value"`
	Locked               bool                    `json:"locked"`
	Disabled             bool                    `json:"disabled"`
	DisabledReasonCode   string                  `json:"disabled_reason_code,omitempty"`
	DisabledReasonParams map[string]string       `json:"disabled_reason_params,omitempty"`
	AllowCustomValue     bool                    `json:"allow_custom_value"`
	DynamicOptions       bool                    `json:"dynamic_options"`
	Options              []NodeParamOptionSchema `json:"options"`
	OptionsTotal         int                     `json:"options_total"`
	OptionsTruncated     bool                    `json:"options_truncated"`
	Issues               []NodeValidationIssue   `json:"issues,omitempty"`
}

type NodeConfigSchema struct {
	ActiveMode         string                        `json:"active_mode"`
	Modes              []NodeModeSchema              `json:"modes"`
	ReferenceAdmission *NodeReferenceAdmissionSchema `json:"reference_admission,omitempty"`
	Parameters         []NodeParamSchema             `json:"parameters"`
}

type NodeGetResult struct {
	ID                string                   `json:"id"`
	ProjectID         string                   `json:"project_id"`
	Name              string                   `json:"name"`
	Type              string                   `json:"type"`
	TypeLocked        bool                     `json:"type_locked"`
	GroupID           string                   `json:"group_id,omitempty"`
	X                 float64                  `json:"x"`
	Y                 float64                  `json:"y"`
	Width             float64                  `json:"width"`
	Height            float64                  `json:"height"`
	TextBody          *string                  `json:"text_body,omitempty"`
	CurrentAssetID    string                   `json:"current_asset_id,omitempty"`
	Media             *NodeMediaDetail         `json:"media,omitempty"`
	SelectedVersionID string                   `json:"selected_version_id,omitempty"`
	VersionCount      int                      `json:"version_count"`
	LatestTask        *CanvasLatestTaskSummary `json:"latest_task,omitempty"`
	Config            *NodeConfigDetail        `json:"config,omitempty"`
	Schema            *NodeConfigSchema        `json:"schema,omitempty"`
}

type NodeCreateRequest struct {
	ProjectID     string   `json:"project_id"`
	Type          string   `json:"type,omitempty"`
	NearNodeID    string   `json:"near_node_id,omitempty"`
	HasText       bool     `json:"has_text,omitempty"`
	Text          string   `json:"text,omitempty"`
	FilePath      string   `json:"file_path,omitempty"`
	AssetID       string   `json:"asset_id,omitempty"`
	LibraryItemID string   `json:"library_item_id,omitempty"`
	SavedPromptID string   `json:"saved_prompt_id,omitempty"`
	FromNodeID    string   `json:"from_node_id,omitempty"`
	FromVersionID string   `json:"from_version_id,omitempty"`
	SourceNodeIDs []string `json:"source_node_ids,omitempty"`
}

type NodeCreateResult struct {
	ID                   string   `json:"id"`
	ProjectID            string   `json:"project_id"`
	Name                 string   `json:"name"`
	Type                 string   `json:"type"`
	TypeLocked           bool     `json:"type_locked"`
	X                    float64  `json:"x"`
	Y                    float64  `json:"y"`
	Width                float64  `json:"width"`
	Height               float64  `json:"height"`
	ZIndex               int      `json:"z_index"`
	CurrentAssetID       string   `json:"current_asset_id,omitempty"`
	ConnectedSourceIDs   []string `json:"connected_source_ids,omitempty"`
	ConfigRestored       *bool    `json:"config_restored,omitempty"`
	ConfigFallbackReason string   `json:"config_fallback_reason,omitempty"`
}

type NodeUpdateRequest struct {
	NodeID           string            `json:"node_id"`
	HasName          bool              `json:"has_name,omitempty"`
	Name             string            `json:"name,omitempty"`
	Type             string            `json:"type,omitempty"`
	X                *float64          `json:"x,omitempty"`
	Y                *float64          `json:"y,omitempty"`
	Width            *float64          `json:"width,omitempty"`
	Height           *float64          `json:"height,omitempty"`
	HasText          bool              `json:"has_text,omitempty"`
	Text             string            `json:"text,omitempty"`
	FilePath         string            `json:"file_path,omitempty"`
	AssetID          string            `json:"asset_id,omitempty"`
	SavedPromptID    string            `json:"saved_prompt_id,omitempty"`
	ProviderID       *string           `json:"provider_id,omitempty"`
	ModelID          *string           `json:"model_id,omitempty"`
	InputMode        *string           `json:"input_mode,omitempty"`
	CandidateCount   *int              `json:"candidate_count,omitempty"`
	HasPrompt        bool              `json:"has_prompt,omitempty"`
	Prompt           string            `json:"prompt,omitempty"`
	Params           map[string]string `json:"params,omitempty"`
	DeleteParamKeys  []string          `json:"delete_param_keys,omitempty"`
	ExpectedRevision *int              `json:"expected_revision,omitempty"`
}

type NodeDeleteRequest struct {
	NodeIDs   []string `json:"node_ids"`
	ProjectID string   `json:"project_id,omitempty"`
	Apply     bool     `json:"apply,omitempty"`
}

type NodeDeleteTarget struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Type         string `json:"type"`
	GroupID      string `json:"group_id,omitempty"`
	VersionCount int    `json:"version_count"`
}

type NodeDeleteResult struct {
	DryRun          bool                `json:"dry_run"`
	Deleted         bool                `json:"deleted"`
	ProjectID       string              `json:"project_id"`
	Nodes           []NodeDeleteTarget  `json:"nodes"`
	AffectedEdges   []CanvasEdgeSummary `json:"affected_edges"`
	AffectedNodeIDs []string            `json:"affected_node_ids"`
	EmptyGroupIDs   []string            `json:"empty_group_ids"`
	LockedNodeIDs   []string            `json:"locked_node_ids,omitempty"`
}

type NodeRefAddRequest struct {
	NodeID           string `json:"node_id"`
	SourceNodeID     string `json:"source_node_id,omitempty"`
	AssetID          string `json:"asset_id,omitempty"`
	LibraryItemID    string `json:"library_item_id,omitempty"`
	FilePath         string `json:"file_path,omitempty"`
	DesignSheetID    string `json:"design_sheet_id,omitempty"`
	Role             string `json:"role,omitempty"`
	ExpectedRevision *int   `json:"expected_revision,omitempty"`
}

type NodeRefUpdateRequest struct {
	NodeID           string `json:"node_id"`
	SlotID           string `json:"slot_id"`
	Role             string `json:"role"`
	ExpectedRevision *int   `json:"expected_revision,omitempty"`
}

type NodeRefRemoveRequest struct {
	NodeID           string `json:"node_id"`
	SlotID           string `json:"slot_id"`
	ExpectedRevision *int   `json:"expected_revision,omitempty"`
}

type NodeRefResult struct {
	NodeID    string              `json:"node_id"`
	SlotID    string              `json:"slot_id"`
	Revision  int                 `json:"revision"`
	Reference NodeReferenceDetail `json:"reference"`
}

type NodeRefRemoveResult struct {
	NodeID        string `json:"node_id"`
	SlotID        string `json:"slot_id"`
	Removed       bool   `json:"removed"`
	Revision      int    `json:"revision"`
	Kind          string `json:"kind"`
	SourceNodeID  string `json:"source_node_id,omitempty"`
	AssetID       string `json:"asset_id,omitempty"`
	DesignSheetID string `json:"design_sheet_id,omitempty"`
}

type NodeVersionListRequest struct {
	NodeID string `json:"node_id"`
	Limit  int    `json:"limit,omitempty"`
	Offset int    `json:"offset,omitempty"`
}

type NodeVersionItem struct {
	ID            string          `json:"id"`
	ProjectID     string          `json:"project_id"`
	NodeID        string          `json:"node_id"`
	TaskID        string          `json:"task_id"`
	BatchID       string          `json:"batch_id,omitempty"`
	BatchIndex    int             `json:"batch_index"`
	VersionNumber int             `json:"version_number"`
	OutputAssetID string          `json:"output_asset_id"`
	CreatedAt     int64           `json:"created_at"`
	Selected      bool            `json:"selected"`
	FilePath      string          `json:"file_path,omitempty"`
	ReadOnly      bool            `json:"read_only,omitempty"`
	Media         *AssetMediaSpec `json:"media,omitempty"`
}

type NodeVersionListResult struct {
	Items   []NodeVersionItem `json:"items"`
	Total   int               `json:"total"`
	Limit   int               `json:"limit"`
	Offset  int               `json:"offset"`
	HasMore bool              `json:"has_more"`
}

type NodeVersionSelectRequest struct {
	NodeID    string `json:"node_id"`
	VersionID string `json:"version_id"`
}

type NodeVersionSelectResult struct {
	NodeID            string          `json:"node_id"`
	VersionID         string          `json:"version_id"`
	VersionNumber     int             `json:"version_number"`
	OutputAssetID     string          `json:"output_asset_id"`
	SelectedVersionID string          `json:"selected_version_id"`
	TypeLocked        bool            `json:"type_locked"`
	FilePath          string          `json:"file_path,omitempty"`
	ReadOnly          bool            `json:"read_only,omitempty"`
	Media             *AssetMediaSpec `json:"media,omitempty"`
}

type NodeVersionDeleteRequest struct {
	NodeID    string `json:"node_id"`
	VersionID string `json:"version_id"`
	Apply     bool   `json:"apply,omitempty"`
}

type NodeVersionDeleteResult struct {
	DryRun        bool   `json:"dry_run"`
	Deleted       bool   `json:"deleted"`
	NodeID        string `json:"node_id"`
	VersionID     string `json:"version_id"`
	VersionNumber int    `json:"version_number"`
	OutputAssetID string `json:"output_asset_id"`
	Selected      bool   `json:"selected"`
	Locked        bool   `json:"locked,omitempty"`
	CanDelete     bool   `json:"can_delete"`
	BlockedReason string `json:"blocked_reason,omitempty"`
	Remaining     int    `json:"remaining_versions"`
}

type NodeExtractFrameRequest struct {
	NodeID       string `json:"node_id"`
	Mode         string `json:"mode,omitempty"`
	TimestampMS  int64  `json:"timestamp_ms,omitempty"`
	HasTimestamp bool   `json:"has_timestamp,omitempty"`
}

type NodeExtractFrameResult struct {
	ID             string          `json:"id"`
	ProjectID      string          `json:"project_id"`
	SourceNodeID   string          `json:"source_node_id"`
	SourceAssetID  string          `json:"source_asset_id"`
	Name           string          `json:"name"`
	Type           string          `json:"type"`
	TypeLocked     bool            `json:"type_locked"`
	X              float64         `json:"x"`
	Y              float64         `json:"y"`
	Width          float64         `json:"width"`
	Height         float64         `json:"height"`
	ZIndex         int             `json:"z_index"`
	CurrentAssetID string          `json:"current_asset_id"`
	Mode           string          `json:"mode"`
	TimestampMS    int64           `json:"timestamp_ms"`
	FilePath       string          `json:"file_path"`
	ReadOnly       bool            `json:"read_only"`
	Media          *AssetMediaSpec `json:"media,omitempty"`
}
