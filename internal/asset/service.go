package asset

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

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

func (service *Service) ImportImageFile(ctx context.Context, projectID, sourcePath string) (Asset, error) {
	source, err := os.Open(sourcePath)
	if err != nil {
		return Asset{}, fmt.Errorf("asset: open image: %w", err)
	}
	defer source.Close()
	return service.importMedia(ctx, projectID, filepath.Base(sourcePath), "", source, "image")
}

func (service *Service) ImportMediaFile(ctx context.Context, projectID, sourcePath string) (Asset, error) {
	source, err := os.Open(sourcePath)
	if err != nil {
		return Asset{}, err
	}
	defer source.Close()
	return service.importMedia(ctx, projectID, filepath.Base(sourcePath), "", source, "")
}

func (service *Service) ImageUploadURL(origin string) string {
	return service.media.UploadURL(origin)
}

// RegisterMediaOrigin authorizes browser CORS reads for managed media.
func (service *Service) RegisterMediaOrigin(origin string) error {
	return service.media.RegisterOrigin(origin)
}

// MediaUploadHandler streams requests through the validated archive flow.
func MediaUploadHandler(service *Service) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		query := request.URL.Query()
		record, err := service.importMedia(request.Context(), query.Get("project_id"), query.Get("name"), request.Header.Get("Content-Type"), request.Body, "")
		if err != nil {
			http.Error(response, err.Error(), http.StatusBadRequest)
			return
		}
		response.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(response).Encode(record)
	})
}

// archiveBlob validates and archives one source stream into the managed root
// without opening a database transaction. The caller owns managedPath and must
// remove it when the database transaction fails.
func (service *Service) archiveBlob(ctx context.Context, fileName, declaredMIME string, source io.Reader, requiredKind string) (blob Blob, managedPath string, err error) {
	if err = ctx.Err(); err != nil {
		return Blob{}, "", err
	}
	blobID := rand.Text()
	temporary, err := os.CreateTemp(service.media.Root(), "import-*.tmp")
	if err != nil {
		return Blob{}, "", fmt.Errorf("asset: create temporary media: %w", err)
	}
	temporaryPath := temporary.Name()
	defer func() {
		_ = temporary.Close()
		if err != nil {
			_ = os.Remove(temporaryPath)
			if managedPath != "" {
				_ = os.Remove(managedPath)
			}
		}
	}()

	size, err := io.Copy(temporary, source)
	if err != nil {
		if ctx.Err() != nil {
			return Blob{}, "", ctx.Err()
		}
		return Blob{}, "", fmt.Errorf("asset: write media: %w", err)
	}
	if size == 0 {
		return Blob{}, "", invalidMediaf("media is empty")
	}
	if _, err = temporary.Seek(0, io.SeekStart); err != nil {
		return Blob{}, "", fmt.Errorf("asset: inspect media: %w", err)
	}
	declared := normalizeMediaMIME(declaredMIME)
	kind, detectedMIME, extension := "image", "", ""
	width, height := 0, 0
	duration := int64(0)
	fps := float64(0)
	config, format, configErr := image.DecodeConfig(temporary)
	if configErr == nil {
		if err = validateImageDimensions(config.Width, config.Height); err != nil {
			return Blob{}, "", err
		}
		var supported bool
		detectedMIME, extension, supported = imageFormat(format)
		if !supported {
			return Blob{}, "", invalidMediaf("unsupported image format %q", format)
		}
		if _, err = temporary.Seek(0, io.SeekStart); err != nil {
			return Blob{}, "", fmt.Errorf("asset: rewind media: %w", err)
		}
		if _, _, decodeErr := image.Decode(temporary); decodeErr != nil {
			if ctx.Err() != nil {
				return Blob{}, "", ctx.Err()
			}
			return Blob{}, "", invalidMediaWrap("decode image", decodeErr)
		}
		width, height = config.Width, config.Height
	} else {
		if ctx.Err() != nil {
			return Blob{}, "", ctx.Err()
		}
		if requiredKind == "image" || strings.HasPrefix(declared, "image/") || format != "" {
			return Blob{}, "", invalidMediaWrap("decode image header", configErr)
		}
		var probed probedMedia
		probed, err = probeMedia(ctx, temporaryPath, fileName)
		kind, detectedMIME, extension = probed.kind, probed.mimeType, probed.extension
		width, height, duration = probed.width, probed.height, probed.duration
		fps = probed.fps
		if err != nil {
			return Blob{}, "", err
		}
	}
	if requiredKind != "" && kind != requiredKind {
		return Blob{}, "", invalidMediaf("expected %s, detected %s", requiredKind, kind)
	}
	if declared != "" && declared != detectedMIME {
		return Blob{}, "", invalidMediaf("declared MIME type %q does not match %q", declaredMIME, detectedMIME)
	}
	if err = temporary.Sync(); err != nil {
		return Blob{}, "", fmt.Errorf("asset: sync media: %w", err)
	}
	if err = temporary.Close(); err != nil {
		return Blob{}, "", fmt.Errorf("asset: close media: %w", err)
	}

	relativePath := blobID + extension
	targetPath := filepath.Join(service.media.Root(), relativePath)
	if err = os.Rename(temporaryPath, targetPath); err != nil {
		return Blob{}, "", fmt.Errorf("asset: archive media: %w", err)
	}
	managedPath = targetPath
	return Blob{
		ID:           blobID,
		Kind:         kind,
		MIMEType:     detectedMIME,
		RelativePath: relativePath,
		SizeBytes:    size,
		Width:        width,
		Height:       height,
		DurationMS:   duration,
		FPS:          fps,
		CreatedAt:    time.Now().UnixMilli(),
		MediaURL:     service.media.URL(relativePath),
	}, managedPath, nil
}

func (service *Service) importMedia(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, requiredKind string) (assetRecord Asset, err error) {
	prepared, err := service.PrepareMedia(ctx, projectID, fileName, declaredMIME, source, requiredKind)
	if err != nil {
		return Asset{}, err
	}
	defer prepared.Release()
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.ensureProjectExists(ctx, projectID); err != nil {
			return err
		}
		_, err := service.store.Transaction(ctx, prepared.Statements)
		return err
	})
	if err != nil {
		return Asset{}, fmt.Errorf("asset: record media: %w", err)
	}
	prepared.Commit()
	assetRecord = prepared.Asset
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	return assetRecord, nil
}

const (
	maxImageDimension = 16384
	maxImagePixels    = int64(100_000_000)
)

func validateImageDimensions(width, height int) error {
	if width <= 0 || height <= 0 {
		return invalidMediaf("invalid image dimensions %dx%d", width, height)
	}
	if width > maxImageDimension || height > maxImageDimension {
		return invalidMediaf("image dimensions exceed %d pixels per side", maxImageDimension)
	}
	if int64(width) > maxImagePixels/int64(height) {
		return invalidMediaf("image dimensions exceed %d total pixels", maxImagePixels)
	}
	return nil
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

func (service *Service) ExportAssetToFile(ctx context.Context, assetID, targetPath string) error {
	assetRecord, err := service.GetAsset(ctx, assetID)
	if err != nil {
		return err
	}
	return service.exportRelativePathToFile(ctx, assetRecord.RelativePath, targetPath)
}

func (service *Service) ExportBlobToFile(ctx context.Context, blobID, targetPath string) error {
	blob, err := service.GetBlob(ctx, blobID)
	if err != nil {
		return err
	}
	return service.exportRelativePathToFile(ctx, blob.RelativePath, targetPath)
}

func (service *Service) exportRelativePathToFile(ctx context.Context, relativePath, targetPath string) error {
	if relativePath == "" {
		return fmt.Errorf("asset: source has no managed file")
	}
	if targetPath == "" {
		return fmt.Errorf("asset: export path is required")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	managedPath := filepath.Join(service.media.Root(), filepath.FromSlash(relativePath))
	source, err := os.Open(managedPath)
	if err != nil {
		return fmt.Errorf("asset: open managed file: %w", err)
	}
	defer source.Close()
	sourceInfo, err := source.Stat()
	if err != nil {
		return fmt.Errorf("asset: inspect managed file: %w", err)
	}
	if targetInfo, statErr := os.Stat(targetPath); statErr == nil && os.SameFile(sourceInfo, targetInfo) {
		return fmt.Errorf("asset: export target is the managed file")
	}
	target, err := os.CreateTemp(filepath.Dir(targetPath), "."+filepath.Base(targetPath)+".tmp-*")
	if err != nil {
		return fmt.Errorf("asset: create export temporary file: %w", err)
	}
	temporaryPath := target.Name()
	removeTemporary := true
	defer func() {
		_ = target.Close()
		if removeTemporary {
			_ = os.Remove(temporaryPath)
		}
	}()
	written, copyErr := io.Copy(target, source)
	if copyErr != nil {
		return fmt.Errorf("asset: copy exported media: %w", copyErr)
	}
	if written != sourceInfo.Size() {
		return fmt.Errorf("asset: exported %d of %d bytes", written, sourceInfo.Size())
	}
	if err = target.Sync(); err != nil {
		return fmt.Errorf("asset: sync exported media: %w", err)
	}
	if err = target.Close(); err != nil {
		return fmt.Errorf("asset: close exported media: %w", err)
	}
	exportedInfo, err := os.Stat(temporaryPath)
	if err != nil {
		return fmt.Errorf("asset: confirm exported media: %w", err)
	}
	if exportedInfo.Size() != sourceInfo.Size() {
		return fmt.Errorf("asset: exported media has size %d, want %d", exportedInfo.Size(), sourceInfo.Size())
	}
	if err = os.Rename(temporaryPath, targetPath); err != nil {
		return fmt.Errorf("asset: replace export target: %w", err)
	}
	removeTemporary = false
	return nil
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

func imageFormat(format string) (string, string, bool) {
	switch format {
	case "png":
		return "image/png", ".png", true
	case "jpeg":
		return "image/jpeg", ".jpg", true
	case "gif":
		return "image/gif", ".gif", true
	default:
		return "", "", false
	}
}

func normalizeMediaMIME(value string) string {
	mediaType, _, err := mime.ParseMediaType(strings.TrimSpace(value))
	if err != nil {
		mediaType = strings.TrimSpace(value)
	}
	mediaType = strings.ToLower(mediaType)
	switch mediaType {
	case "image/jpg":
		return "image/jpeg"
	case "audio/x-wav", "audio/wave":
		return "audio/wav"
	case "audio/mp3":
		return "audio/mpeg"
	case "audio/x-flac":
		return "audio/flac"
	}
	return mediaType
}

func cleanMediaName(name, extension string) string {
	name = filepath.Base(strings.TrimSpace(name))
	if name == "" || name == "." || name == string(filepath.Separator) {
		return "media" + extension
	}
	return name
}

type probedMedia struct {
	kind, mimeType, extension string
	width, height             int
	duration                  int64
	fps                       float64
}

// probeMedia checks metadata and decodes the first media segment before archiving.
func probeMedia(ctx context.Context, path, fileName string) (media probedMedia, err error) {
	probe := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path)
	var probeDiagnostics bytes.Buffer
	probe.Stderr = &probeDiagnostics
	output, err := probe.Output()
	if ctxErr := ctx.Err(); ctxErr != nil {
		return media, ctxErr
	}
	if err != nil {
		return media, classifyMediaToolFailure(ctx, "probe media", err, probeDiagnostics.String())
	}
	var result struct {
		Streams []struct {
			Index        int    `json:"index"`
			CodecType    string `json:"codec_type"`
			CodecName    string `json:"codec_name"`
			AvgFrameRate string `json:"avg_frame_rate"`
			RFrameRate   string `json:"r_frame_rate"`
			Width        int    `json:"width"`
			Height       int    `json:"height"`
			Disposition  struct {
				AttachedPic int `json:"attached_pic"`
			} `json:"disposition"`
			SideData []struct {
				Rotation float64 `json:"rotation"`
			} `json:"side_data_list"`
			Tags struct {
				Rotate string `json:"rotate"`
			} `json:"tags"`
		}
		Format struct {
			FormatName string `json:"format_name"`
			Duration   string `json:"duration"`
			Tags       struct {
				MajorBrand string `json:"major_brand"`
			} `json:"tags"`
		}
	}
	if err = json.Unmarshal(output, &result); err != nil {
		return media, fmt.Errorf("asset: parse probe output: %w", err)
	}
	seconds, parseErr := strconv.ParseFloat(result.Format.Duration, 64)
	if parseErr != nil || seconds <= 0 {
		return media, invalidMediaf("invalid duration")
	}
	media.duration = int64(seconds * 1000)
	streamIndex := -1
	for _, stream := range result.Streams {
		if stream.Disposition.AttachedPic == 1 {
			continue
		}
		if stream.CodecType == "video" && stream.Width > 0 && stream.Height > 0 {
			media.kind, media.width, media.height = "video", stream.Width, stream.Height
			media.fps = parseFrameRate(stream.AvgFrameRate)
			if media.fps == 0 {
				media.fps = parseFrameRate(stream.RFrameRate)
			}
			rotation, _ := strconv.ParseFloat(stream.Tags.Rotate, 64)
			for _, sideData := range stream.SideData {
				rotation = sideData.Rotation
			}
			if rotation == 90 || rotation == -90 || rotation == 270 || rotation == -270 {
				media.width, media.height = media.height, media.width
			}
			streamIndex = stream.Index
			break
		}
		if stream.CodecType == "audio" {
			if media.kind == "" {
				media.kind, streamIndex = "audio", stream.Index
			}
		}
	}
	if streamIndex < 0 || media.kind == "" {
		return media, invalidMediaf("container has no playable audio or video stream")
	}
	webmCompatible := func() bool {
		found := false
		for _, stream := range result.Streams {
			if stream.Disposition.AttachedPic == 1 {
				continue
			}
			switch stream.CodecType {
			case "video":
				if stream.CodecName != "vp8" && stream.CodecName != "vp9" && stream.CodecName != "av1" {
					return false
				}
			case "audio":
				if stream.CodecName != "opus" && stream.CodecName != "vorbis" {
					return false
				}
			default:
				return false
			}
			found = true
		}
		return found
	}
	switch {
	case media.kind == "video" && strings.Contains(result.Format.FormatName, "mp4"):
		if !isMP4MajorBrand(result.Format.Tags.MajorBrand) {
			return media, invalidMediaf("unsupported MP4 brand %q", result.Format.Tags.MajorBrand)
		}
		media.mimeType, media.extension = "video/mp4", ".mp4"
	case media.kind == "video" && strings.Contains(result.Format.FormatName, "webm"):
		hasDocType, docTypeErr := hasWebMDocType(path)
		if docTypeErr != nil {
			return media, docTypeErr
		}
		if !strings.EqualFold(filepath.Ext(fileName), ".webm") || !webmCompatible() || !hasDocType {
			return media, invalidMediaf("incompatible WebM container")
		}
		media.mimeType, media.extension = "video/webm", ".webm"
	case media.kind == "audio" && result.Format.FormatName == "wav":
		media.mimeType, media.extension = "audio/wav", ".wav"
	case media.kind == "audio" && result.Format.FormatName == "mp3":
		media.mimeType, media.extension = "audio/mpeg", ".mp3"
	case media.kind == "audio" && result.Format.FormatName == "ogg":
		media.mimeType, media.extension = "audio/ogg", ".ogg"
	case media.kind == "audio" && result.Format.FormatName == "flac":
		media.mimeType, media.extension = "audio/flac", ".flac"
	default:
		return media, invalidMediaf("unsupported media container")
	}
	// A valid container can describe streams whose payload is missing or corrupt.
	command := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-xerror", "-err_detect", "explode", "-i", path, "-map", "0:"+strconv.Itoa(streamIndex), "-t", "0.1", "-progress", "pipe:1", "-f", "null", "-")
	var diagnostics bytes.Buffer
	command.Stderr = &diagnostics
	output, err = command.Output()
	if ctxErr := ctx.Err(); ctxErr != nil {
		return media, ctxErr
	}
	if err != nil {
		return media, classifyMediaToolFailure(ctx, "decode media", err, diagnostics.String())
	}
	sawNumeric := false
	sawPositive := false
	sawInvalid := false
	sawEnd := false
	for _, line := range strings.Split(string(output), "\n") {
		if value, ok := strings.CutPrefix(line, "out_time_us="); ok {
			value = strings.TrimSpace(value)
			if value == "N/A" {
				continue
			}
			elapsed, parseErr := strconv.ParseInt(value, 10, 64)
			if parseErr != nil || elapsed < 0 {
				sawInvalid = true
				continue
			}
			if elapsed > 0 {
				sawPositive = true
				continue
			}
			sawNumeric = true
		}
		if strings.TrimSpace(line) == "progress=end" {
			sawEnd = true
		}
	}
	if sawPositive {
		return media, nil
	}
	if sawInvalid {
		return media, fmt.Errorf("asset: ffmpeg progress output is invalid")
	}
	if sawNumeric && sawEnd {
		return media, invalidMediaf("media contains no decodable frames")
	}
	return media, fmt.Errorf("asset: ffmpeg progress output is incomplete")
}

func classifyMediaToolFailure(ctx context.Context, operation string, err error, diagnostics string) error {
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && !exitErr.Exited() {
		return fmt.Errorf("asset: %s: %w", operation, err)
	}
	if errors.As(err, &exitErr) && isInvalidMediaDiagnostic(diagnostics) {
		return invalidMediaWrap(operation, errors.Join(err, errors.New(strings.TrimSpace(diagnostics))))
	}
	return fmt.Errorf("asset: %s: %w: %s", operation, err, strings.TrimSpace(diagnostics))
}

func isInvalidMediaDiagnostic(diagnostics string) bool {
	diagnostics = strings.ToLower(strings.TrimSpace(diagnostics))
	if diagnostics == "" {
		return false
	}
	for _, preserved := range []string{
		"input/output error",
		"permission denied",
		"no such file or directory",
		"operation not permitted",
		"resource temporarily unavailable",
	} {
		if strings.Contains(diagnostics, preserved) {
			return false
		}
	}
	for _, marker := range []string{
		"invalid data found when processing input",
		"moov atom not found",
		"could not find codec parameters",
		"invalid nal unit",
	} {
		if strings.Contains(diagnostics, marker) {
			return true
		}
	}
	return false
}

func parseFrameRate(value string) float64 {
	numerator, denominator, isFraction := strings.Cut(strings.TrimSpace(value), "/")
	if !isFraction {
		fps, err := strconv.ParseFloat(numerator, 64)
		if err != nil || fps <= 0 {
			return 0
		}
		return fps
	}
	top, topErr := strconv.ParseFloat(numerator, 64)
	bottom, bottomErr := strconv.ParseFloat(denominator, 64)
	if topErr != nil || bottomErr != nil || top <= 0 || bottom <= 0 {
		return 0
	}
	return top / bottom
}

func isMP4MajorBrand(brand string) bool {
	brand = strings.ToLower(strings.TrimSpace(brand))
	if brand == "" {
		return false
	}
	for _, prefix := range []string{"qt", "3gp", "3g2", "m4a", "m4b", "m4p"} {
		if strings.HasPrefix(brand, prefix) {
			return false
		}
	}
	return true
}

func hasWebMDocType(path string) (bool, error) {
	file, err := os.Open(path)
	if err != nil {
		return false, fmt.Errorf("asset: inspect WebM header: %w", err)
	}
	defer file.Close()
	header := make([]byte, 128)
	size, err := io.ReadFull(file, header)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
		return false, fmt.Errorf("asset: read WebM header: %w", err)
	}
	header = header[:size]
	offset := bytes.Index(header, []byte{0x42, 0x82})
	if offset < 0 || offset+2 >= len(header) {
		return false, nil
	}
	documentSize, sizeLength, ok := readEBMLVint(header[offset+2:])
	if !ok || sizeLength >= len(header)-offset-2 || documentSize > uint64(len(header)-offset-2-sizeLength) {
		return false, nil
	}
	start := offset + 2 + sizeLength
	return string(header[start:start+int(documentSize)]) == "webm", nil
}

func readEBMLVint(value []byte) (uint64, int, bool) {
	if len(value) == 0 {
		return 0, 0, false
	}
	mask := byte(0x80)
	length := 1
	for length <= 8 && value[0]&mask == 0 {
		mask >>= 1
		length++
	}
	if length > 8 || len(value) < length {
		return 0, 0, false
	}
	result := uint64(value[0] & (mask - 1))
	for _, current := range value[1:length] {
		result = result<<8 | uint64(current)
	}
	return result, length, true
}
