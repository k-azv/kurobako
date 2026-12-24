package library

import (
	"context"
	"crypto/rand"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const designSheetColumns = `id,scope,COALESCE(project_id,''),COALESCE(folder_id,''),name,description,created_at,updated_at`
const designSheetItemColumns = `id,design_sheet_id,item_index,kind,name,blob_id`

func isDesignSheetMediaKind(kind string) bool {
	return kind == "image" || kind == "video" || kind == "audio"
}

func designSheetFromRow(row []any) (DesignSheet, error) {
	if len(row) != 8 {
		return DesignSheet{}, fmt.Errorf("library: expected 8 design sheet columns")
	}
	id, idOK := row[0].(string)
	scope, scopeOK := row[1].(string)
	projectID, projectOK := row[2].(string)
	folderID, folderOK := row[3].(string)
	name, nameOK := row[4].(string)
	description, descOK := row[5].(string)
	createdAt, createdOK := row[6].(int64)
	updatedAt, updatedOK := row[7].(int64)
	if !idOK || !scopeOK || !projectOK || !folderOK || !nameOK || !descOK || !createdOK || !updatedOK {
		return DesignSheet{}, fmt.Errorf("library: stored design sheet has unexpected column types")
	}
	return DesignSheet{
		ID:          id,
		Scope:       scope,
		ProjectID:   projectID,
		FolderID:    folderID,
		Name:        name,
		Description: description,
		Items:       []DesignSheetItem{},
		CreatedAt:   createdAt,
		UpdatedAt:   updatedAt,
	}, nil
}

func designSheetItemFromRow(row []any) (DesignSheetItem, string, error) {
	if len(row) != 6 {
		return DesignSheetItem{}, "", fmt.Errorf("library: expected 6 design sheet item columns")
	}
	id, idOK := row[0].(string)
	sheetID, sheetOK := row[1].(string)
	itemIndex, indexOK := row[2].(int64)
	kind, kindOK := row[3].(string)
	name, nameOK := row[4].(string)
	blobID, blobOK := row[5].(string)
	if !idOK || !sheetOK || !indexOK || !kindOK || !nameOK || !blobOK {
		return DesignSheetItem{}, "", fmt.Errorf("library: stored design sheet item has unexpected column types")
	}
	return DesignSheetItem{
		ID:        id,
		ItemIndex: int(itemIndex),
		Kind:      kind,
		Name:      name,
		BlobID:    blobID,
	}, sheetID, nil
}

func hydrateDesignSheetItems(items []DesignSheetItem, blobs map[string]asset.Blob) {
	for index := range items {
		if blob, ok := blobs[items[index].BlobID]; ok {
			items[index].Media = mediaPreview(blob, items[index].Name)
		}
	}
}

func (service *Service) designSheetByID(ctx context.Context, id string) (DesignSheet, error) {
	rows, err := service.store.Query(ctx, `SELECT `+designSheetColumns+` FROM library_design_sheets WHERE id=?`, id)
	if err != nil {
		return DesignSheet{}, err
	}
	if len(rows.Values) == 0 {
		return DesignSheet{}, fmt.Errorf("%w: %s", ErrDesignSheetNotFound, id)
	}
	return designSheetFromRow(rows.Values[0])
}

func (service *Service) loadDesignSheetItems(ctx context.Context, sheets []DesignSheet) ([]string, error) {
	if len(sheets) == 0 {
		return nil, nil
	}
	sheetIndex := make(map[string]int, len(sheets))
	sheetIDs := make([]string, 0, len(sheets))
	for index := range sheets {
		sheets[index].Items = []DesignSheetItem{}
		sheetIndex[sheets[index].ID] = index
		sheetIDs = append(sheetIDs, sheets[index].ID)
	}
	blobIDs := []string{}
	err := platform.EachIDBatch(sheetIDs, func(batch []string) error {
		args := make([]any, len(batch))
		for index, sheetID := range batch {
			args[index] = sheetID
		}
		rows, err := service.store.Query(ctx, `SELECT `+designSheetItemColumns+`
			FROM library_design_sheet_items
			WHERE design_sheet_id IN (`+platform.SQLPlaceholders(len(batch))+`)
			ORDER BY design_sheet_id,item_index`, args...)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			item, sheetID, err := designSheetItemFromRow(row)
			if err != nil {
				return err
			}
			index, ok := sheetIndex[sheetID]
			if !ok {
				continue
			}
			sheets[index].Items = append(sheets[index].Items, item)
			blobIDs = append(blobIDs, item.BlobID)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return blobIDs, nil
}

func (service *Service) hydrateDesignSheets(ctx context.Context, sheets []DesignSheet) error {
	blobIDs, err := service.loadDesignSheetItems(ctx, sheets)
	if err != nil {
		return err
	}
	blobs, err := service.assets.GetBlobs(ctx, blobIDs)
	if err != nil {
		return err
	}
	for index := range sheets {
		hydrateDesignSheetItems(sheets[index].Items, blobs)
	}
	return nil
}

func validateDesignSheetContent(name, description string, items []DesignSheetItemInput) (string, string, error) {
	cleanedName, err := cleanName(name)
	if err != nil {
		return "", "", err
	}
	if len(items) > MaxDesignSheetItems {
		return "", "", ErrDesignSheetLimitExceeded
	}
	cleanedDescription := strings.TrimSpace(description)
	if len(items) == 0 && cleanedDescription == "" {
		return "", "", ErrDesignSheetEmpty
	}
	for _, item := range items {
		if err := validateDesignSheetItemSource(item); err != nil {
			return "", "", err
		}
	}
	return cleanedName, cleanedDescription, nil
}

func validateDesignSheetItemSource(item DesignSheetItemInput) error {
	sources := 0
	if strings.TrimSpace(item.ProjectAssetID) != "" {
		sources++
	}
	if strings.TrimSpace(item.LibraryItemID) != "" {
		sources++
	}
	if strings.TrimSpace(item.BlobID) != "" {
		sources++
	}
	if strings.TrimSpace(item.SourcePath) != "" {
		sources++
	}
	if sources != 1 {
		return platform.NewAppError("invalid_design_sheet_item", nil)
	}
	if item.Kind != "" && !isDesignSheetMediaKind(item.Kind) {
		return platform.NewAppError("invalid_media_kind", nil)
	}
	return nil
}

// 本地文件须在写锁外先完成探测与落盘，事务失败或提前返回由 Cleanup 清理孤儿文件
func (service *Service) prepareLocalDesignSheetBlobs(ctx context.Context, items []DesignSheetItemInput) (map[int]*asset.PreparedBlob, func(), error) {
	prepared := make(map[int]*asset.PreparedBlob)
	cleanup := func() {
		for _, entry := range prepared {
			entry.Cleanup()
		}
	}
	for index, item := range items {
		sourcePath := strings.TrimSpace(item.SourcePath)
		if sourcePath == "" {
			continue
		}
		entry, err := service.assets.PrepareBlobFromFile(ctx, sourcePath)
		if err != nil {
			cleanup()
			return nil, func() {}, err
		}
		if !isDesignSheetMediaKind(entry.Blob.Kind) {
			entry.Cleanup()
			cleanup()
			return nil, func() {}, platform.NewAppError("invalid_media_kind", nil)
		}
		if item.Kind != "" && item.Kind != entry.Blob.Kind {
			entry.Cleanup()
			cleanup()
			return nil, func() {}, platform.NewAppError("media_type_mismatch", nil)
		}
		prepared[index] = &entry
	}
	return prepared, cleanup, nil
}

func (service *Service) resolveDesignSheetItems(
	ctx context.Context,
	inputs []DesignSheetItemInput,
	prepared map[int]*asset.PreparedBlob,
) ([]DesignSheetItem, []sqlite.Statement, map[string]asset.Blob, error) {
	items := make([]DesignSheetItem, 0, len(inputs))
	statements := []sqlite.Statement{}
	blobs := make(map[string]asset.Blob, len(inputs))

	for index, input := range inputs {
		itemName := strings.TrimSpace(input.Name)
		var (
			blob asset.Blob
			kind string
		)
		switch {
		case strings.TrimSpace(input.SourcePath) != "":
			entry, ok := prepared[index]
			if !ok {
				return nil, nil, nil, platform.NewAppError("invalid_design_sheet_item", nil)
			}
			blob = entry.Blob
			kind = blob.Kind
			if itemName == "" {
				itemName = filepath.Base(strings.TrimSpace(input.SourcePath))
			}
			statements = append(statements, entry.Statements...)
		case strings.TrimSpace(input.ProjectAssetID) != "":
			source, err := service.assets.GetAsset(ctx, strings.TrimSpace(input.ProjectAssetID))
			if err != nil {
				return nil, nil, nil, err
			}
			if !isDesignSheetMediaKind(source.Kind) {
				return nil, nil, nil, platform.NewAppError("library_non_media_item", nil)
			}
			if source.BlobID == "" || (source.Status != "" && source.Status != "ready") {
				return nil, nil, nil, platform.NewAppError("library_asset_missing_blob", nil)
			}
			var blobErr error
			blob, blobErr = service.assets.GetBlob(ctx, source.BlobID)
			if blobErr != nil {
				return nil, nil, nil, blobErr
			}
			if blob.Kind != source.Kind || (input.Kind != "" && input.Kind != blob.Kind) {
				return nil, nil, nil, platform.NewAppError("media_type_mismatch", nil)
			}
			kind = blob.Kind
			if itemName == "" {
				itemName = source.Name
			}
		case strings.TrimSpace(input.LibraryItemID) != "":
			source, err := service.assetItemByID(ctx, strings.TrimSpace(input.LibraryItemID))
			if err != nil {
				return nil, nil, nil, err
			}
			if !isDesignSheetMediaKind(source.Kind) || source.BlobID == "" {
				return nil, nil, nil, platform.NewAppError("library_non_media_item", nil)
			}
			var blobErr error
			blob, blobErr = service.assets.GetBlob(ctx, source.BlobID)
			if blobErr != nil {
				return nil, nil, nil, blobErr
			}
			if blob.Kind != source.Kind || (input.Kind != "" && input.Kind != blob.Kind) {
				return nil, nil, nil, platform.NewAppError("media_type_mismatch", nil)
			}
			kind = blob.Kind
			if itemName == "" {
				itemName = source.Name
			}
		case strings.TrimSpace(input.BlobID) != "":
			var blobErr error
			blob, blobErr = service.assets.GetBlob(ctx, strings.TrimSpace(input.BlobID))
			if blobErr != nil {
				return nil, nil, nil, blobErr
			}
			if !isDesignSheetMediaKind(blob.Kind) {
				return nil, nil, nil, platform.NewAppError("invalid_media_kind", nil)
			}
			if input.Kind != "" && input.Kind != blob.Kind {
				return nil, nil, nil, platform.NewAppError("media_type_mismatch", nil)
			}
			kind = blob.Kind
		default:
			return nil, nil, nil, platform.NewAppError("invalid_design_sheet_item", nil)
		}
		blobs[blob.ID] = blob
		items = append(items, DesignSheetItem{
			ID:        rand.Text(),
			ItemIndex: index,
			Kind:      kind,
			Name:      itemName,
			BlobID:    blob.ID,
		})
	}
	return items, statements, blobs, nil
}

func insertDesignSheetItemStatements(sheetID string, items []DesignSheetItem) []sqlite.Statement {
	statements := make([]sqlite.Statement, 0, len(items))
	for _, item := range items {
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO library_design_sheet_items(
				id,design_sheet_id,item_index,kind,name,blob_id
			) VALUES(?,?,?,?,?,?)`,
			Args: []any{item.ID, sheetID, item.ItemIndex, item.Kind, item.Name, item.BlobID},
		})
	}
	return statements
}

func (service *Service) CreateDesignSheet(ctx context.Context, input CreateDesignSheetInput) (DesignSheet, error) {
	if err := service.requireAssets(); err != nil {
		return DesignSheet{}, err
	}
	name, description, err := validateDesignSheetContent(input.Name, input.Description, input.Items)
	if err != nil {
		return DesignSheet{}, err
	}
	prepared, cleanup, err := service.prepareLocalDesignSheetBlobs(ctx, input.Items)
	if err != nil {
		return DesignSheet{}, err
	}
	defer cleanup()

	var sheet DesignSheet
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.validateScope(ctx, input.Scope, input.ProjectID); err != nil {
			return err
		}
		if err := service.targetFolder(ctx, input.FolderID, input.Scope, input.ProjectID); err != nil {
			return err
		}
		items, blobStatements, blobs, err := service.resolveDesignSheetItems(ctx, input.Items, prepared)
		if err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		sheet = DesignSheet{
			ID:          rand.Text(),
			Scope:       input.Scope,
			ProjectID:   input.ProjectID,
			FolderID:    input.FolderID,
			Name:        name,
			Description: description,
			Items:       items,
			CreatedAt:   now,
			UpdatedAt:   now,
		}
		statements := append([]sqlite.Statement{}, blobStatements...)
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO library_design_sheets(
				id,scope,project_id,folder_id,name,description,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?,?)`,
			Args: []any{
				sheet.ID, sheet.Scope, nullIfEmpty(sheet.ProjectID), nullIfEmpty(sheet.FolderID),
				sheet.Name, sheet.Description, now, now,
			},
		})
		statements = append(statements, insertDesignSheetItemStatements(sheet.ID, items)...)
		statements = appendProjectTouch(statements, sheet.Scope, sheet.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		for _, entry := range prepared {
			entry.Commit()
		}
		hydrateDesignSheetItems(sheet.Items, blobs)
		return nil
	})
	if err != nil {
		return DesignSheet{}, err
	}
	service.publish(sheet.ID, "created")
	return sheet, nil
}

func (service *Service) UpdateDesignSheet(ctx context.Context, input UpdateDesignSheetInput) (DesignSheet, error) {
	if err := service.requireAssets(); err != nil {
		return DesignSheet{}, err
	}
	name, description, err := validateDesignSheetContent(input.Name, input.Description, input.Items)
	if err != nil {
		return DesignSheet{}, err
	}
	prepared, cleanup, err := service.prepareLocalDesignSheetBlobs(ctx, input.Items)
	if err != nil {
		return DesignSheet{}, err
	}
	defer cleanup()

	var (
		sheet          DesignSheet
		removedBlobIDs []string
	)
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.designSheetByID(ctx, input.ID)
		if err != nil {
			return err
		}
		oldBlobIDs, err := service.designSheetItemBlobIDs(ctx, current.ID)
		if err != nil {
			return err
		}
		items, blobStatements, blobs, err := service.resolveDesignSheetItems(ctx, input.Items, prepared)
		if err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		statements := append([]sqlite.Statement{}, blobStatements...)
		statements = append(statements,
			sqlite.Statement{
				SQL:  "UPDATE library_design_sheets SET name=?,description=?,updated_at=? WHERE id=?",
				Args: []any{name, description, now, current.ID},
			},
			sqlite.Statement{
				SQL:  "DELETE FROM library_design_sheet_items WHERE design_sheet_id=?",
				Args: []any{current.ID},
			},
		)
		statements = append(statements, insertDesignSheetItemStatements(current.ID, items)...)
		statements = appendProjectTouch(statements, current.Scope, current.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		for _, entry := range prepared {
			entry.Commit()
		}
		newBlobSet := make(map[string]struct{}, len(items))
		for _, item := range items {
			newBlobSet[item.BlobID] = struct{}{}
		}
		removedSet := map[string]struct{}{}
		for _, oldBlobID := range oldBlobIDs {
			if _, keep := newBlobSet[oldBlobID]; !keep {
				removedSet[oldBlobID] = struct{}{}
			}
		}
		for blobID := range removedSet {
			removedBlobIDs = append(removedBlobIDs, blobID)
		}
		sort.Strings(removedBlobIDs)

		current.Name = name
		current.Description = description
		current.Items = items
		current.UpdatedAt = now
		hydrateDesignSheetItems(current.Items, blobs)
		sheet = current
		return nil
	})
	if err != nil {
		return DesignSheet{}, err
	}
	service.publish(sheet.ID, "updated")
	if len(removedBlobIDs) > 0 {
		if err := service.assets.ReclaimUnreferencedBlobs(ctx, removedBlobIDs); err != nil {
			return sheet, err
		}
	}
	return sheet, nil
}

func (service *Service) designSheetItemBlobIDs(ctx context.Context, sheetID string) ([]string, error) {
	rows, err := service.store.Query(ctx, `SELECT blob_id FROM library_design_sheet_items
		WHERE design_sheet_id=? ORDER BY item_index`, sheetID)
	if err != nil {
		return nil, err
	}
	blobIDs := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			return nil, fmt.Errorf("library: expected one design sheet item blob column")
		}
		blobID, ok := row[0].(string)
		if !ok {
			return nil, fmt.Errorf("library: stored design sheet item blob id has unexpected type")
		}
		blobIDs = append(blobIDs, blobID)
	}
	return blobIDs, nil
}

func (service *Service) GetDesignSheet(ctx context.Context, id string) (DesignSheet, error) {
	if err := service.requireAssets(); err != nil {
		return DesignSheet{}, err
	}
	var sheet DesignSheet
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		var readErr error
		sheet, readErr = service.designSheetByID(ctx, id)
		if readErr != nil {
			return readErr
		}
		sheets := []DesignSheet{sheet}
		if err := service.hydrateDesignSheets(ctx, sheets); err != nil {
			return err
		}
		sheet = sheets[0]
		return nil
	})
	if err != nil {
		return DesignSheet{}, err
	}
	return sheet, nil
}

func (service *Service) GetAuthorizedDesignSheet(ctx context.Context, id, targetProjectID string) (DesignSheet, error) {
	sheet, err := service.GetDesignSheet(ctx, id)
	if err != nil {
		return DesignSheet{}, err
	}
	if err := authorizeScope(sheet.Scope, sheet.ProjectID, targetProjectID); err != nil {
		return DesignSheet{}, err
	}
	return sheet, nil
}

func (service *Service) GetAuthorizedDesignSheets(ctx context.Context, ids []string, targetProjectID string) (map[string]DesignSheet, error) {
	if err := service.requireAssets(); err != nil {
		return nil, err
	}
	unique := uniqueLibraryIDs(ids)
	out := make(map[string]DesignSheet, len(unique))
	if len(unique) == 0 {
		return out, nil
	}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		authorized := []DesignSheet{}
		err := platform.EachIDBatch(unique, func(batch []string) error {
			args := make([]any, len(batch))
			for index, id := range batch {
				args[index] = id
			}
			rows, err := service.store.Query(ctx, `SELECT `+designSheetColumns+`
				FROM library_design_sheets
				WHERE id IN (`+platform.SQLPlaceholders(len(batch))+`)`, args...)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				sheet, err := designSheetFromRow(row)
				if err != nil {
					return err
				}
				if authorizeScope(sheet.Scope, sheet.ProjectID, targetProjectID) != nil {
					continue
				}
				authorized = append(authorized, sheet)
			}
			return nil
		})
		if err != nil {
			return err
		}
		if err := service.hydrateDesignSheets(ctx, authorized); err != nil {
			return err
		}
		for _, sheet := range authorized {
			out[sheet.ID] = sheet
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (service *Service) ListDesignSheets(ctx context.Context, projectID string) ([]DesignSheet, error) {
	if err := service.validateScope(ctx, ScopeProject, projectID); err != nil {
		return nil, err
	}
	sheets := []DesignSheet{}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, `SELECT `+designSheetColumns+` FROM library_design_sheets
			WHERE (scope='project' AND project_id=?) OR scope='global'
			ORDER BY created_at,id`, projectID)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			sheet, err := designSheetFromRow(row)
			if err != nil {
				return err
			}
			sheets = append(sheets, sheet)
		}
		return service.hydrateDesignSheets(ctx, sheets)
	})
	if err != nil {
		return nil, err
	}
	return sheets, nil
}

func (service *Service) RenameDesignSheet(ctx context.Context, id, name string) (DesignSheet, error) {
	if err := service.requireAssets(); err != nil {
		return DesignSheet{}, err
	}
	var sheet DesignSheet
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.designSheetByID(ctx, id)
		if err != nil {
			return err
		}
		sheets := []DesignSheet{current}
		if err := service.hydrateDesignSheets(ctx, sheets); err != nil {
			return err
		}
		current = sheets[0]
		cleaned, err := cleanName(name)
		if err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL:  "UPDATE library_design_sheets SET name=?,updated_at=? WHERE id=?",
			Args: []any{cleaned, now, id},
		}}, current.Scope, current.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		current.Name = cleaned
		current.UpdatedAt = now
		sheet = current
		return nil
	})
	if err != nil {
		return DesignSheet{}, err
	}
	service.publish(sheet.ID, "updated")
	return sheet, nil
}

func (service *Service) MoveDesignSheet(ctx context.Context, id, folderID string) (DesignSheet, error) {
	if err := service.requireAssets(); err != nil {
		return DesignSheet{}, err
	}
	var sheet DesignSheet
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.designSheetByID(ctx, id)
		if err != nil {
			return err
		}
		sheets := []DesignSheet{current}
		if err := service.hydrateDesignSheets(ctx, sheets); err != nil {
			return err
		}
		current = sheets[0]
		if err := service.targetFolder(ctx, folderID, current.Scope, current.ProjectID); err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL:  "UPDATE library_design_sheets SET folder_id=?,updated_at=? WHERE id=?",
			Args: []any{nullIfEmpty(folderID), now, id},
		}}, current.Scope, current.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		current.FolderID = folderID
		current.UpdatedAt = now
		sheet = current
		return nil
	})
	if err != nil {
		return DesignSheet{}, err
	}
	service.publish(sheet.ID, "updated")
	return sheet, nil
}

func (service *Service) DeleteDesignSheet(ctx context.Context, id string) error {
	if err := service.requireAssets(); err != nil {
		return err
	}
	var blobIDs []string
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.designSheetByID(ctx, id)
		if err != nil {
			return err
		}
		blobIDs, err = service.designSheetItemBlobIDs(ctx, id)
		if err != nil {
			return err
		}
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL: "DELETE FROM library_design_sheets WHERE id=?", Args: []any{id},
		}}, current.Scope, current.ProjectID, time.Now().UnixMilli())
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return err
	}
	service.publish(id, "deleted")
	return service.assets.ReclaimUnreferencedBlobs(ctx, blobIDs)
}

func (service *Service) designSheetBlobHolders(ctx context.Context, blobID string) ([]asset.BlobHolder, error) {
	rows, err := service.store.Query(ctx, `SELECT i.id,s.scope,COALESCE(s.project_id,'')
		FROM library_design_sheet_items i
		JOIN library_design_sheets s ON s.id=i.design_sheet_id
		WHERE i.blob_id=?`, blobID)
	if err != nil {
		return nil, err
	}
	holders := make([]asset.BlobHolder, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 3 {
			return nil, fmt.Errorf("library: expected 3 design sheet blob holder columns")
		}
		id, idOK := row[0].(string)
		scope, scopeOK := row[1].(string)
		projectID, projectOK := row[2].(string)
		if !idOK || !scopeOK || !projectOK {
			return nil, fmt.Errorf("library: stored design sheet blob holder has unexpected types")
		}
		if scope != ScopeProject {
			projectID = ""
		}
		holders = append(holders, asset.BlobHolder{
			Scope: "design_sheet_item", HolderID: id, ProjectID: projectID,
		})
	}
	return holders, nil
}
