package project

import (
	"context"
	"fmt"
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
}
type Position struct {
	ID string  `json:"id"`
	X  float64 `json:"x"`
	Y  float64 `json:"y"`
}
type Canvas struct {
	Project Project      `json:"project"`
	Nodes   []CanvasNode `json:"nodes"`
}

func (service *Service) AttachNodes(nodeRecord *node.Service) { service.nodes = nodeRecord }
func CanvasMigrations() []platform.Migration {
	return []platform.Migration{{Version: 4, Statements: []sqlite.Statement{{SQL: `CREATE TABLE canvas_nodes(node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,project_id TEXT NOT NULL REFERENCES projects(id),x REAL NOT NULL,y REAL NOT NULL,width REAL NOT NULL,height REAL NOT NULL)`}}}}
}
func (service *Service) GetCanvas(ctx context.Context, id string) (Canvas, error) {
	projectRecord, operationErr := service.GetProject(ctx, id)
	if operationErr != nil {
		return Canvas{}, operationErr
	}
	rows, operationErr := service.store.Query(ctx, "SELECT node_id,x,y,width,height FROM canvas_nodes WHERE project_id=? ORDER BY rowid", id)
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
		canvas.Nodes = append(canvas.Nodes, CanvasNode{byID[layout[0].(string)], layout[1].(float64), layout[2].(float64), layout[3].(float64), layout[4].(float64)})
	}
	return canvas, nil
}
func (service *Service) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (value CanvasNode, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, operationErr := service.GetProject(ctx, projectID); operationErr != nil {
			return operationErr
		}
		nodeRecord := node.NewNode(projectID, kind)
		statements, operationErr := service.nodes.CreateNodeStatements(nodeRecord)
		if operationErr != nil {
			return operationErr
		}
		value = CanvasNode{nodeRecord, positionX, positionY, 280, 200}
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
	return sqlite.Statement{SQL: "INSERT INTO canvas_nodes VALUES(?,?,?,?,?,?)", Args: []any{layout.Node.ID, projectID, layout.X, layout.Y, layout.Width, layout.Height}}
}
func (service *Service) publishCanvas(projectID string) {
	service.changes.Publish(platform.Change{Resource: platform.ProjectResource, ID: projectID, Kind: "canvas-updated"})
}
func (service *Service) UpdateNodePositions(ctx context.Context, projectID string, positions []Position) error {
	statements := []sqlite.Statement{}
	for _, value := range positions {
		statements = append(statements, sqlite.Statement{SQL: "UPDATE canvas_nodes SET x=?,y=? WHERE project_id=? AND node_id=?", Args: []any{value.X, value.Y, projectID, value.ID}})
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
