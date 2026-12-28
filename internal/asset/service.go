package asset

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

var ErrAssetNotFound = platform.NewAppError("asset_not_found", nil)

const (
	StatusPending = "pending"
	StatusReady   = "ready"
	StatusFailed  = "failed"
)

const (
	VisibilityProject  = "project"
	VisibilityInternal = "internal"
)

type Asset struct {
	ID              string  `json:"id"`
	ProjectID       string  `json:"project_id"`
	Kind            string  `json:"kind"`
	Status          string  `json:"status,omitempty"`
	Visibility      string  `json:"visibility,omitempty"`
	BlobID          string  `json:"blob_id"`
	TextBody        string  `json:"text_body"`
	Name            string  `json:"name"`
	MIMEType        string  `json:"mime_type"`
	RelativePath    string  `json:"relative_path"`
	SizeBytes       int64   `json:"size_bytes"`
	DurationMS      int64   `json:"duration_ms"`
	VideoDurationMS int64   `json:"video_duration_ms,omitempty"`
	FPS             float64 `json:"fps"`
	Width           int     `json:"width"`
	Height          int     `json:"height"`
	MediaURL        string  `json:"media_url"`
	ThumbnailURL    string  `json:"thumbnail_url,omitempty"`
	HasMetadata     bool    `json:"has_metadata"`
	HasDerivation   bool    `json:"has_derivation"`
}

func (a Asset) EffectiveVideoDurationMS() int64 {
	if a.VideoDurationMS > 0 {
		return a.VideoDurationMS
	}
	return a.DurationMS
}

type AssetSummary struct {
	ID        string `json:"id"`
	ProjectID string `json:"project_id"`
	Kind      string `json:"kind"`
}

type AssetRecord struct {
	ID        string
	ProjectID string
	Kind      string
	Status    string
	BlobID    string
	TextBody  string
}

type Blob struct {
	ID              string  `json:"id"`
	Kind            string  `json:"kind"`
	MIMEType        string  `json:"mime_type"`
	RelativePath    string  `json:"relative_path"`
	SizeBytes       int64   `json:"size_bytes"`
	Width           int     `json:"width"`
	Height          int     `json:"height"`
	DurationMS      int64   `json:"duration_ms"`
	VideoDurationMS int64   `json:"video_duration_ms,omitempty"`
	FPS             float64 `json:"fps"`
	CreatedAt       int64   `json:"created_at"`
	MediaURL        string  `json:"media_url"`
	ThumbnailURL    string  `json:"thumbnail_url,omitempty"`
}

type MediaPreview struct {
	DurationMS      int64   `json:"duration_ms"`
	VideoDurationMS int64   `json:"video_duration_ms,omitempty"`
	FPS             float64 `json:"fps"`
	Name            string  `json:"name"`
	MIMEType        string  `json:"mime_type"`
	MediaURL        string  `json:"media_url"`
	// 为空时调用方应回退到 MediaURL
	ThumbnailURL  string `json:"thumbnail_url,omitempty"`
	SizeBytes     int64  `json:"size_bytes"`
	Width         int    `json:"width"`
	Height        int    `json:"height"`
	HasMetadata   bool   `json:"has_metadata"`
	HasDerivation bool   `json:"has_derivation"`
}

const (
	UsageTierBlocking   = 1
	UsageTierDetachable = 2
)

var ErrInvalidMedia = platform.NewAppError("invalid_media", nil)

func invalidMediaError(code string, params map[string]string, cause error) error {
	if cause == nil {
		return platform.WrapAppError(code, params, ErrInvalidMedia)
	}
	return platform.WrapAppError(code, params, errors.Join(ErrInvalidMedia, cause))
}

type AssetUsage struct {
	Tier          int    `json:"tier"`
	Kind          string `json:"kind"`
	NodeID        string `json:"node_id"`
	NodeName      string `json:"node_name,omitempty"`
	Location      string `json:"location"`
	OutputAssetID string `json:"output_asset_id"`
	OutputName    string `json:"output_name"`
}

type UsageChecker interface {
	AssetUsages(context.Context, string) ([]AssetUsage, error)
}

type ProjectChecker interface {
	ProjectExists(ctx context.Context, projectID string) (bool, error)
}

type InUseError struct{ Usages []AssetUsage }

func (operationErr *InUseError) Error() string {
	return fmt.Sprintf("asset: in use: %+v", operationErr.Usages)
}

func (operationErr *InUseError) Unwrap() error {
	return platform.NewAppError("asset_in_use", nil)
}

type Service struct {
	changes              *platform.Changes
	store                *platform.Store
	media                *platform.MediaServer
	mu                   sync.RWMutex
	checkers             []UsageChecker
	blobCheckers         []BlobHolderChecker
	projectCheckers      []ProjectChecker
	activePending        map[string]*pendingUploadState
	activeArchives       map[string]*pendingUploadState
	batchExportChunkHook atomic.Pointer[func(tmpPath string, written int64)]
}

func New(store *platform.Store, changes *platform.Changes, media *platform.MediaServer) *Service {
	return &Service{
		store:          store,
		changes:        changes,
		media:          media,
		activePending:  map[string]*pendingUploadState{},
		activeArchives: map[string]*pendingUploadState{},
	}
}

func (service *Service) RegisterProjectChecker(checker ProjectChecker) {
	service.mu.Lock()
	defer service.mu.Unlock()
	service.projectCheckers = append(service.projectCheckers, checker)
}

func (service *Service) ensureProjectExists(ctx context.Context, projectID string) error {
	if projectID == "" {
		return platform.NewAppError("project_id_required", nil)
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
			return platform.NewAppError("project_not_found", nil)
		}
	}
	return nil
}

func (service *Service) EnsureProjectExists(ctx context.Context, projectID string) error {
	return service.ensureProjectExists(ctx, projectID)
}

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
				video_duration_ms INTEGER NOT NULL DEFAULT 0,
				fps REAL NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL
			)`},
			{SQL: `CREATE TABLE project_assets(
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				kind TEXT NOT NULL CHECK(kind IN ('text','image','video','audio')),
				status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('pending','ready','failed')),
				visibility TEXT NOT NULL DEFAULT 'project' CHECK(visibility IN ('project','internal')),
				blob_id TEXT REFERENCES blobs(id),
				text_body TEXT NOT NULL DEFAULT '',
				name TEXT NOT NULL DEFAULT '',
				created_at INTEGER NOT NULL,
				UNIQUE(project_id,id),
				CHECK(
					(kind='text' AND status='ready' AND blob_id IS NULL)
					OR (kind<>'text' AND status='ready' AND blob_id IS NOT NULL)
					OR (kind<>'text' AND status IN ('pending','failed') AND blob_id IS NULL)
				)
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
			{SQL: `CREATE TABLE asset_derivations(
				asset_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				operation TEXT NOT NULL,
				params_json TEXT NOT NULL DEFAULT '{}',
				created_at INTEGER NOT NULL,
				FOREIGN KEY(project_id,asset_id) REFERENCES project_assets(project_id,id) ON DELETE CASCADE,
				UNIQUE(project_id,asset_id)
			)`},
			{SQL: `CREATE INDEX asset_derivations_project ON asset_derivations(project_id)`},
			{SQL: `CREATE TABLE asset_derivation_inputs(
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
				FOREIGN KEY(project_id,output_asset_id) REFERENCES asset_derivations(project_id,asset_id) ON DELETE CASCADE,
				UNIQUE(output_asset_id,slot_index)
			)`},
			{SQL: `CREATE INDEX asset_derivation_inputs_input_asset ON asset_derivation_inputs(input_asset_id) WHERE input_asset_id IS NOT NULL`},
		},
	}, {
		Version: 8,
		Statements: []sqlite.Statement{
			{SQL: `CREATE INDEX project_assets_status ON project_assets(status) WHERE status<>'ready'`},
		},
	}}
}

func (service *Service) GetAssets(ctx context.Context, assetIDs []string) (map[string]Asset, error) {
	assets := map[string]Asset{}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		var rows [][]any
		blobIDs := []string{}
		err := platform.EachIDBatch(uniqueAssetIDs(assetIDs), func(batch []string) error {
			args := make([]any, len(batch))
			for index, id := range batch {
				args[index] = id
			}
			result, err := service.store.Query(ctx, `SELECT `+projectAssetColumns+`
				FROM project_assets pa WHERE pa.id IN (`+platform.SQLPlaceholders(len(batch))+`)`, args...)
			if err != nil {
				return err
			}
			for _, row := range result.Values {
				if len(row) != 10 {
					return fmt.Errorf("asset: expected 10 asset columns, got %d", len(row))
				}
				blobID, ok := row[4].(string)
				if !ok {
					return fmt.Errorf("asset: stored row has unexpected column types")
				}
				rows = append(rows, row)
				blobIDs = append(blobIDs, blobID)
			}
			return nil
		})
		if err != nil {
			return err
		}
		blobs, err := service.GetBlobs(ctx, blobIDs)
		if err != nil {
			return err
		}
		for _, row := range rows {
			record, err := service.assetFromRow(row, blobs)
			if err != nil {
				return err
			}
			assets[record.ID] = record
		}
		return nil
	})
	return assets, err
}

func (service *Service) GetAsset(ctx context.Context, id string) (Asset, error) {
	var record Asset
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, queryErr := service.store.Query(ctx, `SELECT `+projectAssetColumns+`
			FROM project_assets pa WHERE pa.id=?`, id)
		if queryErr != nil {
			return queryErr
		}
		if len(rows.Values) == 0 {
			return fmt.Errorf("%w: %s", ErrAssetNotFound, id)
		}
		value := rows.Values[0]
		if len(value) != 10 {
			return fmt.Errorf("asset: expected 10 asset columns, got %d", len(value))
		}
		blobID, ok := value[4].(string)
		if !ok {
			return fmt.Errorf("asset: stored row has unexpected column types")
		}
		blobs := map[string]Blob{}
		if blobID != "" {
			var queryErr error
			blobs, queryErr = service.GetBlobs(ctx, []string{blobID})
			if queryErr != nil {
				return queryErr
			}
		}
		var parseErr error
		record, parseErr = service.assetFromRow(value, blobs)
		return parseErr
	})
	if err != nil {
		return Asset{}, err
	}
	return record, nil
}

func (service *Service) GetAssetSummaries(ctx context.Context, assetIDs []string) (map[string]AssetSummary, error) {
	summaries := map[string]AssetSummary{}
	ids := uniqueAssetIDs(assetIDs)
	if len(ids) == 0 {
		return summaries, nil
	}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		return platform.EachIDBatch(ids, func(batch []string) error {
			args := make([]any, len(batch))
			for index, id := range batch {
				args[index] = id
			}
			rows, err := service.store.Query(ctx,
				`SELECT id,project_id,kind FROM project_assets WHERE status='ready' AND id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
				args...,
			)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				id, idOK := row[0].(string)
				projectID, projectOK := row[1].(string)
				kind, kindOK := row[2].(string)
				if !idOK || !projectOK || !kindOK {
					return fmt.Errorf("asset: stored summary has unexpected column types")
				}
				summaries[id] = AssetSummary{ID: id, ProjectID: projectID, Kind: kind}
			}
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	return summaries, nil
}

func (service *Service) GetAssetRecords(ctx context.Context, assetIDs []string) (map[string]AssetRecord, error) {
	records := map[string]AssetRecord{}
	ids := uniqueAssetIDs(assetIDs)
	if len(ids) == 0 {
		return records, nil
	}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		return platform.EachIDBatch(ids, func(batch []string) error {
			args := make([]any, len(batch))
			for index, id := range batch {
				args[index] = id
			}
			rows, err := service.store.Query(ctx,
				`SELECT id,project_id,kind,status,COALESCE(blob_id,''),text_body FROM project_assets WHERE id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
				args...,
			)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				if len(row) != 6 {
					return fmt.Errorf("asset: expected 6 record columns, got %d", len(row))
				}
				id, idOK := row[0].(string)
				projectID, projectOK := row[1].(string)
				kind, kindOK := row[2].(string)
				status, statusOK := row[3].(string)
				blobID, blobOK := row[4].(string)
				textBody, textOK := row[5].(string)
				if !idOK || !projectOK || !kindOK || !statusOK || !blobOK || !textOK {
					return fmt.Errorf("asset: stored record has unexpected column types")
				}
				records[id] = AssetRecord{
					ID:        id,
					ProjectID: projectID,
					Kind:      kind,
					Status:    status,
					BlobID:    blobID,
					TextBody:  textBody,
				}
			}
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	return records, nil
}

func (service *Service) ListProjectAssets(ctx context.Context, projectID string) ([]Asset, error) {
	out := []Asset{}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, `SELECT `+projectAssetColumns+`
			FROM project_assets pa
			WHERE pa.project_id=? AND pa.kind!='text' AND pa.status='ready' AND pa.visibility='project' ORDER BY pa.id`, projectID)
		if err != nil {
			return err
		}
		blobIDs := make([]string, 0, len(rows.Values))
		for _, value := range rows.Values {
			if len(value) != 10 {
				return fmt.Errorf("asset: expected 10 asset columns, got %d", len(value))
			}
			blobID, ok := value[4].(string)
			if !ok {
				return fmt.Errorf("asset: stored row has unexpected column types")
			}
			blobIDs = append(blobIDs, blobID)
		}
		blobs, err := service.GetBlobs(ctx, blobIDs)
		if err != nil {
			return err
		}
		for _, value := range rows.Values {
			assetRecord, err := service.assetFromRow(value, blobs)
			if err != nil {
				return err
			}
			out = append(out, assetRecord)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (service *Service) CountProjectMediaAssets(ctx context.Context, projectIDs []string) (map[string]int, error) {
	counts := make(map[string]int, len(projectIDs))
	err := platform.EachIDBatch(uniqueAssetIDs(projectIDs), func(batch []string) error {
		args := make([]any, len(batch))
		for index, id := range batch {
			args[index] = id
		}
		rows, err := service.store.Query(ctx, `SELECT project_id,COUNT(*) FROM project_assets
			WHERE kind!='text' AND status='ready' AND visibility='project' AND project_id IN (`+platform.SQLPlaceholders(len(batch))+`)
			GROUP BY project_id`, args...)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			projectID, idOK := row[0].(string)
			count, countOK := row[1].(int64)
			if !idOK || !countOK {
				return fmt.Errorf("asset: stored media count has unexpected column types")
			}
			counts[projectID] = int(count)
		}
		return nil
	})
	return counts, err
}

type ProjectCover struct {
	Kind    string
	Preview MediaPreview
}

func (service *Service) FirstProjectCovers(ctx context.Context, projectIDs []string) (map[string]ProjectCover, error) {
	covers := make(map[string]ProjectCover, len(projectIDs))
	coverAssets := make(map[string]string, len(projectIDs))
	coverKinds := make(map[string]string, len(projectIDs))
	assetIDs := make([]string, 0, len(projectIDs))
	for _, projectID := range uniqueAssetIDs(projectIDs) {
		for _, kind := range []string{"image", "video"} {
			rows, err := service.store.Query(ctx,
				"SELECT id FROM project_assets WHERE project_id=? AND kind=? AND status='ready' AND visibility='project' ORDER BY id LIMIT 1", projectID, kind)
			if err != nil {
				return nil, err
			}
			if len(rows.Values) == 0 {
				continue
			}
			assetID, ok := rows.Values[0][0].(string)
			if !ok {
				return nil, fmt.Errorf("asset: stored asset id has unexpected type")
			}
			coverAssets[projectID], coverKinds[projectID] = assetID, kind
			assetIDs = append(assetIDs, assetID)
			break
		}
	}
	previews, err := service.GetMediaPreviews(ctx, assetIDs)
	if err != nil {
		return nil, err
	}
	for projectID, assetID := range coverAssets {
		if preview, ok := previews[assetID]; ok && preview.MediaURL != "" {
			covers[projectID] = ProjectCover{Kind: coverKinds[projectID], Preview: preview}
		}
	}
	return covers, nil
}

func (service *Service) Preview(assetRecord Asset) *MediaPreview {
	if assetRecord.Kind == "text" || assetRecord.RelativePath == "" ||
		(assetRecord.Status != "" && assetRecord.Status != StatusReady) {
		return nil
	}
	mediaURL := assetRecord.MediaURL
	if mediaURL == "" {
		mediaURL = service.media.URL(assetRecord.RelativePath)
	}
	return &MediaPreview{
		ThumbnailURL:    assetRecord.ThumbnailURL,
		DurationMS:      assetRecord.DurationMS,
		VideoDurationMS: assetRecord.VideoDurationMS,
		FPS:             assetRecord.FPS,
		Name:            assetRecord.Name,
		MIMEType:        assetRecord.MIMEType,
		MediaURL:        mediaURL,
		SizeBytes:       assetRecord.SizeBytes,
		Width:           assetRecord.Width,
		Height:          assetRecord.Height,
		HasMetadata:     assetRecord.HasMetadata,
		HasDerivation:   assetRecord.HasDerivation,
	}
}

func (service *Service) GetMediaPreviews(ctx context.Context, assetIDs []string) (map[string]MediaPreview, error) {
	previews := map[string]MediaPreview{}
	ids := uniqueAssetIDs(assetIDs)
	if len(ids) == 0 {
		return previews, nil
	}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		values := [][]any{}
		blobIDs := []string{}
		err := platform.EachIDBatch(ids, func(batch []string) error {
			args := make([]any, len(batch))
			for index, id := range batch {
				args[index] = id
			}
			rows, err := service.store.Query(ctx, `SELECT `+projectAssetColumns+`
				FROM project_assets pa
				WHERE pa.kind!='text' AND pa.status='ready' AND pa.id IN (`+platform.SQLPlaceholders(len(batch))+`)`, args...)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				if len(row) != 10 {
					return fmt.Errorf("asset: expected 10 asset columns, got %d", len(row))
				}
				blobID, ok := row[4].(string)
				if !ok {
					return fmt.Errorf("asset: stored row has unexpected column types")
				}
				values = append(values, row)
				blobIDs = append(blobIDs, blobID)
			}
			return nil
		})
		if err != nil {
			return err
		}
		blobs, err := service.GetBlobs(ctx, blobIDs)
		if err != nil {
			return err
		}
		for _, row := range values {
			assetRecord, err := service.assetFromRow(row, blobs)
			if err != nil {
				return err
			}
			if preview := service.Preview(assetRecord); preview != nil {
				previews[assetRecord.ID] = *preview
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return previews, nil
}

const projectAssetColumns = `pa.id,pa.project_id,pa.kind,pa.status,COALESCE(pa.blob_id,''),pa.text_body,
	pa.name,pa.visibility,
	EXISTS(SELECT 1 FROM asset_metadata am WHERE am.asset_id=pa.id),
	EXISTS(SELECT 1 FROM asset_derivations ad WHERE ad.asset_id=pa.id)`

func uniqueAssetIDs(assetIDs []string) []string {
	ids := make([]string, 0, len(assetIDs))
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
	return ids
}

func (service *Service) assetFromRow(row []any, blobs map[string]Blob) (Asset, error) {
	if len(row) != 10 {
		return Asset{}, fmt.Errorf("asset: expected 10 columns, got %d", len(row))
	}
	id, idOK := row[0].(string)
	projectID, projectOK := row[1].(string)
	kind, kindOK := row[2].(string)
	status, statusOK := row[3].(string)
	blobID, blobOK := row[4].(string)
	textBody, textOK := row[5].(string)
	name, nameOK := row[6].(string)
	visibility, visibilityOK := row[7].(string)
	hasMetadata, metadataOK := row[8].(int64)
	hasDerivation, derivationOK := row[9].(int64)
	if !idOK || !projectOK || !kindOK || !statusOK || !blobOK || !textOK || !nameOK || !visibilityOK || !metadataOK || !derivationOK {
		return Asset{}, fmt.Errorf("asset: stored row has unexpected column types")
	}
	assetRecord := Asset{
		ID:            id,
		ProjectID:     projectID,
		Kind:          kind,
		Status:        status,
		Visibility:    visibility,
		BlobID:        blobID,
		TextBody:      textBody,
		Name:          name,
		HasMetadata:   hasMetadata != 0,
		HasDerivation: hasDerivation != 0,
	}
	if blob, ok := blobs[blobID]; ok {
		assetRecord.MIMEType = blob.MIMEType
		assetRecord.RelativePath = blob.RelativePath
		assetRecord.SizeBytes = blob.SizeBytes
		assetRecord.Width = blob.Width
		assetRecord.Height = blob.Height
		assetRecord.DurationMS = blob.DurationMS
		assetRecord.VideoDurationMS = blob.VideoDurationMS
		assetRecord.FPS = blob.FPS
		if blob.RelativePath != "" {
			assetRecord.MediaURL = blob.MediaURL
			assetRecord.ThumbnailURL = blob.ThumbnailURL
		}
	}
	return assetRecord, nil
}
