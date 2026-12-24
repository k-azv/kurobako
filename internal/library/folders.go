package library

import (
	"context"
	"crypto/rand"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
)

func (service *Service) CreateFolder(ctx context.Context, input CreateFolderInput) (Folder, error) {
	var folder Folder
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.validateScope(ctx, input.Scope, input.ProjectID); err != nil {
			return err
		}
		name, err := cleanName(input.Name)
		if err != nil {
			return err
		}
		if err := service.targetFolder(ctx, input.ParentID, input.Scope, input.ProjectID); err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		folder = Folder{
			ID:        rand.Text(),
			Scope:     input.Scope,
			ProjectID: input.ProjectID,
			ParentID:  input.ParentID,
			Name:      name,
			CreatedAt: now,
			UpdatedAt: now,
		}
		statements := []sqlite.Statement{{
			SQL: `INSERT INTO library_folders(
				id,scope,project_id,parent_id,name,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?)`,
			Args: []any{
				folder.ID, folder.Scope, nullIfEmpty(folder.ProjectID),
				nullIfEmpty(folder.ParentID), folder.Name, now, now,
			},
		}}
		statements = appendProjectTouch(statements, folder.Scope, folder.ProjectID, now)
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return Folder{}, err
	}
	service.publish(folder.ID, "created")
	return folder, nil
}

func (service *Service) RenameFolder(ctx context.Context, id, name string) (Folder, error) {
	var folder Folder
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.folderByID(ctx, id)
		if err != nil {
			return err
		}
		cleaned, err := cleanName(name)
		if err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL:  "UPDATE library_folders SET name=?,updated_at=? WHERE id=?",
			Args: []any{cleaned, now, id},
		}}, current.Scope, current.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		current.Name = cleaned
		current.UpdatedAt = now
		folder = current
		return nil
	})
	if err != nil {
		return Folder{}, err
	}
	service.publish(folder.ID, "updated")
	return folder, nil
}

func (service *Service) MoveFolder(ctx context.Context, id, parentID string) (Folder, error) {
	var folder Folder
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.folderByID(ctx, id)
		if err != nil {
			return err
		}
		if id == parentID {
			return fmt.Errorf("%w: cannot move a folder into itself", ErrFolderCycle)
		}
		if parentID != "" {
			parent, err := service.folderByID(ctx, parentID)
			if err != nil {
				return err
			}
			if parent.Scope != current.Scope || parent.ProjectID != current.ProjectID {
				return fmt.Errorf("%w: parent folder %s", ErrScopeMismatch, parentID)
			}
			visited := map[string]bool{}
			cursor := parent
			for {
				if cursor.ID == id || visited[cursor.ID] {
					return fmt.Errorf("%w: %s", ErrFolderCycle, id)
				}
				visited[cursor.ID] = true
				if cursor.ParentID == "" {
					break
				}
				cursor, err = service.folderByID(ctx, cursor.ParentID)
				if err != nil {
					return err
				}
			}
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL:  "UPDATE library_folders SET parent_id=?,updated_at=? WHERE id=?",
			Args: []any{nullIfEmpty(parentID), now, id},
		}}, current.Scope, current.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		current.ParentID = parentID
		current.UpdatedAt = now
		folder = current
		return nil
	})
	if err != nil {
		return Folder{}, err
	}
	service.publish(folder.ID, "updated")
	return folder, nil
}

func (service *Service) DeleteFolder(ctx context.Context, id string) error {
	var folder Folder
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.folderByID(ctx, id)
		if err != nil {
			return err
		}
		folder = current
		checks := []struct {
			sql  string
			args []any
		}{
			{"SELECT COUNT(*) FROM library_folders WHERE parent_id=?", []any{id}},
			{"SELECT COUNT(*) FROM library_asset_items WHERE folder_id=?", []any{id}},
			{"SELECT COUNT(*) FROM saved_prompts WHERE folder_id=?", []any{id}},
			{"SELECT COUNT(*) FROM library_design_sheets WHERE folder_id=?", []any{id}},
		}
		for _, check := range checks {
			rows, err := service.store.Query(ctx, check.sql, check.args...)
			if err != nil {
				return err
			}
			if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
				return fmt.Errorf("library: folder child count has unexpected shape")
			}
			count, ok := rows.Values[0][0].(int64)
			if !ok {
				return fmt.Errorf("library: folder child count has unexpected type")
			}
			if count != 0 {
				return fmt.Errorf("%w: %s", ErrFolderNotEmpty, id)
			}
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL: "DELETE FROM library_folders WHERE id=?", Args: []any{id},
		}}, current.Scope, current.ProjectID, now)
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return err
	}
	service.publish(folder.ID, "deleted")
	return nil
}
