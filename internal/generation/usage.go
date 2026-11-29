package generation

import (
	"context"
	"fmt"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

// AssetUsages reports task-frozen inputs and surviving version outputs as
// tier-one blockers.
func (service *Service) AssetUsages(ctx context.Context, assetID string) ([]asset.AssetUsage, error) {
	if service == nil || service.store == nil || assetID == "" {
		return []asset.AssetUsage{}, nil
	}
	usages := []asset.AssetUsage{}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, `SELECT task_id,slot_index,role
			FROM generation_task_inputs
			WHERE input_asset_id=? ORDER BY task_id,slot_index`, assetID)
		if err != nil {
			return err
		}
		type frozenInput struct {
			taskID string
			slot   int64
			role   string
		}
		inputs := make([]frozenInput, 0, len(rows.Values))
		taskIDs := make([]string, 0, len(rows.Values))
		for _, row := range rows.Values {
			if len(row) != 3 {
				return fmt.Errorf("generation: frozen input usage row has %d columns", len(row))
			}
			taskID, taskOK := row[0].(string)
			slot, slotOK := row[1].(int64)
			role, roleOK := row[2].(string)
			if !taskOK || !slotOK || !roleOK {
				return fmt.Errorf("generation: frozen input usage row has unexpected types")
			}
			inputs = append(inputs, frozenInput{taskID: taskID, slot: slot, role: role})
			taskIDs = append(taskIDs, taskID)
		}
		taskIDs = uniqueUsageIDs(taskIDs)
		tasks := make(map[string]string, len(taskIDs))
		err = platform.EachIDBatch(taskIDs, func(batch []string) error {
			args := make([]any, len(batch))
			for index, taskID := range batch {
				args[index] = taskID
			}
			rows, err := service.store.Query(ctx,
				`SELECT id,node_id,status FROM generation_tasks WHERE id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
				args...,
			)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				if len(row) != 3 {
					return fmt.Errorf("generation: task usage row has %d columns", len(row))
				}
				taskID, taskOK := row[0].(string)
				nodeID, nodeOK := row[1].(string)
				status, statusOK := row[2].(string)
				if !taskOK || !nodeOK || !statusOK {
					return fmt.Errorf("generation: task usage row has unexpected types")
				}
				if isNonTerminalTaskStatus(status) {
					tasks[taskID] = nodeID
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		for _, input := range inputs {
			nodeID, ok := tasks[input.taskID]
			if !ok {
				continue
			}
			usages = append(usages, asset.AssetUsage{
				Tier: asset.UsageTierBlocking, Kind: "generation_task_input",
				NodeID: nodeID, Location: fmt.Sprintf("task:%s:%d:%s", input.taskID, input.slot, input.role),
			})
		}

		rows, err = service.store.Query(ctx, `SELECT node_id,id,version_number
			FROM generation_versions WHERE output_asset_id=? ORDER BY node_id,version_number`, assetID)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			if len(row) != 3 {
				return fmt.Errorf("generation: version usage row has %d columns", len(row))
			}
			nodeID, nodeOK := row[0].(string)
			versionID, versionOK := row[1].(string)
			versionNumber, numberOK := row[2].(int64)
			if !nodeOK || !versionOK || !numberOK {
				return fmt.Errorf("generation: version usage row has unexpected types")
			}
			usages = append(usages, asset.AssetUsage{
				Tier: asset.UsageTierBlocking, Kind: "generation_version_output",
				NodeID:   nodeID,
				Location: fmt.Sprintf("version:%s:%d", versionID, versionNumber),
			})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return usages, nil
}

func uniqueUsageIDs(ids []string) []string {
	unique := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	return unique
}
