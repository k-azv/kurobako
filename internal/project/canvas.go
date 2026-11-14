package project

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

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
type Canvas struct {
	Project Project      `json:"project"`
	Nodes   []CanvasNode `json:"nodes"`
}

func (service *Service) AttachNodes(nodeRecord *node.Service) { service.nodes = nodeRecord }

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
	table, err := service.store.Query(ctx, "PRAGMA table_info(canvas_nodes)")
	if err != nil {
		return nil, err
	}
	exists := false
	hasZIndex := false
	for _, row := range table.Values {
		exists = true
		if len(row) > 1 && row[1] == "z_index" {
			hasZIndex = true
		}
	}
	if !exists {
		return order, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(uniqueIDs)), ",")
	args := make([]any, len(uniqueIDs))
	for index, projectID := range uniqueIDs {
		args[index] = projectID
	}
	query := "SELECT project_id,node_id FROM canvas_nodes WHERE project_id IN (" + placeholders + ")"
	if hasZIndex {
		query += " ORDER BY project_id,z_index ASC,rowid ASC"
	} else {
		query += " ORDER BY project_id,rowid ASC"
	}
	rows, err := service.store.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		projectID := row[0].(string)
		order[projectID] = append(order[projectID], row[1].(string))
	}
	return order, nil
}

func CanvasMigrations() []platform.Migration {
	return []platform.Migration{
		{Version: 4, Statements: []sqlite.Statement{{SQL: `CREATE TABLE canvas_nodes(node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,project_id TEXT NOT NULL REFERENCES projects(id),x REAL NOT NULL,y REAL NOT NULL,width REAL NOT NULL,height REAL NOT NULL)`}}},
		{Version: 9, Statements: []sqlite.Statement{{SQL: `ALTER TABLE canvas_nodes ADD COLUMN z_index INTEGER NOT NULL DEFAULT 0`}}},
	}
}
func (service *Service) GetCanvas(ctx context.Context, id string) (Canvas, error) {
	projectRecord, operationErr := service.GetProject(ctx, id)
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
func (service *Service) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (value CanvasNode, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.GetProject(ctx, projectID); operationErr != nil {
			return operationErr
		}
		rows, operationErr := service.store.Query(ctx, "SELECT COALESCE(MAX(z_index), 0) + 1 FROM canvas_nodes WHERE project_id=?", projectID)
		if operationErr != nil {
			return operationErr
		}
		if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
			return fmt.Errorf("project: expected one next canvas z_index row")
		}
		zIndex, operationErr := canvasZIndex(rows.Values[0][0])
		if operationErr != nil {
			return operationErr
		}
		nodeRecord := node.NewNode(projectID, kind)
		statements, operationErr := service.nodes.CreateNodeStatements(nodeRecord)
		if operationErr != nil {
			return operationErr
		}
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: 224, Height: 126, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value)))
		return operationErr
	})
	if err == nil {
		service.publishCanvas(projectID)
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"})
	}
	return
}
func (service *Service) layoutStatement(projectID string, layout CanvasNode) sqlite.Statement {
	return sqlite.Statement{SQL: "INSERT INTO canvas_nodes(node_id,project_id,x,y,width,height,z_index) VALUES(?,?,?,?,?,?,?)", Args: []any{layout.Node.ID, projectID, layout.X, layout.Y, layout.Width, layout.Height, layout.ZIndex}}
}
func (service *Service) publishCanvas(projectID string) {
	service.changes.Publish(platform.Change{Resource: platform.ProjectResource, ID: projectID, Kind: "canvas-updated"})
}
func (service *Service) UpdateNodePositions(ctx context.Context, projectID string, positions []Position) error {
	statements := []sqlite.Statement{}
	for _, value := range positions {
		statements = append(statements, sqlite.Statement{SQL: "UPDATE canvas_nodes SET x=?,y=?,z_index=? WHERE project_id=? AND node_id=?", Args: []any{value.X, value.Y, value.ZIndex, projectID, value.ID}})
	}
	_, operationErr := service.store.Transaction(ctx, statements)
	if operationErr == nil {
		service.publishCanvas(projectID)
	}
	return operationErr
}
func (service *Service) DeleteCanvasNodes(ctx context.Context, projectID string, ids []string) (err error) {
	defer func() {
		if err == nil {
			service.publishCanvas(projectID)
			for _, id := range ids {
				service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "deleted"})
			}
		}
	}()
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		statements := []sqlite.Statement{}
		for _, id := range ids {
			nodeRecord, operationErr := service.nodes.GetNode(ctx, id)
			if operationErr != nil {
				return operationErr
			}
			if nodeRecord.ProjectID != projectID {
				return fmt.Errorf("project: node belongs to another project")
			}
			statements = append(statements, service.nodes.DeleteNodeStatements(id)...)
		}
		_, err := service.store.Transaction(ctx, statements)
		return err
	})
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
func (service *Service) RestoreCanvasNodes(ctx context.Context, projectID string, layouts []CanvasNode) (err error) {
	defer func() {
		if err == nil {
			service.publishCanvas(projectID)
			for _, layout := range layouts {
				service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: layout.Node.ID, Kind: "restored"})
			}
		}
	}()
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		statements := []sqlite.Statement{}
		for _, value := range layouts {
			if value.Node.ProjectID != projectID {
				return fmt.Errorf("project: node belongs to another project")
			}
			statements = append(statements, service.nodes.RestoreNodeStatements(value.Node)...)
			statements = append(statements, service.layoutStatement(projectID, value))
		}
		_, err := service.store.Transaction(ctx, statements)
		return err
	})
}
