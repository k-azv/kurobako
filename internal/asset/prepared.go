package asset

import (
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/egoist/mygo/plugins/sqlite"
)

// 持有未提交受管文件的所有权：事务提交后调用 Commit，否则由 Release 删除
type PreparedMedia struct {
	Asset      Asset
	Blob       Blob
	Statements []sqlite.Statement

	managedPath       string
	releaseProtection func()
	released          bool
}

func (prepared *PreparedMedia) Release() {
	if prepared == nil || prepared.released {
		return
	}
	prepared.released = true
	if prepared.managedPath != "" {
		_ = os.Remove(prepared.managedPath)
	}
	if prepared.releaseProtection != nil {
		prepared.releaseProtection()
	}
}

func (prepared *PreparedMedia) Commit() {
	if prepared == nil || prepared.released {
		return
	}
	prepared.released = true
	if prepared.releaseProtection != nil {
		prepared.releaseProtection()
	}
}

func (service *Service) PrepareMediaFromFile(ctx context.Context, projectID, sourcePath string) (*PreparedMedia, error) {
	source, err := os.Open(sourcePath)
	if err != nil {
		return nil, fmt.Errorf("asset: open media: %w", err)
	}
	defer source.Close()
	return service.PrepareMedia(ctx, projectID, filepath.Base(sourcePath), "", source, "")
}

func (service *Service) PrepareMedia(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, requiredKind string) (*PreparedMedia, error) {
	if err := service.ensureProjectExists(ctx, projectID); err != nil {
		return nil, err
	}
	blob, managedPath, releaseProtection, err := service.archiveBlob(ctx, fileName, declaredMIME, source, requiredKind)
	if err != nil {
		return nil, err
	}
	assetID := rand.Text()
	record := Asset{
		ID:           assetID,
		ProjectID:    projectID,
		Kind:         blob.Kind,
		Status:       StatusReady,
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
		Asset:             record,
		Blob:              blob,
		managedPath:       managedPath,
		releaseProtection: releaseProtection,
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
