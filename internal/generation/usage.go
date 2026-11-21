package generation

import (
	"context"
	"fmt"

	"github.com/k-azv/kurobako/internal/asset"
)

// AssetUsages reports task-frozen inputs and surviving version outputs as
// tier-one blockers.
func (service *Service) AssetUsages(ctx context.Context, assetID string) ([]asset.AssetUsage, error) {
	if service == nil || service.store == nil || assetID == "" {
		return []asset.AssetUsage{}, nil
	}
	rows, err := service.store.Query(ctx, `SELECT
		inputs.task_id,inputs.slot_index,inputs.role,task.node_id
		FROM generation_task_inputs inputs
		JOIN generation_tasks task ON task.id=inputs.task_id
		WHERE inputs.input_asset_id=? AND task.status IN (`+nonTerminalStatusList()+`)
		ORDER BY inputs.task_id,inputs.slot_index`, assetID)
	if err != nil {
		return nil, err
	}
	usages := []asset.AssetUsage{}
	for _, row := range rows.Values {
		if len(row) != 4 {
			return nil, fmt.Errorf("generation: frozen input usage row has %d columns", len(row))
		}
		taskID, taskOK := row[0].(string)
		slot, slotOK := row[1].(int64)
		role, roleOK := row[2].(string)
		nodeID, nodeOK := row[3].(string)
		if !taskOK || !slotOK || !roleOK || !nodeOK {
			return nil, fmt.Errorf("generation: frozen input usage row has unexpected types")
		}
		usages = append(usages, asset.AssetUsage{
			Tier: asset.UsageTierBlocking, Kind: "generation_task_input",
			NodeID: nodeID, Location: fmt.Sprintf("task:%s:%d:%s", taskID, slot, role),
		})
	}
	rows, err = service.store.Query(ctx, `SELECT node_id,id,version_number
		FROM generation_versions WHERE output_asset_id=? ORDER BY node_id,version_number`, assetID)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		if len(row) != 3 {
			return nil, fmt.Errorf("generation: version usage row has %d columns", len(row))
		}
		nodeID, nodeOK := row[0].(string)
		versionID, versionOK := row[1].(string)
		versionNumber, numberOK := row[2].(int64)
		if !nodeOK || !versionOK || !numberOK {
			return nil, fmt.Errorf("generation: version usage row has unexpected types")
		}
		usages = append(usages, asset.AssetUsage{
			Tier: asset.UsageTierBlocking, Kind: "generation_version_output",
			NodeID:   nodeID,
			Location: fmt.Sprintf("version:%s:%d", versionID, versionNumber),
		})
	}
	return usages, nil
}
