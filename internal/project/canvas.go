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
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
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

// CreateCanvasNodeFromLibraryItem authorizes a library media item for
// projectID, reuses its immutable blob as a project asset, and places the node
// on the canvas in one transaction.
func (service *Service) CreateCanvasNodeFromLibraryItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (value CanvasNode, err error) {
	assetCreated := false
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.GetProject(ctx, projectID); operationErr != nil {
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: 224, Height: 126, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value)))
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

// CreateCanvasNodeWithText creates a text node with its content and places it
// on the canvas in one transaction.
func (service *Service) CreateCanvasNodeWithText(ctx context.Context, projectID, textBody string, positionX, positionY float64) (value CanvasNode, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.GetProject(ctx, projectID); operationErr != nil {
			return operationErr
		}
		zIndex, operationErr := service.nextCanvasZIndex(ctx, projectID)
		if operationErr != nil {
			return operationErr
		}
		var statements []sqlite.Statement
		var nodeRecord node.Node
		nodeRecord, statements, _, operationErr = service.nodes.PrepareNodeWithTextStatements(ctx, projectID, textBody)
		if operationErr != nil {
			return operationErr
		}
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: 224, Height: 126, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value)))
		return operationErr
	})
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: value.Node.CurrentAssetID, Kind: "created"})
		service.publishCanvas(projectID)
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"})
	}
	return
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
	affected := []string{}
	defer func() {
		if err == nil {
			service.publishCanvas(projectID)
			for _, id := range ids {
				service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "deleted"})
			}
			for _, id := range affected {
				service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
			}
		}
	}()
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		for _, id := range ids {
			nodeRecord, operationErr := service.nodes.GetNode(ctx, id)
			if operationErr != nil {
				return operationErr
			}
			if nodeRecord.ProjectID != projectID {
				return fmt.Errorf("project: node belongs to another project")
			}
		}
		plan, operationErr := service.nodes.DeleteNodesStatements(ctx, ids)
		if operationErr != nil {
			return operationErr
		}
		affected = plan.AffectedNodeIDs
		_, operationErr = service.store.Transaction(ctx, plan.Statements)
		return operationErr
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
