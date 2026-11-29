package asset

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

var ErrAssetNotFound = errors.New("asset: not found")

type Asset struct {
	ID           string  `json:"id"`
	ProjectID    string  `json:"project_id"`
	Kind         string  `json:"kind"`
	BlobID       string  `json:"blob_id"`
	TextBody     string  `json:"text_body"`
	Name         string  `json:"name"`
	MIMEType     string  `json:"mime_type"`
	RelativePath string  `json:"relative_path"`
	SizeBytes    int64   `json:"size_bytes"`
	DurationMS   int64   `json:"duration_ms"`
	FPS          float64 `json:"fps"`
	Width        int     `json:"width"`
	Height       int     `json:"height"`
	MediaURL     string  `json:"media_url"`
	HasMetadata  bool    `json:"has_metadata"`
}

// AssetSummary carries the identity fields other modules need to validate
// asset ownership without reading asset bodies.
type AssetSummary struct {
	ID        string `json:"id"`
	ProjectID string `json:"project_id"`
	Kind      string `json:"kind"`
}

// Blob is the immutable managed media file shared by logical records.
type Blob struct {
	ID           string  `json:"id"`
	Kind         string  `json:"kind"`
	MIMEType     string  `json:"mime_type"`
	RelativePath string  `json:"relative_path"`
	SizeBytes    int64   `json:"size_bytes"`
	Width        int     `json:"width"`
	Height       int     `json:"height"`
	DurationMS   int64   `json:"duration_ms"`
	FPS          float64 `json:"fps"`
	CreatedAt    int64   `json:"created_at"`
	MediaURL     string  `json:"media_url"`
}

type MediaPreview struct {
	DurationMS  int64   `json:"duration_ms"`
	FPS         float64 `json:"fps"`
	Name        string  `json:"name"`
	MIMEType    string  `json:"mime_type"`
	MediaURL    string  `json:"media_url"`
	SizeBytes   int64   `json:"size_bytes"`
	Width       int     `json:"width"`
	Height      int     `json:"height"`
	HasMetadata bool    `json:"has_metadata"`
}

const (
	UsageTierBlocking   = 1
	UsageTierDetachable = 2
)

// ErrInvalidMedia classifies a fully copied media payload whose bytes cannot
// be decoded or whose detected type does not satisfy the requested contract.
var ErrInvalidMedia = errors.New("asset: invalid media")

func invalidMediaf(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidMedia, fmt.Sprintf(format, args...))
}

func invalidMediaWrap(operation string, err error) error {
	return fmt.Errorf("%w: %s: %w", ErrInvalidMedia, operation, err)
}

type AssetUsage struct {
	Tier          int    `json:"tier"`
	Kind          string `json:"kind"`
	NodeID        string `json:"node_id"`
	Location      string `json:"location"`
	OutputAssetID string `json:"output_asset_id"`
	OutputName    string `json:"output_name"`
}

type UsageChecker interface {
	AssetUsages(context.Context, string) ([]AssetUsage, error)
}

// ProjectChecker reports whether a target project exists.
type ProjectChecker interface {
	ProjectExists(ctx context.Context, projectID string) (bool, error)
}

type InUseError struct{ Usages []AssetUsage }

func (operationErr *InUseError) Error() string {
	return fmt.Sprintf("asset: in use: %+v", operationErr.Usages)
}

type Service struct {
	changes         *platform.Changes
	store           *platform.Store
	media           *platform.MediaServer
	mu              sync.RWMutex
	checkers        []UsageChecker
	blobCheckers    []BlobHolderChecker
	projectCheckers []ProjectChecker
}

func New(store *platform.Store, changes *platform.Changes, media *platform.MediaServer) *Service {
	return &Service{store: store, changes: changes, media: media}
}

func (service *Service) RegisterProjectChecker(checker ProjectChecker) {
	service.mu.Lock()
	defer service.mu.Unlock()
	service.projectCheckers = append(service.projectCheckers, checker)
}

func (service *Service) ensureProjectExists(ctx context.Context, projectID string) error {
	if projectID == "" {
		return fmt.Errorf("asset: project id is required")
	}
	service.mu.RLock()
	checkers := append([]ProjectChecker(nil), service.projectCheckers...)
	service.mu.RUnlock()
	for _, checker := range checkers {
		exists, err := checker.ProjectExists(ctx, projectID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("asset: project not found: %s", projectID)
		}
	}
	return nil
}

// EnsureProjectExists lets other modules validate a project before creating
// records that reference it in the same write scope.
func (service *Service) EnsureProjectExists(ctx context.Context, projectID string) error {
	return service.ensureProjectExists(ctx, projectID)
}

// RegisterMediaOrigin authorizes browser CORS reads for managed media.
func (service *Service) RegisterMediaOrigin(origin string) error {
	return service.media.RegisterOrigin(origin)
}

func Migrations() []platform.Migration {
	return []platform.Migration{{
		Version: 2,
		Statements: []sqlite.Statement{
			{SQL: `CREATE TABLE blobs(
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL CHECK(kind IN ('image','video','audio')),
				mime_type TEXT NOT NULL,
				relative_path TEXT NOT NULL UNIQUE,
				size_bytes INTEGER NOT NULL,
				width INTEGER NOT NULL DEFAULT 0,
				height INTEGER NOT NULL DEFAULT 0,
				duration_ms INTEGER NOT NULL DEFAULT 0,
				fps REAL NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL
			)`},
			{SQL: `CREATE TABLE project_assets(
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				kind TEXT NOT NULL CHECK(kind IN ('text','image','video','audio')),
				blob_id TEXT REFERENCES blobs(id),
				text_body TEXT NOT NULL DEFAULT '',
				name TEXT NOT NULL DEFAULT '',
				created_at INTEGER NOT NULL,
				UNIQUE(project_id,id),
				CHECK((kind='text' AND blob_id IS NULL) OR (kind<>'text' AND blob_id IS NOT NULL))
			)`},
			{SQL: `CREATE INDEX project_assets_project_kind ON project_assets(project_id,kind)`},
			{SQL: `CREATE INDEX project_assets_blob ON project_assets(blob_id)`},
			{SQL: `CREATE TABLE asset_metadata(
				asset_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				provider_id TEXT NOT NULL DEFAULT '',
				model_id TEXT NOT NULL,
				input_mode TEXT NOT NULL,
				prompt TEXT NOT NULL DEFAULT '',
				params_json TEXT NOT NULL DEFAULT '{}',
				created_at INTEGER NOT NULL,
				FOREIGN KEY(project_id,asset_id) REFERENCES project_assets(project_id,id) ON DELETE CASCADE,
				UNIQUE(project_id,asset_id)
			)`},
			{SQL: `CREATE INDEX asset_metadata_project ON asset_metadata(project_id)`},
			{SQL: `CREATE TABLE asset_metadata_inputs(
				id TEXT PRIMARY KEY,
				output_asset_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				slot_index INTEGER NOT NULL,
				role TEXT NOT NULL,
				kind TEXT NOT NULL CHECK(kind IN ('text','image','video','audio')),
				name TEXT NOT NULL DEFAULT '',
				input_asset_id TEXT REFERENCES project_assets(id) ON DELETE SET NULL,
				input_blob_id TEXT REFERENCES blobs(id) ON DELETE SET NULL,
				removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1)),
				FOREIGN KEY(project_id,output_asset_id) REFERENCES asset_metadata(project_id,asset_id) ON DELETE CASCADE,
				UNIQUE(output_asset_id,slot_index)
			)`},
			{SQL: `CREATE INDEX asset_metadata_inputs_input_asset ON asset_metadata_inputs(input_asset_id) WHERE input_asset_id IS NOT NULL`},
		},
	}}
}

func (service *Service) GetAsset(ctx context.Context, id string) (Asset, error) {
	rows, operationErr := service.store.Query(ctx, `SELECT `+assetColumns+`
		FROM project_assets pa LEFT JOIN blobs b ON b.id=pa.blob_id WHERE pa.id=?`, id)
	if operationErr != nil {
		return Asset{}, operationErr
	}
	if len(rows.Values) == 0 {
		return Asset{}, fmt.Errorf("%w: %s", ErrAssetNotFound, id)
	}
	return service.fromRow(rows.Values[0])
}

// GetAssetSummaries batch-reads identity fields, omitting missing assets.
func (service *Service) GetAssetSummaries(ctx context.Context, assetIDs []string) (map[string]AssetSummary, error) {
	summaries := map[string]AssetSummary{}
	ids := make([]any, 0, len(assetIDs))
	seen := make(map[string]struct{}, len(assetIDs))
	for _, id := range assetIDs {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		return summaries, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	rows, err := service.store.Query(ctx,
		`SELECT id,project_id,kind FROM project_assets WHERE id IN (`+placeholders+`)`,
		ids...,
	)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		id, idOK := row[0].(string)
		projectID, projectOK := row[1].(string)
		kind, kindOK := row[2].(string)
		if !idOK || !projectOK || !kindOK {
			return nil, fmt.Errorf("asset: stored summary has unexpected column types")
		}
		summaries[id] = AssetSummary{ID: id, ProjectID: projectID, Kind: kind}
	}
	return summaries, nil
}

func (service *Service) ListProjectAssets(ctx context.Context, projectID string) ([]Asset, error) {
	rows, operationErr := service.store.Query(ctx, `SELECT `+assetColumns+`
		FROM project_assets pa LEFT JOIN blobs b ON b.id=pa.blob_id
		WHERE pa.project_id=? AND pa.kind!='text' ORDER BY pa.id`, projectID)
	if operationErr != nil {
		return nil, operationErr
	}
	out := []Asset{}
	for _, value := range rows.Values {
		assetRecord, operationErr := service.fromRow(value)
		if operationErr != nil {
			return nil, operationErr
		}
		out = append(out, assetRecord)
	}
	return out, nil
}

// Preview returns display metadata for a media asset, or nil for text and
// assets without a managed file.
func (service *Service) Preview(assetRecord Asset) *MediaPreview {
	if assetRecord.Kind == "text" || assetRecord.RelativePath == "" {
		return nil
	}
	mediaURL := assetRecord.MediaURL
	if mediaURL == "" {
		mediaURL = service.media.URL(assetRecord.RelativePath)
	}
	return &MediaPreview{
		DurationMS:  assetRecord.DurationMS,
		FPS:         assetRecord.FPS,
		Name:        assetRecord.Name,
		MIMEType:    assetRecord.MIMEType,
		MediaURL:    mediaURL,
		SizeBytes:   assetRecord.SizeBytes,
		Width:       assetRecord.Width,
		Height:      assetRecord.Height,
		HasMetadata: assetRecord.HasMetadata,
	}
}

func (service *Service) GetMediaPreviews(ctx context.Context, assetIDs []string) (map[string]MediaPreview, error) {
	previews := map[string]MediaPreview{}
	ids := make([]any, 0, len(assetIDs))
	seen := make(map[string]struct{}, len(assetIDs))
	for _, id := range assetIDs {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		return previews, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	rows, err := service.store.Query(ctx, `SELECT `+assetColumns+`
		FROM project_assets pa JOIN blobs b ON b.id=pa.blob_id
		WHERE pa.kind!='text' AND pa.id IN (`+placeholders+`)`, ids...)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		assetRecord, err := service.fromRow(row)
		if err != nil {
			return nil, err
		}
		if preview := service.Preview(assetRecord); preview != nil {
			previews[assetRecord.ID] = *preview
		}
	}
	return previews, nil
}

const assetColumns = `pa.id,pa.project_id,pa.kind,COALESCE(pa.blob_id,''),pa.text_body,
	pa.name,COALESCE(b.mime_type,''),COALESCE(b.relative_path,''),
	COALESCE(b.size_bytes,0),COALESCE(b.width,0),COALESCE(b.height,0),
	COALESCE(b.duration_ms,0),COALESCE(b.fps,0.0),
	EXISTS(SELECT 1 FROM asset_metadata am WHERE am.asset_id=pa.id)`

func (service *Service) fromRow(row []any) (Asset, error) {
	if len(row) != 14 {
		return Asset{}, fmt.Errorf("asset: expected 14 columns, got %d", len(row))
	}
	id, idOK := row[0].(string)
	projectID, projectOK := row[1].(string)
	kind, kindOK := row[2].(string)
	blobID, blobOK := row[3].(string)
	textBody, textOK := row[4].(string)
	name, nameOK := row[5].(string)
	mimeType, mimeOK := row[6].(string)
	relativePath, pathOK := row[7].(string)
	sizeBytes, sizeOK := row[8].(int64)
	width, widthOK := row[9].(int64)
	height, heightOK := row[10].(int64)
	duration, durationOK := row[11].(int64)
	fps, fpsOK := row[12].(float64)
	hasMetadata, metadataOK := row[13].(int64)
	if !idOK || !projectOK || !kindOK || !blobOK || !textOK || !nameOK || !mimeOK || !pathOK || !sizeOK || !widthOK || !heightOK || !durationOK || !fpsOK || !metadataOK {
		return Asset{}, fmt.Errorf("asset: stored row has unexpected column types")
	}
	assetRecord := Asset{
		ID:           id,
		ProjectID:    projectID,
		Kind:         kind,
		BlobID:       blobID,
		TextBody:     textBody,
		Name:         name,
		MIMEType:     mimeType,
		RelativePath: relativePath,
		SizeBytes:    sizeBytes,
		Width:        int(width),
		Height:       int(height),
		DurationMS:   duration,
		FPS:          fps,
		HasMetadata:  hasMetadata != 0,
	}
	if relativePath != "" {
		assetRecord.MediaURL = service.media.URL(relativePath)
	}
	return assetRecord, nil
}
