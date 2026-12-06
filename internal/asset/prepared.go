package asset

import (
	"context"
	"crypto/rand"
	"io"
	"os"
	"path/filepath"

	"github.com/egoist/mygo/plugins/sqlite"
)

// PreparedMedia is a validated managed file whose logical rows are not yet
// committed. The caller transfers the file into its transaction or releases it.
type PreparedMedia struct {
	Asset      Asset
	Blob       Blob
	Statements []sqlite.Statement

	managedPath string
	released    bool
}

// Release removes an uncommitted managed file. It is idempotent.
func (prepared *PreparedMedia) Release() {
	if prepared == nil || prepared.released {
		return
	}
	prepared.released = true
	if prepared.managedPath != "" {
		_ = os.Remove(prepared.managedPath)
	}
}

// Commit transfers ownership of the prepared managed file to the caller.
func (prepared *PreparedMedia) Commit() {
	if prepared != nil {
		prepared.released = true
	}
}

// PrepareMedia validates and archives one source stream into the managed root
// without opening a database transaction.
func (service *Service) PrepareMedia(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, requiredKind string) (*PreparedMedia, error) {
	if err := service.ensureProjectExists(ctx, projectID); err != nil {
		return nil, err
	}
	blob, managedPath, err := service.archiveBlob(ctx, fileName, declaredMIME, source, requiredKind)
	if err != nil {
		return nil, err
	}
	assetID := rand.Text()
	record := Asset{
		ID:           assetID,
		ProjectID:    projectID,
		Kind:         blob.Kind,
		BlobID:       blob.ID,
		DurationMS:   blob.DurationMS,
		FPS:          blob.FPS,
		Name:         cleanMediaName(fileName, filepath.Ext(blob.RelativePath)),
		MIMEType:     blob.MIMEType,
		RelativePath: blob.RelativePath,
		SizeBytes:    blob.SizeBytes,
		Width:        blob.Width,
		Height:       blob.Height,
		MediaURL:     blob.MediaURL,
		ThumbnailURL: blob.ThumbnailURL,
	}
	return &PreparedMedia{
		Asset:       record,
		Blob:        blob,
		managedPath: managedPath,
		Statements: []sqlite.Statement{
			insertBlobStatement(blob),
			{
				SQL: `INSERT INTO project_assets(
					id,project_id,kind,blob_id,text_body,name,created_at
				) VALUES(?,?,?,?,?,?,?)`,
				Args: []any{
					assetID, projectID, blob.Kind, blob.ID, "", record.Name, blob.CreatedAt,
				},
			},
		},
	}, nil
}
