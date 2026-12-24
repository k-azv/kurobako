package project

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	CanvasPastePlacementOffset = "offset"
	CanvasPastePlacementCenter = "center"
)

var ErrClipboardEmptyOrExpired = platform.NewAppError("clipboard_empty_or_expired", nil)

type CanvasNodeSize struct {
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type CanvasBounds struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type CopyCanvasSelectionResult struct {
	Token           string       `json:"token"`
	NodeCount       int          `json:"node_count"`
	PrimaryNodeName string       `json:"primary_node_name"`
	Bounds          CanvasBounds `json:"bounds"`
}

type CanvasPastePlacement struct {
	Mode         string                    `json:"mode"`
	AnchorX      float64                   `json:"anchor_x"`
	AnchorY      float64                   `json:"anchor_y"`
	OffsetX      float64                   `json:"offset_x"`
	OffsetY      float64                   `json:"offset_y"`
	DisplaySizes map[string]CanvasNodeSize `json:"display_sizes,omitempty"`
}

type PasteCanvasResult struct {
	Nodes                 []CanvasNode  `json:"nodes"`
	Groups                []CanvasGroup `json:"groups,omitempty"`
	SkippedNodeCount      int           `json:"skipped_node_count"`
	SkippedAssetCount     int           `json:"skipped_asset_count"`
	SkippedReferenceCount int           `json:"skipped_reference_count"`
}

type copiedCanvasNode struct {
	input       node.CopyNodeInput
	x           float64
	y           float64
	width       float64
	height      float64
	zIndex      int
	rowID       int64
	groupID     string
	displaySize CanvasNodeSize
}

type copiedCanvasGroup struct {
	id     string
	name   string
	color  string
	zIndex int
	rowID  int64
}

type canvasClipboardSnapshot struct {
	token     string
	projectID string
	nodes     []copiedCanvasNode
	groups    []copiedCanvasGroup
	bounds    CanvasBounds
}

// Store.WithRead 不持有跨查询快照，必须用单条 UNION ALL 在同一已提交 WAL 快照内同时读取项目存在性、选区节点与配置、入边以及被完整覆盖的编组
const copyCanvasSelectionSQL = `
WITH selected(id) AS (SELECT value FROM json_each(?))
SELECT
	'project', p.id, '', '', '', 0, 0, '', '', 0.0, 0.0, 0.0, 0.0, 0, 0, 0, 0, '', 0
FROM projects p
WHERE p.id = ?
UNION ALL
SELECT
	'node',
	n.id, n.type, n.name, COALESCE(n.current_asset_id, ''),
	n.name_is_auto, n.type_locked,
	COALESCE(pa.text_body, ''), COALESCE(nc.config, ''),
	cn.x, cn.y, cn.width, cn.height, cn.z_index,
	COALESCE(b.width, 0), COALESCE(b.height, 0),
	CASE WHEN nc.node_id IS NOT NULL THEN 1 ELSE 0 END,
	COALESCE(cn.group_id, ''), cn.rowid
FROM canvas_nodes cn
JOIN selected s ON s.id = cn.node_id
JOIN nodes n ON n.id = cn.node_id AND n.project_id = cn.project_id
LEFT JOIN project_assets pa ON pa.id = n.current_asset_id AND pa.project_id = n.project_id
LEFT JOIN blobs b ON b.id = pa.blob_id
LEFT JOIN node_config nc ON nc.node_id = n.id
WHERE cn.project_id = ?
UNION ALL
SELECT
	'edge',
	r.target_node_id, '', '', '', 0, 0, '', '', 0.0, 0.0, 0.0, 0.0, 0, 0, 0, 0,
	r.source_node_id, 0
FROM node_references r
JOIN selected s ON s.id = r.target_node_id
JOIN nodes tgt ON tgt.id = r.target_node_id AND tgt.project_id = ?
JOIN nodes src ON src.id = r.source_node_id AND src.project_id = ?
UNION ALL
SELECT
	'group',
	g.id, '', g.name, g.color,
	0, 0, '', '', 0.0, 0.0, 0.0, 0.0, g.z_index,
	0, 0, 0,
	'', g.rowid
FROM canvas_groups g
WHERE g.project_id = ?
  AND EXISTS (
	SELECT 1 FROM canvas_nodes cn
	JOIN nodes n ON n.id = cn.node_id AND n.project_id = cn.project_id
	WHERE cn.project_id = g.project_id AND cn.group_id = g.id
  )
  AND NOT EXISTS (
	SELECT 1 FROM canvas_nodes cn
	JOIN nodes n ON n.id = cn.node_id AND n.project_id = cn.project_id
	WHERE cn.project_id = g.project_id AND cn.group_id = g.id
	  AND NOT EXISTS (SELECT 1 FROM selected s WHERE s.id = cn.node_id)
  )
`

func (service *Service) CopyCanvasSelection(
	ctx context.Context,
	projectID string,
	nodeIDs []string,
) (CopyCanvasSelectionResult, error) {
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return CopyCanvasSelectionResult{}, platform.NewAppError("project_id_required", nil)
	}
	uniqueIDs := uniqueCanvasIDs(nodeIDs)
	if len(uniqueIDs) == 0 {
		return CopyCanvasSelectionResult{}, platform.NewAppError("node_not_on_canvas", nil)
	}

	var (
		projectExists bool
		frozen        []copiedCanvasNode
		frozenGroups  []copiedCanvasGroup
	)
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		var readErr error
		projectExists, frozen, frozenGroups, readErr = service.readFrozenCanvasNodes(ctx, projectID, uniqueIDs)
		return readErr
	})
	if err != nil {
		return CopyCanvasSelectionResult{}, err
	}
	if !projectExists {
		return CopyCanvasSelectionResult{}, fmt.Errorf("%w: %s", ErrProjectNotFound, projectID)
	}
	if len(frozen) == 0 {
		return CopyCanvasSelectionResult{}, platform.NewAppError("node_not_on_canvas", nil)
	}

	bounds := computeCopiedBounds(frozen, nil)
	token := rand.Text()
	snapshot := canvasClipboardSnapshot{
		token:     token,
		projectID: projectID,
		nodes:     frozen,
		groups:    frozenGroups,
		bounds:    bounds,
	}
	service.clipboardMu.Lock()
	if service.clipboards == nil {
		service.clipboards = map[string]canvasClipboardSnapshot{}
	}
	service.clipboards[projectID] = snapshot
	service.clipboardMu.Unlock()

	return CopyCanvasSelectionResult{
		Token:           token,
		NodeCount:       len(frozen),
		PrimaryNodeName: frozen[0].input.Name,
		Bounds:          bounds,
	}, nil
}

func (service *Service) PasteCanvasClipboard(
	ctx context.Context,
	projectID, token, copySuffix string,
	placement CanvasPastePlacement,
) (PasteCanvasResult, error) {
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return PasteCanvasResult{}, platform.NewAppError("project_id_required", nil)
	}
	if err := validateCanvasPastePlacement(placement); err != nil {
		return PasteCanvasResult{}, err
	}

	service.clipboardMu.Lock()
	snapshot, ok := service.clipboards[projectID]
	var (
		frozen       []copiedCanvasNode
		frozenGroups []copiedCanvasGroup
	)
	if ok && token != "" && snapshot.token == token && snapshot.projectID == projectID {
		frozen = slices.Clone(snapshot.nodes)
		frozenGroups = slices.Clone(snapshot.groups)
	}
	service.clipboardMu.Unlock()
	if len(frozen) == 0 {
		return PasteCanvasResult{}, ErrClipboardEmptyOrExpired
	}

	return service.pasteFrozenCanvasNodes(ctx, projectID, frozen, frozenGroups, copySuffix, placement)
}

func (service *Service) DuplicateCanvasSelection(
	ctx context.Context,
	projectID string,
	nodeIDs []string,
	copySuffix string,
	offsetX, offsetY float64,
) (PasteCanvasResult, error) {
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return PasteCanvasResult{}, platform.NewAppError("project_id_required", nil)
	}
	if err := validateCanvasPosition(offsetX, offsetY); err != nil {
		return PasteCanvasResult{}, err
	}
	uniqueIDs := uniqueCanvasIDs(nodeIDs)
	if len(uniqueIDs) == 0 {
		return PasteCanvasResult{}, platform.NewAppError("node_not_on_canvas", nil)
	}

	var (
		result          PasteCanvasResult
		createdAssetIDs []string
	)
	placement := CanvasPastePlacement{
		Mode:    CanvasPastePlacementOffset,
		OffsetX: offsetX,
		OffsetY: offsetY,
	}
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		projectExists, frozen, frozenGroups, readErr := service.readFrozenCanvasNodes(ctx, projectID, uniqueIDs)
		if readErr != nil {
			return readErr
		}
		if !projectExists {
			return fmt.Errorf("%w: %s", ErrProjectNotFound, projectID)
		}
		if len(frozen) == 0 {
			return platform.NewAppError("node_not_on_canvas", nil)
		}
		var opErr error
		result, createdAssetIDs, opErr = service.pasteFrozenCanvasNodesLocked(ctx, projectID, frozen, frozenGroups, copySuffix, placement)
		return opErr
	})
	if err != nil {
		return PasteCanvasResult{}, err
	}
	service.publishPastedCanvasNodes(projectID, createdAssetIDs, result.Nodes)
	return result, nil
}

func (service *Service) ClearCanvasClipboard(projectID string) {
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return
	}
	service.clipboardMu.Lock()
	delete(service.clipboards, projectID)
	service.clipboardMu.Unlock()
}

func (service *Service) pasteFrozenCanvasNodes(
	ctx context.Context,
	projectID string,
	frozen []copiedCanvasNode,
	frozenGroups []copiedCanvasGroup,
	copySuffix string,
	placement CanvasPastePlacement,
) (PasteCanvasResult, error) {
	var (
		result          PasteCanvasResult
		createdAssetIDs []string
	)
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, opErr := service.getProjectRow(ctx, projectID); opErr != nil {
			return opErr
		}
		var opErr error
		result, createdAssetIDs, opErr = service.pasteFrozenCanvasNodesLocked(ctx, projectID, frozen, frozenGroups, copySuffix, placement)
		return opErr
	})
	if err != nil {
		return PasteCanvasResult{}, err
	}
	service.publishPastedCanvasNodes(projectID, createdAssetIDs, result.Nodes)
	return result, nil
}

func (service *Service) pasteFrozenCanvasNodesLocked(
	ctx context.Context,
	projectID string,
	frozen []copiedCanvasNode,
	frozenGroups []copiedCanvasGroup,
	copySuffix string,
	placement CanvasPastePlacement,
) (PasteCanvasResult, []string, error) {
	inputs := make([]node.CopyNodeInput, len(frozen))
	bySourceID := make(map[string]copiedCanvasNode, len(frozen))
	for index, item := range frozen {
		inputs[index] = item.input
		bySourceID[item.input.SourceNodeID] = item
	}
	prepared, err := service.nodes.PrepareCopiedNodesStatements(ctx, projectID, inputs, copySuffix)
	if err != nil {
		return PasteCanvasResult{}, nil, err
	}
	if len(prepared.Nodes) == 0 {
		return PasteCanvasResult{}, nil, node.ErrRestoreMediaDeleted
	}

	surviving := make([]copiedCanvasNode, len(prepared.Nodes))
	survivingGroupIDs := make(map[string]bool)
	for index, entry := range prepared.Nodes {
		src := bySourceID[entry.SourceNodeID]
		surviving[index] = src
		if src.groupID != "" {
			survivingGroupIDs[src.groupID] = true
		}
	}
	dx, dy := resolvePasteOffset(surviving, placement)
	baseZIndex, err := service.nextCanvasZIndex(ctx, projectID)
	if err != nil {
		return PasteCanvasResult{}, nil, err
	}

	now := time.Now().UnixMilli()
	var (
		createdGroups []CanvasGroup
		groupIDMap    = map[string]string{}
	)
	statements := make([]sqlite.Statement, 0, len(prepared.Statements)+len(frozenGroups)+len(prepared.Nodes)+1)
	statements = append(statements, prepared.Statements...)

	groupsToCreate := make([]copiedCanvasGroup, 0, len(frozenGroups))
	for _, group := range frozenGroups {
		if survivingGroupIDs[group.id] {
			groupsToCreate = append(groupsToCreate, group)
		}
	}
	if len(groupsToCreate) > 0 {
		existingNames, namesErr := service.loadCanvasGroupNamesLocked(ctx, projectID, "")
		if namesErr != nil {
			return PasteCanvasResult{}, nil, namesErr
		}
		nextGroupZ, zErr := service.nextCanvasGroupZIndex(ctx, projectID)
		if zErr != nil {
			return PasteCanvasResult{}, nil, zErr
		}
		createdGroups = make([]CanvasGroup, 0, len(groupsToCreate))
		for index, group := range groupsToCreate {
			newGroupID, idErr := newID()
			if idErr != nil {
				return PasteCanvasResult{}, nil, idErr
			}
			name := nextDuplicateName(group.name, copySuffix, existingNames, maxProjectNameUTF16Units)
			existingNames[name] = true
			created := CanvasGroup{
				ID:         newGroupID,
				ProjectID:  projectID,
				Name:       name,
				NameIsAuto: true,
				Color:      group.color,
				ZIndex:     nextGroupZ + index,
				CreatedAt:  now,
				UpdatedAt:  now,
			}
			groupIDMap[group.id] = newGroupID
			createdGroups = append(createdGroups, created)
			statements = append(statements, insertCanvasGroupStatement(created))
		}
	}

	createdCanvasNodes := make([]CanvasNode, len(prepared.Nodes))
	for index, entry := range prepared.Nodes {
		src := surviving[index]
		value := CanvasNode{
			Node:    entry.Node,
			X:       src.x + dx,
			Y:       src.y + dy,
			Width:   src.width,
			Height:  src.height,
			ZIndex:  baseZIndex + index,
			GroupID: groupIDMap[src.groupID],
		}
		createdCanvasNodes[index] = value
		statements = append(statements, service.layoutStatement(projectID, value))
	}
	statements = append(statements, platform.TouchProjectStatement(projectID, now))
	if _, err := service.store.Transaction(ctx, statements); err != nil {
		return PasteCanvasResult{}, nil, err
	}

	return PasteCanvasResult{
		Nodes:                 createdCanvasNodes,
		Groups:                createdGroups,
		SkippedNodeCount:      prepared.SkippedNodeCount,
		SkippedAssetCount:     prepared.SkippedAssetCount,
		SkippedReferenceCount: prepared.SkippedReferenceCount,
	}, prepared.CreatedAssetIDs, nil
}

func (service *Service) publishPastedCanvasNodes(projectID string, createdAssetIDs []string, createdNodes []CanvasNode) {
	batch := make([]platform.Change, 0, len(createdAssetIDs)+1+len(createdNodes))
	for _, assetID := range createdAssetIDs {
		batch = append(batch, platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "created"})
	}
	batch = append(batch, platform.Change{Resource: platform.ProjectResource, ID: projectID, Kind: "canvas-updated"})
	for _, item := range createdNodes {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: item.Node.ID, Kind: "created"})
	}
	service.changes.PublishBatch(batch...)
}

func (service *Service) readFrozenCanvasNodes(
	ctx context.Context,
	projectID string,
	uniqueIDs []string,
) (bool, []copiedCanvasNode, []copiedCanvasGroup, error) {
	encodedIDs, err := json.Marshal(uniqueIDs)
	if err != nil {
		return false, nil, nil, err
	}
	rows, err := service.store.Query(ctx, copyCanvasSelectionSQL, string(encodedIDs), projectID, projectID, projectID, projectID, projectID)
	if err != nil {
		return false, nil, nil, err
	}
	var (
		projectExists bool
		frozen        []copiedCanvasNode
		frozenGroups  []copiedCanvasGroup
		edgesByTarget = map[string][]string{}
	)
	for _, row := range rows.Values {
		if len(row) != 19 {
			return false, nil, nil, fmt.Errorf("project: expected 19 copy snapshot columns, got %d", len(row))
		}
		rowKind, ok := row[0].(string)
		if !ok {
			return false, nil, nil, errors.New("project: copy snapshot row kind has unexpected type")
		}
		switch rowKind {
		case "project":
			projectExists = true
		case "node":
			item, parseErr := copiedCanvasNodeFromRow(row)
			if parseErr != nil {
				return false, nil, nil, parseErr
			}
			frozen = append(frozen, item)
		case "edge":
			targetID, tErr := rowString(row[1])
			if tErr != nil {
				return false, nil, nil, tErr
			}
			sourceID, sErr := rowString(row[17])
			if sErr != nil {
				return false, nil, nil, sErr
			}
			edgesByTarget[targetID] = append(edgesByTarget[targetID], sourceID)
		case "group":
			group, parseErr := copiedCanvasGroupFromRow(row)
			if parseErr != nil {
				return false, nil, nil, parseErr
			}
			frozenGroups = append(frozenGroups, group)
		default:
			return false, nil, nil, fmt.Errorf("project: unexpected copy snapshot row kind %q", rowKind)
		}
	}
	slices.SortFunc(frozen, func(left, right copiedCanvasNode) int {
		if left.zIndex != right.zIndex {
			return compareInt(left.zIndex, right.zIndex)
		}
		return compareInt64(left.rowID, right.rowID)
	})
	slices.SortFunc(frozenGroups, func(left, right copiedCanvasGroup) int {
		if left.zIndex != right.zIndex {
			return compareInt(left.zIndex, right.zIndex)
		}
		return compareInt64(left.rowID, right.rowID)
	})
	for index := range frozen {
		incoming := edgesByTarget[frozen[index].input.SourceNodeID]
		slices.Sort(incoming)
		frozen[index].input.IncomingSourceIDs = incoming
	}
	return projectExists, frozen, frozenGroups, nil
}

func copiedCanvasGroupFromRow(row []any) (copiedCanvasGroup, error) {
	id, err := rowString(row[1])
	if err != nil {
		return copiedCanvasGroup{}, err
	}
	name, err := rowString(row[3])
	if err != nil {
		return copiedCanvasGroup{}, err
	}
	color, err := rowString(row[4])
	if err != nil {
		return copiedCanvasGroup{}, err
	}
	zIndex, err := canvasZIndex(row[13])
	if err != nil {
		return copiedCanvasGroup{}, err
	}
	rowID, err := rowInt64(row[18])
	if err != nil {
		return copiedCanvasGroup{}, err
	}
	return copiedCanvasGroup{
		id:     id,
		name:   name,
		color:  color,
		zIndex: zIndex,
		rowID:  rowID,
	}, nil
}

func copiedCanvasNodeFromRow(row []any) (copiedCanvasNode, error) {
	id, err := rowString(row[1])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	kind, err := rowString(row[2])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	name, err := rowString(row[3])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	currentAssetID, err := rowString(row[4])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	textBody, err := rowString(row[7])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	rawConfig, err := rowString(row[8])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	x, err := rowFloat64(row[9])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	y, err := rowFloat64(row[10])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	width, err := rowFloat64(row[11])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	height, err := rowFloat64(row[12])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	zIndex, err := canvasZIndex(row[13])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	blobWidth, err := rowInt(row[14])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	blobHeight, err := rowInt(row[15])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	hasConfig, err := rowBool(row[16])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	groupID, err := rowString(row[17])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	rowID, err := rowInt64(row[18])
	if err != nil {
		return copiedCanvasNode{}, err
	}
	return copiedCanvasNode{
		input: node.CopyNodeInput{
			SourceNodeID:   id,
			Type:           kind,
			Name:           name,
			CurrentAssetID: currentAssetID,
			TextBody:       textBody,
			HasConfig:      hasConfig,
			RawConfig:      rawConfig,
		},
		x:           x,
		y:           y,
		width:       width,
		height:      height,
		zIndex:      zIndex,
		rowID:       rowID,
		groupID:     groupID,
		displaySize: fallbackCanvasNodeDisplaySize(kind, width, height, blobWidth, blobHeight),
	}, nil
}

func validateCanvasPastePlacement(placement CanvasPastePlacement) error {
	switch placement.Mode {
	case CanvasPastePlacementOffset:
	case CanvasPastePlacementCenter:
		if err := validateCanvasPosition(placement.AnchorX, placement.AnchorY); err != nil {
			return err
		}
	default:
		return platform.NewAppError("invalid_canvas_position", nil)
	}
	if err := validateCanvasPosition(placement.OffsetX, placement.OffsetY); err != nil {
		return err
	}
	for _, size := range placement.DisplaySizes {
		if !isFiniteFloat(size.Width) || !isFiniteFloat(size.Height) || size.Width <= 0 || size.Height <= 0 {
			return platform.NewAppError("invalid_canvas_layout", nil)
		}
	}
	return nil
}

func resolvePasteOffset(surviving []copiedCanvasNode, placement CanvasPastePlacement) (float64, float64) {
	if placement.Mode != CanvasPastePlacementCenter {
		return placement.OffsetX, placement.OffsetY
	}
	bounds := computeCopiedBounds(surviving, placement.DisplaySizes)
	centerX := bounds.X + bounds.Width/2
	centerY := bounds.Y + bounds.Height/2
	return placement.AnchorX + placement.OffsetX - centerX, placement.AnchorY + placement.OffsetY - centerY
}

func computeCopiedBounds(nodes []copiedCanvasNode, displayOverrides map[string]CanvasNodeSize) CanvasBounds {
	if len(nodes) == 0 {
		return CanvasBounds{}
	}
	minX := math.Inf(1)
	minY := math.Inf(1)
	maxX := math.Inf(-1)
	maxY := math.Inf(-1)
	for _, item := range nodes {
		size := item.displaySize
		if override, ok := displayOverrides[item.input.SourceNodeID]; ok &&
			isFiniteFloat(override.Width) && isFiniteFloat(override.Height) &&
			override.Width > 0 && override.Height > 0 {
			size = override
		}
		if item.x < minX {
			minX = item.x
		}
		if item.y < minY {
			minY = item.y
		}
		if item.x+size.Width > maxX {
			maxX = item.x + size.Width
		}
		if item.y+size.Height > maxY {
			maxY = item.y + size.Height
		}
	}
	return CanvasBounds{
		X:      minX,
		Y:      minY,
		Width:  maxX - minX,
		Height: maxY - minY,
	}
}

func fallbackCanvasNodeDisplaySize(kind string, rawWidth, rawHeight float64, blobWidth, blobHeight int) CanvasNodeSize {
	minWidth := float64(minMediaNodeWidth)
	if kind == "audio" {
		minWidth = float64(minAudioNodeWidth)
	}
	width := float64(defaultCanvasNodeWidth)
	if isFiniteFloat(rawWidth) && rawWidth > 0 {
		width = clampFloat(rawWidth, minWidth, float64(maxCanvasNodeWidth))
	}
	switch kind {
	case "image", "video":
		ratio := 16.0 / 9.0
		if blobWidth > 0 && blobHeight > 0 {
			ratio = float64(blobWidth) / float64(blobHeight)
		}
		return CanvasNodeSize{Width: width, Height: width / ratio}
	case "audio":
		return CanvasNodeSize{Width: width, Height: defaultAudioNodeHeight}
	case "text":
		height := float64(minTextNodeHeight)
		if isFiniteFloat(rawHeight) && rawHeight >= minTextNodeHeight {
			height = clampFloat(rawHeight, float64(minTextNodeHeight), float64(maxTextNodeHeight))
		}
		return CanvasNodeSize{Width: width, Height: height}
	default:
		return CanvasNodeSize{Width: width, Height: defaultCanvasNodeHeight}
	}
}

func clampFloat(value, minValue, maxValue float64) float64 {
	if value < minValue {
		return minValue
	}
	if value > maxValue {
		return maxValue
	}
	return value
}
