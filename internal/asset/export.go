package asset

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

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
