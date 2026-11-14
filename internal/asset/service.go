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
	"io/fs"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

type Asset struct {
	ID           string  `json:"id"`
	ProjectID    string  `json:"project_id"`
	Kind         string  `json:"kind"`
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
}

type MediaPreview struct {
	DurationMS int64   `json:"duration_ms"`
	FPS        float64 `json:"fps"`
	Name       string  `json:"name"`
	MIMEType   string  `json:"mime_type"`
	MediaURL   string  `json:"media_url"`
	SizeBytes  int64   `json:"size_bytes"`
	Width      int     `json:"width"`
	Height     int     `json:"height"`
}

type AssetUsage struct {
	NodeID   string `json:"node_id"`
	Location string `json:"location"`
}

type UsageChecker interface {
	AssetUsages(context.Context, string) ([]AssetUsage, error)
}

type InUseError struct{ Usages []AssetUsage }

func (operationErr *InUseError) Error() string {
	return fmt.Sprintf("asset: in use: %+v", operationErr.Usages)
}

type Service struct {
	changes  *platform.Changes
	store    *platform.Store
	media    *platform.MediaServer
	mu       sync.RWMutex
	checkers []UsageChecker
}

func New(store *platform.Store, changes *platform.Changes, media *platform.MediaServer) *Service {
	return &Service{store: store, changes: changes, media: media}
}

func Migrations() []platform.Migration {
	return []platform.Migration{
		{Version: 2, Statements: []sqlite.Statement{{
			SQL: `CREATE TABLE assets(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('text','image','video','audio')), text_body TEXT NOT NULL DEFAULT '')`,
		}}},
		{Version: 6, Statements: []sqlite.Statement{
			{SQL: `ALTER TABLE assets ADD COLUMN name TEXT NOT NULL DEFAULT ''`},
			{SQL: `ALTER TABLE assets ADD COLUMN mime_type TEXT NOT NULL DEFAULT ''`},
			{SQL: `ALTER TABLE assets ADD COLUMN relative_path TEXT NOT NULL DEFAULT ''`},
			{SQL: `ALTER TABLE assets ADD COLUMN size_bytes INTEGER NOT NULL DEFAULT 0`},
			{SQL: `ALTER TABLE assets ADD COLUMN width INTEGER NOT NULL DEFAULT 0`},
			{SQL: `ALTER TABLE assets ADD COLUMN height INTEGER NOT NULL DEFAULT 0`},
			{SQL: `CREATE UNIQUE INDEX assets_managed_path ON assets(relative_path) WHERE relative_path <> ''`},
		}},
		{Version: 7, Statements: []sqlite.Statement{{SQL: `ALTER TABLE assets ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0`}}},
		{Version: 10, Statements: []sqlite.Statement{{SQL: `ALTER TABLE assets ADD COLUMN fps REAL NOT NULL DEFAULT 0`}}},
	}
}

func (service *Service) RegisterUsageChecker(coordinator UsageChecker) {
	service.mu.Lock()
	defer service.mu.Unlock()
	service.checkers = append(service.checkers, coordinator)
}

func (service *Service) AssetUsages(ctx context.Context, id string) ([]AssetUsage, error) {
	service.mu.RLock()
	defer service.mu.RUnlock()
	out := []AssetUsage{}
	for _, coordinator := range service.checkers {
		usages, operationErr := coordinator.AssetUsages(ctx, id)
		if operationErr != nil {
			return nil, operationErr
		}
		out = append(out, usages...)
	}
	return out, nil
}

func (service *Service) CreateText(ctx context.Context, projectID, body string) (Asset, error) {
	return service.CreateAsset(ctx, projectID, "text", body)
}

func (service *Service) CreateAsset(ctx context.Context, projectID, kind, body string) (Asset, error) {
	if kind != "text" && kind != "image" && kind != "video" && kind != "audio" {
		return Asset{}, fmt.Errorf("asset: invalid kind")
	}
	assetRecord := Asset{ID: rand.Text(), ProjectID: projectID, Kind: kind, TextBody: body}
	_, operationErr := service.store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "INSERT INTO assets(id,project_id,kind,text_body) VALUES(?,?,?,?)",
		Args: []any{assetRecord.ID, projectID, kind, body},
	}})
	if operationErr == nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	}
	return assetRecord, operationErr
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

func (service *Service) importMedia(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, requiredKind string) (assetRecord Asset, err error) {
	id := rand.Text()
	temporary, err := os.CreateTemp(service.media.Root(), "import-*.tmp")
	if err != nil {
		return Asset{}, fmt.Errorf("asset: create temporary image: %w", err)
	}
	temporaryPath := temporary.Name()
	managedPath := ""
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
		return Asset{}, fmt.Errorf("asset: write image: %w", err)
	}
	if size == 0 {
		return Asset{}, fmt.Errorf("asset: image is empty")
	}
	if _, err = temporary.Seek(0, io.SeekStart); err != nil {
		return Asset{}, fmt.Errorf("asset: inspect image: %w", err)
	}
	kind, detectedMIME, extension := "image", "", ""
	width, height := 0, 0
	duration := int64(0)
	fps := float64(0)
	config, format, configErr := image.DecodeConfig(temporary)
	if configErr == nil {
		if err = validateImageDimensions(config.Width, config.Height); err != nil {
			return Asset{}, err
		}
		var supported bool
		detectedMIME, extension, supported = imageFormat(format)
		if !supported {
			return Asset{}, fmt.Errorf("asset: invalid image")
		}
		if _, err = temporary.Seek(0, io.SeekStart); err != nil {
			return Asset{}, fmt.Errorf("asset: rewind image: %w", err)
		}
		if _, _, decodeErr := image.Decode(temporary); decodeErr != nil {
			return Asset{}, fmt.Errorf("asset: decode image: %w", decodeErr)
		}
		width, height = config.Width, config.Height
	} else {
		var probed probedMedia
		probed, err = probeMedia(ctx, temporaryPath, fileName)
		kind, detectedMIME, extension = probed.kind, probed.mimeType, probed.extension
		width, height, duration = probed.width, probed.height, probed.duration
		fps = probed.fps
		if err != nil {
			return Asset{}, err
		}
	}
	if requiredKind != "" && kind != requiredKind {
		return Asset{}, fmt.Errorf("asset: expected %s", requiredKind)
	}
	if declared := normalizeMediaMIME(declaredMIME); declared != "" && declared != detectedMIME {
		return Asset{}, fmt.Errorf("asset: declared MIME type %q does not match %q", declaredMIME, detectedMIME)
	}
	if err = temporary.Sync(); err != nil {
		return Asset{}, fmt.Errorf("asset: sync image: %w", err)
	}
	if err = temporary.Close(); err != nil {
		return Asset{}, fmt.Errorf("asset: close image: %w", err)
	}

	relativePath := id + extension
	managedPath = filepath.Join(service.media.Root(), relativePath)
	if err = os.Rename(temporaryPath, managedPath); err != nil {
		return Asset{}, fmt.Errorf("asset: archive image: %w", err)
	}
	assetRecord = Asset{
		ID:           id,
		ProjectID:    projectID,
		Kind:         kind,
		DurationMS:   duration,
		FPS:          fps,
		Name:         cleanMediaName(fileName, extension),
		MIMEType:     detectedMIME,
		RelativePath: relativePath,
		SizeBytes:    size,
		Width:        width,
		Height:       height,
		MediaURL:     service.media.URL(relativePath),
	}
	_, err = service.store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO assets(
			id,project_id,kind,text_body,name,mime_type,relative_path,size_bytes,width,height,duration_ms,fps
		) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		Args: []any{
			assetRecord.ID, assetRecord.ProjectID, assetRecord.Kind, "",
			assetRecord.Name, assetRecord.MIMEType, assetRecord.RelativePath,
			assetRecord.SizeBytes, assetRecord.Width, assetRecord.Height, assetRecord.DurationMS, assetRecord.FPS,
		},
	}})
	if err != nil {
		return Asset{}, fmt.Errorf("asset: record image: %w", err)
	}
	managedPath = ""
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	return assetRecord, nil
}

const (
	maxImageDimension = 16384
	maxImagePixels    = int64(100_000_000)
)

func validateImageDimensions(width, height int) error {
	if width <= 0 || height <= 0 {
		return fmt.Errorf("asset: invalid image dimensions %dx%d", width, height)
	}
	if width > maxImageDimension || height > maxImageDimension {
		return fmt.Errorf("asset: image dimensions exceed %d pixels per side", maxImageDimension)
	}
	if int64(width) > maxImagePixels/int64(height) {
		return fmt.Errorf("asset: image dimensions exceed %d total pixels", maxImagePixels)
	}
	return nil
}

func (service *Service) GetAsset(ctx context.Context, id string) (Asset, error) {
	rows, operationErr := service.store.Query(ctx, `SELECT `+assetColumns+` FROM assets WHERE id=?`, id)
	if operationErr != nil {
		return Asset{}, operationErr
	}
	if len(rows.Values) == 0 {
		return Asset{}, fmt.Errorf("asset: not found: %s", id)
	}
	return service.fromRow(rows.Values[0])
}

func (service *Service) ListProjectAssets(ctx context.Context, projectID string) ([]Asset, error) {
	rows, operationErr := service.store.Query(ctx, `SELECT `+assetColumns+` FROM assets WHERE project_id=? AND kind!='text' ORDER BY id`, projectID)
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
		DurationMS: assetRecord.DurationMS,
		FPS:        assetRecord.FPS,
		Name:       assetRecord.Name,
		MIMEType:   assetRecord.MIMEType,
		MediaURL:   mediaURL,
		SizeBytes:  assetRecord.SizeBytes,
		Width:      assetRecord.Width,
		Height:     assetRecord.Height,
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
	rows, err := service.store.Query(ctx, `SELECT `+assetColumns+` FROM assets
		WHERE kind!='text' AND relative_path<>'' AND id IN (`+placeholders+`)`, ids...)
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

// EditText preserves shared bodies and returns the asset to associate with the editor.
func (service *Service) EditText(ctx context.Context, id, nodeID, body string) (assetRecord Asset, err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "updated"})
		}
	}()
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var operationErr error
		assetRecord, operationErr = service.GetAsset(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if assetRecord.Kind != "text" {
			return fmt.Errorf("asset: expected text")
		}
		usages, operationErr := service.AssetUsages(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if len(usages) != 1 || usages[0].NodeID != nodeID || usages[0].Location != "current_asset_id" {
			assetRecord, operationErr = service.CreateText(ctx, assetRecord.ProjectID, body)
			return operationErr
		}
		_, operationErr = service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE assets SET text_body=? WHERE id=?",
			Args: []any{body, id},
		}})
		assetRecord.TextBody = body
		return operationErr
	})
	return
}

func (service *Service) DeleteAsset(ctx context.Context, id string) (err error) {
	published := false
	defer func() {
		if published {
			service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: id, Kind: "deleted"})
		}
	}()
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		assetRecord, operationErr := service.GetAsset(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		usages, operationErr := service.AssetUsages(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if len(usages) > 0 {
			return &InUseError{usages}
		}
		if _, operationErr = service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "DELETE FROM assets WHERE id=?",
			Args: []any{id},
		}}); operationErr != nil {
			return operationErr
		}
		published = true
		if assetRecord.RelativePath == "" {
			return nil
		}
		managedPath := filepath.Join(service.media.Root(), filepath.FromSlash(assetRecord.RelativePath))
		if removeErr := os.Remove(managedPath); removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
			return fmt.Errorf("asset: remove managed file: %w", removeErr)
		}
		return nil
	})
}

func (service *Service) ExportAssetToFile(ctx context.Context, assetID, targetPath string) error {
	assetRecord, err := service.GetAsset(ctx, assetID)
	if err != nil {
		return err
	}
	if assetRecord.RelativePath == "" {
		return fmt.Errorf("asset: asset has no managed file")
	}
	if targetPath == "" {
		return fmt.Errorf("asset: export path is required")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	managedPath := filepath.Join(service.media.Root(), filepath.FromSlash(assetRecord.RelativePath))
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

// CleanupIncompleteArchives removes managed files that have no committed asset
// record, including temporary files left by interrupted imports.
func (service *Service) CleanupIncompleteArchives(ctx context.Context) error {
	rows, err := service.store.Query(ctx, "SELECT relative_path FROM assets WHERE relative_path<>''")
	if err != nil {
		return err
	}
	registered := make(map[string]struct{}, len(rows.Values))
	for _, row := range rows.Values {
		relativePath, ok := row[0].(string)
		if !ok {
			return fmt.Errorf("asset: stored relative path has unexpected type")
		}
		registered[filepath.ToSlash(relativePath)] = struct{}{}
	}
	root := service.media.Root()
	return filepath.WalkDir(root, func(currentPath string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		relativePath, err := filepath.Rel(root, currentPath)
		if err != nil {
			return err
		}
		if _, ok := registered[filepath.ToSlash(relativePath)]; ok {
			return nil
		}
		if err := os.Remove(currentPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("asset: remove orphaned media file %s: %w", currentPath, err)
		}
		return nil
	})
}

const assetColumns = `id,project_id,kind,text_body,
	COALESCE(name,''),COALESCE(mime_type,''),COALESCE(relative_path,''),
	COALESCE(size_bytes,0),COALESCE(width,0),COALESCE(height,0),COALESCE(duration_ms,0),COALESCE(fps,0)`

func (service *Service) fromRow(row []any) (Asset, error) {
	if len(row) != 12 {
		return Asset{}, fmt.Errorf("asset: expected 12 columns, got %d", len(row))
	}
	id, idOK := row[0].(string)
	projectID, projectOK := row[1].(string)
	kind, kindOK := row[2].(string)
	textBody, textOK := row[3].(string)
	name, nameOK := row[4].(string)
	mimeType, mimeOK := row[5].(string)
	relativePath, pathOK := row[6].(string)
	sizeBytes, sizeOK := row[7].(int64)
	width, widthOK := row[8].(int64)
	height, heightOK := row[9].(int64)
	duration, durationOK := row[10].(int64)
	fps, fpsOK := row[11].(float64)
	if !idOK || !projectOK || !kindOK || !textOK || !nameOK || !mimeOK || !pathOK || !sizeOK || !widthOK || !heightOK || !durationOK || !fpsOK {
		return Asset{}, fmt.Errorf("asset: stored row has unexpected column types")
	}
	assetRecord := Asset{
		ID:           id,
		ProjectID:    projectID,
		Kind:         kind,
		TextBody:     textBody,
		Name:         name,
		MIMEType:     mimeType,
		RelativePath: relativePath,
		SizeBytes:    sizeBytes,
		Width:        int(width),
		Height:       int(height),
		DurationMS:   duration,
		FPS:          fps,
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
	output, err := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path).Output()
	if err != nil {
		return media, fmt.Errorf("asset: probe media: %w", err)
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
		return
	}
	seconds, parseErr := strconv.ParseFloat(result.Format.Duration, 64)
	if parseErr != nil || seconds <= 0 {
		return media, fmt.Errorf("asset: invalid duration")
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
			media.kind, streamIndex = "audio", stream.Index
		}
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
			return media, fmt.Errorf("asset: unsupported MP4 brand %q", result.Format.Tags.MajorBrand)
		}
		media.mimeType, media.extension = "video/mp4", ".mp4"
	case media.kind == "video" && strings.Contains(result.Format.FormatName, "webm"):
		if !strings.EqualFold(filepath.Ext(fileName), ".webm") || !webmCompatible() || !hasWebMDocType(path) {
			return media, fmt.Errorf("asset: incompatible WebM container")
		}
		media.mimeType, media.extension = "video/webm", ".webm"
	case media.kind == "audio" && result.Format.FormatName == "wav":
		media.mimeType, media.extension = "audio/wav", ".wav"
	case media.kind == "audio" && result.Format.FormatName == "mp3":
		media.mimeType, media.extension = "audio/mpeg", ".mp3"
	case media.kind == "audio" && result.Format.FormatName == "ogg":
		media.mimeType, media.extension = "audio/ogg", ".ogg"
	default:
		return media, fmt.Errorf("asset: unsupported media container")
	}
	// A valid container can describe streams whose payload is missing or corrupt.
	command := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-xerror", "-err_detect", "explode", "-i", path, "-map", "0:"+strconv.Itoa(streamIndex), "-t", "0.1", "-progress", "pipe:1", "-f", "null", "-")
	var diagnostics bytes.Buffer
	command.Stderr = &diagnostics
	output, err = command.Output()
	if err != nil {
		return media, fmt.Errorf("asset: decode media: %w: %s", err, diagnostics.String())
	}
	for _, line := range strings.Split(string(output), "\n") {
		if value, ok := strings.CutPrefix(line, "out_time_us="); ok {
			elapsed, _ := strconv.ParseInt(value, 10, 64)
			if elapsed > 0 {
				return media, nil
			}
		}
	}
	return media, fmt.Errorf("asset: media contains no decodable frames")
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

func hasWebMDocType(path string) bool {
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	header := make([]byte, 128)
	size, err := io.ReadFull(file, header)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
		return false
	}
	header = header[:size]
	offset := bytes.Index(header, []byte{0x42, 0x82})
	if offset < 0 || offset+2 >= len(header) {
		return false
	}
	documentSize, sizeLength, ok := readEBMLVint(header[offset+2:])
	if !ok || sizeLength >= len(header)-offset-2 || documentSize > uint64(len(header)-offset-2-sizeLength) {
		return false
	}
	start := offset + 2 + sizeLength
	return string(header[start:start+int(documentSize)]) == "webm"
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
