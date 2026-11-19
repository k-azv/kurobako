package node

import (
	"context"
	"fmt"
	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) listNodeReferences(ctx context.Context, targetID string) ([]NodeReference, error) {
	rows, err := service.store.Query(ctx, `SELECT
		nodes.id,nodes.type,COALESCE(nodes.current_asset_id,'')
		FROM node_references
		JOIN nodes ON nodes.id=source_node_id
		WHERE target_node_id=? ORDER BY source_node_id`, targetID)
	if err != nil {
		return nil, err
	}
	references := []NodeReference{}
	for _, row := range rows.Values {
		references = append(references, NodeReference{
			SourceNodeID:   row[0].(string),
			SourceType:     row[1].(string),
			CurrentAssetID: row[2].(string),
		})
	}
	return references, nil
}
func (service *Service) AddNodeReference(ctx context.Context, sourceID, targetID string) error {
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		source, err := service.GetNode(ctx, sourceID)
		if err != nil {
			return err
		}
		target, err := service.GetNode(ctx, targetID)
		if err != nil {
			return err
		}
		if sourceID == targetID || source.ProjectID != target.ProjectID {
			return fmt.Errorf("node: incompatible reference")
		}
		_, err = service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
			Args: []any{sourceID, targetID},
		}})
		return err
	})
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return err
}
func (service *Service) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	_, err := service.store.Transaction(ctx, []sqlite.Statement{{SQL: "DELETE FROM node_references WHERE source_node_id=? AND target_node_id=?", Args: []any{sourceID, targetID}}})
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return err
}
