package asset

import (
	"context"
	"fmt"
	"sort"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

// DeleteAssetResult reports whether a project asset was removed or which
// usage tier blocked deletion.
type DeleteAssetResult struct {
	Deleted       bool         `json:"deleted"`
	BlockedTier   int          `json:"blocked_tier"`
	ScopeExpanded bool         `json:"scope_expanded"`
	Usages        []AssetUsage `json:"usages"`
}

func (service *Service) RegisterUsageChecker(coordinator UsageChecker) {
	service.mu.Lock()
	defer service.mu.Unlock()
	service.checkers = append(service.checkers, coordinator)
}

// AssetUsages aggregates tier-one node blockers and tier-two metadata inputs.
func (service *Service) AssetUsages(ctx context.Context, id string) ([]AssetUsage, error) {
	service.mu.RLock()
	checkers := append([]UsageChecker(nil), service.checkers...)
	service.mu.RUnlock()
	out := []AssetUsage{}
	for _, coordinator := range checkers {
		usages, err := coordinator.AssetUsages(ctx, id)
		if err != nil {
			return nil, err
		}
		out = append(out, usages...)
	}
	var metadataUsages []AssetUsage
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		type inputUsage struct {
			outputAssetID string
			projectID     string
			slotIndex     int64
			role          string
		}
		rows, err := service.store.Query(ctx, `SELECT
				output_asset_id,project_id,slot_index,role
			FROM asset_metadata_inputs
			WHERE input_asset_id=? AND removed=0
			ORDER BY output_asset_id,slot_index`, id)
		if err != nil {
			return err
		}
		inputs := make([]inputUsage, 0, len(rows.Values))
		outputIDs := make([]string, 0, len(rows.Values))
		for _, row := range rows.Values {
			if len(row) != 4 {
				return fmt.Errorf("asset: expected 4 metadata usage columns")
			}
			outputAssetID, outputOK := row[0].(string)
			projectID, projectOK := row[1].(string)
			slotIndex, slotOK := row[2].(int64)
			role, roleOK := row[3].(string)
			if !outputOK || !projectOK || !slotOK || !roleOK {
				return fmt.Errorf("asset: stored metadata usage has unexpected types")
			}
			inputs = append(inputs, inputUsage{
				outputAssetID: outputAssetID,
				projectID:     projectID,
				slotIndex:     slotIndex,
				role:          role,
			})
			outputIDs = append(outputIDs, outputAssetID)
		}
		outputIDs = uniqueAssetIDs(outputIDs)
		metadata := make(map[string]bool, len(outputIDs))
		err = platform.EachIDBatch(outputIDs, func(batch []string) error {
			args := make([]any, len(batch))
			for index, outputID := range batch {
				args[index] = outputID
			}
			rows, err := service.store.Query(ctx,
				`SELECT asset_id,project_id FROM asset_metadata WHERE asset_id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
				args...,
			)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				if len(row) != 2 {
					return fmt.Errorf("asset: expected 2 asset metadata columns")
				}
				assetID, assetOK := row[0].(string)
				projectID, projectOK := row[1].(string)
				if !assetOK || !projectOK {
					return fmt.Errorf("asset: stored asset metadata has unexpected types")
				}
				metadata[assetID+"\x00"+projectID] = true
			}
			return nil
		})
		if err != nil {
			return err
		}
		names := make(map[string]string, len(outputIDs))
		err = platform.EachIDBatch(outputIDs, func(batch []string) error {
			args := make([]any, len(batch))
			for index, outputID := range batch {
				args[index] = outputID
			}
			rows, err := service.store.Query(ctx,
				`SELECT id,name FROM project_assets WHERE id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
				args...,
			)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				if len(row) != 2 {
					return fmt.Errorf("asset: expected 2 metadata output columns")
				}
				outputAssetID, outputOK := row[0].(string)
				name, nameOK := row[1].(string)
				if !outputOK || !nameOK {
					return fmt.Errorf("asset: stored metadata output has unexpected types")
				}
				names[outputAssetID] = name
			}
			return nil
		})
		if err != nil {
			return err
		}
		metadataUsages = make([]AssetUsage, 0, len(inputs))
		for _, input := range inputs {
			if !metadata[input.outputAssetID+"\x00"+input.projectID] {
				continue
			}
			metadataUsages = append(metadataUsages, AssetUsage{
				Tier:          UsageTierDetachable,
				Kind:          "metadata_input",
				OutputAssetID: input.outputAssetID,
				OutputName:    names[input.outputAssetID],
				Location:      fmt.Sprintf("metadata_input:%d:%s", input.slotIndex, input.role),
			})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	out = append(out, metadataUsages...)
	sort.Slice(out, func(left, right int) bool {
		a, b := out[left], out[right]
		if a.Tier != b.Tier {
			return a.Tier < b.Tier
		}
		if a.Kind != b.Kind {
			return a.Kind < b.Kind
		}
		if a.NodeID != b.NodeID {
			return a.NodeID < b.NodeID
		}
		if a.OutputAssetID != b.OutputAssetID {
			return a.OutputAssetID < b.OutputAssetID
		}
		return a.Location < b.Location
	})
	return out, nil
}

// DeleteProjectAsset revalidates usage under the write lock. Tier-one usage
// always blocks. Tier-two usage requires confirmation and rejects an expanded
// affected-output set.
func (service *Service) DeleteProjectAsset(ctx context.Context, id string, expectedAffectedOutputIDs []string, confirmDetach bool) (result DeleteAssetResult, err error) {
	result.Usages = []AssetUsage{}
	var publishedDeleted bool
	var affectedOutputIDs []string
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		assetRecord, err := service.GetAsset(ctx, id)
		if err != nil {
			return err
		}
		usages, err := service.AssetUsages(ctx, id)
		if err != nil {
			return err
		}
		blocking := []AssetUsage{}
		detachable := []AssetUsage{}
		for _, usage := range usages {
			switch usage.Tier {
			case UsageTierBlocking:
				blocking = append(blocking, usage)
			case UsageTierDetachable:
				detachable = append(detachable, usage)
			}
		}
		if len(blocking) > 0 {
			result.BlockedTier = UsageTierBlocking
			result.Usages = blocking
			return nil
		}
		outputSet := make(map[string]bool, len(detachable))
		for _, usage := range detachable {
			if usage.OutputAssetID != "" {
				outputSet[usage.OutputAssetID] = true
			}
		}
		affectedOutputIDs = make([]string, 0, len(outputSet))
		for outputID := range outputSet {
			affectedOutputIDs = append(affectedOutputIDs, outputID)
		}
		sort.Strings(affectedOutputIDs)
		if len(detachable) > 0 {
			result.BlockedTier = UsageTierDetachable
			result.Usages = detachable
			if !confirmDetach {
				return nil
			}
			expected := make(map[string]bool, len(expectedAffectedOutputIDs))
			for _, outputID := range expectedAffectedOutputIDs {
				expected[outputID] = true
			}
			for _, outputID := range affectedOutputIDs {
				if !expected[outputID] {
					result.ScopeExpanded = true
					return nil
				}
			}
		}

		statements := []sqlite.Statement{
			{
				SQL: `UPDATE asset_metadata_inputs
					SET removed=1,input_asset_id=NULL,input_blob_id=NULL
					WHERE input_asset_id=? AND removed=0`,
				Args: []any{id},
			},
			{SQL: "DELETE FROM project_assets WHERE id=?", Args: []any{id}},
		}
		var removedBlobPath string
		if assetRecord.BlobID != "" {
			blob, err := service.GetBlob(ctx, assetRecord.BlobID)
			if err != nil {
				return err
			}
			hasOtherHolders, err := service.hasOtherBlobHolders(ctx, assetRecord.BlobID, &BlobHolder{
				Scope: "project_asset", HolderID: id,
			})
			if err != nil {
				return err
			}
			if !hasOtherHolders {
				statements = append(statements, deleteBlobStatement(assetRecord.BlobID))
				removedBlobPath = blob.RelativePath
			}
		}
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		result.Deleted = true
		result.BlockedTier = 0
		result.ScopeExpanded = false
		result.Usages = []AssetUsage{}
		publishedDeleted = true
		if removedBlobPath != "" {
			service.removeManagedBlobBestEffort(removedBlobPath, "deleted blob")
		}
		return nil
	})
	if publishedDeleted {
		service.changes.Publish(platform.Change{
			Resource: platform.AssetResource, ID: id, Kind: "deleted",
		})
		for _, outputID := range affectedOutputIDs {
			service.changes.Publish(platform.Change{
				Resource: platform.AssetResource, ID: outputID, Kind: "updated",
			})
		}
	}
	return
}

func (service *Service) DeleteAsset(ctx context.Context, id string) error {
	result, err := service.DeleteProjectAsset(ctx, id, nil, false)
	if err != nil {
		return err
	}
	if !result.Deleted {
		return &InUseError{Usages: result.Usages}
	}
	return nil
}
