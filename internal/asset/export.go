package asset

import (
	"context"
	"io"
	"os"
	"path/filepath"

	"github.com/k-azv/kurobako/internal/platform"
)

func exportFailed(cause error) error {
	if cause == nil {
		return platform.NewAppError("export_failed", nil)
	}
	return platform.WrapAppError("export_failed", nil, cause)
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
		return platform.NewAppError("export_source_missing", nil)
	}
	if targetPath == "" {
		return platform.NewAppError("export_path_required", nil)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	managedPath := filepath.Join(service.media.Root(), filepath.FromSlash(relativePath))
	source, err := os.Open(managedPath)
	if err != nil {
		return exportFailed(err)
	}
	defer source.Close()
	sourceInfo, err := source.Stat()
	if err != nil {
		return exportFailed(err)
	}
	if targetInfo, statErr := os.Stat(targetPath); statErr == nil && os.SameFile(sourceInfo, targetInfo) {
		return platform.NewAppError("export_target_invalid", nil)
	}
	target, err := os.CreateTemp(filepath.Dir(targetPath), "."+filepath.Base(targetPath)+".tmp-*")
	if err != nil {
		return exportFailed(err)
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
		return exportFailed(copyErr)
	}
	if written != sourceInfo.Size() {
		return exportFailed(nil)
	}
	if err = target.Sync(); err != nil {
		return exportFailed(err)
	}
	if err = target.Close(); err != nil {
		return exportFailed(err)
	}
	exportedInfo, err := os.Stat(temporaryPath)
	if err != nil {
		return exportFailed(err)
	}
	if exportedInfo.Size() != sourceInfo.Size() {
		return exportFailed(nil)
	}
	if err = os.Rename(temporaryPath, targetPath); err != nil {
		return exportFailed(err)
	}
	removeTemporary = false
	return nil
}
