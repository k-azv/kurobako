package node

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

// FillEmptyNodeFromLibraryItem authorizes one library media item for the
// target node's project, reuses its immutable blob as a project asset, and
// sets it as the node content only when the node is currently empty. The
// emptiness check and materialization share one write scope, so concurrent
// placements accept only one.
func (service *Service) FillEmptyNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (nodeRecord Node, err error) {
	if service.libraryItems == nil {
		return Node{}, fmt.Errorf("node: 资源库服务不可用")
	}
	var assetRecord asset.Asset
	assetCreated := false
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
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
			return fmt.Errorf("node: 内容类型与节点不兼容")
		}
		var reuseStatements []sqlite.Statement
		assetRecord, reuseStatements, assetCreated, operationErr = service.assets.ReuseBlobInProjectStatements(ctx, nodeRecord.ProjectID, item.BlobID, item.Name)
		if operationErr != nil {
			return operationErr
		}
		if assetRecord.Kind == "text" || rule.ContentKind != assetRecord.Kind || nodeRecord.ProjectID != assetRecord.ProjectID {
			return fmt.Errorf("node: 内容类型与节点不兼容")
		}
		name, nameIsAuto := nodeRecord.Name, nodeRecord.NameIsAuto
		if nameIsAuto {
			name, operationErr = service.allocateAutomaticNodeName(
				ctx, nodeRecord.ProjectID, nodeRecord.Type, strings.TrimSpace(item.Name), nodeID)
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
		return Node{}, err
	}
	if assetCreated {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return nodeRecord, nil
}

// prepareTextBodyPlan builds the text asset statements and the node content
// update for a caller-owned write scope. It consumes the already validated
// project and node identity, never reads the node row, and never opens a
// transaction itself.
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

// FillEmptyTextNode creates text content only when the text node has no
// current asset. The check and insert are serialized by the write scope.
func (service *Service) FillEmptyTextNode(ctx context.Context, nodeID, body string) (nodeRecord Node, err error) {
	var assetRecord asset.Asset
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		nodeRecord = current
		var operationErr error
		if nodeRecord.Type != "text" {
			return fmt.Errorf("node: 只能填充文本节点")
		}
		if nodeRecord.CurrentAssetID != "" {
			return ErrNodeNotEmpty
		}
		name, nameIsAuto := nodeRecord.Name, nodeRecord.NameIsAuto
		if nameIsAuto {
			name, operationErr = service.allocateAutomaticNodeName(
				ctx, nodeRecord.ProjectID, nodeRecord.Type, "", nodeID)
			if operationErr != nil {
				return operationErr
			}
		}
		var textStatements []sqlite.Statement
		assetRecord, textStatements, operationErr = service.assets.CreateTextStatements(ctx, nodeRecord.ProjectID, body)
		if operationErr != nil {
			return operationErr
		}
		statements := append([]sqlite.Statement{}, textStatements...)
		statements = append(statements, sqlite.Statement{
			SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1,
				name=?,name_is_auto=? WHERE id=?`,
			Args: []any{assetRecord.ID, name, nameIsAuto, nodeID},
		})
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.SelectedVersionID = ""
		nodeRecord.TypeLocked = true
		nodeRecord.Name = name
		nodeRecord.NameIsAuto = nameIsAuto
		nodeRecord.TextBody = body
		nodeRecord.Media = nil
		return nil
	})
	if err != nil {
		return Node{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return nodeRecord, nil
}

// PrepareNodeFromLibraryItemStatements authorizes one library media item for
// projectID and builds a media node plus its project asset insert for a
// caller-owned transaction.
func (service *Service) PrepareNodeFromLibraryItemStatements(ctx context.Context, projectID, itemID string) (nodeRecord Node, statements []sqlite.Statement, assetID string, assetCreated bool, err error) {
	if service.libraryItems == nil {
		return Node{}, nil, "", false, fmt.Errorf("node: 资源库服务不可用")
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		item, operationErr := service.libraryItems.GetLibraryMediaItem(ctx, itemID, projectID)
		if operationErr != nil {
			return operationErr
		}
		itemRule, itemKnown := rules[item.Kind]
		if item.Kind == "text" || !itemKnown || itemRule.ContentKind != item.Kind {
			return fmt.Errorf("node: 素材类型与节点不兼容")
		}
		assetRecord, reuseStatements, created, operationErr := service.assets.ReuseBlobInProjectStatements(ctx, projectID, item.BlobID, item.Name)
		if operationErr != nil {
			return operationErr
		}
		rule, known := rules[assetRecord.Kind]
		if assetRecord.Kind == "text" || !known || rule.ContentKind != assetRecord.Kind || assetRecord.ProjectID != projectID {
			return fmt.Errorf("node: 素材类型与节点不兼容")
		}
		name, nameErr := service.allocateAutomaticNodeName(
			ctx, projectID, assetRecord.Kind, strings.TrimSpace(item.Name), "")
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

// PrepareNodeWithTextStatements builds a text node and its text asset insert
// for a caller-owned transaction.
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

// FillEmptyTextNodeFromLibraryItem keeps the library entry's name when the
// target text node is still empty.
func (service *Service) FillEmptyTextNodeFromLibraryItem(
	ctx context.Context,
	nodeID, itemID string,
) (nodeRecord Node, err error) {
	if service.libraryText == nil {
		return Node{}, fmt.Errorf("node: 资源库服务不可用")
	}
	var assetRecord asset.Asset
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		nodeRecord = current
		if nodeRecord.Type != "text" {
			return fmt.Errorf("node: 只能填充文本节点")
		}
		if nodeRecord.CurrentAssetID != "" {
			return ErrNodeNotEmpty
		}
		item, operationErr := service.libraryText.GetLibraryTextItem(ctx, itemID, nodeRecord.ProjectID)
		if operationErr != nil {
			return operationErr
		}
		if item.Kind != "text" {
			return fmt.Errorf("node: 内容类型与节点不兼容")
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
				ctx, nodeRecord.ProjectID, nodeRecord.Type, strings.TrimSpace(item.Name), nodeID)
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
		return Node{}, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created",
	})
	service.changes.Publish(platform.Change{
		Resource: platform.NodeResource, ID: nodeID, Kind: "updated",
	})
	return nodeRecord, nil
}

// PrepareNodeFromLibraryTextItemStatements builds a text node and asset insert
// from an authorized library text entry in a caller-owned write scope.
func (service *Service) PrepareNodeFromLibraryTextItemStatements(
	ctx context.Context,
	projectID, itemID string,
) (nodeRecord Node, statements []sqlite.Statement, assetID string, err error) {
	if service.libraryText == nil {
		return Node{}, nil, "", fmt.Errorf("node: 资源库服务不可用")
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		item, operationErr := service.libraryText.GetLibraryTextItem(ctx, itemID, projectID)
		if operationErr != nil {
			return operationErr
		}
		if item.Kind != "text" {
			return fmt.Errorf("node: 素材类型与节点不兼容")
		}
		assetRecord, textStatements, operationErr := service.assets.CreateTextStatements(
			ctx, projectID, item.TextBody)
		if operationErr != nil {
			return operationErr
		}
		name, operationErr := service.allocateAutomaticNodeName(
			ctx, projectID, "text", strings.TrimSpace(item.Name), "")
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

// VerifyCurrentNodeContent checks inside the caller's write scope that nodeID
// currently holds assetID as its Node Content.
func (service *Service) VerifyCurrentNodeContent(ctx context.Context, nodeID, assetID, nodeKind string) error {
	if nodeID == "" {
		return fmt.Errorf("node: 缺少来源节点")
	}
	rows, err := service.store.Query(ctx, "SELECT type, COALESCE(current_asset_id,'') FROM nodes WHERE id=?", nodeID)
	if err != nil {
		return err
	}
	if len(rows.Values) == 0 {
		return fmt.Errorf("node: 来源节点不存在")
	}
	nodeType, typeOK := rows.Values[0][0].(string)
	currentAssetID, assetOK := rows.Values[0][1].(string)
	if !typeOK || !assetOK {
		return fmt.Errorf("node: stored node has unexpected column types")
	}
	if nodeKind != "" && nodeType != nodeKind {
		return fmt.Errorf("node: 来源节点类型不匹配")
	}
	if currentAssetID == "" || currentAssetID != assetID {
		return fmt.Errorf("node: 节点当前成果已变化，请重新打开保存提示词")
	}
	return nil
}
