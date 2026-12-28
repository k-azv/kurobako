package project

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/platform"
)

const (
	maxBatchExportPreviewRunes = 80
	maxEarlyBatchCancels       = 64
)

type BatchExportSource string

const (
	BatchExportSourceCanvasNodes   BatchExportSource = "canvas_nodes"
	BatchExportSourceProjectAssets BatchExportSource = "project_assets"
)

type BatchExportPhase string

const (
	BatchExportPhaseRunning   BatchExportPhase = "running"
	BatchExportPhaseCompleted BatchExportPhase = "completed"
	BatchExportPhaseCancelled BatchExportPhase = "cancelled"
)

type BatchExportItemStatus string

const (
	BatchExportItemExported  BatchExportItemStatus = "exported"
	BatchExportItemDeduped   BatchExportItemStatus = "deduped"
	BatchExportItemFailed    BatchExportItemStatus = "failed"
	BatchExportItemCancelled BatchExportItemStatus = "cancelled"
)

type BatchExportItemRequest struct {
	ID               string `json:"id"`
	DisplayName      string `json:"display_name,omitempty"`
	ExpectedAssetID  string `json:"expected_asset_id,omitempty"`
	ExpectedTextHash string `json:"expected_text_hash,omitempty"`
}

type BatchExportRequest struct {
	ProjectID string                   `json:"project_id"`
	JobID     string                   `json:"job_id"`
	Source    BatchExportSource        `json:"source"`
	TargetDir string                   `json:"target_dir"`
	Items     []BatchExportItemRequest `json:"items"`
}

type BatchExportProgress struct {
	JobID       string           `json:"job_id"`
	Seq         uint64           `json:"seq"`
	Phase       BatchExportPhase `json:"phase"`
	Total       int              `json:"total"`
	Completed   int              `json:"completed"`
	Exported    int              `json:"exported"`
	Failed      int              `json:"failed"`
	Deduped     int              `json:"deduped"`
	CurrentName string           `json:"current_name"`
}

type BatchExportItemResult struct {
	ID          string                `json:"id"`
	DisplayName string                `json:"display_name"`
	Status      BatchExportItemStatus `json:"status"`
	FileName    string                `json:"file_name,omitempty"`
	FilePath    string                `json:"file_path,omitempty"`
	DedupOfID   string                `json:"dedup_of_id,omitempty"`
	ErrorCode   string                `json:"error_code,omitempty"`
	ErrorParams map[string]string     `json:"error_params,omitempty"`
}

type BatchExportResult struct {
	JobID          string                  `json:"job_id"`
	TargetDir      string                  `json:"target_dir"`
	TotalSelected  int                     `json:"total_selected"`
	PlannedFiles   int                     `json:"planned_files"`
	ExportedCount  int                     `json:"exported_count"`
	DedupedCount   int                     `json:"deduped_count"`
	FailedCount    int                     `json:"failed_count"`
	CancelledCount int                     `json:"cancelled_count"`
	Items          []BatchExportItemResult `json:"items"`
}

type activeBatchExport struct {
	jobID  string
	cancel context.CancelFunc
	done   chan struct{}
}

type BatchExportBackend interface {
	CanonicalExtension(kind, mimeType, relativePath string) string
	SanitizeExportFileName(baseName, ext, fallbackPrefix string) (stem, normalizedExt string)
	MediaPreviewURLs(relativePath, mimeType string, width, height int) (mediaURL, thumbnailURL string)
	ValidateExportTargetDir(targetDir string) (cleanAbs, resolvedDir string, err error)
	ExportMediaToDirectory(ctx context.Context, relativePath, targetDir, baseName, ext, fallbackPrefix string) (fileName, filePath string, err error)
	ExportTextToDirectory(ctx context.Context, body, targetDir, baseName string) (fileName, filePath string, err error)
}

type BatchExportCanvasNodeCandidate struct {
	NodeID            string  `json:"node_id"`
	Name              string  `json:"name"`
	Kind              string  `json:"kind"`
	X                 float64 `json:"x"`
	Y                 float64 `json:"y"`
	Width             float64 `json:"width"`
	Height            float64 `json:"height"`
	ZIndex            int     `json:"z_index"`
	AssetID           string  `json:"asset_id"`
	BlobID            string  `json:"blob_id"`
	TextHash          string  `json:"text_hash"`
	TextPreview       string  `json:"text_preview"`
	Extension         string  `json:"extension"`
	SuggestedFileName string  `json:"suggested_file_name"`
	DedupKey          string  `json:"dedup_key"`
	HasMetadata       bool    `json:"has_metadata"`
	VersionNumber     int     `json:"version_number"`
	VersionCount      int     `json:"version_count"`
	MediaURL          string  `json:"media_url"`
	ThumbnailURL      string  `json:"thumbnail_url,omitempty"`
	MIMEType          string  `json:"mime_type"`
	SizeBytes         int64   `json:"size_bytes"`
	WidthPx           int     `json:"width_px"`
	HeightPx          int     `json:"height_px"`
	DurationMS        int64   `json:"duration_ms"`
	FPS               float64 `json:"fps"`
}

type BatchExportAssetCandidate struct {
	AssetID           string  `json:"asset_id"`
	Name              string  `json:"name"`
	Kind              string  `json:"kind"`
	BlobID            string  `json:"blob_id"`
	Extension         string  `json:"extension"`
	SuggestedFileName string  `json:"suggested_file_name"`
	DedupKey          string  `json:"dedup_key"`
	HasMetadata       bool    `json:"has_metadata"`
	VersionNumber     int     `json:"version_number"`
	CreatedAt         int64   `json:"created_at"`
	MediaURL          string  `json:"media_url"`
	ThumbnailURL      string  `json:"thumbnail_url,omitempty"`
	MIMEType          string  `json:"mime_type"`
	SizeBytes         int64   `json:"size_bytes"`
	WidthPx           int     `json:"width_px"`
	HeightPx          int     `json:"height_px"`
	DurationMS        int64   `json:"duration_ms"`
	FPS               float64 `json:"fps"`
}

type BatchExportCandidates struct {
	ProjectID     string                           `json:"project_id"`
	CanvasNodes   []BatchExportCanvasNodeCandidate `json:"canvas_nodes"`
	ProjectAssets []BatchExportAssetCandidate      `json:"project_assets"`
}

// Store.WithRead 不持有跨查询快照，必须用单条 UNION ALL 在同一已提交 WAL 快照内同时读取项目存在性、画布节点与本项目素材
const batchExportCandidatesSQL = `
SELECT
	'project', p.id, '', '', 0.0, 0.0, 0.0, 0.0, 0,
	'', '', '', '', '', '', '', 0, 0, 0, 0, 0.0, 0, 0, 0, 0, 0
FROM projects p
WHERE p.id = ?
UNION ALL
SELECT
	'canvas_node',
	n.id, n.name, n.type, cn.x, cn.y, cn.width, cn.height, cn.z_index,
	pa.id, pa.name, pa.status, COALESCE(pa.blob_id, ''), pa.text_body,
	COALESCE(b.mime_type, ''), COALESCE(b.relative_path, ''),
	COALESCE(b.size_bytes, 0), COALESCE(b.width, 0), COALESCE(b.height, 0),
	COALESCE(b.duration_ms, 0), COALESCE(b.fps, 0.0),
	EXISTS(SELECT 1 FROM asset_metadata am WHERE am.asset_id = pa.id),
	COALESCE(gv.version_number, 0),
	(SELECT COUNT(*) FROM generation_versions v WHERE v.node_id = n.id),
	0, cn.rowid
FROM canvas_nodes cn
JOIN nodes n ON n.id = cn.node_id AND n.project_id = cn.project_id
JOIN project_assets pa ON pa.id = n.current_asset_id AND pa.project_id = n.project_id
LEFT JOIN blobs b ON b.id = pa.blob_id
LEFT JOIN generation_versions gv ON gv.id = n.selected_version_id AND gv.node_id = n.id
WHERE cn.project_id = ?
	AND pa.status = 'ready'
	AND (
		(n.type = 'text' AND pa.kind = 'text')
		OR (n.type <> 'text' AND pa.kind = n.type AND COALESCE(b.relative_path, '') <> '')
	)
UNION ALL
SELECT
	'project_asset',
	pa.id, pa.name, pa.kind, 0.0, 0.0, 0.0, 0.0, 0,
	pa.id, pa.name, pa.status, b.id, '',
	b.mime_type, b.relative_path,
	b.size_bytes, b.width, b.height, b.duration_ms, b.fps,
	EXISTS(SELECT 1 FROM asset_metadata am WHERE am.asset_id = pa.id),
	COALESCE((
		SELECT MAX(gv2.version_number)
		FROM generation_versions gv2
		WHERE gv2.project_id = pa.project_id AND gv2.output_asset_id = pa.id
	), 0),
	0, pa.created_at, 0
FROM project_assets pa
JOIN blobs b ON b.id = pa.blob_id
WHERE pa.project_id = ?
	AND pa.kind <> 'text'
	AND pa.status = 'ready'
	AND pa.visibility = 'project'
	AND b.relative_path <> ''
`

func (service *Service) GetBatchExportCandidates(ctx context.Context, projectID string) (BatchExportCandidates, error) {
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return BatchExportCandidates{}, platform.NewAppError("project_id_required", nil)
	}
	if service.batchExport == nil {
		return BatchExportCandidates{}, platform.NewAppError("export_failed", nil)
	}
	type canvasEntry struct {
		candidate BatchExportCanvasNodeCandidate
		rowID     int64
	}
	var (
		projectExists bool
		canvasEntries []canvasEntry
		assets        []BatchExportAssetCandidate
	)
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, queryErr := service.store.Query(ctx, batchExportCandidatesSQL, projectID, projectID, projectID)
		if queryErr != nil {
			return queryErr
		}
		for _, row := range rows.Values {
			if len(row) != 26 {
				return fmt.Errorf("project: expected 26 batch export candidate columns, got %d", len(row))
			}
			rowKind, ok := row[0].(string)
			if !ok {
				return errors.New("project: batch export candidate row kind has unexpected type")
			}
			switch rowKind {
			case "project":
				projectExists = true
			case "canvas_node":
				item, rowID, parseErr := service.canvasCandidateFromRow(row)
				if parseErr != nil {
					return parseErr
				}
				if item == nil {
					continue
				}
				canvasEntries = append(canvasEntries, canvasEntry{candidate: *item, rowID: rowID})
			case "project_asset":
				item, parseErr := service.assetCandidateFromRow(row)
				if parseErr != nil {
					return parseErr
				}
				assets = append(assets, item)
			default:
				return fmt.Errorf("project: unexpected batch export candidate row kind %q", rowKind)
			}
		}
		return nil
	})
	if err != nil {
		return BatchExportCandidates{}, err
	}
	if !projectExists {
		return BatchExportCandidates{}, fmt.Errorf("%w: %s", ErrProjectNotFound, projectID)
	}
	slices.SortFunc(canvasEntries, func(left, right canvasEntry) int {
		if left.candidate.ZIndex != right.candidate.ZIndex {
			return compareInt(left.candidate.ZIndex, right.candidate.ZIndex)
		}
		return compareInt64(left.rowID, right.rowID)
	})
	canvasNodes := make([]BatchExportCanvasNodeCandidate, 0, len(canvasEntries))
	for _, entry := range canvasEntries {
		canvasNodes = append(canvasNodes, entry.candidate)
	}
	slices.SortFunc(assets, func(left, right BatchExportAssetCandidate) int {
		if left.CreatedAt != right.CreatedAt {
			return compareInt64(right.CreatedAt, left.CreatedAt)
		}
		return strings.Compare(left.AssetID, right.AssetID)
	})
	if assets == nil {
		assets = []BatchExportAssetCandidate{}
	}
	return BatchExportCandidates{
		ProjectID:     projectID,
		CanvasNodes:   canvasNodes,
		ProjectAssets: assets,
	}, nil
}

func (service *Service) canvasCandidateFromRow(row []any) (*BatchExportCanvasNodeCandidate, int64, error) {
	nodeID, err := rowString(row[1])
	if err != nil {
		return nil, 0, err
	}
	nodeName, err := rowString(row[2])
	if err != nil {
		return nil, 0, err
	}
	kind, err := rowString(row[3])
	if err != nil {
		return nil, 0, err
	}
	x, err := rowFloat64(row[4])
	if err != nil {
		return nil, 0, err
	}
	y, err := rowFloat64(row[5])
	if err != nil {
		return nil, 0, err
	}
	width, err := rowFloat64(row[6])
	if err != nil {
		return nil, 0, err
	}
	height, err := rowFloat64(row[7])
	if err != nil {
		return nil, 0, err
	}
	zIndex, err := canvasZIndex(row[8])
	if err != nil {
		return nil, 0, err
	}
	assetID, err := rowString(row[9])
	if err != nil {
		return nil, 0, err
	}
	assetName, err := rowString(row[10])
	if err != nil {
		return nil, 0, err
	}
	blobID, err := rowString(row[12])
	if err != nil {
		return nil, 0, err
	}
	textBody, err := rowString(row[13])
	if err != nil {
		return nil, 0, err
	}
	mimeType, err := rowString(row[14])
	if err != nil {
		return nil, 0, err
	}
	relativePath, err := rowString(row[15])
	if err != nil {
		return nil, 0, err
	}
	sizeBytes, err := rowInt64(row[16])
	if err != nil {
		return nil, 0, err
	}
	widthPx, err := rowInt(row[17])
	if err != nil {
		return nil, 0, err
	}
	heightPx, err := rowInt(row[18])
	if err != nil {
		return nil, 0, err
	}
	durationMS, err := rowInt64(row[19])
	if err != nil {
		return nil, 0, err
	}
	fps, err := rowFloat64(row[20])
	if err != nil {
		return nil, 0, err
	}
	hasMetadata, err := rowBool(row[21])
	if err != nil {
		return nil, 0, err
	}
	versionNumber, err := rowInt(row[22])
	if err != nil {
		return nil, 0, err
	}
	versionCount, err := rowInt(row[23])
	if err != nil {
		return nil, 0, err
	}
	rowID, err := rowInt64(row[25])
	if err != nil {
		return nil, 0, err
	}

	// SQLite trim() 不会稳定剔除全部 Unicode 空白字符，文本非空判定必须在 Go 侧经 strings.TrimSpace 完成
	if kind == "text" && strings.TrimSpace(textBody) == "" {
		return nil, 0, nil
	}
	ext := service.batchExport.CanonicalExtension(kind, mimeType, relativePath)
	baseName := canvasExportBaseName(nodeName, assetName)
	stem, normalizedExt := service.batchExport.SanitizeExportFileName(baseName, ext, kind)
	candidate := &BatchExportCanvasNodeCandidate{
		NodeID:            nodeID,
		Name:              nodeName,
		Kind:              kind,
		X:                 x,
		Y:                 y,
		Width:             width,
		Height:            height,
		ZIndex:            zIndex,
		AssetID:           assetID,
		BlobID:            blobID,
		Extension:         normalizedExt,
		SuggestedFileName: stem + normalizedExt,
		DedupKey:          batchExportDedupKey(kind, blobID, assetID),
		HasMetadata:       hasMetadata,
		VersionNumber:     versionNumber,
		VersionCount:      versionCount,
		MIMEType:          mimeType,
		SizeBytes:         sizeBytes,
		WidthPx:           widthPx,
		HeightPx:          heightPx,
		DurationMS:        durationMS,
		FPS:               fps,
	}
	if kind == "text" {
		candidate.TextHash = sha256Hex(textBody)
		candidate.TextPreview = summarizeTextPreview(textBody)
	} else {
		candidate.MediaURL, candidate.ThumbnailURL = service.batchExport.MediaPreviewURLs(relativePath, mimeType, widthPx, heightPx)
	}
	return candidate, rowID, nil
}

func (service *Service) assetCandidateFromRow(row []any) (BatchExportAssetCandidate, error) {
	assetID, err := rowString(row[9])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	name, err := rowString(row[10])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	kind, err := rowString(row[3])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	blobID, err := rowString(row[12])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	mimeType, err := rowString(row[14])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	relativePath, err := rowString(row[15])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	sizeBytes, err := rowInt64(row[16])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	widthPx, err := rowInt(row[17])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	heightPx, err := rowInt(row[18])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	durationMS, err := rowInt64(row[19])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	fps, err := rowFloat64(row[20])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	hasMetadata, err := rowBool(row[21])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	versionNumber, err := rowInt(row[22])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	createdAt, err := rowInt64(row[24])
	if err != nil {
		return BatchExportAssetCandidate{}, err
	}
	ext := service.batchExport.CanonicalExtension(kind, mimeType, relativePath)
	stem, normalizedExt := service.batchExport.SanitizeExportFileName(strings.TrimSpace(name), ext, kind)
	mediaURL, thumbnailURL := service.batchExport.MediaPreviewURLs(relativePath, mimeType, widthPx, heightPx)
	return BatchExportAssetCandidate{
		AssetID:           assetID,
		Name:              name,
		Kind:              kind,
		BlobID:            blobID,
		Extension:         normalizedExt,
		SuggestedFileName: stem + normalizedExt,
		DedupKey:          batchExportDedupKey(kind, blobID, assetID),
		HasMetadata:       hasMetadata,
		VersionNumber:     versionNumber,
		CreatedAt:         createdAt,
		MediaURL:          mediaURL,
		ThumbnailURL:      thumbnailURL,
		MIMEType:          mimeType,
		SizeBytes:         sizeBytes,
		WidthPx:           widthPx,
		HeightPx:          heightPx,
		DurationMS:        durationMS,
		FPS:               fps,
	}, nil
}

func canvasExportBaseName(nodeName, assetName string) string {
	if trimmed := strings.TrimSpace(nodeName); trimmed != "" {
		return trimmed
	}
	trimmedAsset := strings.TrimSpace(assetName)
	return strings.TrimSpace(strings.TrimSuffix(trimmedAsset, filepath.Ext(trimmedAsset)))
}

func batchExportDedupKey(kind, blobID, assetID string) string {
	if kind == "text" {
		return "text:" + assetID
	}
	if blobID != "" {
		return "blob:" + blobID
	}
	return "asset:" + assetID
}

func sha256Hex(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

func summarizeTextPreview(body string) string {
	normalized := strings.ReplaceAll(body, "\r\n", "\n")
	for _, line := range strings.Split(normalized, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if utf8.RuneCountInString(trimmed) <= maxBatchExportPreviewRunes {
			return trimmed
		}
		runes := []rune(trimmed)
		return string(runes[:maxBatchExportPreviewRunes]) + "…"
	}
	return ""
}

func rowString(value any) (string, error) {
	str, ok := value.(string)
	if !ok {
		return "", fmt.Errorf("project: expected string column, got %T", value)
	}
	return str, nil
}

func rowInt64(value any) (int64, error) {
	num, ok := value.(int64)
	if !ok {
		return 0, fmt.Errorf("project: expected int64 column, got %T", value)
	}
	return num, nil
}

func rowInt(value any) (int, error) {
	num, err := rowInt64(value)
	if err != nil {
		return 0, err
	}
	converted := int(num)
	if int64(converted) != num {
		return 0, fmt.Errorf("project: integer column %d out of range", num)
	}
	return converted, nil
}

func rowFloat64(value any) (float64, error) {
	switch num := value.(type) {
	case float64:
		return num, nil
	case int64:
		return float64(num), nil
	default:
		return 0, fmt.Errorf("project: expected float64 column, got %T", value)
	}
}

func rowBool(value any) (bool, error) {
	num, err := rowInt64(value)
	if err != nil {
		return false, err
	}
	return num != 0, nil
}

func compareInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func compareInt64(a, b int64) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

const batchExportCanvasSourceSQL = `
SELECT 'project', p.id, '', '', '', '', '', '', '', '', ''
FROM projects p
WHERE p.id = ?
UNION ALL
SELECT
	'row',
	n.id, n.name, n.type, COALESCE(n.current_asset_id, ''),
	COALESCE(pa.name, ''), COALESCE(pa.status, ''), COALESCE(pa.blob_id, ''),
	COALESCE(pa.text_body, ''), COALESCE(b.mime_type, ''), COALESCE(b.relative_path, '')
FROM canvas_nodes cn
JOIN nodes n ON n.id = cn.node_id AND n.project_id = cn.project_id
LEFT JOIN project_assets pa ON pa.id = n.current_asset_id AND pa.project_id = n.project_id
LEFT JOIN blobs b ON b.id = pa.blob_id
WHERE cn.project_id = ?
`

const batchExportAssetsSourceSQL = `
SELECT 'project', p.id, '', '', '', '', '', '', '', '', ''
FROM projects p
WHERE p.id = ?
UNION ALL
SELECT
	'row',
	pa.id, '', pa.kind, pa.id,
	pa.name, pa.status, COALESCE(pa.blob_id, ''),
	'', COALESCE(b.mime_type, ''), COALESCE(b.relative_path, '')
FROM project_assets pa
LEFT JOIN blobs b ON b.id = pa.blob_id
WHERE pa.project_id = ? AND pa.kind <> 'text' AND pa.visibility = 'project'
`

type batchExportSourceRow struct {
	id           string
	nodeName     string
	kind         string
	assetID      string
	assetName    string
	assetStatus  string
	blobID       string
	textBody     string
	mimeType     string
	relativePath string
}

type plannedBatchExportWrite struct {
	resultIndex       int
	kind              string
	baseName          string
	ext               string
	suggestedFileName string
	relativePath      string
	textBody          string
}

func (service *Service) ExportProjectBatch(
	ctx context.Context,
	req BatchExportRequest,
	onProgress func(BatchExportProgress),
) (BatchExportResult, error) {
	projectID := strings.TrimSpace(req.ProjectID)
	if projectID == "" {
		return BatchExportResult{}, platform.NewAppError("project_id_required", nil)
	}
	jobID := strings.TrimSpace(req.JobID)
	if jobID == "" {
		return BatchExportResult{}, platform.NewAppError("export_job_id_required", nil)
	}
	if req.Source != BatchExportSourceCanvasNodes && req.Source != BatchExportSourceProjectAssets {
		return BatchExportResult{}, platform.NewAppError("export_invalid_source", nil)
	}
	if len(req.Items) == 0 {
		return BatchExportResult{}, platform.NewAppError("export_items_required", nil)
	}
	if service.batchExport == nil {
		return BatchExportResult{}, platform.NewAppError("export_failed", nil)
	}

	active, jobCtx, cancel, err := service.beginBatchExport(ctx, jobID)
	if err != nil {
		return BatchExportResult{}, err
	}
	defer service.finishBatchExport(active, cancel)

	cleanAbs, resolvedDir, err := service.batchExport.ValidateExportTargetDir(req.TargetDir)
	if err != nil {
		return BatchExportResult{}, err
	}

	projectExists, sourceRows, err := service.loadBatchExportSourceSnapshot(ctx, projectID, req.Source)
	if err != nil {
		return BatchExportResult{}, err
	}
	if !projectExists {
		return BatchExportResult{}, fmt.Errorf("%w: %s", ErrProjectNotFound, projectID)
	}

	result, writeQueue := service.planBatchExport(jobID, cleanAbs, req.Source, req.Items, sourceRows)
	service.runBatchExportWrites(jobCtx, resolvedDir, writeQueue, &result, onProgress)
	return result, nil
}

func (service *Service) beginBatchExport(ctx context.Context, jobID string) (*activeBatchExport, context.Context, context.CancelFunc, error) {
	service.exportMu.Lock()
	defer service.exportMu.Unlock()
	if service.exportClosed {
		return nil, nil, nil, platform.NewAppError("export_cancelled", nil)
	}
	if service.activeExport != nil {
		return nil, nil, nil, platform.NewAppError("batch_export_busy", nil)
	}
	jobCtx, cancel := context.WithCancel(ctx)
	if service.consumeEarlyCancelLocked(jobID) {
		cancel()
	}
	active := &activeBatchExport{jobID: jobID, cancel: cancel, done: make(chan struct{})}
	service.activeExport = active
	return active, jobCtx, cancel, nil
}

func (service *Service) finishBatchExport(active *activeBatchExport, cancel context.CancelFunc) {
	cancel()
	service.exportMu.Lock()
	if service.activeExport == active {
		service.activeExport = nil
	}
	service.exportMu.Unlock()
	close(active.done)
}

func (service *Service) consumeEarlyCancelLocked(jobID string) bool {
	if _, found := service.earlyCancels[jobID]; !found {
		return false
	}
	delete(service.earlyCancels, jobID)
	for index, candidate := range service.earlyCancelOrder {
		if candidate == jobID {
			service.earlyCancelOrder = append(service.earlyCancelOrder[:index], service.earlyCancelOrder[index+1:]...)
			break
		}
	}
	return true
}

func (service *Service) loadBatchExportSourceSnapshot(
	ctx context.Context,
	projectID string,
	source BatchExportSource,
) (bool, map[string]batchExportSourceRow, error) {
	sqlQuery := batchExportCanvasSourceSQL
	if source == BatchExportSourceProjectAssets {
		sqlQuery = batchExportAssetsSourceSQL
	}
	var (
		projectExists bool
		sourceRows    = make(map[string]batchExportSourceRow)
	)
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, queryErr := service.store.Query(ctx, sqlQuery, projectID, projectID)
		if queryErr != nil {
			return queryErr
		}
		for _, row := range rows.Values {
			if len(row) != 11 {
				return fmt.Errorf("project: expected 11 batch export source columns, got %d", len(row))
			}
			rowKind, ok := row[0].(string)
			if !ok {
				return errors.New("project: batch export source row kind has unexpected type")
			}
			if rowKind == "project" {
				projectExists = true
				continue
			}
			if rowKind != "row" {
				return fmt.Errorf("project: unexpected batch export source row kind %q", rowKind)
			}
			parsed, parseErr := batchExportSourceRowFromValues(row)
			if parseErr != nil {
				return parseErr
			}
			sourceRows[parsed.id] = parsed
		}
		return nil
	})
	return projectExists, sourceRows, err
}

func batchExportSourceRowFromValues(row []any) (batchExportSourceRow, error) {
	id, err := rowString(row[1])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	nodeName, err := rowString(row[2])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	kind, err := rowString(row[3])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	assetID, err := rowString(row[4])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	assetName, err := rowString(row[5])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	assetStatus, err := rowString(row[6])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	blobID, err := rowString(row[7])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	textBody, err := rowString(row[8])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	mimeType, err := rowString(row[9])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	relativePath, err := rowString(row[10])
	if err != nil {
		return batchExportSourceRow{}, err
	}
	return batchExportSourceRow{
		id:           id,
		nodeName:     nodeName,
		kind:         kind,
		assetID:      assetID,
		assetName:    assetName,
		assetStatus:  assetStatus,
		blobID:       blobID,
		textBody:     textBody,
		mimeType:     mimeType,
		relativePath: relativePath,
	}, nil
}

func (service *Service) planBatchExport(
	jobID, targetDir string,
	source BatchExportSource,
	items []BatchExportItemRequest,
	rows map[string]batchExportSourceRow,
) (BatchExportResult, []plannedBatchExportWrite) {
	result := BatchExportResult{
		JobID:         jobID,
		TargetDir:     targetDir,
		TotalSelected: len(items),
		Items:         make([]BatchExportItemResult, len(items)),
	}
	dedupOwner := make(map[string]string, len(items))
	writeQueue := make([]plannedBatchExportWrite, 0, len(items))

	for index, item := range items {
		row, exists := rows[item.ID]
		if !exists {
			errCode := "node_not_found"
			if source == BatchExportSourceProjectAssets {
				errCode = "asset_not_found"
			}
			result.Items[index] = BatchExportItemResult{
				ID:          item.ID,
				DisplayName: strings.TrimSpace(item.DisplayName),
				Status:      BatchExportItemFailed,
				ErrorCode:   errCode,
			}
			result.FailedCount++
			continue
		}
		displayName := resolveBatchExportDisplayName(source, row, item.DisplayName)
		markFailed := func(code string) {
			result.Items[index] = BatchExportItemResult{
				ID:          item.ID,
				DisplayName: displayName,
				Status:      BatchExportItemFailed,
				ErrorCode:   code,
			}
			result.FailedCount++
		}

		// 画布项强制核对预期指纹（缺失或不匹配均拒绝），且在去重前执行，避免漂移项顶掉同键有效项
		if source == BatchExportSourceCanvasNodes {
			if item.ExpectedAssetID == "" || item.ExpectedAssetID != row.assetID {
				markFailed("export_source_changed")
				continue
			}
			if row.kind == "text" && (item.ExpectedTextHash == "" || item.ExpectedTextHash != sha256Hex(row.textBody)) {
				markFailed("export_source_changed")
				continue
			}
		}

		if row.assetID == "" || row.assetStatus != "ready" {
			markFailed("asset_not_ready")
			continue
		}
		if row.kind == "text" {
			if strings.TrimSpace(row.textBody) == "" {
				markFailed("source_text_empty")
				continue
			}
		} else if row.relativePath == "" {
			markFailed("export_source_missing")
			continue
		}

		dedupKey := batchExportDedupKey(row.kind, row.blobID, row.assetID)
		if firstID, duplicate := dedupOwner[dedupKey]; duplicate {
			result.Items[index] = BatchExportItemResult{
				ID:          item.ID,
				DisplayName: displayName,
				Status:      BatchExportItemDeduped,
				DedupOfID:   firstID,
			}
			result.DedupedCount++
			continue
		}
		dedupOwner[dedupKey] = item.ID

		baseName := strings.TrimSpace(row.assetName)
		if source == BatchExportSourceCanvasNodes {
			baseName = canvasExportBaseName(row.nodeName, row.assetName)
		}
		ext := service.batchExport.CanonicalExtension(row.kind, row.mimeType, row.relativePath)
		stem, normalizedExt := service.batchExport.SanitizeExportFileName(baseName, ext, row.kind)
		result.Items[index] = BatchExportItemResult{
			ID:          item.ID,
			DisplayName: displayName,
		}
		writeQueue = append(writeQueue, plannedBatchExportWrite{
			resultIndex:       index,
			kind:              row.kind,
			baseName:          baseName,
			ext:               ext,
			suggestedFileName: stem + normalizedExt,
			relativePath:      row.relativePath,
			textBody:          row.textBody,
		})
	}
	result.PlannedFiles = len(writeQueue)
	return result, writeQueue
}

func resolveBatchExportDisplayName(source BatchExportSource, row batchExportSourceRow, fallback string) string {
	if source == BatchExportSourceCanvasNodes {
		if base := canvasExportBaseName(row.nodeName, row.assetName); base != "" {
			return base
		}
	} else if name := strings.TrimSpace(row.assetName); name != "" {
		return name
	}
	if trimmed := strings.TrimSpace(fallback); trimmed != "" {
		return trimmed
	}
	return row.kind
}

func (service *Service) runBatchExportWrites(
	jobCtx context.Context,
	resolvedDir string,
	writeQueue []plannedBatchExportWrite,
	result *BatchExportResult,
	onProgress func(BatchExportProgress),
) {
	var seq uint64
	completed := 0
	emit := func(phase BatchExportPhase, currentName string) {
		if onProgress == nil {
			return
		}
		seq++
		onProgress(BatchExportProgress{
			JobID:       result.JobID,
			Seq:         seq,
			Phase:       phase,
			Total:       result.PlannedFiles,
			Completed:   completed,
			Exported:    result.ExportedCount,
			Failed:      result.FailedCount,
			Deduped:     result.DedupedCount,
			CurrentName: currentName,
		})
	}

	firstName := ""
	if len(writeQueue) > 0 {
		firstName = writeQueue[0].suggestedFileName
	}
	emit(BatchExportPhaseRunning, firstName)

	cancelled := false
	for index, entry := range writeQueue {
		if jobCtx.Err() != nil {
			markRemainingCancelled(writeQueue[index:], result)
			cancelled = true
			break
		}
		var (
			fileName string
			filePath string
			writeErr error
		)
		if entry.kind == "text" {
			fileName, filePath, writeErr = service.batchExport.ExportTextToDirectory(jobCtx, entry.textBody, resolvedDir, entry.baseName)
		} else {
			fileName, filePath, writeErr = service.batchExport.ExportMediaToDirectory(jobCtx, entry.relativePath, resolvedDir, entry.baseName, entry.ext, entry.kind)
		}
		if writeErr != nil {
			if isBatchExportCancelled(jobCtx, writeErr) {
				markRemainingCancelled(writeQueue[index:], result)
				cancelled = true
				break
			}
			errCode, errParams := extractBatchExportError(writeErr)
			item := &result.Items[entry.resultIndex]
			item.Status = BatchExportItemFailed
			item.ErrorCode = errCode
			item.ErrorParams = errParams
			result.FailedCount++
		} else {
			item := &result.Items[entry.resultIndex]
			item.Status = BatchExportItemExported
			item.FileName = fileName
			item.FilePath = filePath
			result.ExportedCount++
		}
		completed++
		if index+1 < len(writeQueue) {
			emit(BatchExportPhaseRunning, writeQueue[index+1].suggestedFileName)
		}
	}

	if !cancelled && jobCtx.Err() != nil && result.PlannedFiles == 0 {
		cancelled = true
	}
	if cancelled {
		emit(BatchExportPhaseCancelled, "")
		return
	}
	emit(BatchExportPhaseCompleted, "")
}

func markRemainingCancelled(remaining []plannedBatchExportWrite, result *BatchExportResult) {
	for _, entry := range remaining {
		item := &result.Items[entry.resultIndex]
		item.Status = BatchExportItemCancelled
		item.ErrorCode = "export_cancelled"
		result.CancelledCount++
	}
}

func isBatchExportCancelled(jobCtx context.Context, err error) bool {
	if jobCtx.Err() != nil || errors.Is(err, context.Canceled) {
		return true
	}
	appErr, ok := platform.AsAppError(err)
	return ok && appErr.Code == "export_cancelled"
}

func extractBatchExportError(err error) (string, map[string]string) {
	if appErr, ok := platform.AsAppError(err); ok && appErr.Code != "" {
		return appErr.Code, appErr.Params
	}
	return "export_failed", nil
}

func (service *Service) CancelBatchExport(_ context.Context, jobID string) bool {
	jobID = strings.TrimSpace(jobID)
	if jobID == "" {
		return false
	}
	service.exportMu.Lock()
	if service.activeExport != nil && service.activeExport.jobID == jobID {
		cancel := service.activeExport.cancel
		service.exportMu.Unlock()
		cancel()
		return true
	}
	service.recordEarlyCancelLocked(jobID)
	service.exportMu.Unlock()
	return false
}

func (service *Service) recordEarlyCancelLocked(jobID string) {
	if service.earlyCancels == nil {
		service.earlyCancels = make(map[string]struct{}, maxEarlyBatchCancels)
	}
	if _, exists := service.earlyCancels[jobID]; exists {
		return
	}
	for len(service.earlyCancelOrder) >= maxEarlyBatchCancels {
		oldest := service.earlyCancelOrder[0]
		service.earlyCancelOrder = service.earlyCancelOrder[1:]
		delete(service.earlyCancels, oldest)
	}
	service.earlyCancels[jobID] = struct{}{}
	service.earlyCancelOrder = append(service.earlyCancelOrder, jobID)
}

func (service *Service) CloseBatchExports() error {
	service.exportMu.Lock()
	service.exportClosed = true
	active := service.activeExport
	service.exportMu.Unlock()
	if active != nil {
		active.cancel()
		<-active.done
	}
	return nil
}

type batchExportCloser struct {
	service *Service
}

func (closer batchExportCloser) Close() error {
	if closer.service == nil {
		return nil
	}
	return closer.service.CloseBatchExports()
}

func (service *Service) BatchExportCloser() io.Closer {
	return batchExportCloser{service: service}
}
