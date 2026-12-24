package library

import (
	"context"
	"crypto/rand"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
)

// CloneProjectStatements 只克隆项目范围资源库并共享不可变 Blob，返回克隆语句与源/目标设定卡 ID 映射；文件夹按父先于子拓扑输出以满足自引用外键并拒绝孤儿或环
func (service *Service) CloneProjectStatements(ctx context.Context, srcProjectID, dstProjectID string, now int64) ([]sqlite.Statement, map[string]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	statements, folderIDMap, err := service.cloneProjectFolders(ctx, srcProjectID, dstProjectID, now)
	if err != nil {
		return nil, nil, err
	}
	itemStatements, err := service.cloneProjectAssetItems(ctx, srcProjectID, dstProjectID, folderIDMap, now)
	if err != nil {
		return nil, nil, err
	}
	promptStatements, promptIDMap, err := service.cloneProjectPrompts(ctx, srcProjectID, dstProjectID, folderIDMap, now)
	if err != nil {
		return nil, nil, err
	}
	attachmentStatements, err := service.cloneProjectPromptAttachments(ctx, srcProjectID, dstProjectID, promptIDMap)
	if err != nil {
		return nil, nil, err
	}
	designSheetStatements, designSheetIDMap, err := service.cloneProjectDesignSheets(ctx, srcProjectID, dstProjectID, folderIDMap, now)
	if err != nil {
		return nil, nil, err
	}
	designSheetItemStatements, err := service.cloneProjectDesignSheetItems(ctx, srcProjectID, designSheetIDMap)
	if err != nil {
		return nil, nil, err
	}
	statements = append(statements, itemStatements...)
	statements = append(statements, promptStatements...)
	statements = append(statements, attachmentStatements...)
	statements = append(statements, designSheetStatements...)
	statements = append(statements, designSheetItemStatements...)
	return statements, designSheetIDMap, nil
}

func (service *Service) cloneProjectFolders(ctx context.Context, srcProjectID, dstProjectID string, now int64) ([]sqlite.Statement, map[string]string, error) {
	rows, err := service.store.Query(ctx, `SELECT id,COALESCE(parent_id,''),name
		FROM library_folders WHERE scope='project' AND project_id=?
		ORDER BY created_at ASC,rowid ASC`, srcProjectID)
	if err != nil {
		return nil, nil, err
	}
	type folderRow struct {
		parentID string
		name     string
	}
	folders := make(map[string]folderRow, len(rows.Values))
	order := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 3 {
			return nil, nil, fmt.Errorf("library: expected 3 clone folder columns, got %d", len(row))
		}
		id, idOK := row[0].(string)
		parentID, parentOK := row[1].(string)
		name, nameOK := row[2].(string)
		if !idOK || !parentOK || !nameOK {
			return nil, nil, fmt.Errorf("library: stored clone folder has unexpected column types")
		}
		folders[id] = folderRow{parentID: parentID, name: name}
		order = append(order, id)
	}
	children := make(map[string][]string, len(folders))
	roots := make([]string, 0, len(folders))
	for _, id := range order {
		folder := folders[id]
		if folder.parentID == "" {
			roots = append(roots, id)
			continue
		}
		if _, ok := folders[folder.parentID]; !ok {
			return nil, nil, fmt.Errorf("library: cloned folder %s has missing parent %s", id, folder.parentID)
		}
		children[folder.parentID] = append(children[folder.parentID], id)
	}
	ordered := make([]string, 0, len(order))
	visited := make(map[string]bool, len(order))
	queue := append([]string(nil), roots...)
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		if visited[id] {
			continue
		}
		visited[id] = true
		ordered = append(ordered, id)
		queue = append(queue, children[id]...)
	}
	if len(ordered) != len(order) {
		return nil, nil, fmt.Errorf("library: cloned project folders contain a cycle or orphan")
	}
	folderIDMap := make(map[string]string, len(ordered))
	for _, id := range ordered {
		folderIDMap[id] = rand.Text()
	}
	statements := make([]sqlite.Statement, 0, len(ordered))
	for _, id := range ordered {
		folder := folders[id]
		var parentID any
		if folder.parentID != "" {
			parentID = folderIDMap[folder.parentID]
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO library_folders(
				id,scope,project_id,parent_id,name,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?)`,
			Args: []any{folderIDMap[id], ScopeProject, dstProjectID, parentID, folder.name, now, now},
		})
	}
	return statements, folderIDMap, nil
}

func (service *Service) cloneProjectAssetItems(ctx context.Context, srcProjectID, dstProjectID string, folderIDMap map[string]string, now int64) ([]sqlite.Statement, error) {
	rows, err := service.store.Query(ctx, `SELECT COALESCE(folder_id,''),kind,name,COALESCE(blob_id,''),text_body
		FROM library_asset_items WHERE scope='project' AND project_id=?
		ORDER BY created_at ASC,rowid ASC`, srcProjectID)
	if err != nil {
		return nil, err
	}
	statements := make([]sqlite.Statement, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 5 {
			return nil, fmt.Errorf("library: expected 5 clone item columns, got %d", len(row))
		}
		sourceFolderID, folderOK := row[0].(string)
		kind, kindOK := row[1].(string)
		name, nameOK := row[2].(string)
		sourceBlobID, blobOK := row[3].(string)
		textBody, textOK := row[4].(string)
		if !folderOK || !kindOK || !nameOK || !blobOK || !textOK {
			return nil, fmt.Errorf("library: stored clone item has unexpected column types")
		}
		var folderID any
		if sourceFolderID != "" {
			mapped, ok := folderIDMap[sourceFolderID]
			if !ok || mapped == "" {
				return nil, fmt.Errorf("library: cloned asset item references uncloned folder %s", sourceFolderID)
			}
			folderID = mapped
		}
		var blobID any
		if kind != "text" {
			if sourceBlobID == "" {
				return nil, fmt.Errorf("library: cloned media item %s has no blob", name)
			}
			blobID = sourceBlobID
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO library_asset_items(
				id,scope,project_id,folder_id,kind,name,blob_id,text_body,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			Args: []any{rand.Text(), ScopeProject, dstProjectID, folderID, kind, name, blobID, textBody, now, now},
		})
	}
	return statements, nil
}

func (service *Service) cloneProjectPrompts(ctx context.Context, srcProjectID, dstProjectID string, folderIDMap map[string]string, now int64) ([]sqlite.Statement, map[string]string, error) {
	rows, err := service.store.Query(ctx, `SELECT id,COALESCE(folder_id,''),name,node_kind,provider_id,model_id,input_mode,prompt,params_json
		FROM saved_prompts WHERE scope='project' AND project_id=?
		ORDER BY created_at ASC,rowid ASC`, srcProjectID)
	if err != nil {
		return nil, nil, err
	}
	promptIDMap := make(map[string]string, len(rows.Values))
	statements := make([]sqlite.Statement, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 9 {
			return nil, nil, fmt.Errorf("library: expected 9 clone prompt columns, got %d", len(row))
		}
		id, idOK := row[0].(string)
		sourceFolderID, folderOK := row[1].(string)
		name, nameOK := row[2].(string)
		nodeKind, kindOK := row[3].(string)
		providerID, providerOK := row[4].(string)
		modelID, modelOK := row[5].(string)
		inputMode, modeOK := row[6].(string)
		prompt, promptOK := row[7].(string)
		paramsJSON, paramsOK := row[8].(string)
		if !idOK || !folderOK || !nameOK || !kindOK || !providerOK || !modelOK || !modeOK || !promptOK || !paramsOK {
			return nil, nil, fmt.Errorf("library: stored clone prompt has unexpected column types")
		}
		var folderID any
		if sourceFolderID != "" {
			mapped, ok := folderIDMap[sourceFolderID]
			if !ok || mapped == "" {
				return nil, nil, fmt.Errorf("library: cloned saved prompt references uncloned folder %s", sourceFolderID)
			}
			folderID = mapped
		}
		newID := rand.Text()
		promptIDMap[id] = newID
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO saved_prompts(
				id,scope,project_id,folder_id,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			Args: []any{
				newID, ScopeProject, dstProjectID, folderID, name, nodeKind,
				providerID, modelID, inputMode, prompt, paramsJSON, now, now,
			},
		})
	}
	return statements, promptIDMap, nil
}

func (service *Service) cloneProjectPromptAttachments(ctx context.Context, srcProjectID, dstProjectID string, promptIDMap map[string]string) ([]sqlite.Statement, error) {
	rows, err := service.store.Query(ctx, `SELECT a.saved_prompt_id,a.slot_index,a.role,a.kind,a.name,a.blob_id
		FROM saved_prompt_attachments a JOIN saved_prompts p ON p.id=a.saved_prompt_id
		WHERE p.scope='project' AND p.project_id=?
		ORDER BY a.saved_prompt_id,a.slot_index ASC`, srcProjectID)
	if err != nil {
		return nil, err
	}
	statements := make([]sqlite.Statement, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 6 {
			return nil, fmt.Errorf("library: expected 6 clone attachment columns, got %d", len(row))
		}
		sourcePromptID, promptOK := row[0].(string)
		slotIndex, slotOK := row[1].(int64)
		role, roleOK := row[2].(string)
		kind, kindOK := row[3].(string)
		name, nameOK := row[4].(string)
		blobID, blobOK := row[5].(string)
		if !promptOK || !slotOK || !roleOK || !kindOK || !nameOK || !blobOK || blobID == "" {
			return nil, fmt.Errorf("library: stored clone attachment has unexpected fields")
		}
		newPromptID, mapped := promptIDMap[sourcePromptID]
		if !mapped || newPromptID == "" {
			return nil, fmt.Errorf("library: cloned attachment references uncloned prompt %s", sourcePromptID)
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO saved_prompt_attachments(
				id,saved_prompt_id,slot_index,role,kind,name,blob_id
			) VALUES(?,?,?,?,?,?,?)`,
			Args: []any{rand.Text(), newPromptID, int(slotIndex), role, kind, name, blobID},
		})
	}
	return statements, nil
}

func (service *Service) cloneProjectDesignSheets(ctx context.Context, srcProjectID, dstProjectID string, folderIDMap map[string]string, now int64) ([]sqlite.Statement, map[string]string, error) {
	rows, err := service.store.Query(ctx, `SELECT id,COALESCE(folder_id,''),name,description
		FROM library_design_sheets WHERE scope='project' AND project_id=?
		ORDER BY created_at ASC,rowid ASC`, srcProjectID)
	if err != nil {
		return nil, nil, err
	}
	designSheetIDMap := make(map[string]string, len(rows.Values))
	statements := make([]sqlite.Statement, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 4 {
			return nil, nil, fmt.Errorf("library: expected 4 clone design sheet columns, got %d", len(row))
		}
		id, idOK := row[0].(string)
		sourceFolderID, folderOK := row[1].(string)
		name, nameOK := row[2].(string)
		description, descOK := row[3].(string)
		if !idOK || !folderOK || !nameOK || !descOK {
			return nil, nil, fmt.Errorf("library: stored clone design sheet has unexpected column types")
		}
		var folderID any
		if sourceFolderID != "" {
			mapped, ok := folderIDMap[sourceFolderID]
			if !ok || mapped == "" {
				return nil, nil, fmt.Errorf("library: cloned design sheet references uncloned folder %s", sourceFolderID)
			}
			folderID = mapped
		}
		newID := rand.Text()
		designSheetIDMap[id] = newID
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO library_design_sheets(
				id,scope,project_id,folder_id,name,description,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?,?)`,
			Args: []any{newID, ScopeProject, dstProjectID, folderID, name, description, now, now},
		})
	}
	return statements, designSheetIDMap, nil
}

func (service *Service) cloneProjectDesignSheetItems(ctx context.Context, srcProjectID string, designSheetIDMap map[string]string) ([]sqlite.Statement, error) {
	rows, err := service.store.Query(ctx, `SELECT i.design_sheet_id,i.item_index,i.kind,i.name,i.blob_id
		FROM library_design_sheet_items i JOIN library_design_sheets s ON s.id=i.design_sheet_id
		WHERE s.scope='project' AND s.project_id=?
		ORDER BY i.design_sheet_id,i.item_index ASC`, srcProjectID)
	if err != nil {
		return nil, err
	}
	statements := make([]sqlite.Statement, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 5 {
			return nil, fmt.Errorf("library: expected 5 clone design sheet item columns, got %d", len(row))
		}
		sourceSheetID, sheetOK := row[0].(string)
		itemIndex, indexOK := row[1].(int64)
		kind, kindOK := row[2].(string)
		name, nameOK := row[3].(string)
		blobID, blobOK := row[4].(string)
		if !sheetOK || !indexOK || !kindOK || !nameOK || !blobOK || blobID == "" {
			return nil, fmt.Errorf("library: stored clone design sheet item has unexpected fields")
		}
		newSheetID, mapped := designSheetIDMap[sourceSheetID]
		if !mapped || newSheetID == "" {
			return nil, fmt.Errorf("library: cloned design sheet item references uncloned sheet %s", sourceSheetID)
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO library_design_sheet_items(
				id,design_sheet_id,item_index,kind,name,blob_id
			) VALUES(?,?,?,?,?,?)`,
			Args: []any{rand.Text(), newSheetID, int(itemIndex), kind, name, blobID},
		})
	}
	return statements, nil
}
