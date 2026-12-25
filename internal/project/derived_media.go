package project

import (
	"context"
	"fmt"
	"time"

	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	derivedNodeGapX          = 36.0
	derivedNodeGapY          = 24.0
	derivedNodeMaxRowsPerCol = 6
)

type DerivedNodeBounds struct {
	X      float64
	Y      float64
	Width  float64
	Height float64
	Valid  bool
}

type CommitDerivedMediaNodeRequest struct {
	Node              node.DerivedMediaNodeRequest
	SourceBounds      DerivedNodeBounds
	BeforeTransaction func() error
}

type CommittedDerivedMediaNode struct {
	OutputNodeID   string
	OutputNodeName string
	OutputNodeKind string
	OutputAssetID  string
}

type derivedCanvasBox struct {
	x      float64
	y      float64
	width  float64
	height float64
}

func derivedBoxesOverlap(left, right derivedCanvasBox) bool {
	return left.x < right.x+right.width &&
		left.x+left.width > right.x &&
		left.y < right.y+right.height &&
		left.y+left.height > right.y
}

func computeRightSideDerivedPosition(sourceBox derivedCanvasBox, targetSize CanvasNodeSize, existingBoxes []derivedCanvasBox) (float64, float64) {
	baseX := sourceBox.x + sourceBox.width + derivedNodeGapX
	baseY := sourceBox.y
	stepX := targetSize.Width + derivedNodeGapX
	stepY := targetSize.Height + derivedNodeGapY
	maxCols := len(existingBoxes) + 2

	for col := range maxCols {
		candidateX := baseX + float64(col)*stepX
		for row := range derivedNodeMaxRowsPerCol {
			candidateY := baseY + float64(row)*stepY
			candidate := derivedCanvasBox{
				x: candidateX, y: candidateY,
				width: targetSize.Width, height: targetSize.Height,
			}
			overlaps := false
			for _, box := range existingBoxes {
				if derivedBoxesOverlap(candidate, box) {
					overlaps = true
					break
				}
			}
			if !overlaps {
				return candidateX, candidateY
			}
		}
	}
	maxRight := sourceBox.x + sourceBox.width
	for _, box := range existingBoxes {
		if right := box.x + box.width; right > maxRight {
			maxRight = right
		}
	}
	return maxRight + derivedNodeGapX, baseY
}

const derivedCanvasBoxColumnsSQL = `SELECT
	cn.node_id, cn.x, cn.y, cn.width, cn.height, n.type,
	COALESCE(b.width, 0), COALESCE(b.height, 0)
	FROM canvas_nodes cn
	JOIN nodes n ON n.id = cn.node_id AND n.project_id = cn.project_id
	LEFT JOIN project_assets pa ON pa.id = n.current_asset_id AND pa.project_id = n.project_id
	LEFT JOIN blobs b ON b.id = pa.blob_id`

func decodeDerivedCanvasBoxRow(row []any) (string, derivedCanvasBox, error) {
	if len(row) != 8 {
		return "", derivedCanvasBox{}, fmt.Errorf("project: expected 8 derived placement columns, got %d", len(row))
	}
	nodeID, err := rowString(row[0])
	if err != nil {
		return "", derivedCanvasBox{}, err
	}
	x, err := rowFloat64(row[1])
	if err != nil {
		return "", derivedCanvasBox{}, err
	}
	y, err := rowFloat64(row[2])
	if err != nil {
		return "", derivedCanvasBox{}, err
	}
	rawWidth, err := rowFloat64(row[3])
	if err != nil {
		return "", derivedCanvasBox{}, err
	}
	rawHeight, err := rowFloat64(row[4])
	if err != nil {
		return "", derivedCanvasBox{}, err
	}
	kind, err := rowString(row[5])
	if err != nil {
		return "", derivedCanvasBox{}, err
	}
	blobWidth, err := rowInt(row[6])
	if err != nil {
		return "", derivedCanvasBox{}, err
	}
	blobHeight, err := rowInt(row[7])
	if err != nil {
		return "", derivedCanvasBox{}, err
	}
	size := fallbackCanvasNodeDisplaySize(kind, rawWidth, rawHeight, blobWidth, blobHeight)
	return nodeID, derivedCanvasBox{x: x, y: y, width: size.Width, height: size.Height}, nil
}

// ResolveDerivedSourceBounds 须在调用方 Store.WithWrite 内执行；
// 复用与落盘避让相同的显示尺寸归一化规则读取源节点冻结边界
func (service *Service) ResolveDerivedSourceBounds(
	ctx context.Context,
	projectID, nodeID string,
) (DerivedNodeBounds, bool, error) {
	rows, err := service.store.Query(ctx, derivedCanvasBoxColumnsSQL+` WHERE cn.project_id = ? AND cn.node_id = ?`, projectID, nodeID)
	if err != nil {
		return DerivedNodeBounds{}, false, err
	}
	if len(rows.Values) == 0 {
		return DerivedNodeBounds{}, false, nil
	}
	_, box, err := decodeDerivedCanvasBoxRow(rows.Values[0])
	if err != nil {
		return DerivedNodeBounds{}, false, err
	}
	if !isFiniteFloat(box.x) || !isFiniteFloat(box.y) || !isFiniteFloat(box.width) || !isFiniteFloat(box.height) ||
		box.width <= 0 || box.height < 0 {
		return DerivedNodeBounds{}, false, platform.NewAppError("invalid_canvas_position", nil)
	}
	return DerivedNodeBounds{X: box.x, Y: box.y, Width: box.width, Height: box.height, Valid: true}, true, nil
}

func (service *Service) computeDerivedNodePlacementLocked(
	ctx context.Context,
	projectID string,
	preparedNode node.PreparedDerivedMediaNode,
	sourceBounds DerivedNodeBounds,
) (float64, float64, error) {
	rows, err := service.store.Query(ctx, derivedCanvasBoxColumnsSQL+` WHERE cn.project_id = ?`, projectID)
	if err != nil {
		return 0, 0, err
	}
	existingBoxes := make([]derivedCanvasBox, 0, len(rows.Values))
	var (
		liveSourceBox    derivedCanvasBox
		hasLiveSourceBox bool
	)
	for _, row := range rows.Values {
		nodeID, box, err := decodeDerivedCanvasBoxRow(row)
		if err != nil {
			return 0, 0, err
		}
		existingBoxes = append(existingBoxes, box)
		if preparedNode.SourceConnected && nodeID == preparedNode.SourceNodeID {
			liveSourceBox = box
			hasLiveSourceBox = true
		}
	}

	var targetBlobWidth, targetBlobHeight int
	if preparedNode.Node.Media != nil {
		targetBlobWidth = preparedNode.Node.Media.Width
		targetBlobHeight = preparedNode.Node.Media.Height
	}
	_, defaultHeight := defaultCanvasNodeDimensions(preparedNode.Node.Type)
	targetSize := fallbackCanvasNodeDisplaySize(
		preparedNode.Node.Type, defaultCanvasNodeWidth, defaultHeight, targetBlobWidth, targetBlobHeight,
	)

	if hasLiveSourceBox {
		x, y := computeRightSideDerivedPosition(liveSourceBox, targetSize, existingBoxes)
		return x, y, nil
	}
	if sourceBounds.Valid {
		anchor := derivedCanvasBox{
			x: sourceBounds.X, y: sourceBounds.Y,
			width: sourceBounds.Width, height: sourceBounds.Height,
		}
		x, y := computeRightSideDerivedPosition(anchor, targetSize, existingBoxes)
		return x, y, nil
	}
	if len(existingBoxes) == 0 {
		return 0, 0, nil
	}
	maxRight := existingBoxes[0].x + existingBoxes[0].width
	for _, box := range existingBoxes[1:] {
		if right := box.x + box.width; right > maxRight {
			maxRight = right
		}
	}
	return maxRight + derivedNodeGapX, 0, nil
}

// CommitDerivedMediaNode 在单次写事务内实时避让并原子落盘衍生媒体资产、节点、可选引用连线与画布布局；
// 调用方独占 req.Node.Prepared 的 Release 所有权，仅当写事务成功提交后才调用 Commit；
// BeforeTransaction 紧邻 store.Transaction 调用，用于在写锁内完成单点不可取消临界区仲裁，且全程不触碰撤销栈
func (service *Service) CommitDerivedMediaNode(
	ctx context.Context,
	req CommitDerivedMediaNodeRequest,
) (CommittedDerivedMediaNode, error) {
	if req.Node.ProjectID == "" {
		return CommittedDerivedMediaNode{}, platform.NewAppError("project_id_required", nil)
	}
	if req.Node.Prepared == nil {
		return CommittedDerivedMediaNode{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	if req.SourceBounds.Valid && (!isFiniteFloat(req.SourceBounds.X) || !isFiniteFloat(req.SourceBounds.Y) ||
		!isFiniteFloat(req.SourceBounds.Width) || !isFiniteFloat(req.SourceBounds.Height) ||
		req.SourceBounds.Width <= 0 || req.SourceBounds.Height < 0) {
		return CommittedDerivedMediaNode{}, platform.NewAppError("invalid_canvas_position", nil)
	}

	var committed CommittedDerivedMediaNode
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, err := service.getProjectRow(ctx, req.Node.ProjectID); err != nil {
			return err
		}
		zIndex, err := service.nextCanvasZIndex(ctx, req.Node.ProjectID)
		if err != nil {
			return err
		}
		preparedNode, err := service.nodes.PrepareDerivedMediaNodeStatements(ctx, req.Node)
		if err != nil {
			return err
		}
		posX, posY, err := service.computeDerivedNodePlacementLocked(ctx, req.Node.ProjectID, preparedNode, req.SourceBounds)
		if err != nil {
			return err
		}
		width, height := defaultCanvasNodeDimensions(preparedNode.Node.Type)
		value := CanvasNode{
			Node: preparedNode.Node, X: posX, Y: posY,
			Width: width, Height: height, ZIndex: zIndex,
		}
		statements := append(
			preparedNode.Statements,
			service.layoutStatement(req.Node.ProjectID, value),
			platform.TouchProjectStatement(req.Node.ProjectID, time.Now().UnixMilli()),
		)
		if req.BeforeTransaction != nil {
			if err := req.BeforeTransaction(); err != nil {
				return err
			}
		}
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		req.Node.Prepared.Commit()
		committed = CommittedDerivedMediaNode{
			OutputNodeID:   value.Node.ID,
			OutputNodeName: value.Node.Name,
			OutputNodeKind: value.Node.Type,
			OutputAssetID:  value.Node.CurrentAssetID,
		}
		return nil
	})
	if err != nil {
		return CommittedDerivedMediaNode{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: committed.OutputAssetID, Kind: "created"})
	service.publishCanvas(req.Node.ProjectID)
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: committed.OutputNodeID, Kind: "created"})
	return committed, nil
}
