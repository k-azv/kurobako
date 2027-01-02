package project

import (
	"context"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	derivedNodeGapX          = 36.0
	derivedNodeGapY          = 24.0
	derivedNodeMaxRowsPerCol = 6
	autoNodeGridMaxCols      = 4
)

type DerivedNodeBounds struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
	Valid  bool    `json:"valid"`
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

type PreparedDerivedMediaNodeCommit struct {
	Statements     []sqlite.Statement
	OutputNodeID   string
	OutputNodeName string
	OutputNodeKind string
	OutputAssetID  string
	Changes        []platform.Change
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

func computeGridAutoPosition(minX, minY, maxBottom float64, targetSize CanvasNodeSize, existingBoxes []derivedCanvasBox) (float64, float64) {
	stepX := max(targetSize.Width, defaultCanvasNodeWidth) + derivedNodeGapX
	stepY := targetSize.Height + derivedNodeGapY
	maxRows := len(existingBoxes) + 2

	for row := range maxRows {
		candidateY := minY + float64(row)*stepY
		for col := range autoNodeGridMaxCols {
			candidateX := minX + float64(col)*stepX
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
	return minX, maxBottom + derivedNodeGapY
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

func (service *Service) loadCanvasBoxesLocked(
	ctx context.Context,
	projectID, matchNodeID string,
) ([]derivedCanvasBox, derivedCanvasBox, bool, error) {
	rows, err := service.store.Query(ctx, derivedCanvasBoxColumnsSQL+` WHERE cn.project_id = ?`, projectID)
	if err != nil {
		return nil, derivedCanvasBox{}, false, err
	}
	existingBoxes := make([]derivedCanvasBox, 0, len(rows.Values))
	var (
		matchedBox derivedCanvasBox
		found      bool
	)
	for _, row := range rows.Values {
		nodeID, box, err := decodeDerivedCanvasBoxRow(row)
		if err != nil {
			return nil, derivedCanvasBox{}, false, err
		}
		existingBoxes = append(existingBoxes, box)
		if matchNodeID != "" && nodeID == matchNodeID {
			matchedBox = box
			found = true
		}
	}
	return existingBoxes, matchedBox, found, nil
}

// ResolveAutoNodePositionLocked 须在调用方 Store.WithWrite 内执行；
// 空画布落 (0, 0)，非空无参考节点时以现有节点群包围盒左上角为起点按 4 列网格行优先避让，
// 指定 nearNodeID 时复用右侧网格避让并在目标缺失时返回 source_node_not_found
func (service *Service) ResolveAutoNodePositionLocked(
	ctx context.Context,
	projectID, nearNodeID, targetKind string,
	targetBlobWidth, targetBlobHeight int,
) (float64, float64, error) {
	existingBoxes, nearBox, foundNear, err := service.loadCanvasBoxesLocked(ctx, projectID, nearNodeID)
	if err != nil {
		return 0, 0, err
	}
	if nearNodeID != "" && !foundNear {
		return 0, 0, platform.NewAppError("source_node_not_found", nil)
	}
	if len(existingBoxes) == 0 {
		return 0, 0, nil
	}

	_, defaultHeight := defaultCanvasNodeDimensions(targetKind)
	targetSize := fallbackCanvasNodeDisplaySize(
		targetKind, defaultCanvasNodeWidth, defaultHeight, targetBlobWidth, targetBlobHeight,
	)
	if nearNodeID != "" {
		x, y := computeRightSideDerivedPosition(nearBox, targetSize, existingBoxes)
		return x, y, nil
	}

	minX, minY := existingBoxes[0].x, existingBoxes[0].y
	maxBottom := existingBoxes[0].y + existingBoxes[0].height
	for _, box := range existingBoxes[1:] {
		if box.x < minX {
			minX = box.x
		}
		if box.y < minY {
			minY = box.y
		}
		if bottom := box.y + box.height; bottom > maxBottom {
			maxBottom = bottom
		}
	}
	x, y := computeGridAutoPosition(minX, minY, maxBottom, targetSize, existingBoxes)
	return x, y, nil
}

func (service *Service) resolveRightSideDerivedPlacementLocked(
	ctx context.Context,
	projectID, sourceNodeID, targetKind string,
	targetBlobWidth, targetBlobHeight int,
	sourceBounds DerivedNodeBounds,
) (float64, float64, error) {
	existingBoxes, liveSourceBox, hasLiveSourceBox, err := service.loadCanvasBoxesLocked(ctx, projectID, sourceNodeID)
	if err != nil {
		return 0, 0, err
	}

	_, defaultHeight := defaultCanvasNodeDimensions(targetKind)
	targetSize := fallbackCanvasNodeDisplaySize(
		targetKind, defaultCanvasNodeWidth, defaultHeight, targetBlobWidth, targetBlobHeight,
	)

	switch {
	case hasLiveSourceBox:
		x, y := computeRightSideDerivedPosition(liveSourceBox, targetSize, existingBoxes)
		return x, y, nil
	case sourceBounds.Valid:
		anchor := derivedCanvasBox{
			x: sourceBounds.X, y: sourceBounds.Y,
			width: sourceBounds.Width, height: sourceBounds.Height,
		}
		x, y := computeRightSideDerivedPosition(anchor, targetSize, existingBoxes)
		return x, y, nil
	case len(existingBoxes) > 0:
		maxRight := existingBoxes[0].x + existingBoxes[0].width
		for _, box := range existingBoxes[1:] {
			if right := box.x + box.width; right > maxRight {
				maxRight = right
			}
		}
		return maxRight + derivedNodeGapX, 0, nil
	default:
		return 0, 0, nil
	}
}

func (service *Service) computeDerivedNodePlacementLocked(
	ctx context.Context,
	projectID string,
	preparedNode node.PreparedDerivedMediaNode,
	sourceBounds DerivedNodeBounds,
) (float64, float64, error) {
	var targetBlobWidth, targetBlobHeight int
	if preparedNode.Node.Media != nil {
		targetBlobWidth = preparedNode.Node.Media.Width
		targetBlobHeight = preparedNode.Node.Media.Height
	}
	sourceNodeID := ""
	if preparedNode.SourceConnected {
		sourceNodeID = preparedNode.SourceNodeID
	}
	return service.resolveRightSideDerivedPlacementLocked(
		ctx, projectID, sourceNodeID, preparedNode.Node.Type,
		targetBlobWidth, targetBlobHeight, sourceBounds,
	)
}

// PrepareDerivedMediaNodeCommit 在调用方已持有的 Store.WithWrite 内避让并构建衍生媒体资产、节点、
// 可选引用连线、画布布局与项目 updated_at 语句，不开启事务、不调用 Prepared.Commit/Release、不发布通知
func (service *Service) PrepareDerivedMediaNodeCommit(
	ctx context.Context,
	req CommitDerivedMediaNodeRequest,
) (PreparedDerivedMediaNodeCommit, error) {
	if req.Node.ProjectID == "" {
		return PreparedDerivedMediaNodeCommit{}, platform.NewAppError("project_id_required", nil)
	}
	if req.Node.Prepared == nil {
		return PreparedDerivedMediaNodeCommit{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	if req.SourceBounds.Valid && (!isFiniteFloat(req.SourceBounds.X) || !isFiniteFloat(req.SourceBounds.Y) ||
		!isFiniteFloat(req.SourceBounds.Width) || !isFiniteFloat(req.SourceBounds.Height) ||
		req.SourceBounds.Width <= 0 || req.SourceBounds.Height < 0) {
		return PreparedDerivedMediaNodeCommit{}, platform.NewAppError("invalid_canvas_position", nil)
	}
	if _, err := service.getProjectRow(ctx, req.Node.ProjectID); err != nil {
		return PreparedDerivedMediaNodeCommit{}, err
	}
	zIndex, err := service.nextCanvasZIndex(ctx, req.Node.ProjectID)
	if err != nil {
		return PreparedDerivedMediaNodeCommit{}, err
	}
	preparedNode, err := service.nodes.PrepareDerivedMediaNodeStatements(ctx, req.Node)
	if err != nil {
		return PreparedDerivedMediaNodeCommit{}, err
	}
	posX, posY, err := service.computeDerivedNodePlacementLocked(ctx, req.Node.ProjectID, preparedNode, req.SourceBounds)
	if err != nil {
		return PreparedDerivedMediaNodeCommit{}, err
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
	return PreparedDerivedMediaNodeCommit{
		Statements:     statements,
		OutputNodeID:   value.Node.ID,
		OutputNodeName: value.Node.Name,
		OutputNodeKind: value.Node.Type,
		OutputAssetID:  value.Node.CurrentAssetID,
		Changes: []platform.Change{
			{Resource: platform.AssetResource, ID: value.Node.CurrentAssetID, Kind: "created"},
			{Resource: platform.ProjectResource, ID: req.Node.ProjectID, Kind: "canvas-updated"},
			{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"},
		},
	}, nil
}

// CommitDerivedMediaNode 在单次写事务内实时避让并原子落盘衍生媒体资产、节点、可选引用连线与画布布局；
// 调用方独占 req.Node.Prepared 的 Release 所有权，仅当写事务成功提交后才调用 Commit；
// BeforeTransaction 紧邻 store.Transaction 调用，用于在写锁内完成单点不可取消临界区仲裁，且全程不触碰撤销栈
func (service *Service) CommitDerivedMediaNode(
	ctx context.Context,
	req CommitDerivedMediaNodeRequest,
) (CommittedDerivedMediaNode, error) {
	var plan PreparedDerivedMediaNodeCommit
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		var err error
		plan, err = service.PrepareDerivedMediaNodeCommit(ctx, req)
		if err != nil {
			return err
		}
		if req.BeforeTransaction != nil {
			if err := req.BeforeTransaction(); err != nil {
				return err
			}
		}
		if _, err := service.store.Transaction(ctx, plan.Statements); err != nil {
			return err
		}
		req.Node.Prepared.Commit()
		return nil
	})
	if err != nil {
		return CommittedDerivedMediaNode{}, err
	}
	service.changes.PublishBatch(plan.Changes...)
	return CommittedDerivedMediaNode{
		OutputNodeID:   plan.OutputNodeID,
		OutputNodeName: plan.OutputNodeName,
		OutputNodeKind: plan.OutputNodeKind,
		OutputAssetID:  plan.OutputAssetID,
	}, nil
}

// ResolveImageEditCanvasLayout must run inside the caller's Store.WithWrite.
func (service *Service) ResolveImageEditCanvasLayout(
	ctx context.Context,
	projectID, sourceNodeID string,
	created node.Node,
	targetWidth, targetHeight int,
	sourceBounds DerivedNodeBounds,
) (CanvasNode, sqlite.Statement, error) {
	if sourceBounds.Valid && (!isFiniteFloat(sourceBounds.X) || !isFiniteFloat(sourceBounds.Y) ||
		!isFiniteFloat(sourceBounds.Width) || !isFiniteFloat(sourceBounds.Height) ||
		sourceBounds.Width <= 0 || sourceBounds.Height < 0) {
		return CanvasNode{}, sqlite.Statement{}, platform.NewAppError("invalid_canvas_position", nil)
	}
	zIndex, err := service.nextCanvasZIndex(ctx, projectID)
	if err != nil {
		return CanvasNode{}, sqlite.Statement{}, err
	}
	if !sourceBounds.Valid && sourceNodeID != "" {
		resolved, found, resolveErr := service.ResolveDerivedSourceBounds(ctx, projectID, sourceNodeID)
		if resolveErr != nil {
			return CanvasNode{}, sqlite.Statement{}, resolveErr
		}
		if found {
			sourceBounds = resolved
		}
	}
	posX, posY, err := service.resolveRightSideDerivedPlacementLocked(
		ctx, projectID, sourceNodeID, created.Type, targetWidth, targetHeight, sourceBounds,
	)
	if err != nil {
		return CanvasNode{}, sqlite.Statement{}, err
	}
	width, height := defaultCanvasNodeDimensions(created.Type)
	value := CanvasNode{
		Node: created, X: posX, Y: posY,
		Width: width, Height: height, ZIndex: zIndex,
	}
	return value, service.layoutStatement(projectID, value), nil
}
