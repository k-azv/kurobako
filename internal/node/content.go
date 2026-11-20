package node

import (
	"context"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

// SetNodeContentFromBlob reuses a project asset for an existing immutable blob
// and makes it the node content. The emptiness check and materialization share
// one write scope, so concurrent conditional placements accept only one.
func (service *Service) SetNodeContentFromBlob(ctx context.Context, nodeID, blobID, name string, onlyIfEmpty bool) (nodeRecord Node, err error) {
	var assetRecord asset.Asset
	assetCreated := false
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var operationErr error
		nodeRecord, operationErr = service.GetNode(ctx, nodeID)
		if operationErr != nil {
			return operationErr
		}
		if onlyIfEmpty && nodeRecord.CurrentAssetID != "" {
			return ErrNodeNotEmpty
		}
		var reuseStatements []sqlite.Statement
		assetRecord, reuseStatements, assetCreated, operationErr = service.assets.ReuseBlobInProjectStatements(ctx, nodeRecord.ProjectID, blobID, name)
		if operationErr != nil {
			return operationErr
		}
		rule, known := rules[nodeRecord.Type]
		if !known || rule.ContentKind != assetRecord.Kind || nodeRecord.ProjectID != assetRecord.ProjectID {
			return fmt.Errorf("node: 内容类型与节点不兼容")
		}
		statements := append([]sqlite.Statement{}, reuseStatements...)
		statements = append(statements, sqlite.Statement{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1 WHERE id=?",
			Args: []any{assetRecord.ID, nodeID},
		})
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.SelectedVersionID = ""
		nodeRecord.TypeLocked = true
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

// FillEmptyTextNode creates text content only when the text node has no
// current asset. The check and insert are serialized by the write scope.
func (service *Service) FillEmptyTextNode(ctx context.Context, nodeID, body string) (nodeRecord Node, err error) {
	var assetRecord asset.Asset
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var operationErr error
		nodeRecord, operationErr = service.GetNode(ctx, nodeID)
		if operationErr != nil {
			return operationErr
		}
		if nodeRecord.Type != "text" {
			return fmt.Errorf("node: 只能填充文本节点")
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
		return Node{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return nodeRecord, nil
}

// PrepareNodeFromBlobStatements builds a media node and its project asset
// insert for a caller-owned transaction.
func (service *Service) PrepareNodeFromBlobStatements(ctx context.Context, projectID, blobID, name string) (nodeRecord Node, statements []sqlite.Statement, assetID string, assetCreated bool, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		assetRecord, reuseStatements, created, operationErr := service.assets.ReuseBlobInProjectStatements(ctx, projectID, blobID, name)
		if operationErr != nil {
			return operationErr
		}
		rule, known := rules[assetRecord.Kind]
		if assetRecord.Kind == "text" || !known || rule.ContentKind != assetRecord.Kind || assetRecord.ProjectID != projectID {
			return fmt.Errorf("node: 素材类型与节点不兼容")
		}
		nodeRecord = NewNode(projectID, assetRecord.Kind)
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.TypeLocked = true
		nodeRecord.Media = service.assets.Preview(assetRecord)
		statements = append([]sqlite.Statement{}, reuseStatements...)
		statements = append(statements, service.RestoreNodeStatements(nodeRecord)...)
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
		nodeRecord = NewNode(projectID, "text")
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.TypeLocked = true
		nodeRecord.TextBody = body
		statements = append([]sqlite.Statement{}, textStatements...)
		statements = append(statements, service.RestoreNodeStatements(nodeRecord)...)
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
