package node

import (
	"context"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type Rule struct {
	ContentKind string
}

var rules = map[string]Rule{
	"text":  {"text"},
	"image": {"image"},
	"video": {"video"},
	"audio": {"audio"},
}

var (
	ErrNodeNotEmpty           = platform.NewAppError("node_not_empty", nil)
	ErrAssetNotReady          = platform.NewAppError("asset_not_ready", nil)
	ErrConfigRevisionConflict = platform.NewAppError("config_revision_conflict", nil)
	ErrUndoTargetChanged      = platform.NewAppError("undo_target_changed", nil)
)

type NodeReference struct {
	SourceNodeID   string              `json:"source_node_id"`
	SourceType     string              `json:"source_type"`
	CurrentAssetID string              `json:"current_asset_id"`
	SourceMedia    *asset.MediaPreview `json:"media,omitempty"`
}

type NodeVersionPreview struct {
	ID            string              `json:"id"`
	VersionNumber int                 `json:"version_number"`
	Media         *asset.MediaPreview `json:"media,omitempty"`
}

type Node struct {
	Config            *NodeConfig          `json:"config,omitempty"`
	NodeReferences    []NodeReference      `json:"node_references"`
	ID                string               `json:"id"`
	ProjectID         string               `json:"project_id"`
	Type              string               `json:"type"`
	Name              string               `json:"name"`
	NameIsAuto        bool                 `json:"name_is_auto"`
	TypeLocked        bool                 `json:"type_locked"`
	CurrentAssetID    string               `json:"current_asset_id"`
	SelectedVersionID string               `json:"selected_version_id"`
	NextVersionNumber int                  `json:"next_version_number"`
	VersionCount      int                  `json:"version_count"`
	VersionPreviews   []NodeVersionPreview `json:"version_previews,omitempty"`
	TextBody          string               `json:"text_body"`
	Media             *asset.MediaPreview  `json:"media,omitempty"`
}

type DesignSheetMediaItem struct {
	ID         string              `json:"id"`
	ItemIndex  int                 `json:"item_index"`
	Kind       string              `json:"kind"`
	Name       string              `json:"name"`
	BlobID     string              `json:"blob_id"`
	Media      *asset.MediaPreview `json:"media,omitempty"`
	Compatible bool                `json:"compatible"`
}

type ReferenceDesignSheetPreview struct {
	ID          string                 `json:"id"`
	Scope       string                 `json:"scope"`
	Name        string                 `json:"name"`
	Description string                 `json:"description"`
	Missing     bool                   `json:"missing"`
	Items       []DesignSheetMediaItem `json:"items"`
}

type ReferenceSlot struct {
	ID            string                       `json:"id"`
	Kind          string                       `json:"kind"`
	SourceNodeID  string                       `json:"source_node_id"`
	AssetID       string                       `json:"asset_id"`
	DesignSheetID string                       `json:"design_sheet_id,omitempty"`
	Role          string                       `json:"role"`
	Media         *asset.MediaPreview          `json:"media,omitempty"`
	DesignSheet   *ReferenceDesignSheetPreview `json:"design_sheet,omitempty"`
}

type ConfigReferenceKindAdmission struct {
	Accepted      bool   `json:"accepted"`
	Used          int    `json:"used"`
	HasLimit      bool   `json:"has_limit"`
	Limit         int    `json:"limit"`
	RoleAvailable bool   `json:"role_available"`
	DefaultRole   string `json:"default_role,omitempty"`
}

type ConfigReferenceAdmission struct {
	Ready                  bool                                    `json:"ready"`
	Kinds                  map[string]ConfigReferenceKindAdmission `json:"kinds"`
	MediaUsed              int                                     `json:"media_used,omitempty"`
	HasMediaLimit          bool                                    `json:"has_media_limit,omitempty"`
	MediaLimit             int                                     `json:"media_limit,omitempty"`
	DesignSheetAccepted    bool                                    `json:"design_sheet_accepted,omitempty"`
	ReferenceAcceptedKinds []string                                `json:"reference_accepted_kinds,omitempty"`
}

type NodeConfig struct {
	Revision           int                                   `json:"revision"`
	ExpectedRevision   int                                   `json:"expected_revision"`
	ProviderID         string                                `json:"provider_id"`
	ProviderName       string                                `json:"provider_name"`
	ModelID            string                                `json:"model_id"`
	OrderedImageMode   bool                                  `json:"ordered_image_mode,omitempty"`
	ReferenceAdmission *ConfigReferenceAdmission             `json:"reference_admission,omitempty"`
	InputMode          string                                `json:"input_mode"`
	CandidateCount     int                                   `json:"candidate_count"`
	Prompt             []generation.PromptToken              `json:"prompt"`
	Params             map[string]string                     `json:"params"`
	References         []ReferenceSlot                       `json:"references"`
	Evaluated          EvaluatedNodeConfig                   `json:"evaluated"`
	PromptSlotIssues   map[string]generation.ValidationIssue `json:"prompt_slot_issues,omitempty"`
	UndoCommandID      string                                `json:"undo_command_id,omitempty"`
}

type AddPickerNodeReferenceResult struct {
	Config NodeConfig `json:"config"`
	SlotID string     `json:"slot_id"`
}

type AddConfigDesignSheetReferenceResult struct {
	Config NodeConfig `json:"config"`
	SlotID string     `json:"slot_id"`
}

// NodeConfigTransition 记录单次写作用域内配置提交前后的实际快照，供撤销栈构建精确逆操作
type NodeConfigTransition struct {
	ProjectID string
	NodeType  string
	Before    NodeConfig
	After     NodeConfig
}

// ReferenceRestorePatch 描述某次配置编辑对参考槽位的精确变更，用于在当前画布连线上执行三路逆向合入
type ReferenceRestorePatch struct {
	Before []ReferenceSlot
	After  []ReferenceSlot
}

// NodeContentSnapshot 记录节点内容写操作在写作用域内提交前的实际快照
type NodeContentSnapshot struct {
	ProjectID         string
	NodeID            string
	NodeType          string
	AssetID           string
	SelectedVersionID string
	TypeLocked        bool
	Name              string
	NameIsAuto        bool
	TextBody          string
}

// storedNodeConfig 是持久化在 node_config 表中的节点生成配置，不含派生的预览与校验诊断字段
type storedNodeConfig struct {
	ProviderID     string                   `json:"provider_id"`
	ModelID        string                   `json:"model_id"`
	InputMode      string                   `json:"input_mode"`
	CandidateCount int                      `json:"candidate_count,omitempty"`
	Prompt         []generation.PromptToken `json:"prompt"`
	Params         map[string]string        `json:"params"`
	References     []ReferenceSlot          `json:"references"`
}

type SavedPromptAttachmentRecipe struct {
	ID        string
	SlotIndex int
	Role      string
	Kind      string
	Name      string
	BlobID    string
}

type SavedPromptRecipe struct {
	ID          string
	Name        string
	Scope       string
	ProjectID   string
	NodeKind    string
	ProviderID  string
	ModelID     string
	InputMode   string
	Prompt      []asset.ArchivedPromptToken
	ParamsJSON  string
	Attachments []SavedPromptAttachmentRecipe
}

type SavedPromptReader interface {
	GetSavedPromptRecipe(ctx context.Context, id, targetProjectID string) (SavedPromptRecipe, error)
}

type LibraryItemMedia struct {
	ID        string
	Scope     string
	ProjectID string
	Kind      string
	Name      string
	BlobID    string
}

type LibraryItemReader interface {
	GetLibraryMediaItem(ctx context.Context, id, targetProjectID string) (LibraryItemMedia, error)
}

type LibraryTextItem struct {
	ID        string
	Scope     string
	ProjectID string
	Kind      string
	Name      string
	TextBody  string
}

type LibraryTextItemReader interface {
	GetLibraryTextItem(ctx context.Context, id, targetProjectID string) (LibraryTextItem, error)
}

type DesignSheetData struct {
	ID          string
	Scope       string
	ProjectID   string
	Name        string
	Description string
	Items       []DesignSheetMediaItem
}

type DesignSheetReader interface {
	GetAuthorizedDesignSheet(ctx context.Context, id, targetProjectID string) (DesignSheetData, error)
	GetAuthorizedDesignSheets(ctx context.Context, ids []string, targetProjectID string) (map[string]DesignSheetData, error)
}
