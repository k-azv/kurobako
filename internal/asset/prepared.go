package asset

import (
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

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

// SetAssetName 在事务提交前替换未提交素材名称，并同步重写 project_assets 插入语句参数
func (prepared *PreparedMedia) SetAssetName(name string) {
	if prepared == nil {
		return
	}
	prepared.Asset.Name = name
	prepared.rewriteInsertProjectAssetStatement()
}

// SetVisibility 在事务提交前设置未提交素材的可见性（project 或 internal），并同步重写 project_assets 插入语句参数
func (prepared *PreparedMedia) SetVisibility(visibility string) error {
	if prepared == nil {
		return nil
	}
	if visibility != VisibilityProject && visibility != VisibilityInternal {
		return fmt.Errorf("asset: invalid visibility %q", visibility)
	}
	prepared.Asset.Visibility = visibility
	prepared.rewriteInsertProjectAssetStatement()
	return nil
}

func (prepared *PreparedMedia) rewriteInsertProjectAssetStatement() {
	for index := range prepared.Statements {
		if strings.HasPrefix(strings.TrimSpace(prepared.Statements[index].SQL), "INSERT INTO project_assets") {
			prepared.Statements[index] = insertProjectAssetStatement(prepared.Asset, prepared.Blob)
			return
		}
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
		ID:              assetID,
		ProjectID:       projectID,
		Kind:            blob.Kind,
		Status:          StatusReady,
		Visibility:      VisibilityProject,
		BlobID:          blob.ID,
		DurationMS:      blob.DurationMS,
		VideoDurationMS: blob.VideoDurationMS,
		FPS:             blob.FPS,
		Name:            cleanMediaName(fileName, filepath.Ext(blob.RelativePath)),
		MIMEType:        blob.MIMEType,
		RelativePath:    blob.RelativePath,
		SizeBytes:       blob.SizeBytes,
		Width:           blob.Width,
		Height:          blob.Height,
		MediaURL:        blob.MediaURL,
		ThumbnailURL:    blob.ThumbnailURL,
	}
	return &PreparedMedia{
		Asset:             record,
		Blob:              blob,
		managedPath:       managedPath,
		releaseProtection: releaseProtection,
		Statements: []sqlite.Statement{
			insertBlobStatement(blob),
			insertProjectAssetStatement(record, blob),
		},
	}, nil
}

func insertProjectAssetStatement(record Asset, blob Blob) sqlite.Statement {
	visibility := record.Visibility
	if visibility == "" {
		visibility = VisibilityProject
	}
	return sqlite.Statement{
		SQL: `INSERT INTO project_assets(
			id,project_id,kind,visibility,blob_id,text_body,name,created_at
		) VALUES(?,?,?,?,?,?,?,?)`,
		Args: []any{
			record.ID, record.ProjectID, blob.Kind, visibility, blob.ID, "", record.Name, blob.CreatedAt,
		},
	}
}
