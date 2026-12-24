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

type RedoDeleteCanvasSelectionRequest struct {
	Baselines  []node.RestoredNodeOutcomeBaseline
	References []node.DeletedReferenceSnapshot
}

type RedoDeleteSkipReason string

const (
	RedoDeleteSkipTargetsUnavailable RedoDeleteSkipReason = "targets_unavailable"
	RedoDeleteSkipNewOutputs         RedoDeleteSkipReason = "new_outputs"
	RedoDeleteSkipReferencesChanged  RedoDeleteSkipReason = "references_changed"
)

type RedoDeleteCanvasSelectionResult struct {
	Applied      bool
	SkipReason   RedoDeleteSkipReason
	Snapshot     RestoreCanvasSnapshot
	TargetNodeID string
}

func emptyRestoreSnapshot() RestoreCanvasSnapshot {
	return RestoreCanvasSnapshot{
		Nodes:      []RestoreCanvasNode{},
		References: []node.DeletedReferenceSnapshot{},
	}
}

func (service *Service) DeleteCanvasSelection(ctx context.Context, projectID string, ids []string, edges []node.DeletedReferenceSnapshot) (snapshot RestoreCanvasSnapshot, err error) {
	uniqueIDs := uniqueCanvasIDs(ids)
	var affected []string
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var operationErr error
		snapshot, affected, operationErr = service.deleteCanvasSelectionLocked(ctx, projectID, uniqueIDs, edges)
		return operationErr
	})
	if err != nil {
		return RestoreCanvasSnapshot{}, err
	}
	service.publishCanvasSelectionDeleted(projectID, uniqueIDs, affected)
	return snapshot, nil
}

func (service *Service) deleteCanvasSelectionLocked(ctx context.Context, projectID string, uniqueIDs []string, edges []node.DeletedReferenceSnapshot) (snapshot RestoreCanvasSnapshot, affected []string, err error) {
	snapshot = emptyRestoreSnapshot()
	for _, id := range uniqueIDs {
		record, operationErr := service.nodes.GetNode(ctx, id)
		if operationErr != nil {
			return RestoreCanvasSnapshot{}, nil, operationErr
		}
		if record.ProjectID != projectID {
			return RestoreCanvasSnapshot{}, nil, platform.NewAppError("node_wrong_project", nil)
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
			return RestoreCanvasSnapshot{}, nil, operationErr
		}
		for _, row := range rows.Values {
			nodeID, ok := row[0].(string)
			if !ok {
				return RestoreCanvasSnapshot{}, nil, fmt.Errorf("project: stored canvas node id has unexpected type")
			}
			layout := CanvasNode{X: row[1].(float64), Y: row[2].(float64), Width: row[3].(float64), Height: row[4].(float64)}
			layout.ZIndex, operationErr = canvasZIndex(row[5])
			if operationErr != nil {
				return RestoreCanvasSnapshot{}, nil, operationErr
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
			return RestoreCanvasSnapshot{}, nil, operationErr
		}
		target, operationErr := service.nodes.GetNode(ctx, edge.TargetNodeID)
		if operationErr != nil {
			return RestoreCanvasSnapshot{}, nil, operationErr
		}
		if source.ProjectID != projectID || target.ProjectID != projectID {
			return RestoreCanvasSnapshot{}, nil, platform.NewAppError("node_wrong_project", nil)
		}
	}
	plan, operationErr := service.nodes.DeleteSelectionStatements(ctx, uniqueIDs, edges)
	if operationErr != nil {
		return RestoreCanvasSnapshot{}, nil, operationErr
	}
	if layoutErr != nil {
		return RestoreCanvasSnapshot{}, nil, layoutErr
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
		return RestoreCanvasSnapshot{}, nil, operationErr
	}
	snapshot.References = plan.References
	deletedByID := make(map[string]node.DeletedNodeSnapshot, len(plan.DeletedNodes))
	for _, deleted := range plan.DeletedNodes {
		deletedByID[deleted.Node.ID] = deleted
	}
	for _, id := range uniqueIDs {
		deleted, ok := deletedByID[id]
		if !ok {
			return RestoreCanvasSnapshot{}, nil, fmt.Errorf("project: deleted node snapshot is missing")
		}
		layout := layouts[id]
		layout.Node = deleted.Node
		snapshot.Nodes = append(snapshot.Nodes, RestoreCanvasNode{
			CanvasNode: layout,
			Versions:   deleted.Versions,
		})
	}
	return snapshot, affected, nil
}

func (service *Service) publishCanvasSelectionDeleted(projectID string, deletedIDs, affected []string) {
	batch := make([]platform.Change, 0, 1+len(deletedIDs)+len(affected))
	batch = append(batch, platform.Change{Resource: platform.ProjectResource, ID: projectID, Kind: "canvas-updated"})
	for _, id := range deletedIDs {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: id, Kind: "deleted"})
	}
	for _, id := range affected {
		batch = append(batch, platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
	}
	service.changes.PublishBatch(batch...)
}

func (service *Service) DeleteCanvasNodes(ctx context.Context, projectID string, ids []string) error {
	_, err := service.DeleteCanvasSelection(ctx, projectID, ids, nil)
	return err
}

// DeleteCreatedCanvasNode 在写作用域内先校验生成成果守卫，再复用选区删除逻辑返回完整恢复快照
func (service *Service) DeleteCreatedCanvasNode(ctx context.Context, projectID, nodeID string) (snapshot RestoreCanvasSnapshot, deleted bool, err error) {
	if nodeID == "" {
		return emptyRestoreSnapshot(), false, nil
	}
	var affected []string
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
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
		capture, affectedIDs, operationErr := service.deleteCanvasSelectionLocked(ctx, projectID, []string{nodeID}, nil)
		if operationErr != nil {
			return operationErr
		}
		snapshot = capture
		affected = affectedIDs
		deleted = true
		return nil
	})
	if err != nil || !deleted {
		return emptyRestoreSnapshot(), deleted, err
	}
	service.publishCanvasSelectionDeleted(projectID, []string{nodeID}, affected)
	return snapshot, true, nil
}

// DeleteCreatedCanvasNodes 在单一写作用域内批量校验存活目标、任务锁与生成成果守卫后原子删除整批副本节点
func (service *Service) DeleteCreatedCanvasNodes(ctx context.Context, projectID string, nodeIDs []string) (snapshot RestoreCanvasSnapshot, skipReason RedoDeleteSkipReason, err error) {
	uniqueIDs := uniqueCanvasIDs(nodeIDs)
	if len(uniqueIDs) == 0 {
		return emptyRestoreSnapshot(), RedoDeleteSkipTargetsUnavailable, nil
	}
	var (
		liveIDs  []string
		affected []string
	)
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		liveIDs = make([]string, 0, len(uniqueIDs))
		for _, nodeID := range uniqueIDs {
			rows, queryErr := service.store.Query(ctx, `SELECT 1 FROM nodes n
				JOIN canvas_nodes c ON c.node_id=n.id
				WHERE n.id=? AND n.project_id=? AND c.project_id=?`, nodeID, projectID, projectID)
			if queryErr != nil {
				return queryErr
			}
			if len(rows.Values) == 0 {
				continue
			}
			liveIDs = append(liveIDs, nodeID)
		}
		if len(liveIDs) == 0 {
			skipReason = RedoDeleteSkipTargetsUnavailable
			return nil
		}
		if lockErr := service.nodes.EnsureNodesWritable(ctx, liveIDs); lockErr != nil {
			return lockErr
		}
		for _, nodeID := range liveIDs {
			hasOutcomes, outcomeErr := service.nodes.HasGenerationOutcomes(ctx, nodeID)
			if outcomeErr != nil {
				return outcomeErr
			}
			if hasOutcomes {
				skipReason = RedoDeleteSkipNewOutputs
				return nil
			}
		}
		capture, affectedIDs, deleteErr := service.deleteCanvasSelectionLocked(ctx, projectID, liveIDs, nil)
		if deleteErr != nil {
			return deleteErr
		}
		snapshot = capture
		affected = affectedIDs
		return nil
	})
	if err != nil || skipReason != "" {
		return emptyRestoreSnapshot(), skipReason, err
	}
	service.publishCanvasSelectionDeleted(projectID, liveIDs, affected)
	return snapshot, "", nil
}

func (service *Service) RestoreCanvasNodes(ctx context.Context, projectID string, snapshot RestoreCanvasSnapshot) (result node.RestoreNodesResult, err error) {
	return service.RestoreCanvasNodesWithOptions(ctx, projectID, snapshot, node.RestoreNodesOptions{})
}

func (service *Service) RestoreCanvasNodesWithOptions(ctx context.Context, projectID string, snapshot RestoreCanvasSnapshot, options node.RestoreNodesOptions) (result node.RestoreNodesResult, err error) {
	var layouts map[string]CanvasNode
	wrote := false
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
			ctx, projectID, snapshots, snapshot.References, options,
		)
		result = restoreResult
		if operationErr != nil {
			return operationErr
		}
		if len(result.RestoredNodeIDs) == 0 && len(result.RestoredReferences) == 0 {
			return nil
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
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		wrote = true
		return nil
	})
	if err != nil {
		return result, err
	}
	if !wrote {
		return result, nil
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

func (service *Service) RedoDeleteCanvasSelection(ctx context.Context, projectID string, request RedoDeleteCanvasSelectionRequest) (result RedoDeleteCanvasSelectionResult, err error) {
	result.Snapshot = emptyRestoreSnapshot()
	var (
		deletedIDs []string
		affected   []string
	)
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		baselines := make(map[string]node.RestoredNodeOutcomeBaseline, len(request.Baselines))
		orderedIDs := make([]string, 0, len(request.Baselines))
		for _, baseline := range request.Baselines {
			if baseline.NodeID == "" {
				continue
			}
			if _, exists := baselines[baseline.NodeID]; exists {
				continue
			}
			baselines[baseline.NodeID] = baseline
			orderedIDs = append(orderedIDs, baseline.NodeID)
		}
		liveBaselines := make(map[string]node.RestoredNodeOutcomeBaseline, len(orderedIDs))
		liveNodeIDs := make([]string, 0, len(orderedIDs))
		for _, nodeID := range orderedIDs {
			rows, queryErr := service.store.Query(ctx, `SELECT 1 FROM nodes n
				JOIN canvas_nodes c ON c.node_id=n.id
				WHERE n.id=? AND n.project_id=? AND c.project_id=?`, nodeID, projectID, projectID)
			if queryErr != nil {
				return queryErr
			}
			if len(rows.Values) == 0 {
				continue
			}
			liveNodeIDs = append(liveNodeIDs, nodeID)
			liveBaselines[nodeID] = baselines[nodeID]
		}

		slotCache := map[string]map[string]string{}
		currentSlots := func(targetID string) (map[string]string, error) {
			if slots, ok := slotCache[targetID]; ok {
				return slots, nil
			}
			target, loadErr := service.nodes.GetNode(ctx, targetID)
			if loadErr != nil {
				return nil, loadErr
			}
			slots := map[string]string{}
			if target.Config != nil {
				for _, slot := range target.Config.References {
					if slot.Kind != "node_reference" {
						continue
					}
					if _, exists := slots[slot.SourceNodeID]; !exists {
						slots[slot.SourceNodeID] = slot.ID
					}
				}
			}
			slotCache[targetID] = slots
			return slots, nil
		}

		expectedKeys := map[string]bool{}
		for _, reference := range request.References {
			if reference.SourceNodeID == "" || reference.TargetNodeID == "" {
				continue
			}
			expectedKeys[edgeIdentityKey(reference.SourceNodeID, reference.TargetNodeID, reference.SlotID)] = true
		}
		liveEdges := make([]node.DeletedReferenceSnapshot, 0, len(request.References))
		seenLiveEdges := map[string]bool{}
		for _, reference := range request.References {
			if reference.SourceNodeID == "" || reference.TargetNodeID == "" ||
				reference.SourceNodeID == reference.TargetNodeID {
				continue
			}
			pairKey := reference.SourceNodeID + "\x00" + reference.TargetNodeID
			if seenLiveEdges[pairKey] {
				continue
			}
			rows, queryErr := service.store.Query(ctx,
				"SELECT 1 FROM node_references WHERE source_node_id=? AND target_node_id=?",
				reference.SourceNodeID, reference.TargetNodeID)
			if queryErr != nil {
				return queryErr
			}
			if len(rows.Values) == 0 {
				continue
			}
			slots, slotsErr := currentSlots(reference.TargetNodeID)
			if slotsErr != nil {
				return slotsErr
			}
			currentSlotID, hasSlot := slots[reference.SourceNodeID]
			if !hasSlot || currentSlotID != reference.SlotID {
				continue
			}
			seenLiveEdges[pairKey] = true
			liveEdges = append(liveEdges, node.DeletedReferenceSnapshot{
				SourceNodeID: reference.SourceNodeID,
				TargetNodeID: reference.TargetNodeID,
				Role:         reference.Role,
				SlotIndex:    reference.SlotIndex,
				SlotID:       reference.SlotID,
			})
		}
		if len(liveNodeIDs) == 0 && len(liveEdges) == 0 {
			result.SkipReason = RedoDeleteSkipTargetsUnavailable
			return nil
		}

		if len(liveNodeIDs) > 0 {
			if lockErr := service.nodes.EnsureNodesWritable(ctx, liveNodeIDs); lockErr != nil {
				return lockErr
			}
			for _, nodeID := range liveNodeIDs {
				current, baselineErr := service.nodes.NodeOutcomeBaseline(ctx, nodeID)
				if baselineErr != nil {
					return baselineErr
				}
				if baselineHasNewOutputs(current, liveBaselines[nodeID]) {
					result.SkipReason = RedoDeleteSkipNewOutputs
					return nil
				}
			}
			placeholders := strings.TrimSuffix(strings.Repeat("?,", len(liveNodeIDs)), ",")
			args := make([]any, 0, len(liveNodeIDs)*2)
			for _, nodeID := range liveNodeIDs {
				args = append(args, nodeID)
			}
			for _, nodeID := range liveNodeIDs {
				args = append(args, nodeID)
			}
			rows, queryErr := service.store.Query(ctx, `SELECT source_node_id,target_node_id
				FROM node_references
				WHERE source_node_id IN (`+placeholders+`)
					OR target_node_id IN (`+placeholders+`)
				ORDER BY source_node_id,target_node_id`, args...)
			if queryErr != nil {
				return queryErr
			}
			for _, row := range rows.Values {
				sourceID, sourceOK := row[0].(string)
				targetID, targetOK := row[1].(string)
				if !sourceOK || !targetOK {
					return fmt.Errorf("project: stored reference has unexpected column types")
				}
				slots, slotsErr := currentSlots(targetID)
				if slotsErr != nil {
					return slotsErr
				}
				if !expectedKeys[edgeIdentityKey(sourceID, targetID, slots[sourceID])] {
					result.SkipReason = RedoDeleteSkipReferencesChanged
					return nil
				}
			}
		}

		capture, affectedIDs, deleteErr := service.deleteCanvasSelectionLocked(ctx, projectID, liveNodeIDs, liveEdges)
		if deleteErr != nil {
			return deleteErr
		}
		result.Applied = true
		result.Snapshot = capture
		if len(affectedIDs) > 0 {
			result.TargetNodeID = affectedIDs[0]
		}
		deletedIDs = liveNodeIDs
		affected = affectedIDs
		return nil
	})
	if err != nil {
		return result, err
	}
	if !result.Applied {
		return result, nil
	}
	service.publishCanvasSelectionDeleted(projectID, deletedIDs, affected)
	return result, nil
}

func edgeIdentityKey(sourceID, targetID, slotID string) string {
	return sourceID + "\x00" + targetID + "\x00" + slotID
}

func baselineHasNewOutputs(current, baseline node.RestoredNodeOutcomeBaseline) bool {
	if current.CurrentAssetID != baseline.CurrentAssetID ||
		current.SelectedVersionID != baseline.SelectedVersionID ||
		current.TextBody != baseline.TextBody {
		return true
	}
	return hasUnbaselinedItem(current.VersionIDs, baseline.VersionIDs) ||
		hasUnbaselinedItem(current.SucceededTaskIDs, baseline.SucceededTaskIDs)
}

func hasUnbaselinedItem(current, baseline []string) bool {
	allowed := make(map[string]bool, len(baseline))
	for _, value := range baseline {
		allowed[value] = true
	}
	for _, value := range current {
		if !allowed[value] {
			return true
		}
	}
	return false
}
