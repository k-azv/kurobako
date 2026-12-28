package asset

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/rs/zerolog/log"
)

var ErrBlobNotFound = errors.New("asset: blob not found")

type BlobHolder struct {
	Scope     string `json:"scope"`
	HolderID  string `json:"holder_id"`
	ProjectID string `json:"project_id,omitempty"`
}

type BlobHolderChecker interface {
	BlobHolders(ctx context.Context, blobID string) ([]BlobHolder, error)
}

func (service *Service) RegisterBlobHolderChecker(checker BlobHolderChecker) {
	service.mu.Lock()
	defer service.mu.Unlock()
	service.blobCheckers = append(service.blobCheckers, checker)
}

func (service *Service) blobHolders(ctx context.Context, blobID string) ([]BlobHolder, error) {
	rows, err := service.store.Query(ctx, `SELECT id,project_id FROM project_assets
		WHERE blob_id=? ORDER BY id`, blobID)
	if err != nil {
		return nil, err
	}
	holders := make([]BlobHolder, 0, len(rows.Values))
	seen := make(map[string]bool)
	appendHolder := func(holder BlobHolder) {
		key := holder.Scope + "\x00" + holder.HolderID + "\x00" + holder.ProjectID
		if seen[key] {
			return
		}
		seen[key] = true
		holders = append(holders, holder)
	}
	for _, row := range rows.Values {
		if len(row) != 2 {
			return nil, fmt.Errorf("asset: expected 2 blob holder columns")
		}
		holderID, idOK := row[0].(string)
		projectID, projectOK := row[1].(string)
		if !idOK || !projectOK {
			return nil, fmt.Errorf("asset: stored project asset holder has unexpected types")
		}
		appendHolder(BlobHolder{
			Scope: "project_asset", HolderID: holderID, ProjectID: projectID,
		})
	}
	service.mu.RLock()
	checkers := append([]BlobHolderChecker(nil), service.blobCheckers...)
	service.mu.RUnlock()
	for _, checker := range checkers {
		external, err := checker.BlobHolders(ctx, blobID)
		if err != nil {
			return nil, err
		}
		for _, holder := range external {
			appendHolder(holder)
		}
	}
	return holders, nil
}

func (service *Service) hasOtherBlobHolders(ctx context.Context, blobID string, excluded *BlobHolder) (bool, error) {
	holders, err := service.blobHolders(ctx, blobID)
	if err != nil {
		return false, err
	}
	if excluded == nil {
		return len(holders) > 0, nil
	}
	for _, holder := range holders {
		if holder.Scope == excluded.Scope && holder.HolderID == excluded.HolderID {
			continue
		}
		return true, nil
	}
	return false, nil
}

func deleteBlobStatement(blobID string) sqlite.Statement {
	return sqlite.Statement{SQL: "DELETE FROM blobs WHERE id=?", Args: []any{blobID}}
}

func (service *Service) managedFilePath(relativePath string) string {
	return filepath.Join(service.media.Root(), filepath.FromSlash(relativePath))
}

func (service *Service) removeManagedBlobBestEffort(relativePath, contextLabel string) {
	for _, path := range append([]string{relativePath}, platform.ThumbnailPaths(relativePath)...) {
		managedPath := service.managedFilePath(path)
		if removeErr := os.Remove(managedPath); removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
			log.Error().
				Err(removeErr).
				Str("context", contextLabel).
				Str("path", managedPath).
				Msg("asset: remove managed blob")
		}
	}
}

func (service *Service) GetBlob(ctx context.Context, blobID string) (Blob, error) {
	rows, err := service.store.Query(ctx, `SELECT
		id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,video_duration_ms,fps,created_at
		FROM blobs WHERE id=?`, blobID)
	if err != nil {
		return Blob{}, err
	}
	if len(rows.Values) == 0 {
		return Blob{}, fmt.Errorf("%w: %s", ErrBlobNotFound, blobID)
	}
	return service.blobFromRow(rows.Values[0])
}

func (service *Service) managedBlobPath(relativePath string) (string, error) {
	relativePath = filepath.ToSlash(relativePath)
	if relativePath == "" || filepath.IsAbs(relativePath) ||
		relativePath != filepath.ToSlash(filepath.Clean(relativePath)) ||
		strings.HasPrefix(relativePath, "../") {
		return "", fmt.Errorf("asset: invalid managed blob path")
	}
	return filepath.Join(service.media.Root(), filepath.FromSlash(relativePath)), nil
}

func (service *Service) ResolveBlobPath(ctx context.Context, blobID string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	blob, err := service.GetBlob(ctx, blobID)
	if err != nil {
		return "", err
	}
	managedPath, err := service.managedBlobPath(blob.RelativePath)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(managedPath)
	if err != nil {
		return "", fmt.Errorf("asset: inspect blob: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("asset: blob is not a regular file")
	}
	return managedPath, nil
}

func (service *Service) OpenBlob(ctx context.Context, blobID string) (io.ReadCloser, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	blob, err := service.GetBlob(ctx, blobID)
	if err != nil {
		return nil, err
	}
	managedPath, err := service.managedBlobPath(blob.RelativePath)
	if err != nil {
		return nil, err
	}
	file, err := os.Open(managedPath)
	if err != nil {
		return nil, fmt.Errorf("asset: open blob: %w", err)
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = file.Close()
		if err != nil {
			return nil, fmt.Errorf("asset: inspect blob: %w", err)
		}
		return nil, fmt.Errorf("asset: blob is not a regular file")
	}
	return file, nil
}

func (service *Service) GetBlobs(ctx context.Context, blobIDs []string) (map[string]Blob, error) {
	out := make(map[string]Blob, len(blobIDs))
	unique := uniqueAssetIDs(blobIDs)
	if len(unique) == 0 {
		return out, nil
	}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		return platform.EachIDBatch(unique, func(batch []string) error {
			args := make([]any, len(batch))
			for index, blobID := range batch {
				args[index] = blobID
			}
			rows, err := service.store.Query(ctx, `SELECT
				id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,video_duration_ms,fps,created_at
				FROM blobs WHERE id IN (`+platform.SQLPlaceholders(len(batch))+`) ORDER BY id`, args...)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				blob, err := service.blobFromRow(row)
				if err != nil {
					return err
				}
				out[blob.ID] = blob
			}
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (service *Service) blobFromRow(row []any) (Blob, error) {
	if len(row) != 11 {
		return Blob{}, fmt.Errorf("asset: expected 11 blob columns, got %d", len(row))
	}
	id, idOK := row[0].(string)
	kind, kindOK := row[1].(string)
	mimeType, mimeOK := row[2].(string)
	relativePath, pathOK := row[3].(string)
	sizeBytes, sizeOK := row[4].(int64)
	width, widthOK := row[5].(int64)
	height, heightOK := row[6].(int64)
	duration, durationOK := row[7].(int64)
	videoDuration, videoDurationOK := row[8].(int64)
	fps, fpsOK := row[9].(float64)
	createdAt, createdOK := row[10].(int64)
	if !idOK || !kindOK || !mimeOK || !pathOK || !sizeOK || !widthOK || !heightOK || !durationOK || !videoDurationOK || !fpsOK || !createdOK {
		return Blob{}, fmt.Errorf("asset: stored blob has unexpected column types")
	}
	return Blob{
		ID:              id,
		Kind:            kind,
		MIMEType:        mimeType,
		RelativePath:    relativePath,
		SizeBytes:       sizeBytes,
		Width:           int(width),
		Height:          int(height),
		DurationMS:      duration,
		VideoDurationMS: videoDuration,
		FPS:             fps,
		CreatedAt:       createdAt,
		MediaURL:        service.media.URL(relativePath),
		ThumbnailURL:    service.media.ThumbnailURL(relativePath, mimeType, int(width), int(height)),
	}, nil
}

func insertBlobStatement(blob Blob) sqlite.Statement {
	return sqlite.Statement{
		SQL: `INSERT INTO blobs(
			id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,video_duration_ms,fps,created_at
		) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		Args: []any{
			blob.ID, blob.Kind, blob.MIMEType, blob.RelativePath, blob.SizeBytes,
			blob.Width, blob.Height, blob.DurationMS, blob.VideoDurationMS, blob.FPS, blob.CreatedAt,
		},
	}
}

// 持有未提交受管文件的所有权：事务成功后调用 Commit，否则由 defer Cleanup 删除
type PreparedBlob struct {
	Blob       Blob
	Statements []sqlite.Statement

	managedPath       string
	releaseProtection func()
	released          bool
}

func (service *Service) PrepareBlobFromFile(ctx context.Context, sourcePath string) (PreparedBlob, error) {
	source, err := os.Open(sourcePath)
	if err != nil {
		return PreparedBlob{}, fmt.Errorf("asset: open media: %w", err)
	}
	defer source.Close()
	blob, managedPath, releaseProtection, err := service.archiveBlob(ctx, filepath.Base(sourcePath), "", source, "")
	if err != nil {
		return PreparedBlob{}, err
	}
	return PreparedBlob{
		Blob:              blob,
		Statements:        []sqlite.Statement{insertBlobStatement(blob)},
		managedPath:       managedPath,
		releaseProtection: releaseProtection,
	}, nil
}

func (prepared *PreparedBlob) Cleanup() {
	if prepared == nil || prepared.released {
		return
	}
	prepared.released = true
	if prepared.managedPath != "" {
		if err := os.Remove(prepared.managedPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
			log.Error().Err(err).Str("path", prepared.managedPath).Msg("asset: remove prepared blob")
		}
	}
	if prepared.releaseProtection != nil {
		prepared.releaseProtection()
	}
}

func (prepared *PreparedBlob) Commit() {
	if prepared == nil || prepared.released {
		return
	}
	prepared.released = true
	if prepared.releaseProtection != nil {
		prepared.releaseProtection()
	}
}

func (service *Service) ReuseBlobInProject(ctx context.Context, projectID, blobID, name string) (assetRecord Asset, err error) {
	created := false
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var statements []sqlite.Statement
		var createErr error
		assetRecord, statements, created, createErr = service.ReuseBlobInProjectStatements(ctx, projectID, blobID, name)
		if createErr != nil {
			return createErr
		}
		if len(statements) == 0 {
			return nil
		}
		if created {
			statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		}
		_, createErr = service.store.Transaction(ctx, statements)
		return createErr
	})
	if err == nil && created {
		service.changes.Publish(platform.Change{
			Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created",
		})
	}
	return
}

// 须在调用方 Store.WithWrite 内执行以保证查重与插入原子性
func (service *Service) ReuseBlobInProjectStatements(ctx context.Context, projectID, blobID, name string) (assetRecord Asset, statements []sqlite.Statement, created bool, err error) {
	if err := ctx.Err(); err != nil {
		return Asset{}, nil, false, err
	}
	if err := service.ensureProjectExists(ctx, projectID); err != nil {
		return Asset{}, nil, false, err
	}
	blob, err := service.GetBlob(ctx, blobID)
	if err != nil {
		return Asset{}, nil, false, err
	}
	rows, err := service.store.Query(ctx, `SELECT id FROM project_assets
		WHERE project_id=? AND blob_id=? AND visibility='project' ORDER BY created_at,id LIMIT 1`, projectID, blobID)
	if err != nil {
		return Asset{}, nil, false, err
	}
	if len(rows.Values) > 0 {
		id, ok := rows.Values[0][0].(string)
		if !ok {
			return Asset{}, nil, false, fmt.Errorf("asset: stored asset id has unexpected type")
		}
		assetRecord, err = service.GetAsset(ctx, id)
		return assetRecord, nil, false, err
	}
	assetRecord = Asset{
		ID:              rand.Text(),
		ProjectID:       projectID,
		Kind:            blob.Kind,
		Status:          StatusReady,
		Visibility:      VisibilityProject,
		BlobID:          blob.ID,
		Name:            name,
		MIMEType:        blob.MIMEType,
		RelativePath:    blob.RelativePath,
		SizeBytes:       blob.SizeBytes,
		Width:           blob.Width,
		Height:          blob.Height,
		DurationMS:      blob.DurationMS,
		VideoDurationMS: blob.VideoDurationMS,
		FPS:             blob.FPS,
		MediaURL:        blob.MediaURL,
		ThumbnailURL:    blob.ThumbnailURL,
	}
	statements = []sqlite.Statement{{
		SQL: `INSERT INTO project_assets(
			id,project_id,kind,blob_id,text_body,name,created_at
		) VALUES(?,?,?,?,'',?,?)`,
		Args: []any{
			assetRecord.ID, projectID, blob.Kind, blob.ID, name,
			time.Now().UnixMilli(),
		},
	}}
	return assetRecord, statements, true, nil
}

func (service *Service) ReclaimUnreferencedBlobs(ctx context.Context, blobIDs []string) error {
	unique := make([]string, 0, len(blobIDs))
	seen := make(map[string]bool, len(blobIDs))
	for _, blobID := range blobIDs {
		if blobID == "" || seen[blobID] {
			continue
		}
		seen[blobID] = true
		unique = append(unique, blobID)
	}
	if len(unique) == 0 {
		return nil
	}
	var removedPaths []string
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		statements := []sqlite.Statement{}
		for _, blobID := range unique {
			if service.isActivePendingBlob(blobID) {
				continue
			}
			rows, err := service.store.Query(ctx, "SELECT relative_path FROM blobs WHERE id=?", blobID)
			if err != nil {
				return err
			}
			if len(rows.Values) == 0 {
				continue
			}
			relativePath, ok := rows.Values[0][0].(string)
			if !ok {
				return fmt.Errorf("asset: stored relative path has unexpected type")
			}
			hasOtherHolders, err := service.hasOtherBlobHolders(ctx, blobID, nil)
			if err != nil {
				return err
			}
			if hasOtherHolders {
				continue
			}
			statements = append(statements, deleteBlobStatement(blobID))
			removedPaths = append(removedPaths, relativePath)
		}
		if len(statements) == 0 {
			return nil
		}
		_, err := service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return err
	}
	for _, relativePath := range removedPaths {
		service.removeManagedBlobBestEffort(relativePath, "reclaimed blob")
	}
	return nil
}

func (service *Service) CleanupIncompleteArchives(ctx context.Context) error {
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		statements := []sqlite.Statement{}
		// 启动恢复时 activePending 为空，会清理所有残留 pending/failed；运行期则排除活跃 pending 上传
		pendingRows, err := service.store.Query(ctx,
			"SELECT id,status FROM project_assets WHERE status IN (?,?) ORDER BY id", StatusPending, StatusFailed)
		if err != nil {
			return err
		}
		for _, row := range pendingRows.Values {
			if len(row) != 2 {
				return fmt.Errorf("asset: expected 2 pending asset cleanup columns")
			}
			assetID, idOK := row[0].(string)
			status, statusOK := row[1].(string)
			if !idOK || !statusOK {
				return fmt.Errorf("asset: stored pending asset row has unexpected types")
			}
			if status == StatusPending && service.isActivePendingAsset(assetID) {
				continue
			}
			statements = append(statements, sqlite.Statement{
				SQL:  "DELETE FROM project_assets WHERE id=? AND status IN (?,?)",
				Args: []any{assetID, StatusPending, StatusFailed},
			})
		}

		rows, err := service.store.Query(ctx, "SELECT id,relative_path FROM blobs ORDER BY id")
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			if len(row) != 2 {
				return fmt.Errorf("asset: expected 2 blob cleanup columns")
			}
			blobID, idOK := row[0].(string)
			if !idOK {
				return fmt.Errorf("asset: stored blob id has unexpected type")
			}
			if service.isActivePendingBlob(blobID) {
				continue
			}
			hasOtherHolders, err := service.hasOtherBlobHolders(ctx, blobID, nil)
			if err != nil {
				return err
			}
			if !hasOtherHolders {
				statements = append(statements, deleteBlobStatement(blobID))
			}
		}
		if len(statements) == 0 {
			return nil
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return err
	}
	rows, err := service.store.Query(ctx, "SELECT relative_path FROM blobs")
	if err != nil {
		return err
	}
	registered := make(map[string]bool, len(rows.Values))
	for _, row := range rows.Values {
		relativePath, ok := row[0].(string)
		if !ok {
			return fmt.Errorf("asset: stored relative path has unexpected type")
		}
		registered[filepath.ToSlash(relativePath)] = true
	}
	root := service.media.Root()
	return filepath.WalkDir(root, func(currentPath string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if errors.Is(walkErr, fs.ErrNotExist) && currentPath != root {
				return nil
			}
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
		slashPath := filepath.ToSlash(relativePath)
		protected, err := service.isManagedPathProtected(ctx, slashPath, registered)
		if err != nil {
			return err
		}
		if protected {
			return nil
		}
		if source, isThumbnail := platform.ThumbnailSource(slashPath); isThumbnail {
			sourceProtected, err := service.isManagedPathProtected(ctx, source, registered)
			if err != nil {
				return err
			}
			if sourceProtected {
				return nil
			}
		}
		if err := os.Remove(currentPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("asset: remove orphaned media file %s: %w", currentPath, err)
		}
		return nil
	})
}

func (service *Service) isManagedPathProtected(ctx context.Context, slashPath string, registered map[string]bool) (bool, error) {
	if registered[slashPath] {
		return true, nil
	}
	// 必须先检查 activePending 再复核 blobs 表：CompletePendingUpload 在数据库事务提交后才注销 activePending，
	// 因此若此处已非活跃，刚提交的正式文件在随后的数据库查询中必然可见
	if service.isActivePendingPath(slashPath) {
		return true, nil
	}
	return service.hasBlobRelativePath(ctx, slashPath)
}

func (service *Service) hasBlobRelativePath(ctx context.Context, slashPath string) (bool, error) {
	rows, err := service.store.Query(ctx, "SELECT 1 FROM blobs WHERE relative_path=? LIMIT 1", slashPath)
	if err != nil {
		return false, err
	}
	return len(rows.Values) > 0, nil
}

func (service *Service) DeleteProjectStatements(ctx context.Context, projectID string) ([]sqlite.Statement, []string, error) {
	rows, err := service.store.Query(ctx, `SELECT DISTINCT blob_id FROM project_assets
		WHERE project_id=? AND blob_id IS NOT NULL ORDER BY blob_id`, projectID)
	if err != nil {
		return nil, nil, err
	}
	blobIDs := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			return nil, nil, fmt.Errorf("asset: expected one blob id column")
		}
		blobID, ok := row[0].(string)
		if !ok {
			return nil, nil, fmt.Errorf("asset: stored blob id has unexpected type")
		}
		blobIDs = append(blobIDs, blobID)
	}
	statements := []sqlite.Statement{{
		SQL: "DELETE FROM project_assets WHERE project_id=?", Args: []any{projectID},
	}}
	return statements, blobIDs, nil
}
