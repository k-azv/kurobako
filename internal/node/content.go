package node

import (
	"context"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) FillEmptyNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (Node, error) {
	nodeRecord, _, err := service.FillEmptyNodeFromLibraryItemCaptured(ctx, nodeID, itemID)
	return nodeRecord, err
}

func (service *Service) FillEmptyNodeFromLibraryItemCaptured(ctx context.Context, nodeID, itemID string) (nodeRecord Node, before NodeContentSnapshot, err error) {
	if service.libraryItems == nil {
		return Node{}, NodeContentSnapshot{}, platform.NewAppError("library_service_unavailable", nil)
	}
	var assetRecord asset.Asset
	assetCreated := false
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		nodeRecord = current
		var operationErr error
		if nodeRecord.CurrentAssetID != "" {
			return ErrNodeNotEmpty
		}
		item, operationErr := service.libraryItems.GetLibraryMediaItem(ctx, itemID, nodeRecord.ProjectID)
		if operationErr != nil {
			return operationErr
		}
		rule, known := rules[nodeRecord.Type]
		if item.Kind == "text" || !known || rule.ContentKind != item.Kind {
			return platform.NewAppError("node_content_incompatible", nil)
		}
		var reuseStatements []sqlite.Statement
		assetRecord, reuseStatements, assetCreated, operationErr = service.assets.ReuseBlobInProjectStatements(ctx, nodeRecord.ProjectID, item.BlobID, item.Name)
		if operationErr != nil {
			return operationErr
		}
		if assetRecord.Kind == "text" || rule.ContentKind != assetRecord.Kind || nodeRecord.ProjectID != assetRecord.ProjectID {
			return platform.NewAppError("node_content_incompatible", nil)
		}
		name, nameIsAuto := nodeRecord.Name, nodeRecord.NameIsAuto
		if nameIsAuto {
			name, operationErr = service.allocateAutomaticNodeName(
				ctx, nodeRecord.ProjectID, nodeRecord.Type, nodeNameWithoutExtension(item.Name), nodeID)
			if operationErr != nil {
				return operationErr
			}
		}
		statements := append([]sqlite.Statement{}, reuseStatements...)
		statements = append(statements, sqlite.Statement{
			SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1,
				name=?,name_is_auto=? WHERE id=?`,
			Args: []any{assetRecord.ID, name, nameIsAuto, nodeID},
		})
		statements = append(statements, platform.TouchProjectStatement(nodeRecord.ProjectID, time.Now().UnixMilli()))
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.SelectedVersionID = ""
		nodeRecord.TypeLocked = true
		nodeRecord.Name = name
		nodeRecord.NameIsAuto = nameIsAuto
		nodeRecord.TextBody = assetRecord.TextBody
		nodeRecord.Media = service.assets.Preview(assetRecord)
		return nil
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	if assetCreated {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return nodeRecord, before, nil
}

func (service *Service) prepareTextBodyPlan(ctx context.Context, projectID, nodeID, currentAssetID, body string) (string, []sqlite.Statement, []platform.Change, error) {
	var assetRecord asset.Asset
	var statements []sqlite.Statement
	changeKind := "created"
	var err error
	if currentAssetID == "" {
		assetRecord, statements, err = service.assets.CreateTextStatements(ctx, projectID, body)
	} else {
		assetRecord, statements, err = service.assets.EditTextStatements(ctx, currentAssetID, nodeID, body)
		changeKind = "updated"
		if assetRecord.ID != currentAssetID {
			changeKind = "created"
		}
	}
	if err != nil {
		return "", nil, nil, err
	}
	statements = append(statements, sqlite.Statement{
		SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1 WHERE id=?",
		Args: []any{assetRecord.ID, nodeID},
	})
	return assetRecord.ID, statements, []platform.Change{
		{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: changeKind},
		{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"},
	}, nil
}

func (service *Service) FillEmptyTextNode(ctx context.Context, nodeID, body string) (Node, error) {
	nodeRecord, _, err := service.FillEmptyTextNodeCaptured(ctx, nodeID, body)
	return nodeRecord, err
}

func (service *Service) FillEmptyTextNodeCaptured(ctx context.Context, nodeID, body string) (nodeRecord Node, before NodeContentSnapshot, err error) {
	var assetRecord asset.Asset
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		nodeRecord = current
		var operationErr error
		if nodeRecord.Type != "text" {
			return platform.NewAppError("text_node_required", nil)
		}
		if nodeRecord.CurrentAssetID != "" {
			return ErrNodeNotEmpty
		}
		var textStatements []sqlite.Statement
		assetRecord, textStatements, operationErr = service.assets.CreateTextStatements(ctx, nodeRecord.ProjectID, body)
		if operationErr != nil {
			return operationErr
		}
		statements := append([]sqlite.Statement{}, textStatements...)
		statements = append(statements, sqlite.Statement{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1 WHERE id=?",
			Args: []any{assetRecord.ID, nodeID},
		})
		statements = append(statements, platform.TouchProjectStatement(nodeRecord.ProjectID, time.Now().UnixMilli()))
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.SelectedVersionID = ""
		nodeRecord.TypeLocked = true
		nodeRecord.TextBody = body
		nodeRecord.Media = nil
		return nil
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return nodeRecord, before, nil
}

func (service *Service) PrepareNodeFromLibraryItemStatements(ctx context.Context, projectID, itemID string) (nodeRecord Node, statements []sqlite.Statement, assetID string, assetCreated bool, err error) {
	if service.libraryItems == nil {
		return Node{}, nil, "", false, platform.NewAppError("library_service_unavailable", nil)
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		item, operationErr := service.libraryItems.GetLibraryMediaItem(ctx, itemID, projectID)
		if operationErr != nil {
			return operationErr
		}
		itemRule, itemKnown := rules[item.Kind]
		if item.Kind == "text" || !itemKnown || itemRule.ContentKind != item.Kind {
			return platform.NewAppError("node_asset_kind_incompatible", nil)
		}
		assetRecord, reuseStatements, created, operationErr := service.assets.ReuseBlobInProjectStatements(ctx, projectID, item.BlobID, item.Name)
		if operationErr != nil {
			return operationErr
		}
		rule, known := rules[assetRecord.Kind]
		if assetRecord.Kind == "text" || !known || rule.ContentKind != assetRecord.Kind || assetRecord.ProjectID != projectID {
			return platform.NewAppError("node_asset_kind_incompatible", nil)
		}
		name, nameErr := service.allocateAutomaticNodeName(
			ctx, projectID, assetRecord.Kind, nodeNameWithoutExtension(item.Name), "")
		if nameErr != nil {
			return nameErr
		}
		nodeRecord = NewNode(projectID, assetRecord.Kind)
		nodeRecord.Name = name
		nodeRecord.NameIsAuto = true
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.TypeLocked = true
		nodeRecord.Media = service.assets.Preview(assetRecord)
		statements = append([]sqlite.Statement{}, reuseStatements...)
		statements = append(statements, insertNodeStatement(nodeRecord))
		assetID = assetRecord.ID
		assetCreated = created
		return nil
	})
	if err != nil {
		return Node{}, nil, "", false, err
	}
	return nodeRecord, statements, assetID, assetCreated, nil
}

func (service *Service) PrepareNodeWithTextStatements(ctx context.Context, projectID, body string) (nodeRecord Node, statements []sqlite.Statement, assetID string, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		assetRecord, textStatements, operationErr := service.assets.CreateTextStatements(ctx, projectID, body)
		if operationErr != nil {
			return operationErr
		}
		name, operationErr := service.allocateAutomaticNodeName(ctx, projectID, "text", "", "")
		if operationErr != nil {
			return operationErr
		}
		nodeRecord = NewNode(projectID, "text")
		nodeRecord.Name = name
		nodeRecord.NameIsAuto = true
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.TypeLocked = true
		nodeRecord.TextBody = body
		statements = append([]sqlite.Statement{}, textStatements...)
		statements = append(statements, insertNodeStatement(nodeRecord))
		assetID = assetRecord.ID
		return nil
	})
	if err != nil {
		return Node{}, nil, "", err
	}
	return nodeRecord, statements, assetID, nil
}

func (service *Service) FillEmptyTextNodeFromLibraryItem(
	ctx context.Context,
	nodeID, itemID string,
) (Node, error) {
	nodeRecord, _, err := service.FillEmptyTextNodeFromLibraryItemCaptured(ctx, nodeID, itemID)
	return nodeRecord, err
}

func (service *Service) FillEmptyTextNodeFromLibraryItemCaptured(
	ctx context.Context,
	nodeID, itemID string,
) (nodeRecord Node, before NodeContentSnapshot, err error) {
	if service.libraryText == nil {
		return Node{}, NodeContentSnapshot{}, platform.NewAppError("library_service_unavailable", nil)
	}
	var assetRecord asset.Asset
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		nodeRecord = current
		if nodeRecord.Type != "text" {
			return platform.NewAppError("text_node_required", nil)
		}
		if nodeRecord.CurrentAssetID != "" {
			return ErrNodeNotEmpty
		}
		item, operationErr := service.libraryText.GetLibraryTextItem(ctx, itemID, nodeRecord.ProjectID)
		if operationErr != nil {
			return operationErr
		}
		if item.Kind != "text" {
			return platform.NewAppError("node_content_incompatible", nil)
		}
		var textStatements []sqlite.Statement
		assetRecord, textStatements, operationErr = service.assets.CreateTextStatements(
			ctx, nodeRecord.ProjectID, item.TextBody)
		if operationErr != nil {
			return operationErr
		}
		name, nameIsAuto := nodeRecord.Name, nodeRecord.NameIsAuto
		if nameIsAuto {
			name, operationErr = service.allocateAutomaticNodeName(
				ctx, nodeRecord.ProjectID, nodeRecord.Type, nodeNameWithoutExtension(item.Name), nodeID)
			if operationErr != nil {
				return operationErr
			}
		}
		statements := append([]sqlite.Statement{}, textStatements...)
		statements = append(statements, sqlite.Statement{
			SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1,
				name=?,name_is_auto=? WHERE id=?`,
			Args: []any{assetRecord.ID, name, nameIsAuto, nodeID},
		})
		statements = append(statements, platform.TouchProjectStatement(nodeRecord.ProjectID, time.Now().UnixMilli()))
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		nodeRecord.Name = name
		nodeRecord.NameIsAuto = nameIsAuto
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.SelectedVersionID = ""
		nodeRecord.TypeLocked = true
		nodeRecord.TextBody = item.TextBody
		nodeRecord.Media = nil
		return nil
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created",
	})
	service.changes.Publish(platform.Change{
		Resource: platform.NodeResource, ID: nodeID, Kind: "updated",
	})
	return nodeRecord, before, nil
}

func (service *Service) PrepareNodeFromLibraryTextItemStatements(
	ctx context.Context,
	projectID, itemID string,
) (nodeRecord Node, statements []sqlite.Statement, assetID string, err error) {
	if service.libraryText == nil {
		return Node{}, nil, "", platform.NewAppError("library_service_unavailable", nil)
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		item, operationErr := service.libraryText.GetLibraryTextItem(ctx, itemID, projectID)
		if operationErr != nil {
			return operationErr
		}
		if item.Kind != "text" {
			return platform.NewAppError("node_asset_kind_incompatible", nil)
		}
		assetRecord, textStatements, operationErr := service.assets.CreateTextStatements(
			ctx, projectID, item.TextBody)
		if operationErr != nil {
			return operationErr
		}
		name, operationErr := service.allocateAutomaticNodeName(
			ctx, projectID, "text", nodeNameWithoutExtension(item.Name), "")
		if operationErr != nil {
			return operationErr
		}
		nodeRecord = NewNode(projectID, "text")
		nodeRecord.Name = name
		nodeRecord.NameIsAuto = true
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.TypeLocked = true
		nodeRecord.TextBody = item.TextBody
		statements = append([]sqlite.Statement{}, textStatements...)
		statements = append(statements, insertNodeStatement(nodeRecord))
		assetID = assetRecord.ID
		return nil
	})
	if err != nil {
		return Node{}, nil, "", err
	}
	return nodeRecord, statements, assetID, nil
}

func (service *Service) VerifyCurrentNodeContent(ctx context.Context, nodeID, assetID, nodeKind string) error {
	if nodeID == "" {
		return platform.NewAppError("source_node_id_required", nil)
	}
	rows, err := service.store.Query(ctx, "SELECT type, COALESCE(current_asset_id,'') FROM nodes WHERE id=?", nodeID)
	if err != nil {
		return err
	}
	if len(rows.Values) == 0 {
		return platform.NewAppError("source_node_not_found", nil)
	}
	nodeType, typeOK := rows.Values[0][0].(string)
	currentAssetID, assetOK := rows.Values[0][1].(string)
	if !typeOK || !assetOK {
		return fmt.Errorf("node: stored node has unexpected column types")
	}
	if nodeKind != "" && nodeType != nodeKind {
		return platform.NewAppError("source_node_kind_mismatch", nil)
	}
	if currentAssetID == "" || currentAssetID != assetID {
		return platform.NewAppError("source_node_content_changed", nil)
	}
	return nil
}
