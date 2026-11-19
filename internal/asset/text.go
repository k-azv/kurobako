package asset

import (
	"context"
	"crypto/rand"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

// CreateTextStatements builds the insert for a new text asset.
func (service *Service) CreateTextStatements(ctx context.Context, projectID, body string) (Asset, []sqlite.Statement, error) {
	if err := ctx.Err(); err != nil {
		return Asset{}, nil, err
	}
	if err := service.ensureProjectExists(ctx, projectID); err != nil {
		return Asset{}, nil, err
	}
	assetRecord := Asset{
		ID:        rand.Text(),
		ProjectID: projectID,
		Kind:      "text",
		TextBody:  body,
	}
	statements := []sqlite.Statement{{
		SQL: `INSERT INTO project_assets(
			id,project_id,kind,blob_id,text_body,name,created_at
		) VALUES(?,?,'text',NULL,?,'',?)`,
		Args: []any{assetRecord.ID, projectID, body, time.Now().UnixMilli()},
	}}
	return assetRecord, statements, nil
}

func (service *Service) CreateText(ctx context.Context, projectID, body string) (Asset, error) {
	var assetRecord Asset
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		var statements []sqlite.Statement
		var err error
		assetRecord, statements, err = service.CreateTextStatements(ctx, projectID, body)
		if err != nil {
			return err
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return Asset{}, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created",
	})
	return assetRecord, nil
}

// EditTextStatements applies copy-on-write in the current write scope. A text
// body changes in place only when the requesting node is its sole holder.
func (service *Service) EditTextStatements(ctx context.Context, id, nodeID, body string) (assetRecord Asset, statements []sqlite.Statement, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		assetRecord, err = service.GetAsset(ctx, id)
		if err != nil {
			return err
		}
		if assetRecord.Kind != "text" {
			return fmt.Errorf("asset: expected text")
		}
		usages, err := service.AssetUsages(ctx, id)
		if err != nil {
			return err
		}
		exclusive := len(usages) == 1 &&
			usages[0].Tier == UsageTierBlocking &&
			usages[0].Kind == "node_content" &&
			usages[0].NodeID == nodeID &&
			usages[0].Location == "current_asset_id"
		if exclusive {
			assetRecord.TextBody = body
			statements = []sqlite.Statement{{
				SQL:  "UPDATE project_assets SET text_body=? WHERE id=?",
				Args: []any{body, id},
			}}
			return nil
		}
		assetRecord, statements, err = service.CreateTextStatements(ctx, assetRecord.ProjectID, body)
		return err
	})
	return
}

// EditText preserves shared bodies and returns the asset to associate with the editor.
func (service *Service) EditText(ctx context.Context, id, nodeID, body string) (assetRecord Asset, err error) {
	originalID := id
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var statements []sqlite.Statement
		assetRecord, statements, err = service.EditTextStatements(ctx, id, nodeID, body)
		if err != nil {
			return err
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err == nil {
		kind := "updated"
		if assetRecord.ID != originalID {
			kind = "created"
		}
		service.changes.Publish(platform.Change{
			Resource: platform.AssetResource, ID: assetRecord.ID, Kind: kind,
		})
	}
	return
}
