package project

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type RestoreCanvasNode struct {
	CanvasNode
	Versions []node.NodeVersion `json:"versions"`
}

type RestoreCanvasSnapshot struct {
	Nodes      []RestoreCanvasNode             `json:"nodes"`
	References []node.DeletedReferenceSnapshot `json:"references"`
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
				return platform.NewAppError("node_wrong_project", nil)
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
				layoutErr = platform.NewAppError("node_not_on_canvas", nil)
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
				return platform.NewAppError("node_wrong_project", nil)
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
		if len(statements) > 0 {
			statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		}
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

// 供节点创建撤销使用：在同一写作用域内检测节点是否已产出生成版本或生成成果，有成果时保留节点并返回 false
func (service *Service) DeleteCreatedCanvasNode(ctx context.Context, projectID, nodeID string) (bool, error) {
	if nodeID == "" {
		return false, nil
	}
	deleted := false
	var affected []string
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		record, operationErr := service.nodes.GetNode(ctx, nodeID)
		if operationErr != nil {
			return operationErr
		}
		if record.ProjectID != projectID {
			return platform.NewAppError("node_wrong_project", nil)
		}
		hasOutcomes, operationErr := service.nodes.HasGenerationOutcomes(ctx, nodeID)
		if operationErr != nil {
			return operationErr
		}
		if hasOutcomes {
			return nil
		}
		rows, operationErr := service.store.Query(ctx,
			"SELECT 1 FROM canvas_nodes WHERE project_id=? AND node_id=?", projectID, nodeID)
		if operationErr != nil {
			return operationErr
		}
		if len(rows.Values) == 0 {
			return platform.NewAppError("node_not_on_canvas", nil)
		}
		plan, operationErr := service.nodes.DeleteSelectionStatements(ctx, []string{nodeID}, nil)
		if operationErr != nil {
			return operationErr
		}
		statements := append([]sqlite.Statement{{
			SQL:  "DELETE FROM canvas_nodes WHERE project_id=? AND node_id=?",
			Args: []any{projectID, nodeID},
		}}, plan.Statements...)
		if len(statements) > 0 {
			statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		}
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		affected = plan.AffectedNodeIDs
		deleted = true
		return nil
	})
	if err != nil || !deleted {
		return deleted, err
	}
	batch := make([]platform.Change, 0, 2+len(affected))
	batch = append(batch,
		platform.Change{Resource: platform.ProjectResource, ID: projectID, Kind: "canvas-updated"},
		platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "deleted"},
	)
	for _, id := range affected {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
	}
	service.changes.PublishBatch(batch...)
	return true, nil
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
		if len(statements) > 0 {
			statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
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
