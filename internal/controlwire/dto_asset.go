package controlwire

const (
	DefaultPageLimit = 20
	MaxPageLimit     = 100

	OpAssetList   = "asset.list"
	OpAssetGet    = "asset.get"
	OpAssetImport = "asset.import"
	OpAssetExport = "asset.export"
	OpAssetDelete = "asset.delete"
)

// NormalizePagination 校验并归一化列表分页参数；limit 为 0 时回落到默认 20，越界则返回错误
func NormalizePagination(limit, offset int) (int, int, bool) {
	if limit == 0 {
		limit = DefaultPageLimit
	}
	if limit < 1 || limit > MaxPageLimit || offset < 0 {
		return 0, 0, false
	}
	return limit, offset, true
}

// SlicePage 对已过滤且已排序的切片按归一化后的 limit/offset 裁剪
func SlicePage[T any](all []T, limit, offset int) ([]T, bool) {
	total := len(all)
	if offset >= total {
		return []T{}, false
	}
	end := min(offset+limit, total)
	page := make([]T, end-offset)
	copy(page, all[offset:end])
	return page, end < total
}

type AssetMediaSpec struct {
	MIMEType        string  `json:"mime_type"`
	Width           int     `json:"width,omitempty"`
	Height          int     `json:"height,omitempty"`
	DurationMS      int64   `json:"duration_ms,omitempty"`
	VideoDurationMS int64   `json:"video_duration_ms,omitempty"`
	FPS             float64 `json:"fps,omitempty"`
	SizeBytes       int64   `json:"size_bytes"`
}

type AssetSummaryItem struct {
	ID            string          `json:"id"`
	ProjectID     string          `json:"project_id"`
	Kind          string          `json:"kind"`
	Name          string          `json:"name"`
	Status        string          `json:"status,omitempty"`
	BlobID        string          `json:"blob_id,omitempty"`
	Media         *AssetMediaSpec `json:"media,omitempty"`
	HasMetadata   bool            `json:"has_metadata"`
	HasDerivation bool            `json:"has_derivation"`
}

type AssetListRequest struct {
	ProjectID string `json:"project_id"`
	Kind      string `json:"kind,omitempty"`
	Search    string `json:"search,omitempty"`
	Limit     int    `json:"limit,omitempty"`
	Offset    int    `json:"offset,omitempty"`
}

type AssetListResult struct {
	Items   []AssetSummaryItem `json:"items"`
	Total   int                `json:"total"`
	Limit   int                `json:"limit"`
	Offset  int                `json:"offset"`
	HasMore bool               `json:"has_more"`
}

type AssetGetRequest struct {
	AssetID string `json:"asset_id"`
}

type AssetUsageDTO struct {
	Tier          int    `json:"tier"`
	Kind          string `json:"kind"`
	NodeID        string `json:"node_id,omitempty"`
	NodeName      string `json:"node_name,omitempty"`
	Location      string `json:"location"`
	OutputAssetID string `json:"output_asset_id,omitempty"`
	OutputName    string `json:"output_name,omitempty"`
}

type AssetProvenanceInput struct {
	SlotIndex    int    `json:"slot_index"`
	Role         string `json:"role"`
	Kind         string `json:"kind"`
	Name         string `json:"name"`
	InputAssetID string `json:"input_asset_id,omitempty"`
	InputBlobID  string `json:"input_blob_id,omitempty"`
	Removed      bool   `json:"removed"`
}

type AssetMetadataSummary struct {
	ProviderID string                 `json:"provider_id,omitempty"`
	ModelID    string                 `json:"model_id"`
	InputMode  string                 `json:"input_mode"`
	Prompt     string                 `json:"prompt,omitempty"`
	ParamsJSON string                 `json:"params_json"`
	InputCount int                    `json:"input_count"`
	Inputs     []AssetProvenanceInput `json:"inputs"`
	CreatedAt  int64                  `json:"created_at"`
}

type AssetDerivationSummary struct {
	Operation  string                 `json:"operation"`
	ParamsJSON string                 `json:"params_json"`
	InputCount int                    `json:"input_count"`
	Inputs     []AssetProvenanceInput `json:"inputs"`
	CreatedAt  int64                  `json:"created_at"`
}

type AssetDetail struct {
	ID            string                  `json:"id"`
	ProjectID     string                  `json:"project_id"`
	Kind          string                  `json:"kind"`
	Name          string                  `json:"name"`
	Status        string                  `json:"status,omitempty"`
	Visibility    string                  `json:"visibility,omitempty"`
	BlobID        string                  `json:"blob_id,omitempty"`
	TextBody      *string                 `json:"text_body,omitempty"`
	FilePath      string                  `json:"file_path,omitempty"`
	ReadOnly      bool                    `json:"read_only,omitempty"`
	Media         *AssetMediaSpec         `json:"media,omitempty"`
	Usages        []AssetUsageDTO         `json:"usages"`
	HasMetadata   bool                    `json:"has_metadata"`
	HasDerivation bool                    `json:"has_derivation"`
	Metadata      *AssetMetadataSummary   `json:"metadata,omitempty"`
	Derivation    *AssetDerivationSummary `json:"derivation,omitempty"`
}

type AssetImportRequest struct {
	ProjectID string `json:"project_id"`
	FilePath  string `json:"file_path"`
}

type AssetImportResult struct {
	ID        string          `json:"id"`
	ProjectID string          `json:"project_id"`
	Kind      string          `json:"kind"`
	Name      string          `json:"name"`
	BlobID    string          `json:"blob_id"`
	FilePath  string          `json:"file_path"`
	ReadOnly  bool            `json:"read_only"`
	Media     *AssetMediaSpec `json:"media,omitempty"`
}

type AssetExportRequest struct {
	AssetID    string `json:"asset_id"`
	TargetPath string `json:"target_path"`
}

type AssetExportResult struct {
	AssetID   string `json:"asset_id"`
	FilePath  string `json:"file_path"`
	SizeBytes int64  `json:"size_bytes"`
	MIMEType  string `json:"mime_type"`
}

type AssetDeleteRequest struct {
	AssetID       string   `json:"asset_id"`
	Apply         bool     `json:"apply,omitempty"`
	DetachOutputs []string `json:"detach_outputs,omitempty"`
}

type AssetDeleteResult struct {
	AssetID           string          `json:"asset_id"`
	DryRun            bool            `json:"dry_run"`
	Deleted           bool            `json:"deleted"`
	BlockedTier       int             `json:"blocked_tier"`
	CanDelete         bool            `json:"can_delete"`
	Usages            []AssetUsageDTO `json:"usages"`
	AffectedOutputIDs []string        `json:"affected_output_ids"`
}
