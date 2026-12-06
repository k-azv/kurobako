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

// BlobHolder identifies one explicit logical holder of a blob.
type BlobHolder struct {
	Scope     string `json:"scope"`
	HolderID  string `json:"holder_id"`
	ProjectID string `json:"project_id,omitempty"`
}

// BlobHolderChecker reports blob references owned by another module.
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
		id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at
		FROM blobs WHERE id=?`, blobID)
	if err != nil {
		return Blob{}, err
	}
	if len(rows.Values) == 0 {
		return Blob{}, fmt.Errorf("%w: %s", ErrBlobNotFound, blobID)
	}
	return service.blobFromRow(rows.Values[0])
}

// OpenBlob opens one managed media stream for an execution driver.
func (service *Service) OpenBlob(ctx context.Context, blobID string) (io.ReadCloser, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	blob, err := service.GetBlob(ctx, blobID)
	if err != nil {
		return nil, err
	}
	relativePath := filepath.ToSlash(blob.RelativePath)
	if relativePath == "" || filepath.IsAbs(relativePath) ||
		relativePath != filepath.ToSlash(filepath.Clean(relativePath)) ||
		strings.HasPrefix(relativePath, "../") {
		return nil, fmt.Errorf("asset: invalid managed blob path")
	}
	file, err := os.Open(filepath.Join(service.media.Root(), filepath.FromSlash(relativePath)))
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

// GetBlobs returns the stored blobs for the requested IDs. Missing IDs are
// omitted from the result.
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
				id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at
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
	if len(row) != 10 {
		return Blob{}, fmt.Errorf("asset: expected 10 blob columns, got %d", len(row))
	}
	id, idOK := row[0].(string)
	kind, kindOK := row[1].(string)
	mimeType, mimeOK := row[2].(string)
	relativePath, pathOK := row[3].(string)
	sizeBytes, sizeOK := row[4].(int64)
	width, widthOK := row[5].(int64)
	height, heightOK := row[6].(int64)
	duration, durationOK := row[7].(int64)
	fps, fpsOK := row[8].(float64)
	createdAt, createdOK := row[9].(int64)
	if !idOK || !kindOK || !mimeOK || !pathOK || !sizeOK || !widthOK || !heightOK || !durationOK || !fpsOK || !createdOK {
		return Blob{}, fmt.Errorf("asset: stored blob has unexpected column types")
	}
	return Blob{
		ID:           id,
		Kind:         kind,
		MIMEType:     mimeType,
		RelativePath: relativePath,
		SizeBytes:    sizeBytes,
		Width:        int(width),
		Height:       int(height),
		DurationMS:   duration,
		FPS:          fps,
		CreatedAt:    createdAt,
		MediaURL:     service.media.URL(relativePath),
		ThumbnailURL: service.media.ThumbnailURL(relativePath, mimeType, int(width), int(height)),
	}, nil
}

func insertBlobStatement(blob Blob) sqlite.Statement {
	return sqlite.Statement{
		SQL: `INSERT INTO blobs(
			id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at
		) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		Args: []any{
			blob.ID, blob.Kind, blob.MIMEType, blob.RelativePath, blob.SizeBytes,
			blob.Width, blob.Height, blob.DurationMS, blob.FPS, blob.CreatedAt,
		},
	}
}

// PreparedBlob is an archived managed file whose blob row has not committed.
// Statements contain the blob insert for a caller-owned transaction.
type PreparedBlob struct {
	Blob       Blob
	Statements []sqlite.Statement

	managedPath string
	released    bool
}

// PrepareBlobFromFile archives a source file without writing project or
// library rows. The caller defers Cleanup, inserts Statements in its own
// transaction, and calls Commit after the transaction succeeds.
func (service *Service) PrepareBlobFromFile(ctx context.Context, sourcePath string) (PreparedBlob, error) {
	source, err := os.Open(sourcePath)
	if err != nil {
		return PreparedBlob{}, fmt.Errorf("asset: open media: %w", err)
	}
	defer source.Close()
	blob, managedPath, err := service.archiveBlob(ctx, filepath.Base(sourcePath), "", source, "")
	if err != nil {
		return PreparedBlob{}, err
	}
	return PreparedBlob{
		Blob:        blob,
		Statements:  []sqlite.Statement{insertBlobStatement(blob)},
		managedPath: managedPath,
	}, nil
}

// Cleanup removes the archived file while it is owned by the caller.
func (prepared *PreparedBlob) Cleanup() {
	if prepared == nil || prepared.released || prepared.managedPath == "" {
		return
	}
	prepared.released = true
	if err := os.Remove(prepared.managedPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		log.Error().Err(err).Str("path", prepared.managedPath).Msg("asset: remove prepared blob")
	}
}

// Commit transfers ownership of the archived file to the committed blob row.
func (prepared *PreparedBlob) Commit() {
	prepared.released = true
}

// ReuseBlobInProject returns an existing project asset for the blob or
// creates a new logical asset that shares the same managed file.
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

// ReuseBlobInProjectStatements must run inside Store.WithWrite. It returns
// nil statements when the project already has an asset for the blob.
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
		WHERE project_id=? AND blob_id=? ORDER BY created_at,id LIMIT 1`, projectID, blobID)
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
		ID:           rand.Text(),
		ProjectID:    projectID,
		Kind:         blob.Kind,
		BlobID:       blob.ID,
		Name:         name,
		MIMEType:     blob.MIMEType,
		RelativePath: blob.RelativePath,
		SizeBytes:    blob.SizeBytes,
		Width:        blob.Width,
		Height:       blob.Height,
		DurationMS:   blob.DurationMS,
		FPS:          blob.FPS,
		MediaURL:     blob.MediaURL,
		ThumbnailURL: blob.ThumbnailURL,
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

// ReclaimUnreferencedBlobs deletes blobs whose explicit holders have all
// disappeared and removes their managed files after the database commits.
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

// CleanupIncompleteArchives removes unreferenced blob rows, then all managed
// files not registered in blobs, including interrupted temporary files.
func (service *Service) CleanupIncompleteArchives(ctx context.Context) error {
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, "SELECT id,relative_path FROM blobs ORDER BY id")
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{}
		for _, row := range rows.Values {
			if len(row) != 2 {
				return fmt.Errorf("asset: expected 2 blob cleanup columns")
			}
			blobID, idOK := row[0].(string)
			if !idOK {
				return fmt.Errorf("asset: stored blob id has unexpected type")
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
		if registered[slashPath] {
			return nil
		}
		if source, isThumbnail := platform.ThumbnailSource(slashPath); isThumbnail && registered[source] {
			return nil
		}
		if err := os.Remove(currentPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("asset: remove orphaned media file %s: %w", currentPath, err)
		}
		return nil
	})
}

// DeleteProjectStatements returns asset deletions and candidate Blob IDs for
// reclamation after the project transaction commits.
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
