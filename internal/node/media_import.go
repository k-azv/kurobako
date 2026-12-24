package node

import (
	"context"
	"fmt"
	"io"
	"slices"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

// 持有未提交受管文件的所有权：事务提交后调用 Commit，否则由 Release 删除
type PreparedNodeMedia struct {
	prepared *asset.PreparedMedia
}

func (media *PreparedNodeMedia) Release() {
	if media != nil {
		media.prepared.Release()
	}
}

func (media *PreparedNodeMedia) Commit() {
	if media != nil {
		media.prepared.Commit()
	}
}

func (service *Service) PrepareMediaFromFile(ctx context.Context, projectID, sourcePath string) (*PreparedNodeMedia, error) {
	prepared, err := service.assets.PrepareMediaFromFile(ctx, projectID, sourcePath)
	if err != nil {
		return nil, err
	}
	return admitPreparedNodeMedia(prepared)
}

func (service *Service) PrepareMediaFromReader(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader) (*PreparedNodeMedia, error) {
	prepared, err := service.assets.PrepareMedia(ctx, projectID, fileName, declaredMIME, source, "")
	if err != nil {
		return nil, err
	}
	return admitPreparedNodeMedia(prepared)
}

func (service *Service) PrepareImageMediaFromReader(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader) (*PreparedNodeMedia, error) {
	prepared, err := service.assets.PrepareMedia(ctx, projectID, fileName, declaredMIME, source, "image")
	if err != nil {
		return nil, err
	}
	return admitPreparedNodeMedia(prepared)
}

func admitPreparedNodeMedia(prepared *asset.PreparedMedia) (*PreparedNodeMedia, error) {
	rule, known := rules[prepared.Asset.Kind]
	if prepared.Asset.Kind == "text" || !known || rule.ContentKind != prepared.Asset.Kind {
		prepared.Release()
		return nil, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	return &PreparedNodeMedia{prepared: prepared}, nil
}

// 须在调用方 Store.WithWrite 内执行，语句顺序满足 blobs → project_assets → nodes 的外键依赖
func (service *Service) PrepareNodeFromPreparedMediaStatements(ctx context.Context, projectID string, media *PreparedNodeMedia) (Node, []sqlite.Statement, error) {
	if media == nil || media.prepared == nil {
		return Node{}, nil, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	assetRecord := media.prepared.Asset
	rule, known := rules[assetRecord.Kind]
	if assetRecord.ProjectID != projectID || assetRecord.Kind == "text" ||
		!known || rule.ContentKind != assetRecord.Kind {
		return Node{}, nil, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	name, err := service.allocateAutomaticNodeName(ctx, projectID, assetRecord.Kind, assetNodeName(assetRecord), "")
	if err != nil {
		return Node{}, nil, err
	}
	created := NewNode(projectID, assetRecord.Kind)
	created.Name = name
	created.NameIsAuto = true
	created.CurrentAssetID = assetRecord.ID
	created.TypeLocked = true
	created.Media = service.assets.Preview(assetRecord)
	nodeStatements, err := service.CreateNodeStatements(created)
	if err != nil {
		return Node{}, nil, err
	}
	return created, append(slices.Clone(media.prepared.Statements), nodeStatements...), nil
}

type ImportNodeMediaResult struct {
	Node            Node   `json:"node"`
	PreviousAssetID string `json:"previous_asset_id"`
}

func (service *Service) FillEmptyNodeFromMediaFile(ctx context.Context, nodeID, sourcePath string) (Node, error) {
	filled, _, err := service.FillEmptyNodeFromMediaFileCaptured(ctx, nodeID, sourcePath)
	return filled, err
}

func (service *Service) FillEmptyNodeFromMediaFileCaptured(ctx context.Context, nodeID, sourcePath string) (Node, NodeContentSnapshot, error) {
	result, before, err := service.importNodeMedia(ctx, nodeID, true, func(ctx context.Context, projectID string) (*asset.PreparedMedia, error) {
		return service.assets.PrepareMediaFromFile(ctx, projectID, sourcePath)
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	return result.Node, before, nil
}

func (service *Service) FillEmptyNodeFromMediaReader(ctx context.Context, nodeID, fileName, declaredMIME string, source io.Reader) (Node, error) {
	filled, _, err := service.FillEmptyNodeFromMediaReaderCaptured(ctx, nodeID, fileName, declaredMIME, source)
	return filled, err
}

func (service *Service) FillEmptyNodeFromMediaReaderCaptured(ctx context.Context, nodeID, fileName, declaredMIME string, source io.Reader) (Node, NodeContentSnapshot, error) {
	result, before, err := service.importNodeMedia(ctx, nodeID, true, func(ctx context.Context, projectID string) (*asset.PreparedMedia, error) {
		return service.assets.PrepareMedia(ctx, projectID, fileName, declaredMIME, source, "")
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	return result.Node, before, nil
}

func (service *Service) SetNodeMediaFromFile(ctx context.Context, nodeID, sourcePath string) (ImportNodeMediaResult, error) {
	result, _, err := service.SetNodeMediaFromFileCaptured(ctx, nodeID, sourcePath)
	return result, err
}

func (service *Service) SetNodeMediaFromFileCaptured(ctx context.Context, nodeID, sourcePath string) (ImportNodeMediaResult, NodeContentSnapshot, error) {
	return service.importNodeMedia(ctx, nodeID, false, func(ctx context.Context, projectID string) (*asset.PreparedMedia, error) {
		return service.assets.PrepareMediaFromFile(ctx, projectID, sourcePath)
	})
}

func (service *Service) SetNodeMediaFromReader(ctx context.Context, nodeID, fileName, declaredMIME string, source io.Reader) (ImportNodeMediaResult, error) {
	result, _, err := service.SetNodeMediaFromReaderCaptured(ctx, nodeID, fileName, declaredMIME, source)
	return result, err
}

func (service *Service) SetNodeMediaFromReaderCaptured(ctx context.Context, nodeID, fileName, declaredMIME string, source io.Reader) (ImportNodeMediaResult, NodeContentSnapshot, error) {
	return service.importNodeMedia(ctx, nodeID, false, func(ctx context.Context, projectID string) (*asset.PreparedMedia, error) {
		return service.assets.PrepareMedia(ctx, projectID, fileName, declaredMIME, source, "")
	})
}

func (service *Service) importNodeMedia(
	ctx context.Context,
	nodeID string,
	requireEmpty bool,
	prepare func(ctx context.Context, projectID string) (*asset.PreparedMedia, error),
) (ImportNodeMediaResult, NodeContentSnapshot, error) {
	rows, err := service.store.Query(ctx,
		`SELECT project_id,type,COALESCE(current_asset_id,'') FROM nodes WHERE id=?`, nodeID)
	if err != nil {
		return ImportNodeMediaResult{}, NodeContentSnapshot{}, err
	}
	if len(rows.Values) == 0 {
		return ImportNodeMediaResult{}, NodeContentSnapshot{}, platform.NewAppError("node_not_found", nil)
	}
	row := rows.Values[0]
	projectID, projectOK := row[0].(string)
	nodeType, typeOK := row[1].(string)
	currentAssetID, assetOK := row[2].(string)
	if !projectOK || !typeOK || !assetOK {
		return ImportNodeMediaResult{}, NodeContentSnapshot{}, fmt.Errorf("node: stored node has unexpected column types")
	}
	if nodeType == "text" {
		return ImportNodeMediaResult{}, NodeContentSnapshot{}, platform.NewAppError("node_content_incompatible", nil)
	}
	if requireEmpty && currentAssetID != "" {
		return ImportNodeMediaResult{}, NodeContentSnapshot{}, ErrNodeNotEmpty
	}
	if err := generation.EnsureNodeWritable(ctx, service.store, nodeID); err != nil {
		return ImportNodeMediaResult{}, NodeContentSnapshot{}, err
	}

	prepared, err := prepare(ctx, projectID)
	if err != nil {
		return ImportNodeMediaResult{}, NodeContentSnapshot{}, err
	}
	defer prepared.Release()
	if prepared.Asset.Kind == "text" || rules[nodeType].ContentKind != prepared.Asset.Kind {
		return ImportNodeMediaResult{}, NodeContentSnapshot{}, platform.NewAppError("node_content_incompatible", nil)
	}

	var (
		result ImportNodeMediaResult
		before NodeContentSnapshot
	)
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		if current.Type == "text" || rules[current.Type].ContentKind != prepared.Asset.Kind {
			return platform.NewAppError("node_content_incompatible", nil)
		}
		if requireEmpty && current.CurrentAssetID != "" {
			return ErrNodeNotEmpty
		}
		if current.ProjectID != prepared.Asset.ProjectID {
			return platform.NewAppError("node_content_incompatible", nil)
		}
		previousAssetID := current.CurrentAssetID
		name, nameIsAuto := current.Name, current.NameIsAuto
		if previousAssetID == "" && nameIsAuto {
			allocated, operationErr := service.allocateAutomaticNodeName(
				ctx, current.ProjectID, current.Type, assetNodeName(prepared.Asset), nodeID)
			if operationErr != nil {
				return operationErr
			}
			name = allocated
		}
		statements := append([]sqlite.Statement{}, prepared.Statements...)
		if previousAssetID == "" {
			statements = append(statements, sqlite.Statement{
				SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1,
					name=?,name_is_auto=? WHERE id=?`,
				Args: []any{prepared.Asset.ID, name, nameIsAuto, nodeID},
			})
		} else {
			statements = append(statements, sqlite.Statement{
				SQL:  `UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1 WHERE id=?`,
				Args: []any{prepared.Asset.ID, nodeID},
			})
		}
		statements = append(statements, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli()))
		if _, operationErr := service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		prepared.Commit()
		result = ImportNodeMediaResult{Node: current, PreviousAssetID: previousAssetID}
		result.Node.CurrentAssetID = prepared.Asset.ID
		result.Node.SelectedVersionID = ""
		result.Node.TypeLocked = true
		result.Node.TextBody = ""
		result.Node.Name = name
		result.Node.NameIsAuto = nameIsAuto
		result.Node.Media = service.assets.Preview(prepared.Asset)
		return nil
	})
	if err != nil {
		return ImportNodeMediaResult{}, NodeContentSnapshot{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: prepared.Asset.ID, Kind: "created"})
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return result, before, nil
}
