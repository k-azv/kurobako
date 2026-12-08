package project

import (
	"context"
	"fmt"
	"io"
	"math"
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

type RestoreCanvasNode struct {
	CanvasNode
	Versions []node.NodeVersion `json:"versions"`
}

type RestoreCanvasSnapshot struct {
	Nodes      []RestoreCanvasNode             `json:"nodes"`
	References []node.DeletedReferenceSnapshot `json:"references"`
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
func (service *Service) CreateCanvasNode(ctx context.Context, projectID, kind string, positionX, positionY float64) (value CanvasNode, err error) {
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
		nodeRecord, statements, operationErr = service.nodes.PrepareNewNodeStatements(ctx, projectID, kind)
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

func (service *Service) CreateCanvasNodeFromAsset(ctx context.Context, projectID, assetID string, positionX, positionY float64) (value CanvasNode, err error) {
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
		nodeRecord, statements, operationErr = service.nodes.PrepareNodeFromAssetStatements(ctx, projectID, assetID)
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

func (service *Service) CreateCanvasNodeFromLibraryTextItem(ctx context.Context, projectID, itemID string, positionX, positionY float64) (value CanvasNode, err error) {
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
		var assetID string
		nodeRecord, statements, assetID, operationErr = service.nodes.PrepareNodeFromLibraryTextItemStatements(ctx, projectID, itemID)
		if operationErr != nil {
			return operationErr
		}
		if assetID == "" {
			return fmt.Errorf("project: library text node is missing its asset")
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

func (service *Service) CreateCanvasNodeWithText(ctx context.Context, projectID, textBody string, positionX, positionY float64) (value CanvasNode, err error) {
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: 224, Height: 126, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value)))
		return operationErr
	})
	if err != nil {
		return CanvasNode{}, err
	}
	prepared.Commit()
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
		value = CanvasNode{Node: nodeRecord, X: positionX, Y: positionY, Width: 224, Height: 126, ZIndex: zIndex}
		_, operationErr = service.store.Transaction(ctx, append(statements, service.layoutStatement(projectID, value)))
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

func validateCanvasPosition(positionX, positionY float64) error {
	if math.IsNaN(positionX) || math.IsInf(positionX, 0) ||
		math.IsNaN(positionY) || math.IsInf(positionY, 0) {
		return fmt.Errorf("project: invalid canvas position")
	}
	return nil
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

func (service *Service) UpdateNodePositions(ctx context.Context, projectID string, positions []Position) error {
	statements := []sqlite.Statement{}
	for _, value := range positions {
		statements = append(statements, sqlite.Statement{SQL: "UPDATE canvas_nodes SET x=?,y=?,z_index=? WHERE project_id=? AND node_id=?", Args: []any{value.X, value.Y, value.ZIndex, projectID, value.ID}})
	}
	results, err := service.store.Transaction(ctx, statements)
	if err != nil {
		return err
	}
	var nodeIDs []string
	for index, result := range results {
		if result.Changes > 0 {
			nodeIDs = append(nodeIDs, positions[index].ID)
		}
	}
	if len(nodeIDs) > 0 {
		service.changes.Publish(platform.Change{
			Resource: platform.CanvasLayoutResource,
			ID:       projectID,
			Kind:     "updated",
			Layout:   &platform.CanvasLayoutChange{NodeIDs: uniqueCanvasIDs(nodeIDs)},
		})
	}
	return nil
}

func (service *Service) DeleteCanvasSelection(ctx context.Context, projectID string, ids []string, edges []node.DeletedReferenceSnapshot) (snapshot RestoreCanvasSnapshot, err error) {
	snapshot = RestoreCanvasSnapshot{
		Nodes:      []RestoreCanvasNode{},
		References: []node.DeletedReferenceSnapshot{},
	}
	uniqueIDs := uniqueCanvasIDs(ids)
	var affected []string
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		for _, id := range uniqueIDs {
			record, operationErr := service.nodes.GetNode(ctx, id)
			if operationErr != nil {
				return operationErr
			}
			if record.ProjectID != projectID {
				return fmt.Errorf("project: node belongs to another project")
			}
		}
		layouts := map[string]CanvasNode{}
		var layoutErr error
		if len(uniqueIDs) > 0 {
			placeholders := strings.TrimSuffix(strings.Repeat("?,", len(uniqueIDs)), ",")
			args := make([]any, 0, len(uniqueIDs)+1)
			args = append(args, projectID)
			for _, id := range uniqueIDs {
				args = append(args, id)
			}
			rows, operationErr := service.store.Query(ctx, `SELECT node_id,x,y,width,height,z_index
				FROM canvas_nodes WHERE project_id=? AND node_id IN (`+placeholders+`)`, args...)
			if operationErr != nil {
				return operationErr
			}
			for _, row := range rows.Values {
				nodeID, ok := row[0].(string)
				if !ok {
					return fmt.Errorf("project: stored canvas node id has unexpected type")
				}
				layout := CanvasNode{X: row[1].(float64), Y: row[2].(float64), Width: row[3].(float64), Height: row[4].(float64)}
				layout.ZIndex, operationErr = canvasZIndex(row[5])
				if operationErr != nil {
					return operationErr
				}
				layouts[nodeID] = layout
			}
			if len(layouts) != len(uniqueIDs) {
				layoutErr = fmt.Errorf("project: node is not on the canvas")
			}
		}
		for _, edge := range edges {
			source, operationErr := service.nodes.GetNode(ctx, edge.SourceNodeID)
			if operationErr != nil {
				return operationErr
			}
			target, operationErr := service.nodes.GetNode(ctx, edge.TargetNodeID)
			if operationErr != nil {
				return operationErr
			}
			if source.ProjectID != projectID || target.ProjectID != projectID {
				return fmt.Errorf("project: node belongs to another project")
			}
		}
		plan, operationErr := service.nodes.DeleteSelectionStatements(ctx, uniqueIDs, edges)
		if operationErr != nil {
			return operationErr
		}
		if layoutErr != nil {
			return layoutErr
		}
		affected = plan.AffectedNodeIDs
		statements := make([]sqlite.Statement, 0, len(uniqueIDs)+len(plan.Statements))
		for _, id := range uniqueIDs {
			statements = append(statements, sqlite.Statement{
				SQL:  "DELETE FROM canvas_nodes WHERE project_id=? AND node_id=?",
				Args: []any{projectID, id},
			})
		}
		statements = append(statements, plan.Statements...)
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		snapshot.References = plan.References
		deletedByID := make(map[string]node.DeletedNodeSnapshot, len(plan.DeletedNodes))
		for _, deleted := range plan.DeletedNodes {
			deletedByID[deleted.Node.ID] = deleted
		}
		for _, id := range uniqueIDs {
			deleted, ok := deletedByID[id]
			if !ok {
				return fmt.Errorf("project: deleted node snapshot is missing")
			}
			layout := layouts[id]
			layout.Node = deleted.Node
			snapshot.Nodes = append(snapshot.Nodes, RestoreCanvasNode{
				CanvasNode: layout,
				Versions:   deleted.Versions,
			})
		}
		return nil
	})
	if err != nil {
		return RestoreCanvasSnapshot{}, err
	}
	batch := make([]platform.Change, 0, 1+len(uniqueIDs)+len(affected))
	batch = append(batch, platform.Change{Resource: platform.ProjectResource, ID: projectID, Kind: "canvas-updated"})
	for _, id := range uniqueIDs {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: id, Kind: "deleted"})
	}
	for _, id := range affected {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
	}
	service.changes.PublishBatch(batch...)
	return snapshot, nil
}

func (service *Service) DeleteCanvasNodes(ctx context.Context, projectID string, ids []string) error {
	_, err := service.DeleteCanvasSelection(ctx, projectID, ids, nil)
	return err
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

func (service *Service) RestoreCanvasNodes(ctx context.Context, projectID string, snapshot RestoreCanvasSnapshot) (result node.RestoreNodesResult, err error) {
	var layouts map[string]CanvasNode
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		snapshots := make([]node.DeletedNodeSnapshot, 0, len(snapshot.Nodes))
		layouts = make(map[string]CanvasNode, len(snapshot.Nodes))
		for _, entry := range snapshot.Nodes {
			snapshots = append(snapshots, node.DeletedNodeSnapshot{
				Node: entry.Node, Versions: entry.Versions,
			})
			layouts[entry.Node.ID] = entry.CanvasNode
		}
		statements, restoreResult, operationErr := service.nodes.RestoreNodesStatements(
			ctx, projectID, snapshots, snapshot.References,
		)
		result = restoreResult
		if operationErr != nil {
			return operationErr
		}
		for _, id := range result.RestoredNodeIDs {
			layout, ok := layouts[id]
			if !ok {
				return fmt.Errorf("project: restored node is missing its canvas layout")
			}
			statements = append(statements, service.layoutStatement(projectID, layout))
		}
		_, operationErr = service.store.Transaction(ctx, statements)
		return operationErr
	})
	if err != nil {
		return result, err
	}
	batch := make([]platform.Change, 0, 1+len(result.RestoredNodeIDs)+len(result.UpdatedNodeIDs))
	batch = append(batch, platform.Change{Resource: platform.ProjectResource, ID: projectID, Kind: "canvas-updated"})
	for _, id := range result.RestoredNodeIDs {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: id, Kind: "restored"})
	}
	for _, id := range result.UpdatedNodeIDs {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
	}
	service.changes.PublishBatch(batch...)
	return result, nil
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
