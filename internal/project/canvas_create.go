package project

import (
	"context"
	"io"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) fixedPosResolver(positionX, positionY float64) func(context.Context, node.Node) (float64, float64, error) {
	return func(context.Context, node.Node) (float64, float64, error) {
		return positionX, positionY, nil
	}
}

func (service *Service) autoPosResolver(projectID, nearNodeID string) func(context.Context, node.Node) (float64, float64, error) {
	return func(ctx context.Context, nodeRecord node.Node) (float64, float64, error) {
		var blobWidth, blobHeight int
		if nodeRecord.Media != nil {
			blobWidth = nodeRecord.Media.Width
			blobHeight = nodeRecord.Media.Height
		}
		return service.ResolveAutoNodePositionLocked(ctx, projectID, nearNodeID, nodeRecord.Type, blobWidth, blobHeight)
	}
}

func (service *Service) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (CanvasNode, error) {
	return service.createCanvasNode(ctx, projectID, kind, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) CreateCanvasNodeAuto(ctx context.Context, projectID, kind, nearNodeID string) (CanvasNode, error) {
	return service.createCanvasNode(ctx, projectID, kind, service.autoPosResolver(projectID, nearNodeID))
}

func (service *Service) createCanvasNode(
	ctx context.Context,
	projectID, kind string,
	resolvePosition func(context.Context, node.Node) (float64, float64, error),
) (value CanvasNode, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		nodeRecord, statements, operationErr := service.nodes.PrepareNewNodeStatements(ctx, projectID, kind)
		if operationErr != nil {
			return operationErr
		}
		positionX, positionY, operationErr := resolvePosition(ctx, nodeRecord)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(nodeRecord.Type)
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: width, Height: height, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli())))
		return operationErr
	})
	if err == nil {
		service.publishCanvas(projectID)
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"})
	}
	return
}

func (service *Service) CreateCanvasNodeFromAsset(ctx context.Context, projectID, assetID string, positionX, positionY float64) (CanvasNode, error) {
	return service.createCanvasNodeFromAsset(ctx, projectID, assetID, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) CreateCanvasNodeFromAssetAuto(ctx context.Context, projectID, assetID, nearNodeID string) (CanvasNode, error) {
	return service.createCanvasNodeFromAsset(ctx, projectID, assetID, service.autoPosResolver(projectID, nearNodeID))
}

func (service *Service) createCanvasNodeFromAsset(ctx context.Context, projectID, assetID string, resolvePosition func(context.Context, node.Node) (float64, float64, error)) (value CanvasNode, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		nodeRecord, statements, operationErr := service.nodes.PrepareNodeFromAssetStatements(ctx, projectID, assetID)
		if operationErr != nil {
			return operationErr
		}
		positionX, positionY, operationErr := resolvePosition(ctx, nodeRecord)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(nodeRecord.Type)
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: width, Height: height, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli())))
		return operationErr
	})
	if err == nil {
		service.publishCanvas(projectID)
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"})
	}
	return
}

func (service *Service) CreateCanvasNodeFromLibraryItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (CanvasNode, error) {
	return service.createCanvasNodeFromLibraryItem(ctx, projectID, itemID, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) CreateCanvasNodeFromLibraryItemAuto(ctx context.Context, projectID, itemID, nearNodeID string) (CanvasNode, error) {
	return service.createCanvasNodeFromLibraryItem(ctx, projectID, itemID, service.autoPosResolver(projectID, nearNodeID))
}

func (service *Service) createCanvasNodeFromLibraryItem(ctx context.Context, projectID, itemID string, resolvePosition func(context.Context, node.Node) (float64, float64, error)) (value CanvasNode, err error) {
	assetCreated := false
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		var statements []sqlite.Statement
		var nodeRecord node.Node
		nodeRecord, statements, _, assetCreated, operationErr = service.nodes.PrepareNodeFromLibraryItemStatements(ctx, projectID, itemID)
		if operationErr != nil {
			return operationErr
		}
		positionX, positionY, operationErr := resolvePosition(ctx, nodeRecord)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(nodeRecord.Type)
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: width, Height: height, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli())))
		return operationErr
	})
	if err == nil {
		if assetCreated {
			service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: value.Node.CurrentAssetID, Kind: "created"})
		}
		service.publishCanvas(projectID)
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"})
	}
	return
}

func (service *Service) CreateCanvasNodeFromLibraryTextItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (CanvasNode, error) {
	return service.createCanvasNodeFromLibraryTextItem(ctx, projectID, itemID, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) CreateCanvasNodeFromLibraryTextItemAuto(ctx context.Context, projectID, itemID, nearNodeID string) (CanvasNode, error) {
	return service.createCanvasNodeFromLibraryTextItem(ctx, projectID, itemID, service.autoPosResolver(projectID, nearNodeID))
}

func (service *Service) createCanvasNodeFromLibraryTextItem(ctx context.Context, projectID, itemID string, resolvePosition func(context.Context, node.Node) (float64, float64, error)) (value CanvasNode, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		nodeRecord, statements, assetID, operationErr := service.nodes.PrepareNodeFromLibraryTextItemStatements(ctx, projectID, itemID)
		if operationErr != nil {
			return operationErr
		}
		if assetID == "" {
			return platform.NewAppError("library_text_node_missing_asset", nil)
		}
		positionX, positionY, operationErr := resolvePosition(ctx, nodeRecord)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(nodeRecord.Type)
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: width, Height: height, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli())))
		return operationErr
	})
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: value.Node.CurrentAssetID, Kind: "created"})
		service.publishCanvas(projectID)
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"})
	}
	return
}

func (service *Service) CreateCanvasNodeWithText(ctx context.Context, projectID, textBody string, positionX, positionY float64) (CanvasNode, error) {
	return service.createCanvasNodeWithText(ctx, projectID, textBody, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) CreateCanvasNodeWithTextAuto(ctx context.Context, projectID, textBody, nearNodeID string) (CanvasNode, error) {
	return service.createCanvasNodeWithText(ctx, projectID, textBody, service.autoPosResolver(projectID, nearNodeID))
}

func (service *Service) createCanvasNodeWithText(ctx context.Context, projectID, textBody string, resolvePosition func(context.Context, node.Node) (float64, float64, error)) (value CanvasNode, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		nodeRecord, statements, _, operationErr := service.nodes.PrepareNodeWithTextStatements(ctx, projectID, textBody)
		if operationErr != nil {
			return operationErr
		}
		positionX, positionY, operationErr := resolvePosition(ctx, nodeRecord)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(nodeRecord.Type)
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: width, Height: height, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli())))
		return operationErr
	})
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: value.Node.CurrentAssetID, Kind: "created"})
		service.publishCanvas(projectID)
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"})
	}
	return
}

func (service *Service) CreateCanvasNodeFromMediaFile(ctx context.Context, projectID, sourcePath string, positionX, positionY float64) (CanvasNode, error) {
	if err := validateCanvasPosition(positionX, positionY); err != nil {
		return CanvasNode{}, err
	}
	prepared, err := service.nodes.PrepareMediaFromFile(ctx, projectID, sourcePath)
	if err != nil {
		return CanvasNode{}, err
	}
	return service.createCanvasNodeFromPreparedMedia(ctx, projectID, prepared, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) CreateCanvasNodeFromMediaFileAuto(ctx context.Context, projectID, sourcePath, nearNodeID string) (CanvasNode, error) {
	prepared, err := service.nodes.PrepareMediaFromFile(ctx, projectID, sourcePath)
	if err != nil {
		return CanvasNode{}, err
	}
	return service.createCanvasNodeFromPreparedMedia(ctx, projectID, prepared, service.autoPosResolver(projectID, nearNodeID))
}

func (service *Service) CreateCanvasNodeFromMediaReader(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, positionX, positionY float64) (CanvasNode, error) {
	if err := validateCanvasPosition(positionX, positionY); err != nil {
		return CanvasNode{}, err
	}
	prepared, err := service.nodes.PrepareMediaFromReader(ctx, projectID, fileName, declaredMIME, source)
	if err != nil {
		return CanvasNode{}, err
	}
	return service.createCanvasNodeFromPreparedMedia(ctx, projectID, prepared, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) createCanvasNodeFromPreparedMedia(
	ctx context.Context,
	projectID string,
	prepared *node.PreparedNodeMedia,
	resolvePosition func(context.Context, node.Node) (float64, float64, error),
) (value CanvasNode, err error) {
	defer prepared.Release()
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		nodeRecord, statements, operationErr := service.nodes.PrepareNodeFromPreparedMediaStatements(ctx, projectID, prepared)
		if operationErr != nil {
			return operationErr
		}
		positionX, positionY, operationErr := resolvePosition(ctx, nodeRecord)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(nodeRecord.Type)
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: width, Height: height, ZIndex: zIndex}
		if _, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))); operationErr != nil {
			return operationErr
		}
		prepared.Commit()
		return nil
	})
	if err != nil {
		return CanvasNode{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: value.Node.CurrentAssetID, Kind: "created"})
	service.publishCanvas(projectID)
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"})
	return value, nil
}

func (service *Service) CreateCanvasNodeFromSavedPrompt(ctx context.Context, projectID, savedPromptID string, positionX, positionY float64) (CanvasNode, error) {
	if err := validateCanvasPosition(positionX, positionY); err != nil {
		return CanvasNode{}, err
	}
	return service.createCanvasNodeFromSavedPrompt(ctx, projectID, savedPromptID, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) CreateCanvasNodeFromSavedPromptAuto(ctx context.Context, projectID, savedPromptID, nearNodeID string) (CanvasNode, error) {
	return service.createCanvasNodeFromSavedPrompt(ctx, projectID, savedPromptID, service.autoPosResolver(projectID, nearNodeID))
}

func (service *Service) createCanvasNodeFromSavedPrompt(ctx context.Context, projectID, savedPromptID string, resolvePosition func(context.Context, node.Node) (float64, float64, error)) (value CanvasNode, err error) {
	var createdAssetIDs []string
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		nodeRecord, statements, assetIDs, operationErr := service.nodes.PrepareNodeFromSavedPromptStatements(ctx, projectID, savedPromptID)
		if operationErr != nil {
			return operationErr
		}
		createdAssetIDs = assetIDs
		positionX, positionY, operationErr := resolvePosition(ctx, nodeRecord)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(nodeRecord.Type)
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: width, Height: height, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli())))
		return operationErr
	})
	if err != nil {
		return CanvasNode{}, err
	}
	for _, assetID := range createdAssetIDs {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "created"})
	}
	service.publishCanvas(projectID)
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"})
	return value, nil
}

type CreateCanvasNodeFromVersionResult struct {
	Node                    CanvasNode `json:"node"`
	ConfigRestored          bool       `json:"config_restored"`
	ConfigFallbackReason    string     `json:"config_fallback_reason,omitempty"`
	SkippedRemovedCount     int        `json:"skipped_removed_count"`
	SkippedRemovedNames     []string   `json:"skipped_removed_names"`
	SkippedUnwiredTextCount int        `json:"skipped_unwired_text_count"`
	SkippedUnwiredTextNames []string   `json:"skipped_unwired_text_names"`
}

func (service *Service) CreateCanvasNodeFromVersion(
	ctx context.Context,
	projectID, sourceNodeID, versionID string,
	positionX, positionY float64,
) (CreateCanvasNodeFromVersionResult, error) {
	if err := validateCanvasPosition(positionX, positionY); err != nil {
		return CreateCanvasNodeFromVersionResult{}, err
	}
	return service.createCanvasNodeFromVersion(ctx, projectID, sourceNodeID, versionID, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) CreateCanvasNodeFromVersionAuto(
	ctx context.Context,
	projectID, sourceNodeID, versionID, nearNodeID string,
) (CreateCanvasNodeFromVersionResult, error) {
	return service.createCanvasNodeFromVersion(ctx, projectID, sourceNodeID, versionID, service.autoPosResolver(projectID, nearNodeID))
}

func (service *Service) createCanvasNodeFromVersion(
	ctx context.Context,
	projectID, sourceNodeID, versionID string,
	resolvePosition func(context.Context, node.Node) (float64, float64, error),
) (result CreateCanvasNodeFromVersionResult, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		prepared, operationErr := service.nodes.PrepareNodeFromVersionStatements(ctx, projectID, sourceNodeID, versionID)
		if operationErr != nil {
			return operationErr
		}
		positionX, positionY, operationErr := resolvePosition(ctx, prepared.Node)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(prepared.Node.Type)
		value := CanvasNode{
			Node: prepared.Node, X: positionX, Y: positionY,
			Width: width, Height: height, ZIndex: zIndex,
		}
		statements := append(prepared.Statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		result = CreateCanvasNodeFromVersionResult{
			Node:                    value,
			ConfigRestored:          prepared.ConfigRestored,
			ConfigFallbackReason:    prepared.ConfigFallbackReason,
			SkippedRemovedCount:     prepared.SkippedRemovedCount,
			SkippedRemovedNames:     prepared.SkippedRemovedNames,
			SkippedUnwiredTextCount: prepared.SkippedUnwiredTextCount,
			SkippedUnwiredTextNames: prepared.SkippedUnwiredTextNames,
		}
		return nil
	})
	if err != nil {
		return CreateCanvasNodeFromVersionResult{}, err
	}
	service.publishCanvas(projectID)
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: result.Node.Node.ID, Kind: "created"})
	return result, nil
}

type CreateCanvasNodeWithReferencesResult struct {
	Node               CanvasNode `json:"node"`
	ConnectedSourceIDs []string   `json:"connected_source_ids"`
}

func (service *Service) CreateCanvasNodeWithReferences(
	ctx context.Context,
	projectID, kind string,
	positionX, positionY float64,
	sourceNodeIDs []string,
) (CreateCanvasNodeWithReferencesResult, error) {
	if err := validateCanvasPosition(positionX, positionY); err != nil {
		return CreateCanvasNodeWithReferencesResult{}, err
	}
	return service.createCanvasNodeWithReferences(ctx, projectID, kind, sourceNodeIDs, service.fixedPosResolver(positionX, positionY))
}

func (service *Service) CreateCanvasNodeWithReferencesAuto(
	ctx context.Context,
	projectID, kind string,
	sourceNodeIDs []string,
	nearNodeID string,
) (CreateCanvasNodeWithReferencesResult, error) {
	return service.createCanvasNodeWithReferences(ctx, projectID, kind, sourceNodeIDs, service.autoPosResolver(projectID, nearNodeID))
}

func (service *Service) createCanvasNodeWithReferences(
	ctx context.Context,
	projectID, kind string,
	sourceNodeIDs []string,
	resolvePosition func(context.Context, node.Node) (float64, float64, error),
) (result CreateCanvasNodeWithReferencesResult, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		prepared, operationErr := service.nodes.PrepareNewNodeWithReferencesStatements(ctx, projectID, kind, sourceNodeIDs)
		if operationErr != nil {
			return operationErr
		}
		positionX, positionY, operationErr := resolvePosition(ctx, prepared.Node)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(prepared.Node.Type)
		value := CanvasNode{
			Node: prepared.Node, X: positionX, Y: positionY,
			Width: width, Height: height, ZIndex: zIndex,
		}
		statements := append(prepared.Statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		result = CreateCanvasNodeWithReferencesResult{
			Node:               value,
			ConnectedSourceIDs: prepared.ConnectedSourceIDs,
		}
		return nil
	})
	if err != nil {
		return CreateCanvasNodeWithReferencesResult{}, err
	}
	service.publishCanvas(projectID)
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: result.Node.Node.ID, Kind: "created"})
	return result, nil
}

type CreateDerivedImageNodeResult struct {
	Node         CanvasNode `json:"node"`
	SourceNodeID string     `json:"source_node_id"`
}

func (service *Service) commitDerivedImageNode(
	ctx context.Context,
	projectID string,
	resolvePosition func(context.Context, node.Node) (float64, float64, error),
	commitMedia func(),
	prepareNode func(context.Context) (node.PreparedDerivedImageNode, error),
) (CreateDerivedImageNodeResult, error) {
	var result CreateDerivedImageNodeResult
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.getProjectRow(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		preparedNode, operationErr := prepareNode(ctx)
		if operationErr != nil {
			return operationErr
		}
		positionX, positionY, operationErr := resolvePosition(ctx, preparedNode.Node)
		if operationErr != nil {
			return operationErr
		}
		width, height := defaultCanvasNodeDimensions(preparedNode.Node.Type)
		value := CanvasNode{
			Node: preparedNode.Node, X: positionX, Y: positionY,
			Width: width, Height: height, ZIndex: zIndex,
		}
		statements := append(preparedNode.Statements, service.layoutStatement(projectID, value),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		commitMedia()
		result = CreateDerivedImageNodeResult{
			Node:         value,
			SourceNodeID: preparedNode.SourceNodeID,
		}
		return nil
	})
	if err != nil {
		return CreateDerivedImageNodeResult{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: result.Node.Node.CurrentAssetID, Kind: "created"})
	service.publishCanvas(projectID)
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: result.Node.Node.ID, Kind: "created"})
	return result, nil
}

func (service *Service) CreateDerivedImageNodeFromReader(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID, operation, paramsJSON, fileName, declaredMIME string,
	source io.Reader,
	positionX, positionY float64,
) (CreateDerivedImageNodeResult, error) {
	if projectID == "" {
		return CreateDerivedImageNodeResult{}, platform.NewAppError("project_id_required", nil)
	}
	if sourceNodeID == "" {
		return CreateDerivedImageNodeResult{}, platform.NewAppError("source_node_id_required", nil)
	}
	if sourceAssetID == "" {
		return CreateDerivedImageNodeResult{}, platform.NewAppError("asset_id_required", nil)
	}
	if err := validateCanvasPosition(positionX, positionY); err != nil {
		return CreateDerivedImageNodeResult{}, err
	}
	if err := node.ValidateDerivedImageOperation(operation, paramsJSON); err != nil {
		return CreateDerivedImageNodeResult{}, err
	}
	prepared, err := service.nodes.PrepareImageMediaFromReader(ctx, projectID, fileName, declaredMIME, source)
	if err != nil {
		return CreateDerivedImageNodeResult{}, err
	}
	defer prepared.Release()

	return service.commitDerivedImageNode(
		ctx, projectID, service.fixedPosResolver(positionX, positionY), prepared.Commit,
		func(ctx context.Context) (node.PreparedDerivedImageNode, error) {
			return service.nodes.PrepareDerivedImageNodeStatements(
				ctx, projectID, sourceNodeID, sourceAssetID, prepared, operation, paramsJSON,
			)
		},
	)
}

type ExtractVideoFrameNodeRequest struct {
	ProjectID     string  `json:"project_id"`
	SourceNodeID  string  `json:"source_node_id"`
	SourceAssetID string  `json:"source_asset_id"`
	Mode          string  `json:"mode"`
	TimestampMS   int64   `json:"timestamp_ms"`
	PositionX     float64 `json:"position_x"`
	PositionY     float64 `json:"position_y"`
}

// ExtractVideoFrameNode 在写锁外同步抽取单帧，并在单次写事务内落盘新 PNG 资产、衍生来源、图片节点、配置与引用连线
func (service *Service) ExtractVideoFrameNode(
	ctx context.Context,
	req ExtractVideoFrameNodeRequest,
) (CreateDerivedImageNodeResult, error) {
	if req.ProjectID == "" {
		return CreateDerivedImageNodeResult{}, platform.NewAppError("project_id_required", nil)
	}
	if req.SourceNodeID == "" {
		return CreateDerivedImageNodeResult{}, platform.NewAppError("source_node_id_required", nil)
	}
	if req.SourceAssetID == "" {
		return CreateDerivedImageNodeResult{}, platform.NewAppError("asset_id_required", nil)
	}
	if err := validateCanvasPosition(req.PositionX, req.PositionY); err != nil {
		return CreateDerivedImageNodeResult{}, err
	}
	if _, err := service.getProjectRow(ctx, req.ProjectID); err != nil {
		return CreateDerivedImageNodeResult{}, err
	}
	prepared, err := service.nodes.PrepareVideoFrameMedia(
		ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID, req.Mode, req.TimestampMS,
	)
	if err != nil {
		return CreateDerivedImageNodeResult{}, err
	}
	defer prepared.Release()

	return service.commitDerivedImageNode(
		ctx, req.ProjectID, service.fixedPosResolver(req.PositionX, req.PositionY), prepared.Commit,
		func(ctx context.Context) (node.PreparedDerivedImageNode, error) {
			return service.nodes.PrepareVideoFrameNodeStatements(
				ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID, prepared,
			)
		},
	)
}

// ExtractVideoFrameNodeAuto 在写锁外同步抽取单帧，并在写锁内复用右侧无重叠避让算法原子落盘新图片节点
func (service *Service) ExtractVideoFrameNodeAuto(
	ctx context.Context,
	req ExtractVideoFrameNodeRequest,
) (CreateDerivedImageNodeResult, error) {
	if req.ProjectID == "" {
		return CreateDerivedImageNodeResult{}, platform.NewAppError("project_id_required", nil)
	}
	if req.SourceNodeID == "" {
		return CreateDerivedImageNodeResult{}, platform.NewAppError("source_node_id_required", nil)
	}
	if req.SourceAssetID == "" {
		return CreateDerivedImageNodeResult{}, platform.NewAppError("asset_id_required", nil)
	}
	if _, err := service.getProjectRow(ctx, req.ProjectID); err != nil {
		return CreateDerivedImageNodeResult{}, err
	}
	prepared, err := service.nodes.PrepareVideoFrameMedia(
		ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID, req.Mode, req.TimestampMS,
	)
	if err != nil {
		return CreateDerivedImageNodeResult{}, err
	}
	defer prepared.Release()

	return service.commitDerivedImageNode(
		ctx, req.ProjectID,
		func(ctx context.Context, created node.Node) (float64, float64, error) {
			var blobWidth, blobHeight int
			if created.Media != nil {
				blobWidth = created.Media.Width
				blobHeight = created.Media.Height
			}
			sourceBounds, _, err := service.ResolveDerivedSourceBounds(ctx, req.ProjectID, req.SourceNodeID)
			if err != nil {
				return 0, 0, err
			}
			return service.resolveRightSideDerivedPlacementLocked(
				ctx, req.ProjectID, req.SourceNodeID, created.Type, blobWidth, blobHeight, sourceBounds,
			)
		},
		prepared.Commit,
		func(ctx context.Context) (node.PreparedDerivedImageNode, error) {
			return service.nodes.PrepareVideoFrameNodeStatements(
				ctx, req.ProjectID, req.SourceNodeID, req.SourceAssetID, prepared,
			)
		},
	)
}
