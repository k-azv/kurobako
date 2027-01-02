package controlwire

const (
	OpLibraryList              = "library.list"
	OpLibrarySave              = "library.save"
	OpLibraryDesignSheetList   = "library.design_sheet.list"
	OpLibraryDesignSheetGet    = "library.design_sheet.get"
	OpLibraryDesignSheetCreate = "library.design_sheet.create"
	OpLibraryDesignSheetUpdate = "library.design_sheet.update"
	OpLibraryDesignSheetDelete = "library.design_sheet.delete"
)

type LibraryListRequest struct {
	Scope     string `json:"scope,omitempty"`
	ProjectID string `json:"project_id,omitempty"`
	Kind      string `json:"kind,omitempty"`
	Search    string `json:"search,omitempty"`
	Limit     int    `json:"limit,omitempty"`
	Offset    int    `json:"offset,omitempty"`
}

type LibraryListItem struct {
	EntryType          string          `json:"entry_type"`
	ID                 string          `json:"id"`
	Scope              string          `json:"scope"`
	ProjectID          string          `json:"project_id,omitempty"`
	FolderID           string          `json:"folder_id,omitempty"`
	Kind               string          `json:"kind"`
	Name               string          `json:"name"`
	BlobID             string          `json:"blob_id,omitempty"`
	Media              *AssetMediaSpec `json:"media,omitempty"`
	TextPreview        string          `json:"text_preview,omitempty"`
	ProviderID         string          `json:"provider_id,omitempty"`
	ModelID            string          `json:"model_id,omitempty"`
	InputMode          string          `json:"input_mode,omitempty"`
	PromptPreview      string          `json:"prompt_preview,omitempty"`
	AttachmentCount    int             `json:"attachment_count,omitempty"`
	DescriptionPreview string          `json:"description_preview,omitempty"`
	ItemCount          int             `json:"item_count,omitempty"`
	CreatedAt          int64           `json:"created_at"`
	UpdatedAt          int64           `json:"updated_at"`
}

type LibraryListResult struct {
	Items   []LibraryListItem `json:"items"`
	Total   int               `json:"total"`
	Limit   int               `json:"limit"`
	Offset  int               `json:"offset"`
	HasMore bool              `json:"has_more"`
}

type LibrarySaveRequest struct {
	AssetID   string `json:"asset_id"`
	Scope     string `json:"scope,omitempty"`
	ProjectID string `json:"project_id,omitempty"`
	FolderID  string `json:"folder_id,omitempty"`
	Name      string `json:"name,omitempty"`
}

type LibraryAssetItemResult struct {
	ID        string          `json:"id"`
	Scope     string          `json:"scope"`
	ProjectID string          `json:"project_id,omitempty"`
	FolderID  string          `json:"folder_id,omitempty"`
	Kind      string          `json:"kind"`
	Name      string          `json:"name"`
	BlobID    string          `json:"blob_id,omitempty"`
	TextBody  *string         `json:"text_body,omitempty"`
	Media     *AssetMediaSpec `json:"media,omitempty"`
	CreatedAt int64           `json:"created_at"`
	UpdatedAt int64           `json:"updated_at"`
}

type DesignSheetListRequest struct {
	Scope     string `json:"scope,omitempty"`
	ProjectID string `json:"project_id,omitempty"`
	Search    string `json:"search,omitempty"`
	Limit     int    `json:"limit,omitempty"`
	Offset    int    `json:"offset,omitempty"`
}

type DesignSheetSummary struct {
	ID          string `json:"id"`
	Scope       string `json:"scope"`
	ProjectID   string `json:"project_id,omitempty"`
	FolderID    string `json:"folder_id,omitempty"`
	Name        string `json:"name"`
	Description string `json:"description"`
	ItemCount   int    `json:"item_count"`
	CreatedAt   int64  `json:"created_at"`
	UpdatedAt   int64  `json:"updated_at"`
}

type DesignSheetListResult struct {
	Items   []DesignSheetSummary `json:"items"`
	Total   int                  `json:"total"`
	Limit   int                  `json:"limit"`
	Offset  int                  `json:"offset"`
	HasMore bool                 `json:"has_more"`
}

type DesignSheetGetRequest struct {
	DesignSheetID string `json:"design_sheet_id"`
}

type DesignSheetItemDetail struct {
	ID        string          `json:"id"`
	ItemIndex int             `json:"item_index"`
	Kind      string          `json:"kind"`
	Name      string          `json:"name"`
	BlobID    string          `json:"blob_id"`
	FilePath  string          `json:"file_path"`
	ReadOnly  bool            `json:"read_only"`
	Media     *AssetMediaSpec `json:"media,omitempty"`
}

type DesignSheetDetail struct {
	ID          string                  `json:"id"`
	Scope       string                  `json:"scope"`
	ProjectID   string                  `json:"project_id,omitempty"`
	FolderID    string                  `json:"folder_id,omitempty"`
	Name        string                  `json:"name"`
	Description string                  `json:"description"`
	Items       []DesignSheetItemDetail `json:"items"`
	CreatedAt   int64                   `json:"created_at"`
	UpdatedAt   int64                   `json:"updated_at"`
}

type DesignSheetItemInputDTO struct {
	ProjectAssetID string `json:"project_asset_id,omitempty"`
	LibraryItemID  string `json:"library_item_id,omitempty"`
	BlobID         string `json:"blob_id,omitempty"`
	FilePath       string `json:"file_path,omitempty"`
	Name           string `json:"name,omitempty"`
}

type DesignSheetCreateRequest struct {
	Scope       string                    `json:"scope,omitempty"`
	ProjectID   string                    `json:"project_id,omitempty"`
	FolderID    string                    `json:"folder_id,omitempty"`
	Name        string                    `json:"name"`
	Description string                    `json:"description,omitempty"`
	Items       []DesignSheetItemInputDTO `json:"items,omitempty"`
}

type DesignSheetUpdateRequest struct {
	DesignSheetID string                    `json:"design_sheet_id"`
	Name          *string                   `json:"name,omitempty"`
	Description   *string                   `json:"description,omitempty"`
	ReplaceItems  bool                      `json:"replace_items,omitempty"`
	ClearItems    bool                      `json:"clear_items,omitempty"`
	Items         []DesignSheetItemInputDTO `json:"items,omitempty"`
}

type DesignSheetDeleteRequest struct {
	DesignSheetID string `json:"design_sheet_id"`
	Apply         bool   `json:"apply,omitempty"`
}

type DesignSheetDeleteResult struct {
	DesignSheetID string `json:"design_sheet_id"`
	Name          string `json:"name"`
	Scope         string `json:"scope"`
	ProjectID     string `json:"project_id,omitempty"`
	ItemCount     int    `json:"item_count"`
	DryRun        bool   `json:"dry_run"`
	Deleted       bool   `json:"deleted"`
}
