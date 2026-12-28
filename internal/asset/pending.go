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
	ErrUploadNotPending        = platform.NewAppError("upload_not_pending", nil)
	ErrUploadInProgress        = platform.NewAppError("upload_in_progress", nil)
	ErrAssetNotRemovableUpload = platform.NewAppError("upload_not_removable", nil)
)

type pendingUploadState struct {
	projectID string
	claiming  bool
	blobID    string
	paths     map[string]struct{}
}

func (service *Service) registerPending(assetID, projectID string) {
	service.mu.Lock()
	if service.activePending == nil {
		service.activePending = map[string]*pendingUploadState{}
	}
	if state, exists := service.activePending[assetID]; exists {
		if projectID != "" && state.projectID == "" {
			state.projectID = projectID
		}
	} else {
		service.activePending[assetID] = &pendingUploadState{
			projectID: projectID,
			paths:     map[string]struct{}{},
		}
	}
	service.mu.Unlock()
}

// 同一 pending asset_id 仅允许一个 CompletePendingUpload 认领上传权，防止并发 POST 互相污染状态或路径保护
func (service *Service) claimPendingUpload(assetID, projectID string) bool {
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.activePending == nil {
		service.activePending = map[string]*pendingUploadState{}
	}
	if state, exists := service.activePending[assetID]; exists {
		if state.claiming {
			return false
		}
		state.claiming = true
		if projectID != "" {
			state.projectID = projectID
		}
		return true
	}
	service.activePending[assetID] = &pendingUploadState{
		projectID: projectID,
		claiming:  true,
		paths:     map[string]struct{}{},
	}
	return true
}

func (service *Service) unregisterPending(assetID string) {
	service.mu.Lock()
	delete(service.activePending, assetID)
	service.mu.Unlock()
}

func (service *Service) UnregisterProjectPending(projectID string) {
	if projectID == "" {
		return
	}
	service.mu.Lock()
	for assetID, state := range service.activePending {
		if state.projectID == projectID {
			delete(service.activePending, assetID)
		}
	}
	service.mu.Unlock()
}

func (service *Service) registerArchive(token string) {
	service.mu.Lock()
	if service.activeArchives == nil {
		service.activeArchives = map[string]*pendingUploadState{}
	}
	service.activeArchives[token] = &pendingUploadState{paths: map[string]struct{}{}}
	service.mu.Unlock()
}

func (service *Service) unregisterArchive(token string) {
	if token == "" {
		return
	}
	service.mu.Lock()
	delete(service.activeArchives, token)
	service.mu.Unlock()
}

func (service *Service) trackProtectedPath(key string, isPending bool, absPath string) {
	if key == "" || absPath == "" || service.media == nil {
		return
	}
	rel, err := filepath.Rel(service.media.Root(), absPath)
	if err != nil {
		return
	}
	slashPath := filepath.ToSlash(rel)
	service.mu.Lock()
	var state *pendingUploadState
	if isPending {
		state = service.activePending[key]
	} else {
		state = service.activeArchives[key]
	}
	if state != nil {
		state.paths[slashPath] = struct{}{}
	}
	service.mu.Unlock()
}

func (service *Service) trackProtectedBlob(key string, isPending bool, blobID, absPath string) {
	if key == "" {
		return
	}
	slashPath := ""
	if absPath != "" && service.media != nil {
		if rel, err := filepath.Rel(service.media.Root(), absPath); err == nil {
			slashPath = filepath.ToSlash(rel)
		}
	}
	service.mu.Lock()
	var state *pendingUploadState
	if isPending {
		state = service.activePending[key]
	} else {
		state = service.activeArchives[key]
	}
	if state != nil {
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
	for _, state := range service.activeArchives {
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
	for _, state := range service.activeArchives {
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
		return Asset{}, platform.NewAppError("invalid_media_kind", nil)
	}
	cleanedName := cleanPendingName(name)
	assetID := rand.Text()
	now := time.Now().UnixMilli()
	var created Asset
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.ensureProjectExists(ctx, projectID); err != nil {
			return err
		}
		_, err := service.store.Transaction(ctx, []sqlite.Statement{
			{
				SQL:  "DELETE FROM project_assets WHERE project_id=? AND status=?",
				Args: []any{projectID, StatusFailed},
			},
			{
				SQL: `INSERT INTO project_assets(
					id,project_id,kind,status,blob_id,text_body,name,created_at
				) VALUES(?,?,?,?,NULL,'',?,?)`,
				Args: []any{assetID, projectID, kind, StatusPending, cleanedName, now},
			},
		})
		if err != nil {
			return err
		}
		created = Asset{
			ID:         assetID,
			ProjectID:  projectID,
			Kind:       kind,
			Status:     StatusPending,
			Visibility: VisibilityProject,
			Name:       cleanedName,
		}
		// 在写锁内注册活跃态，避免并发 CleanupIncompleteArchives 在返回前误删刚创建的记录
		service.registerPending(assetID, projectID)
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
		return Asset{}, platform.NewAppError("asset_id_required", nil)
	}
	pending, err := service.GetAsset(ctx, assetID)
	if err != nil {
		return Asset{}, err
	}
	if pending.Status != StatusPending {
		return Asset{}, fmt.Errorf("%w: %s (%s)", ErrUploadNotPending, assetID, pending.Status)
	}
	if !service.claimPendingUpload(assetID, pending.ProjectID) {
		return Asset{}, fmt.Errorf("%w: %s", ErrUploadInProgress, assetID)
	}
	unregistered := false
	defer func() {
		if !unregistered {
			service.unregisterPending(assetID)
		}
	}()

	effectiveName := strings.TrimSpace(fileName)
	if effectiveName == "" {
		effectiveName = pending.Name
	}
	blob, managedPath, _, err := service.archiveBlobForPending(ctx, effectiveName, declaredMIME, source, "", assetID)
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
			platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli()),
		})
		if txErr != nil {
			return txErr
		}
		if len(results) < 2 || results[1].Changes == 0 {
			return fmt.Errorf("%w: %s", ErrUploadNotPending, assetID)
		}
		// 事务提交后、释放写锁前注销活跃态：CleanupIncompleteArchives 此时可查见 blobs 行，
		// 且紧随其后取得写锁的 DeleteProject/ReclaimUnreferencedBlobs 不会误跳过该 Blob
		service.unregisterPending(assetID)
		unregistered = true
		ready = Asset{
			ID:              assetID,
			ProjectID:       current.ProjectID,
			Kind:            blob.Kind,
			Status:          StatusReady,
			Visibility:      VisibilityProject,
			BlobID:          blob.ID,
			Name:            finalName,
			MIMEType:        blob.MIMEType,
			RelativePath:    blob.RelativePath,
			SizeBytes:       blob.SizeBytes,
			DurationMS:      blob.DurationMS,
			VideoDurationMS: blob.VideoDurationMS,
			FPS:             blob.FPS,
			Width:           blob.Width,
			Height:          blob.Height,
			MediaURL:        blob.MediaURL,
			ThumbnailURL:    blob.ThumbnailURL,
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
		return Asset{}, platform.NewAppError("asset_id_required", nil)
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
		return platform.NewAppError("asset_id_required", nil)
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
