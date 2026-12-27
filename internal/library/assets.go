package library

import (
	"context"
	"crypto/rand"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const assetItemColumns = `id,scope,COALESCE(project_id,''),COALESCE(folder_id,''),kind,name,COALESCE(blob_id,''),text_body,created_at,updated_at`

func assetItemFromRow(row []any) (AssetItem, error) {
	if len(row) != 10 {
		return AssetItem{}, fmt.Errorf("library: expected 10 asset item columns")
	}
	id, idOK := row[0].(string)
	scope, scopeOK := row[1].(string)
	projectID, projectOK := row[2].(string)
	folderID, folderOK := row[3].(string)
	kind, kindOK := row[4].(string)
	name, nameOK := row[5].(string)
	blobID, blobOK := row[6].(string)
	textBody, textOK := row[7].(string)
	createdAt, createdOK := row[8].(int64)
	updatedAt, updatedOK := row[9].(int64)
	if !idOK || !scopeOK || !projectOK || !folderOK || !kindOK || !nameOK ||
		!blobOK || !textOK || !createdOK || !updatedOK {
		return AssetItem{}, fmt.Errorf("library: stored asset item has unexpected column types")
	}
	return AssetItem{
		ID: id, Scope: scope, ProjectID: projectID, FolderID: folderID,
		Kind: kind, Name: name, BlobID: blobID, TextBody: textBody,
		CreatedAt: createdAt, UpdatedAt: updatedAt,
	}, nil
}

func (service *Service) assetItemByID(ctx context.Context, id string) (AssetItem, error) {
	rows, err := service.store.Query(ctx, `SELECT `+assetItemColumns+` FROM library_asset_items WHERE id=?`, id)
	if err != nil {
		return AssetItem{}, err
	}
	if len(rows.Values) == 0 {
		return AssetItem{}, fmt.Errorf("%w: %s", ErrItemNotFound, id)
	}
	return assetItemFromRow(rows.Values[0])
}

func mediaPreview(blob asset.Blob, name string) *asset.MediaPreview {
	return &asset.MediaPreview{
		DurationMS:      blob.DurationMS,
		VideoDurationMS: blob.VideoDurationMS,
		FPS:             blob.FPS,
		Name:            name,
		MIMEType:        blob.MIMEType,
		MediaURL:        blob.MediaURL,
		ThumbnailURL:    blob.ThumbnailURL,
		SizeBytes:       blob.SizeBytes,
		Width:           blob.Width,
		Height:          blob.Height,
	}
}

func (service *Service) hydrateItem(ctx context.Context, item AssetItem) (AssetItem, error) {
	if item.BlobID == "" {
		return item, nil
	}
	blobs, err := service.assets.GetBlobs(ctx, []string{item.BlobID})
	if err != nil {
		return AssetItem{}, err
	}
	if blob, ok := blobs[item.BlobID]; ok {
		item.Media = mediaPreview(blob, item.Name)
	}
	return item, nil
}

func (service *Service) GetAssetItem(ctx context.Context, id string) (AssetItem, error) {
	if err := service.requireAssets(); err != nil {
		return AssetItem{}, err
	}
	item, err := service.assetItemByID(ctx, id)
	if err != nil {
		return AssetItem{}, err
	}
	return service.hydrateItem(ctx, item)
}

func (service *Service) GetAuthorizedMediaItem(ctx context.Context, id, targetProjectID string) (AssetItem, error) {
	item, err := service.GetAssetItem(ctx, id)
	if err != nil {
		return AssetItem{}, err
	}
	if err := authorizeScope(item.Scope, item.ProjectID, targetProjectID); err != nil {
		return AssetItem{}, err
	}
	if item.Kind == "text" || item.BlobID == "" {
		return AssetItem{}, platform.NewAppError("library_non_media_item", nil)
	}
	return item, nil
}

func (service *Service) GetAuthorizedTextItem(ctx context.Context, id, targetProjectID string) (AssetItem, error) {
	item, err := service.GetAssetItem(ctx, id)
	if err != nil {
		return AssetItem{}, err
	}
	if err := authorizeScope(item.Scope, item.ProjectID, targetProjectID); err != nil {
		return AssetItem{}, err
	}
	if item.Kind != "text" {
		return AssetItem{}, platform.NewAppError("library_non_text_item", nil)
	}
	return item, nil
}

func (service *Service) ListLibrary(ctx context.Context, scope, projectID string) (LibrarySnapshot, error) {
	if err := service.validateScope(ctx, scope, projectID); err != nil {
		return LibrarySnapshot{}, err
	}
	if err := service.requireAssets(); err != nil {
		return LibrarySnapshot{}, err
	}
	var snapshot LibrarySnapshot
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		var readErr error
		snapshot, readErr = service.readLibrarySnapshot(ctx, scope, projectID)
		return readErr
	})
	if err != nil {
		return LibrarySnapshot{}, err
	}
	return snapshot, nil
}

func (service *Service) readLibrarySnapshot(ctx context.Context, scope, projectID string) (LibrarySnapshot, error) {
	snapshot := LibrarySnapshot{
		Folders:      []Folder{},
		AssetItems:   []AssetItem{},
		Prompts:      []SavedPrompt{},
		DesignSheets: []DesignSheet{},
	}
	rows, err := service.store.Query(ctx, `SELECT `+folderColumns+` FROM library_folders
		WHERE scope=? AND COALESCE(project_id,'')=? ORDER BY created_at,id`, scope, projectID)
	if err != nil {
		return LibrarySnapshot{}, err
	}
	for _, row := range rows.Values {
		folder, err := folderFromRow(row)
		if err != nil {
			return LibrarySnapshot{}, err
		}
		snapshot.Folders = append(snapshot.Folders, folder)
	}

	blobIDs := []string{}
	rows, err = service.store.Query(ctx, `SELECT `+assetItemColumns+` FROM library_asset_items
		WHERE scope=? AND COALESCE(project_id,'')=? ORDER BY created_at,id`, scope, projectID)
	if err != nil {
		return LibrarySnapshot{}, err
	}
	for _, row := range rows.Values {
		item, err := assetItemFromRow(row)
		if err != nil {
			return LibrarySnapshot{}, err
		}
		snapshot.AssetItems = append(snapshot.AssetItems, item)
		if item.BlobID != "" {
			blobIDs = append(blobIDs, item.BlobID)
		}
	}

	rows, err = service.store.Query(ctx, `SELECT `+promptColumns+` FROM saved_prompts
		WHERE scope=? AND COALESCE(project_id,'')=? ORDER BY created_at,id`, scope, projectID)
	if err != nil {
		return LibrarySnapshot{}, err
	}
	promptIndex := map[string]int{}
	for _, row := range rows.Values {
		prompt, err := promptFromRow(row)
		if err != nil {
			return LibrarySnapshot{}, err
		}
		promptIndex[prompt.ID] = len(snapshot.Prompts)
		snapshot.Prompts = append(snapshot.Prompts, prompt)
	}
	promptIDs := make([]string, 0, len(snapshot.Prompts))
	for _, prompt := range snapshot.Prompts {
		promptIDs = append(promptIDs, prompt.ID)
	}
	err = platform.EachIDBatch(promptIDs, func(batch []string) error {
		args := make([]any, len(batch))
		for index, promptID := range batch {
			args[index] = promptID
		}
		rows, err := service.store.Query(ctx, `SELECT `+attachmentColumns+`
			FROM saved_prompt_attachments
			WHERE saved_prompt_id IN (`+platform.SQLPlaceholders(len(batch))+`)
			ORDER BY saved_prompt_id,slot_index`, args...)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			attachment, promptID, err := attachmentFromRow(row)
			if err != nil {
				return err
			}
			index, ok := promptIndex[promptID]
			if !ok {
				continue
			}
			snapshot.Prompts[index].Attachments = append(snapshot.Prompts[index].Attachments, attachment)
			blobIDs = append(blobIDs, attachment.BlobID)
		}
		return nil
	})
	if err != nil {
		return LibrarySnapshot{}, err
	}

	rows, err = service.store.Query(ctx, `SELECT `+designSheetColumns+` FROM library_design_sheets
		WHERE scope=? AND COALESCE(project_id,'')=? ORDER BY created_at,id`, scope, projectID)
	if err != nil {
		return LibrarySnapshot{}, err
	}
	for _, row := range rows.Values {
		sheet, err := designSheetFromRow(row)
		if err != nil {
			return LibrarySnapshot{}, err
		}
		snapshot.DesignSheets = append(snapshot.DesignSheets, sheet)
	}
	designSheetBlobs, err := service.loadDesignSheetItems(ctx, snapshot.DesignSheets)
	if err != nil {
		return LibrarySnapshot{}, err
	}
	blobIDs = append(blobIDs, designSheetBlobs...)

	blobs, err := service.assets.GetBlobs(ctx, blobIDs)
	if err != nil {
		return LibrarySnapshot{}, err
	}
	for index := range snapshot.AssetItems {
		if blob, ok := blobs[snapshot.AssetItems[index].BlobID]; ok {
			snapshot.AssetItems[index].Media = mediaPreview(blob, snapshot.AssetItems[index].Name)
		}
	}
	for index := range snapshot.Prompts {
		hydrateAttachments(snapshot.Prompts[index].Attachments, blobs)
	}
	for index := range snapshot.DesignSheets {
		hydrateDesignSheetItems(snapshot.DesignSheets[index].Items, blobs)
	}
	return snapshot, nil
}

func (service *Service) ListMediaItems(ctx context.Context, projectID string) ([]AssetItem, error) {
	if err := service.validateScope(ctx, ScopeProject, projectID); err != nil {
		return nil, err
	}
	rows, err := service.store.Query(ctx, `SELECT `+assetItemColumns+` FROM library_asset_items
		WHERE kind IN ('image','video','audio')
			AND ((scope='project' AND project_id=?) OR scope='global')
		ORDER BY created_at,id`, projectID)
	if err != nil {
		return nil, err
	}
	items := []AssetItem{}
	blobIDs := []string{}
	for _, row := range rows.Values {
		item, err := assetItemFromRow(row)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
		blobIDs = append(blobIDs, item.BlobID)
	}
	blobs, err := service.assets.GetBlobs(ctx, blobIDs)
	if err != nil {
		return nil, err
	}
	for index := range items {
		if blob, ok := blobs[items[index].BlobID]; ok {
			items[index].Media = mediaPreview(blob, items[index].Name)
		}
	}
	return items, nil
}

func (service *Service) SaveProjectAssetToLibrary(ctx context.Context, input SaveAssetToLibraryInput) (AssetItem, error) {
	if err := service.requireAssets(); err != nil {
		return AssetItem{}, err
	}
	var item AssetItem
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.validateScope(ctx, input.Scope, input.ProjectID); err != nil {
			return err
		}
		if err := service.targetFolder(ctx, input.FolderID, input.Scope, input.ProjectID); err != nil {
			return err
		}
		source, err := service.assets.GetAsset(ctx, input.AssetID)
		if err != nil {
			return err
		}
		name := strings.TrimSpace(input.Name)
		if name == "" {
			name = source.Name
		}
		now := time.Now().UnixMilli()
		item = AssetItem{
			ID:        rand.Text(),
			Scope:     input.Scope,
			ProjectID: input.ProjectID,
			FolderID:  input.FolderID,
			Kind:      source.Kind,
			Name:      name,
			CreatedAt: now,
			UpdatedAt: now,
		}
		var blobID any
		if source.Kind == "text" {
			item.TextBody = source.TextBody
		} else {
			if source.BlobID == "" {
				return platform.NewAppError("library_asset_missing_blob", nil)
			}
			blob, err := service.assets.GetBlob(ctx, source.BlobID)
			if err != nil {
				return err
			}
			item.BlobID = source.BlobID
			item.Media = mediaPreview(blob, item.Name)
			blobID = source.BlobID
		}
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL: `INSERT INTO library_asset_items(
				id,scope,project_id,folder_id,kind,name,blob_id,text_body,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			Args: []any{
				item.ID, item.Scope, nullIfEmpty(item.ProjectID), nullIfEmpty(item.FolderID),
				item.Kind, item.Name, blobID, item.TextBody, now, now,
			},
		}}, item.Scope, item.ProjectID, now)
		_, err = service.store.Transaction(ctx, statements)
		if err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return AssetItem{}, err
	}
	service.publish(item.ID, "created")
	return item, nil
}

func (service *Service) SaveTextToLibrary(ctx context.Context, input SaveTextToLibraryInput) (AssetItem, error) {
	var item AssetItem
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.validateScope(ctx, input.Scope, input.ProjectID); err != nil {
			return err
		}
		if err := service.targetFolder(ctx, input.FolderID, input.Scope, input.ProjectID); err != nil {
			return err
		}
		name, err := cleanName(input.Name)
		if err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		item = AssetItem{
			ID:        rand.Text(),
			Scope:     input.Scope,
			ProjectID: input.ProjectID,
			FolderID:  input.FolderID,
			Kind:      "text",
			Name:      name,
			TextBody:  input.TextBody,
			CreatedAt: now,
			UpdatedAt: now,
		}
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL: `INSERT INTO library_asset_items(
				id,scope,project_id,folder_id,kind,name,blob_id,text_body,created_at,updated_at
			) VALUES(?,?,?,?,'text',?,NULL,?,?,?)`,
			Args: []any{
				item.ID, item.Scope, nullIfEmpty(item.ProjectID), nullIfEmpty(item.FolderID),
				item.Name, item.TextBody, now, now,
			},
		}}, item.Scope, item.ProjectID, now)
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return AssetItem{}, err
	}
	service.publish(item.ID, "created")
	return item, nil
}

func (service *Service) ImportMediaFile(ctx context.Context, input ImportLibraryMediaInput) (AssetItem, error) {
	if err := service.requireAssets(); err != nil {
		return AssetItem{}, err
	}
	prepared, err := service.assets.PrepareBlobFromFile(ctx, input.SourcePath)
	if err != nil {
		return AssetItem{}, err
	}
	defer prepared.Cleanup()
	name := strings.TrimSpace(input.Name)
	if name == "" {
		name = filepath.Base(input.SourcePath)
	}
	var item AssetItem
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.validateScope(ctx, input.Scope, input.ProjectID); err != nil {
			return err
		}
		if err := service.targetFolder(ctx, input.FolderID, input.Scope, input.ProjectID); err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		item = AssetItem{
			ID:        rand.Text(),
			Scope:     input.Scope,
			ProjectID: input.ProjectID,
			FolderID:  input.FolderID,
			Kind:      prepared.Blob.Kind,
			Name:      name,
			BlobID:    prepared.Blob.ID,
			CreatedAt: now,
			UpdatedAt: now,
		}
		statements := append([]sqlite.Statement{}, prepared.Statements...)
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO library_asset_items(
				id,scope,project_id,folder_id,kind,name,blob_id,text_body,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?,'',?,?)`,
			Args: []any{
				item.ID, item.Scope, nullIfEmpty(item.ProjectID), nullIfEmpty(item.FolderID),
				item.Kind, item.Name, item.BlobID, now, now,
			},
		})
		statements = appendProjectTouch(statements, item.Scope, item.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		prepared.Commit()
		return nil
	})
	if err != nil {
		return AssetItem{}, err
	}
	item.Media = mediaPreview(prepared.Blob, item.Name)
	service.publish(item.ID, "created")
	return item, nil
}

func (service *Service) RenameAssetItem(ctx context.Context, id, name string) (AssetItem, error) {
	if err := service.requireAssets(); err != nil {
		return AssetItem{}, err
	}
	var item AssetItem
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.assetItemByID(ctx, id)
		if err != nil {
			return err
		}
		current, err = service.hydrateItem(ctx, current)
		if err != nil {
			return err
		}
		cleaned, err := cleanName(name)
		if err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL:  "UPDATE library_asset_items SET name=?,updated_at=? WHERE id=?",
			Args: []any{cleaned, now, id},
		}}, current.Scope, current.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		current.Name = cleaned
		if current.Media != nil {
			current.Media.Name = cleaned
		}
		current.UpdatedAt = now
		item = current
		return nil
	})
	if err != nil {
		return AssetItem{}, err
	}
	service.publish(item.ID, "updated")
	return item, nil
}

func (service *Service) MoveAssetItem(ctx context.Context, id, folderID string) (AssetItem, error) {
	if err := service.requireAssets(); err != nil {
		return AssetItem{}, err
	}
	var item AssetItem
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.assetItemByID(ctx, id)
		if err != nil {
			return err
		}
		current, err = service.hydrateItem(ctx, current)
		if err != nil {
			return err
		}
		if err := service.targetFolder(ctx, folderID, current.Scope, current.ProjectID); err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL:  "UPDATE library_asset_items SET folder_id=?,updated_at=? WHERE id=?",
			Args: []any{nullIfEmpty(folderID), now, id},
		}}, current.Scope, current.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		current.FolderID = folderID
		current.UpdatedAt = now
		item = current
		return nil
	})
	if err != nil {
		return AssetItem{}, err
	}
	service.publish(item.ID, "updated")
	return item, nil
}

func (service *Service) DeleteAssetItem(ctx context.Context, id string) error {
	if err := service.requireAssets(); err != nil {
		return err
	}
	var blobIDs []string
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		item, err := service.assetItemByID(ctx, id)
		if err != nil {
			return err
		}
		if item.BlobID != "" {
			blobIDs = append(blobIDs, item.BlobID)
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL: "DELETE FROM library_asset_items WHERE id=?", Args: []any{id},
		}}, item.Scope, item.ProjectID, now)
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return err
	}
	service.publish(id, "deleted")
	return service.assets.ReclaimUnreferencedBlobs(ctx, blobIDs)
}
