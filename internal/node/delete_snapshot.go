package node

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
)

type DeletedReferenceSnapshot struct {
	SourceNodeID string `json:"source_node_id"`
	TargetNodeID string `json:"target_node_id"`
	Role         string `json:"role"`
	SlotIndex    int    `json:"slot_index"`
	SlotID       string `json:"slot_id,omitempty"`
}

type DeletedNodeSnapshot struct {
	Node     Node          `json:"node"`
	Versions []NodeVersion `json:"versions"`
}

type DeleteNodesResult struct {
	DeletedNodes    []DeletedNodeSnapshot      `json:"deleted_nodes"`
	References      []DeletedReferenceSnapshot `json:"references"`
	AffectedNodeIDs []string                   `json:"affected_node_ids"`
	RemovedAssetIDs []string                   `json:"-"`
	Statements      []sqlite.Statement         `json:"-"`
}

func (service *Service) DeleteSelectionStatements(ctx context.Context, nodeIDs []string, extraEdges []DeletedReferenceSnapshot) (result DeleteNodesResult, err error) {
	result = DeleteNodesResult{
		DeletedNodes:    []DeletedNodeSnapshot{},
		References:      []DeletedReferenceSnapshot{},
		AffectedNodeIDs: []string{},
		Statements:      []sqlite.Statement{},
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		uniqueIDs := uniqueStrings(nodeIDs)
		if len(uniqueIDs) == 0 && len(extraEdges) == 0 {
			return nil
		}
		if len(uniqueIDs) > 0 {
			if err := generation.EnsureNodesWritable(ctx, service.store, uniqueIDs); err != nil {
				return err
			}
		}
		deleted := make(map[string]bool, len(uniqueIDs))
		for _, id := range uniqueIDs {
			record, err := service.GetNode(ctx, id)
			if err != nil {
				return err
			}
			versionRows, err := generation.ListNodeVersionRows(ctx, service.store, id)
			if err != nil {
				return err
			}
			versions := make([]NodeVersion, 0, len(versionRows))
			for _, version := range versionRows {
				versions = append(versions, nodeVersionFromRow(version, record.SelectedVersionID))
			}
			result.DeletedNodes = append(result.DeletedNodes, DeletedNodeSnapshot{
				Node: record, Versions: versions,
			})
			deleted[id] = true
		}

		edgeKeys := map[string]bool{}
		addEdge := func(sourceID, targetID string) error {
			if sourceID == "" || targetID == "" || sourceID == targetID {
				return fmt.Errorf("node: invalid reference %q -> %q", sourceID, targetID)
			}
			key := sourceID + "\x00" + targetID
			if edgeKeys[key] {
				return nil
			}
			edgeKeys[key] = true
			result.References = append(result.References, DeletedReferenceSnapshot{
				SourceNodeID: sourceID,
				TargetNodeID: targetID,
				SlotIndex:    -1,
			})
			return nil
		}
		if len(uniqueIDs) > 0 {
			placeholders := strings.TrimSuffix(strings.Repeat("?,", len(uniqueIDs)), ",")
			args := make([]any, 0, len(uniqueIDs)*2)
			for _, id := range uniqueIDs {
				args = append(args, id)
			}
			for _, id := range uniqueIDs {
				args = append(args, id)
			}
			rows, err := service.store.Query(ctx, `SELECT source_node_id,target_node_id
				FROM node_references
				WHERE source_node_id IN (`+placeholders+`)
					OR target_node_id IN (`+placeholders+`)
				ORDER BY source_node_id,target_node_id`, args...)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				sourceID, sourceOK := row[0].(string)
				targetID, targetOK := row[1].(string)
				if !sourceOK || !targetOK {
					return fmt.Errorf("node: stored reference has unexpected column types")
				}
				if err := addEdge(sourceID, targetID); err != nil {
					return err
				}
			}
		}
		for _, edge := range extraEdges {
			if edge.SourceNodeID == "" || edge.TargetNodeID == "" || edge.SourceNodeID == edge.TargetNodeID {
				return fmt.Errorf("node: invalid reference %q -> %q", edge.SourceNodeID, edge.TargetNodeID)
			}
			key := edge.SourceNodeID + "\x00" + edge.TargetNodeID
			if edgeKeys[key] {
				continue
			}
			// 仅收录当前数据库真实存在的连线，避免重复删除空边并污染撤销快照
			edgeRows, err := service.store.Query(ctx,
				"SELECT 1 FROM node_references WHERE source_node_id=? AND target_node_id=?",
				edge.SourceNodeID, edge.TargetNodeID)
			if err != nil {
				return err
			}
			if len(edgeRows.Values) == 0 {
				continue
			}
			if err := addEdge(edge.SourceNodeID, edge.TargetNodeID); err != nil {
				return err
			}
		}

		type configState struct {
			config   storedNodeConfig
			revision int
			exists   bool
		}
		configs := map[string]configState{}
		loadConfig := func(targetID string) (configState, error) {
			if state, ok := configs[targetID]; ok {
				return state, nil
			}
			config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
			if err != nil {
				return configState{}, err
			}
			state := configState{config: config, revision: revision, exists: exists}
			configs[targetID] = state
			return state, nil
		}
		for index := range result.References {
			reference := &result.References[index]
			state, err := loadConfig(reference.TargetNodeID)
			if err != nil {
				return err
			}
			if !state.exists {
				continue
			}
			for slotIndex, slot := range state.config.References {
				if slot.Kind != "node_reference" || slot.SourceNodeID != reference.SourceNodeID {
					continue
				}
				reference.Role = slot.Role
				reference.SlotIndex = slotIndex
				reference.SlotID = slot.ID
				break
			}
		}

		statements := make([]sqlite.Statement, 0, len(result.References)+len(uniqueIDs)+2)
		for _, reference := range result.References {
			statements = append(statements, sqlite.Statement{
				SQL:  "DELETE FROM node_references WHERE source_node_id=? AND target_node_id=?",
				Args: []any{reference.SourceNodeID, reference.TargetNodeID},
			})
		}

		targetSources := map[string]map[string]bool{}
		for _, reference := range result.References {
			if deleted[reference.TargetNodeID] {
				continue
			}
			sources := targetSources[reference.TargetNodeID]
			if sources == nil {
				sources = map[string]bool{}
				targetSources[reference.TargetNodeID] = sources
			}
			sources[reference.SourceNodeID] = true
		}
		affected := make([]string, 0, len(targetSources))
		targetIDs := make([]string, 0, len(targetSources))
		for targetID := range targetSources {
			targetIDs = append(targetIDs, targetID)
		}
		sort.Strings(targetIDs)
		for _, targetID := range targetIDs {
			state, err := loadConfig(targetID)
			if err != nil {
				return err
			}
			if !state.exists {
				continue
			}
			sources := targetSources[targetID]
			filtered := make([]ReferenceSlot, 0, len(state.config.References))
			for _, slot := range state.config.References {
				if slot.Kind == "node_reference" && sources[slot.SourceNodeID] {
					continue
				}
				filtered = append(filtered, slot)
			}
			state.config.References = filtered
			configStatements, err := nodeConfigStatements(targetID, state.config, state.revision+1)
			if err != nil {
				return err
			}
			statements = append(statements, configStatements...)
			affected = append(affected, targetID)
		}

		if len(uniqueIDs) > 0 {
			for _, deletedNode := range result.DeletedNodes {
				if deletedNode.Node.CurrentAssetID != "" {
					result.RemovedAssetIDs = append(result.RemovedAssetIDs, deletedNode.Node.CurrentAssetID)
				}
			}
			placeholders := strings.TrimSuffix(strings.Repeat("?,", len(uniqueIDs)), ",")
			args := make([]any, len(uniqueIDs))
			for index, id := range uniqueIDs {
				args[index] = id
			}
			configAssetRows, err := service.store.Query(ctx,
				"SELECT asset_id FROM node_config_assets WHERE node_id IN ("+placeholders+")",
				args...)
			if err != nil {
				return err
			}
			for _, row := range configAssetRows.Values {
				assetID, ok := row[0].(string)
				if !ok {
					return fmt.Errorf("node: stored config asset id has unexpected column type")
				}
				result.RemovedAssetIDs = append(result.RemovedAssetIDs, assetID)
			}
			versionStatements, err := generation.DeleteNodeVersionStatements(ctx, uniqueIDs)
			if err != nil {
				return err
			}
			statements = append(statements, versionStatements...)
			statements = append(statements, sqlite.Statement{
				SQL:  "DELETE FROM nodes WHERE id IN (" + placeholders + ")",
				Args: args,
			})
		}
		result.AffectedNodeIDs = affected
		result.Statements = statements
		return nil
	})
	return result, err
}
