package project

import (
	"context"
	"fmt"
	"math"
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
	Node   node.Node `json:"node"`
	X      float64   `json:"x"`
	Y      float64   `json:"y"`
	Width  float64   `json:"width"`
	Height float64   `json:"height"`
	ZIndex int       `json:"z_index"`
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

// NodeLayoutUpdate 不含 z_index，确保单节点缩放或恢复不会改变叠放层级
type NodeLayoutUpdate struct {
	ID     string  `json:"id"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type Canvas struct {
	Project Project      `json:"project"`
	Nodes   []CanvasNode `json:"nodes"`
}

func CanvasMigrations() []platform.Migration {
	return []platform.Migration{{
		Version: 6,
		Statements: []sqlite.Statement{
			{SQL: `CREATE TABLE canvas_nodes(
				node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
				project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
				x REAL NOT NULL,
				y REAL NOT NULL,
				width REAL NOT NULL,
				height REAL NOT NULL,
				z_index INTEGER NOT NULL DEFAULT 0
			)`},
			{SQL: `CREATE INDEX canvas_nodes_project_z ON canvas_nodes(project_id,z_index ASC)`},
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

func (service *Service) GetCanvas(ctx context.Context, id string) (Canvas, error) {
	projectRecord, operationErr := service.getProjectRow(ctx, id)
	if operationErr != nil {
		return Canvas{}, operationErr
	}
	rows, operationErr := service.store.Query(ctx, "SELECT node_id,x,y,width,height,z_index FROM canvas_nodes WHERE project_id=? ORDER BY z_index ASC, rowid ASC", id)
	if operationErr != nil {
		return Canvas{}, operationErr
	}
	summaries, operationErr := service.nodes.ListProjectNodeSummaries(ctx, id)
	if operationErr != nil {
		return Canvas{}, operationErr
	}
	byID := map[string]node.Node{}
	for _, summary := range summaries {
		byID[summary.ID] = summary
	}
	canvas := Canvas{Project: projectRecord, Nodes: []CanvasNode{}}
	for _, layout := range rows.Values {
		value := CanvasNode{
			Node:   byID[layout[0].(string)],
			X:      layout[1].(float64),
			Y:      layout[2].(float64),
			Width:  layout[3].(float64),
			Height: layout[4].(float64),
		}
		value.ZIndex, operationErr = canvasZIndex(layout[5])
		if operationErr != nil {
			return Canvas{}, operationErr
		}
		canvas.Nodes = append(canvas.Nodes, value)
	}
	return canvas, nil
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
	return sqlite.Statement{SQL: "INSERT INTO canvas_nodes(node_id,project_id,x,y,width,height,z_index) VALUES(?,?,?,?,?,?,?)", Args: []any{layout.Node.ID, projectID, layout.X, layout.Y, layout.Width, layout.Height, layout.ZIndex}}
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
