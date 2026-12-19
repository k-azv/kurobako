package project

import (
	"context"
	"io"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (value CanvasNode, err error) {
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: defaultCanvasNodeWidth, Height: defaultCanvasNodeHeight, ZIndex: zIndex}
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

func (service *Service) CreateCanvasNodeFromAsset(ctx context.Context, projectID, assetID string, positionX, positionY float64) (value CanvasNode, err error) {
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: defaultCanvasNodeWidth, Height: defaultCanvasNodeHeight, ZIndex: zIndex}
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

func (service *Service) CreateCanvasNodeFromLibraryItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (value CanvasNode, err error) {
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: defaultCanvasNodeWidth, Height: defaultCanvasNodeHeight, ZIndex: zIndex}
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

func (service *Service) CreateCanvasNodeFromLibraryTextItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (value CanvasNode, err error) {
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: defaultCanvasNodeWidth, Height: defaultCanvasNodeHeight, ZIndex: zIndex}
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

func (service *Service) CreateCanvasNodeWithText(ctx context.Context, projectID, textBody string, positionX, positionY float64) (value CanvasNode, err error) {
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: defaultCanvasNodeWidth, Height: defaultCanvasNodeHeight, ZIndex: zIndex}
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
	return service.createCanvasNodeFromPreparedMedia(ctx, projectID, prepared, positionX, positionY)
}

func (service *Service) CreateCanvasNodeFromMediaReader(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, positionX, positionY float64) (CanvasNode, error) {
	if err := validateCanvasPosition(positionX, positionY); err != nil {
		return CanvasNode{}, err
	}
	prepared, err := service.nodes.PrepareMediaFromReader(ctx, projectID, fileName, declaredMIME, source)
	if err != nil {
		return CanvasNode{}, err
	}
	return service.createCanvasNodeFromPreparedMedia(ctx, projectID, prepared, positionX, positionY)
}

func (service *Service) createCanvasNodeFromPreparedMedia(ctx context.Context, projectID string, prepared *node.PreparedNodeMedia, positionX, positionY float64) (value CanvasNode, err error) {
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: defaultCanvasNodeWidth, Height: defaultCanvasNodeHeight, ZIndex: zIndex}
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

func (service *Service) CreateCanvasNodeFromSavedPrompt(ctx context.Context, projectID, savedPromptID string, positionX, positionY float64) (value CanvasNode, err error) {
	if err := validateCanvasPosition(positionX, positionY); err != nil {
		return CanvasNode{}, err
	}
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: defaultCanvasNodeWidth, Height: defaultCanvasNodeHeight, ZIndex: zIndex}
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
