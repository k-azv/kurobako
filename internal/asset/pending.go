package asset

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

var (
	ErrUploadNotPending        = errors.New("asset: upload is not pending")
	ErrAssetNotRemovableUpload = errors.New("asset: only pending or failed uploads can be cleaned up")
)

type pendingUploadState struct {
	blobID string
	paths  map[string]struct{}
}

func (service *Service) registerPending(assetID string) {
	service.mu.Lock()
	if service.activePending == nil {
		service.activePending = map[string]*pendingUploadState{}
	}
	if _, exists := service.activePending[assetID]; !exists {
		service.activePending[assetID] = &pendingUploadState{paths: map[string]struct{}{}}
	}
	service.mu.Unlock()
}

func (service *Service) unregisterPending(assetID string) {
	service.mu.Lock()
	delete(service.activePending, assetID)
	service.mu.Unlock()
}

func (service *Service) trackPendingPath(assetID, absPath string) {
	if assetID == "" || absPath == "" || service.media == nil {
		return
	}
	rel, err := filepath.Rel(service.media.Root(), absPath)
	if err != nil {
		return
	}
	slashPath := filepath.ToSlash(rel)
	service.mu.Lock()
	if state := service.activePending[assetID]; state != nil {
		state.paths[slashPath] = struct{}{}
	}
	service.mu.Unlock()
}

func (service *Service) trackPendingBlob(assetID, blobID, absPath string) {
	if assetID == "" {
		return
	}
	slashPath := ""
	if absPath != "" && service.media != nil {
		if rel, err := filepath.Rel(service.media.Root(), absPath); err == nil {
			slashPath = filepath.ToSlash(rel)
		}
	}
	service.mu.Lock()
	if state := service.activePending[assetID]; state != nil {
		state.blobID = blobID
		if slashPath != "" {
			state.paths[slashPath] = struct{}{}
		}
	}
	service.mu.Unlock()
}

func (service *Service) isActivePendingAsset(assetID string) bool {
	service.mu.RLock()
	_, active := service.activePending[assetID]
	service.mu.RUnlock()
	return active
}

func (service *Service) isActivePendingBlob(blobID string) bool {
	if blobID == "" {
		return false
	}
	service.mu.RLock()
	defer service.mu.RUnlock()
	for _, state := range service.activePending {
		if state.blobID == blobID {
			return true
		}
	}
	return false
}

func (service *Service) isActivePendingPath(slashPath string) bool {
	if slashPath == "" {
		return false
	}
	service.mu.RLock()
	defer service.mu.RUnlock()
	for _, state := range service.activePending {
		if _, ok := state.paths[slashPath]; ok {
			return true
		}
	}
	return false
}

func validPendingMediaKind(kind string) bool {
	switch kind {
	case "image", "video", "audio":
		return true
	default:
		return false
	}
}

func cleanPendingName(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return ""
	}
	base := filepath.Base(trimmed)
	if base == "." || base == string(filepath.Separator) {
		return ""
	}
	return base
}

func (service *Service) BeginPendingUpload(ctx context.Context, projectID, kind, name string) (Asset, error) {
	if !validPendingMediaKind(kind) {
		return Asset{}, fmt.Errorf("asset: invalid pending media kind %q", kind)
	}
	cleanedName := cleanPendingName(name)
	assetID := rand.Text()
	now := time.Now().UnixMilli()
	var created Asset
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.ensureProjectExists(ctx, projectID); err != nil {
			return err
		}
		_, err := service.store.Transaction(ctx, []sqlite.Statement{{
			SQL: `INSERT INTO project_assets(
				id,project_id,kind,status,blob_id,text_body,name,created_at
			) VALUES(?,?,?,?,NULL,'',?,?)`,
			Args: []any{assetID, projectID, kind, StatusPending, cleanedName, now},
		}})
		if err != nil {
			return err
		}
		created = Asset{
			ID:        assetID,
			ProjectID: projectID,
			Kind:      kind,
			Status:    StatusPending,
			Name:      cleanedName,
		}
		// 在写锁内注册活跃态，避免并发 CleanupIncompleteArchives 在返回前误删刚创建的记录
		service.registerPending(assetID)
		return nil
	})
	if err != nil {
		return Asset{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: created.ID, Kind: "created"})
	}
	return created, nil
}

func (service *Service) CompletePendingUpload(ctx context.Context, assetID, fileName, declaredMIME string, source io.Reader) (Asset, error) {
	if assetID == "" {
		return Asset{}, fmt.Errorf("asset: asset id is required")
	}
	pending, err := service.GetAsset(ctx, assetID)
	if err != nil {
		return Asset{}, err
	}
	if pending.Status != StatusPending {
		return Asset{}, fmt.Errorf("%w: %s (%s)", ErrUploadNotPending, assetID, pending.Status)
	}
	// activePending 必须在数据库事务提交后再注销，与 CleanupIncompleteArchives 先查 activePending 再复核 blobs 表的顺序配对
	service.registerPending(assetID)
	defer service.unregisterPending(assetID)

	effectiveName := strings.TrimSpace(fileName)
	if effectiveName == "" {
		effectiveName = pending.Name
	}
	blob, managedPath, err := service.archiveBlobForPending(ctx, effectiveName, declaredMIME, source, "", assetID)
	if err != nil {
		service.markPendingFailedBestEffort(ctx, assetID)
		return Asset{}, err
	}
	committed := false
	defer func() {
		if !committed && managedPath != "" {
			_ = os.Remove(managedPath)
		}
	}()

	finalName := cleanMediaName(effectiveName, filepath.Ext(blob.RelativePath))
	var ready Asset
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, readErr := service.GetAsset(ctx, assetID)
		if readErr != nil {
			return readErr
		}
		if current.Status != StatusPending {
			return fmt.Errorf("%w: %s (%s)", ErrUploadNotPending, assetID, current.Status)
		}
		if err := service.ensureProjectExists(ctx, current.ProjectID); err != nil {
			return err
		}
		results, txErr := service.store.Transaction(ctx, []sqlite.Statement{
			insertBlobStatement(blob),
			{
				SQL: `UPDATE project_assets
					SET kind=?,status=?,blob_id=?,name=?
					WHERE id=? AND status=?`,
				Args: []any{blob.Kind, StatusReady, blob.ID, finalName, assetID, StatusPending},
			},
		})
		if txErr != nil {
			return txErr
		}
		if len(results) < 2 || results[1].Changes == 0 {
			return fmt.Errorf("%w: %s", ErrUploadNotPending, assetID)
		}
		ready = Asset{
			ID:           assetID,
			ProjectID:    current.ProjectID,
			Kind:         blob.Kind,
			Status:       StatusReady,
			BlobID:       blob.ID,
			Name:         finalName,
			MIMEType:     blob.MIMEType,
			RelativePath: blob.RelativePath,
			SizeBytes:    blob.SizeBytes,
			DurationMS:   blob.DurationMS,
			FPS:          blob.FPS,
			Width:        blob.Width,
			Height:       blob.Height,
			MediaURL:     blob.MediaURL,
			ThumbnailURL: blob.ThumbnailURL,
		}
		return nil
	})
	if err != nil {
		if !errors.Is(err, ErrAssetNotFound) && !errors.Is(err, ErrUploadNotPending) {
			service.markPendingFailedBestEffort(ctx, assetID)
		}
		return Asset{}, fmt.Errorf("asset: complete pending upload: %w", err)
	}
	committed = true
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: ready.ID, Kind: "updated"})
	}
	return ready, nil
}

func (service *Service) markPendingFailedBestEffort(ctx context.Context, assetID string) {
	updateCtx := context.WithoutCancel(ctx)
	changed := false
	_ = service.store.WithWrite(updateCtx, func(ctx context.Context) error {
		results, err := service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE project_assets SET status=? WHERE id=? AND status=?",
			Args: []any{StatusFailed, assetID, StatusPending},
		}})
		if err != nil {
			return err
		}
		if len(results) > 0 && results[0].Changes > 0 {
			changed = true
		}
		return nil
	})
	if changed && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "updated"})
	}
}

func (service *Service) FailPendingUpload(ctx context.Context, assetID string) (Asset, error) {
	if assetID == "" {
		return Asset{}, fmt.Errorf("asset: asset id is required")
	}
	var updated Asset
	changed := false
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.GetAsset(ctx, assetID)
		if err != nil {
			return err
		}
		switch current.Status {
		case StatusFailed:
			updated = current
			service.unregisterPending(assetID)
			return nil
		case StatusPending:
			if _, err := service.store.Transaction(ctx, []sqlite.Statement{{
				SQL:  "UPDATE project_assets SET status=? WHERE id=? AND status=?",
				Args: []any{StatusFailed, assetID, StatusPending},
			}}); err != nil {
				return err
			}
			current.Status = StatusFailed
			updated = current
			changed = true
			service.unregisterPending(assetID)
			return nil
		default:
			return fmt.Errorf("%w: %s (%s)", ErrUploadNotPending, assetID, current.Status)
		}
	})
	if err != nil {
		return Asset{}, err
	}
	if changed && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "updated"})
	}
	return updated, nil
}

func (service *Service) CleanupFailedUpload(ctx context.Context, assetID string) error {
	if assetID == "" {
		return fmt.Errorf("asset: asset id is required")
	}
	deleted := false
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.GetAsset(ctx, assetID)
		if errors.Is(err, ErrAssetNotFound) {
			service.unregisterPending(assetID)
			return nil
		}
		if err != nil {
			return err
		}
		if current.Status != StatusPending && current.Status != StatusFailed {
			return fmt.Errorf("%w: %s (%s)", ErrAssetNotRemovableUpload, assetID, current.Status)
		}
		results, err := service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "DELETE FROM project_assets WHERE id=? AND status IN (?,?)",
			Args: []any{assetID, StatusPending, StatusFailed},
		}})
		if err != nil {
			return err
		}
		deleted = len(results) > 0 && results[0].Changes > 0
		service.unregisterPending(assetID)
		return nil
	})
	if err != nil {
		return err
	}
	if deleted && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "deleted"})
	}
	return nil
}
