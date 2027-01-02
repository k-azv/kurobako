package project

import (
	"context"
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
	defaultCanvasNodeWidth  = 224
	defaultCanvasNodeHeight = 126
	defaultAudioNodeHeight  = 64
	defaultTextNodeHeight   = 0

	minMediaNodeWidth  = 160
	minAudioNodeWidth  = 180
	minTextNodeWidth   = 160
	maxCanvasNodeWidth = 1200
	minTextNodeHeight  = 126
	maxTextNodeHeight  = 960
)

func defaultCanvasNodeDimensions(kind string) (width, height float64) {
	switch kind {
	case "audio":
		return defaultCanvasNodeWidth, defaultAudioNodeHeight
	case "text":
		return defaultCanvasNodeWidth, defaultTextNodeHeight
	default:
		return defaultCanvasNodeWidth, defaultCanvasNodeHeight
	}
}

type CanvasNode struct {
	Node    node.Node `json:"node"`
	X       float64   `json:"x"`
	Y       float64   `json:"y"`
	Width   float64   `json:"width"`
	Height  float64   `json:"height"`
	ZIndex  int       `json:"z_index"`
	GroupID string    `json:"group_id,omitempty"`
}

type Position struct {
	ID     string  `json:"id"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	ZIndex int     `json:"z_index"`
}

type NodeLayout struct {
	ID     string  `json:"id"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
	ZIndex int     `json:"z_index"`
}

type CanvasNodePlacement struct {
	ID      string  `json:"id"`
	X       float64 `json:"x"`
	Y       float64 `json:"y"`
	Width   float64 `json:"width"`
	Height  float64 `json:"height"`
	ZIndex  int     `json:"z_index"`
	GroupID string  `json:"group_id,omitempty"`
}

func (service *Service) GetCanvasNodePlacement(ctx context.Context, projectID, nodeID string) (CanvasNodePlacement, bool, error) {
	var (
		placement CanvasNodePlacement
		found     bool
	)
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, queryErr := service.store.Query(ctx,
			`SELECT node_id,x,y,width,height,z_index,COALESCE(group_id,'') FROM canvas_nodes
				WHERE project_id=? AND node_id=?`,
			projectID, nodeID,
		)
		if queryErr != nil {
			return queryErr
		}
		if len(rows.Values) == 0 {
			return nil
		}
		row := rows.Values[0]
		zIndex, zErr := canvasZIndex(row[5])
		if zErr != nil {
			return zErr
		}
		groupID, gErr := rowString(row[6])
		if gErr != nil {
			return gErr
		}
		placement = CanvasNodePlacement{
			ID:      row[0].(string),
			X:       row[1].(float64),
			Y:       row[2].(float64),
			Width:   row[3].(float64),
			Height:  row[4].(float64),
			ZIndex:  zIndex,
			GroupID: groupID,
		}
		found = true
		return nil
	})
	return placement, found, err
}

// NodeLayoutUpdate 不含 z_index，确保单节点缩放或恢复不会改变叠放层级
type NodeLayoutUpdate struct {
	ID     string  `json:"id"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type Canvas struct {
	Project Project       `json:"project"`
	Nodes   []CanvasNode  `json:"nodes"`
	Groups  []CanvasGroup `json:"groups"`
}

func CanvasMigrations() []platform.Migration {
	return []platform.Migration{{
		Version: 6,
		Statements: []sqlite.Statement{
			{SQL: `CREATE TABLE canvas_groups(
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
				name TEXT NOT NULL,
				name_is_auto INTEGER NOT NULL DEFAULT 1 CHECK(name_is_auto IN (0, 1)),
				color TEXT NOT NULL DEFAULT 'neutral',
				z_index INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`},
			{SQL: `CREATE INDEX canvas_groups_project_z ON canvas_groups(project_id,z_index ASC)`},
			{SQL: `CREATE TABLE canvas_nodes(
				node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
				project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
				x REAL NOT NULL,
				y REAL NOT NULL,
				width REAL NOT NULL,
				height REAL NOT NULL,
				z_index INTEGER NOT NULL DEFAULT 0,
				group_id TEXT REFERENCES canvas_groups(id) ON DELETE SET NULL
			)`},
			{SQL: `CREATE INDEX canvas_nodes_project_z ON canvas_nodes(project_id,z_index ASC)`},
			{SQL: `CREATE INDEX canvas_nodes_project_group ON canvas_nodes(project_id,group_id)`},
		},
	}}
}

func (service *Service) projectNodeOrder(ctx context.Context, projectIDs []string) (map[string][]string, error) {
	order := map[string][]string{}
	uniqueIDs := make([]string, 0, len(projectIDs))
	seen := make(map[string]struct{}, len(projectIDs))
	for _, projectID := range projectIDs {
		if _, exists := seen[projectID]; exists {
			continue
		}
		seen[projectID] = struct{}{}
		uniqueIDs = append(uniqueIDs, projectID)
	}
	if len(uniqueIDs) == 0 {
		return order, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(uniqueIDs)), ",")
	args := make([]any, len(uniqueIDs))
	for index, projectID := range uniqueIDs {
		args[index] = projectID
	}
	rows, err := service.store.Query(ctx, `SELECT project_id,node_id FROM canvas_nodes
		WHERE project_id IN (`+placeholders+`) ORDER BY project_id,z_index ASC,rowid ASC`, args...)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		projectID := row[0].(string)
		order[projectID] = append(order[projectID], row[1].(string))
	}
	return order, nil
}

// Store.WithRead 不持有跨查询快照，必须用单条 UNION ALL 在同一已提交 WAL 快照内同时读取项目、节点与编组，杜绝并发解散产生空 ID 节点或悬空 group_id
const getCanvasSnapshotSQL = `
SELECT
	'project', p.id, '', p.name, '', 0, 0, '', '', 0, '',
	p.viewport_x, p.viewport_y, p.viewport_zoom, 0.0, 0,
	p.created_at, p.updated_at, p.pinned_at, 0
FROM projects p
WHERE p.id = ?
UNION ALL
SELECT
	'node', n.id, n.project_id, n.name, n.type, n.name_is_auto, n.type_locked,
	COALESCE(n.current_asset_id, ''), COALESCE(n.selected_version_id, ''), n.next_version_number,
	COALESCE(cn.group_id, ''),
	cn.x, cn.y, cn.width, cn.height, cn.z_index,
	0, 0, NULL, cn.rowid
FROM canvas_nodes cn
JOIN nodes n ON n.id = cn.node_id AND n.project_id = cn.project_id
WHERE cn.project_id = ?
UNION ALL
SELECT
	'group', g.id, g.project_id, g.name, g.color, g.name_is_auto, 0,
	'', '', 0, '',
	0.0, 0.0, 0.0, 0.0, g.z_index,
	g.created_at, g.updated_at, NULL, g.rowid
FROM canvas_groups g
WHERE g.project_id = ?
`

type canvasNodeSnapshotRow struct {
	canvasNode CanvasNode
	rowID      int64
}

type canvasGroupSnapshotRow struct {
	group CanvasGroup
	rowID int64
}

func (service *Service) GetCanvas(ctx context.Context, id string) (Canvas, error) {
	rows, err := service.store.Query(ctx, getCanvasSnapshotSQL, id, id, id)
	if err != nil {
		return Canvas{}, err
	}
	var (
		projectRecord Project
		projectFound  bool
		nodeRows      []canvasNodeSnapshotRow
		groupRows     []canvasGroupSnapshotRow
	)
	for _, row := range rows.Values {
		if len(row) != 20 {
			return Canvas{}, fmt.Errorf("project: expected 20 canvas snapshot columns, got %d", len(row))
		}
		rowKind, ok := row[0].(string)
		if !ok {
			return Canvas{}, errors.New("project: canvas snapshot row kind has unexpected type")
		}
		switch rowKind {
		case "project":
			projectRecord, err = projectFromRow([]any{row[1], row[3], row[11], row[12], row[13], row[16], row[17], row[18]})
			if err != nil {
				return Canvas{}, err
			}
			projectFound = true
		case "node":
			entry, parseErr := canvasNodeSnapshotFromRow(row)
			if parseErr != nil {
				return Canvas{}, parseErr
			}
			nodeRows = append(nodeRows, entry)
		case "group":
			entry, parseErr := canvasGroupSnapshotFromRow(row)
			if parseErr != nil {
				return Canvas{}, parseErr
			}
			groupRows = append(groupRows, entry)
		default:
			return Canvas{}, fmt.Errorf("project: unexpected canvas snapshot row kind %q", rowKind)
		}
	}
	if !projectFound {
		return Canvas{}, fmt.Errorf("%w: %s", ErrProjectNotFound, id)
	}
	slices.SortFunc(nodeRows, func(left, right canvasNodeSnapshotRow) int {
		if left.canvasNode.ZIndex != right.canvasNode.ZIndex {
			return compareInt(left.canvasNode.ZIndex, right.canvasNode.ZIndex)
		}
		return compareInt64(left.rowID, right.rowID)
	})
	slices.SortFunc(groupRows, func(left, right canvasGroupSnapshotRow) int {
		if left.group.ZIndex != right.group.ZIndex {
			return compareInt(left.group.ZIndex, right.group.ZIndex)
		}
		return compareInt64(left.rowID, right.rowID)
	})
	baseNodes := make([]node.Node, len(nodeRows))
	for index, entry := range nodeRows {
		baseNodes[index] = entry.canvasNode.Node
	}
	enriched, err := service.nodes.EnrichNodeSummaries(ctx, id, baseNodes)
	if err != nil {
		return Canvas{}, err
	}
	canvas := Canvas{
		Project: projectRecord,
		Nodes:   make([]CanvasNode, len(nodeRows)),
		Groups:  make([]CanvasGroup, len(groupRows)),
	}
	for index, entry := range nodeRows {
		value := entry.canvasNode
		value.Node = enriched[index]
		canvas.Nodes[index] = value
	}
	for index, entry := range groupRows {
		canvas.Groups[index] = entry.group
	}
	return canvas, nil
}

func canvasNodeSnapshotFromRow(row []any) (canvasNodeSnapshotRow, error) {
	id, err := rowString(row[1])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	projectID, err := rowString(row[2])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	name, err := rowString(row[3])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	kind, err := rowString(row[4])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	nameIsAuto, err := rowBool(row[5])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	typeLocked, err := rowBool(row[6])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	currentAssetID, err := rowString(row[7])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	selectedVersionID, err := rowString(row[8])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	nextVersionNumber, err := rowInt(row[9])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	groupID, err := rowString(row[10])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	x, err := rowFloat64(row[11])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	y, err := rowFloat64(row[12])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	width, err := rowFloat64(row[13])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	height, err := rowFloat64(row[14])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	zIndex, err := canvasZIndex(row[15])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	rowID, err := rowInt64(row[19])
	if err != nil {
		return canvasNodeSnapshotRow{}, err
	}
	return canvasNodeSnapshotRow{
		canvasNode: CanvasNode{
			Node: node.Node{
				ID:                id,
				ProjectID:         projectID,
				Type:              kind,
				Name:              name,
				NameIsAuto:        nameIsAuto,
				TypeLocked:        typeLocked,
				CurrentAssetID:    currentAssetID,
				SelectedVersionID: selectedVersionID,
				NextVersionNumber: nextVersionNumber,
			},
			X:       x,
			Y:       y,
			Width:   width,
			Height:  height,
			ZIndex:  zIndex,
			GroupID: groupID,
		},
		rowID: rowID,
	}, nil
}

func canvasGroupSnapshotFromRow(row []any) (canvasGroupSnapshotRow, error) {
	id, err := rowString(row[1])
	if err != nil {
		return canvasGroupSnapshotRow{}, err
	}
	projectID, err := rowString(row[2])
	if err != nil {
		return canvasGroupSnapshotRow{}, err
	}
	name, err := rowString(row[3])
	if err != nil {
		return canvasGroupSnapshotRow{}, err
	}
	color, err := rowString(row[4])
	if err != nil {
		return canvasGroupSnapshotRow{}, err
	}
	nameIsAuto, err := rowBool(row[5])
	if err != nil {
		return canvasGroupSnapshotRow{}, err
	}
	zIndex, err := canvasZIndex(row[15])
	if err != nil {
		return canvasGroupSnapshotRow{}, err
	}
	createdAt, err := rowInt64(row[16])
	if err != nil {
		return canvasGroupSnapshotRow{}, err
	}
	updatedAt, err := rowInt64(row[17])
	if err != nil {
		return canvasGroupSnapshotRow{}, err
	}
	rowID, err := rowInt64(row[19])
	if err != nil {
		return canvasGroupSnapshotRow{}, err
	}
	return canvasGroupSnapshotRow{
		group: CanvasGroup{
			ID:         id,
			ProjectID:  projectID,
			Name:       name,
			NameIsAuto: nameIsAuto,
			Color:      color,
			ZIndex:     zIndex,
			CreatedAt:  createdAt,
			UpdatedAt:  updatedAt,
		},
		rowID: rowID,
	}, nil
}

func (service *Service) GetCanvasPositions(ctx context.Context, projectID string, nodeIDs []string) ([]Position, error) {
	positions := []Position{}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		return platform.EachIDBatch(uniqueCanvasIDs(nodeIDs), func(batch []string) error {
			args := []any{projectID}
			for _, id := range batch {
				args = append(args, id)
			}
			rows, err := service.store.Query(ctx, `SELECT node_id,x,y,z_index FROM canvas_nodes
				WHERE project_id=? AND node_id IN (`+platform.SQLPlaceholders(len(batch))+`)`, args...)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				zIndex, err := canvasZIndex(row[3])
				if err != nil {
					return err
				}
				positions = append(positions, Position{ID: row[0].(string), X: row[1].(float64), Y: row[2].(float64), ZIndex: zIndex})
			}
			return nil
		})
	})
	return positions, err
}

func (service *Service) GetCanvasLayouts(ctx context.Context, projectID string, nodeIDs []string) ([]NodeLayout, error) {
	layouts := []NodeLayout{}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		return platform.EachIDBatch(uniqueCanvasIDs(nodeIDs), func(batch []string) error {
			args := []any{projectID}
			for _, id := range batch {
				args = append(args, id)
			}
			rows, err := service.store.Query(ctx, `SELECT node_id,x,y,width,height,z_index FROM canvas_nodes
				WHERE project_id=? AND node_id IN (`+platform.SQLPlaceholders(len(batch))+`)`, args...)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				zIndex, err := canvasZIndex(row[5])
				if err != nil {
					return err
				}
				layouts = append(layouts, NodeLayout{
					ID:     row[0].(string),
					X:      row[1].(float64),
					Y:      row[2].(float64),
					Width:  row[3].(float64),
					Height: row[4].(float64),
					ZIndex: zIndex,
				})
			}
			return nil
		})
	})
	return layouts, err
}

func (service *Service) UpdateNodeLayout(ctx context.Context, projectID string, layout NodeLayoutUpdate) error {
	_, _, _, err := service.UpdateNodeLayoutCaptured(ctx, projectID, layout)
	return err
}

// UpdateNodeLayoutCaptured 在单一写作用域内按节点当前类型校验边界并原子更新单节点布局，保持 z_index 不变
func (service *Service) UpdateNodeLayoutCaptured(ctx context.Context, projectID string, layout NodeLayoutUpdate) (before, after NodeLayoutUpdate, changed bool, err error) {
	return service.applyNodeLayoutCaptured(ctx, projectID, layout, func(nodeType string) error {
		if !isValidCanvasLayoutForKind(nodeType, layout.Width, layout.Height) {
			return platform.NewAppError("invalid_canvas_layout", nil)
		}
		return nil
	})
}

// RestoreNodeLayoutCaptured 供项目撤销/重做使用，仅校验有限且宽高合法以兼容跨类型切换后的历史尺寸回放
func (service *Service) RestoreNodeLayoutCaptured(ctx context.Context, projectID string, layout NodeLayoutUpdate) (before, after NodeLayoutUpdate, changed bool, err error) {
	if layout.Width <= 0 || layout.Height < 0 {
		return NodeLayoutUpdate{}, NodeLayoutUpdate{}, false, platform.NewAppError("invalid_canvas_layout", nil)
	}
	return service.applyNodeLayoutCaptured(ctx, projectID, layout, nil)
}

func (service *Service) applyNodeLayoutCaptured(ctx context.Context, projectID string, layout NodeLayoutUpdate, validate func(nodeType string) error) (before, after NodeLayoutUpdate, changed bool, err error) {
	if !isFiniteFloat(layout.X) || !isFiniteFloat(layout.Y) || !isFiniteFloat(layout.Width) || !isFiniteFloat(layout.Height) {
		return NodeLayoutUpdate{}, NodeLayoutUpdate{}, false, platform.NewAppError("invalid_canvas_layout", nil)
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, `SELECT c.x,c.y,c.width,c.height,n.type
			FROM canvas_nodes c JOIN nodes n ON n.id=c.node_id
			WHERE c.project_id=? AND c.node_id=?`, projectID, layout.ID)
		if err != nil {
			return err
		}
		if len(rows.Values) == 0 {
			return nil
		}
		row := rows.Values[0]
		previous := NodeLayoutUpdate{
			ID:     layout.ID,
			X:      row[0].(float64),
			Y:      row[1].(float64),
			Width:  row[2].(float64),
			Height: row[3].(float64),
		}
		kind := row[4].(string)
		if validate != nil {
			if err := validate(kind); err != nil {
				return err
			}
		}
		if previous == layout {
			return nil
		}
		results, err := service.store.Transaction(ctx, []sqlite.Statement{
			{
				SQL:  "UPDATE canvas_nodes SET x=?,y=?,width=?,height=? WHERE project_id=? AND node_id=?",
				Args: []any{layout.X, layout.Y, layout.Width, layout.Height, projectID, layout.ID},
			},
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli()),
		})
		if err != nil {
			return err
		}
		if len(results) > 0 && results[0].Changes > 0 {
			before = previous
			after = layout
			changed = true
		}
		return nil
	})
	if err != nil || !changed {
		return NodeLayoutUpdate{}, NodeLayoutUpdate{}, false, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.CanvasLayoutResource,
		ID:       projectID,
		Kind:     "updated",
		Layout:   &platform.CanvasLayoutChange{NodeIDs: []string{layout.ID}},
	})
	return before, after, true, nil
}

func isFiniteFloat(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0)
}

func isValidCanvasLayoutForKind(kind string, width, height float64) bool {
	if width > maxCanvasNodeWidth {
		return false
	}
	switch kind {
	case "image", "video":
		return width >= minMediaNodeWidth && height > 0
	case "audio":
		return width >= minAudioNodeWidth && height == defaultAudioNodeHeight
	case "text":
		return width >= minTextNodeWidth && (height == defaultTextNodeHeight || (height >= minTextNodeHeight && height <= maxTextNodeHeight))
	default:
		return false
	}
}

func (service *Service) UpdateNodePositions(ctx context.Context, projectID string, positions []Position) error {
	_, _, err := service.UpdateNodePositionsCaptured(ctx, projectID, positions)
	return err
}

// UpdateNodePositionsCaptured 在单一写作用域内返回实际发生位置或叠放层级变化的存活节点前后坐标
func (service *Service) UpdateNodePositionsCaptured(ctx context.Context, projectID string, positions []Position) (before, after []Position, err error) {
	var changedNodeIDs []string
	before = []Position{}
	after = []Position{}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if len(positions) == 0 {
			return nil
		}
		targets := make([]Position, 0, len(positions))
		targetIndex := make(map[string]int, len(positions))
		for _, position := range positions {
			if index, exists := targetIndex[position.ID]; exists {
				targets[index] = position
				continue
			}
			targetIndex[position.ID] = len(targets)
			targets = append(targets, position)
		}
		ids := make([]string, 0, len(targets))
		for _, position := range targets {
			ids = append(ids, position.ID)
		}
		current, err := service.GetCanvasPositions(ctx, projectID, ids)
		if err != nil {
			return err
		}
		currentByID := make(map[string]Position, len(current))
		for _, position := range current {
			currentByID[position.ID] = position
		}
		changed := make([]Position, 0, len(targets))
		beforeByID := make(map[string]Position, len(targets))
		for _, position := range targets {
			previous, exists := currentByID[position.ID]
			if !exists || (previous.X == position.X && previous.Y == position.Y && previous.ZIndex == position.ZIndex) {
				continue
			}
			changed = append(changed, position)
			beforeByID[position.ID] = previous
		}
		if len(changed) == 0 {
			return nil
		}
		statements := make([]sqlite.Statement, 0, len(changed)+1)
		for _, value := range changed {
			statements = append(statements, sqlite.Statement{
				SQL:  "UPDATE canvas_nodes SET x=?,y=?,z_index=? WHERE project_id=? AND node_id=?",
				Args: []any{value.X, value.Y, value.ZIndex, projectID, value.ID},
			})
		}
		statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		results, err := service.store.Transaction(ctx, statements)
		if err != nil {
			return err
		}
		for index := range changed {
			if index < len(results) && results[index].Changes > 0 {
				changedNodeIDs = append(changedNodeIDs, changed[index].ID)
				before = append(before, beforeByID[changed[index].ID])
				after = append(after, changed[index])
			}
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	if len(changedNodeIDs) > 0 {
		service.changes.Publish(platform.Change{
			Resource: platform.CanvasLayoutResource,
			ID:       projectID,
			Kind:     "updated",
			Layout:   &platform.CanvasLayoutChange{NodeIDs: uniqueCanvasIDs(changedNodeIDs)},
		})
	}
	return before, after, nil
}

func (service *Service) nextCanvasZIndex(ctx context.Context, projectID string) (int, error) {
	rows, err := service.store.Query(ctx, "SELECT COALESCE(MAX(z_index), 0) + 1 FROM canvas_nodes WHERE project_id=?", projectID)
	if err != nil {
		return 0, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		return 0, fmt.Errorf("project: expected one next canvas z_index row")
	}
	return canvasZIndex(rows.Values[0][0])
}

func (service *Service) layoutStatement(projectID string, layout CanvasNode) sqlite.Statement {
	return sqlite.Statement{
		SQL:  "INSERT INTO canvas_nodes(node_id,project_id,x,y,width,height,z_index,group_id) VALUES(?,?,?,?,?,?,?,NULLIF(?,''))",
		Args: []any{layout.Node.ID, projectID, layout.X, layout.Y, layout.Width, layout.Height, layout.ZIndex, layout.GroupID},
	}
}

func (service *Service) publishCanvas(projectID string) {
	service.changes.Publish(platform.Change{Resource: platform.ProjectResource, ID: projectID, Kind: "canvas-updated"})
}

func validateCanvasPosition(positionX, positionY float64) error {
	if math.IsNaN(positionX) || math.IsInf(positionX, 0) ||
		math.IsNaN(positionY) || math.IsInf(positionY, 0) {
		return platform.NewAppError("invalid_canvas_position", nil)
	}
	return nil
}

func canvasZIndex(value any) (int, error) {
	zIndex, ok := value.(int64)
	if !ok {
		return 0, fmt.Errorf("project: stored canvas z_index has type %T", value)
	}
	converted := int(zIndex)
	if int64(converted) != zIndex {
		return 0, fmt.Errorf("project: stored canvas z_index %d is out of range", zIndex)
	}
	return converted, nil
}

func uniqueCanvasIDs(values []string) []string {
	unique := make([]string, 0, len(values))
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		unique = append(unique, value)
	}
	return unique
}
