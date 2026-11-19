package asset

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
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
	rows, err := service.store.Query(ctx, `SELECT
			metadata.asset_id,COALESCE(outputs.name,''),inputs.slot_index,inputs.role
		FROM asset_metadata_inputs inputs
		JOIN asset_metadata metadata
			ON metadata.asset_id=inputs.output_asset_id
			AND metadata.project_id=inputs.project_id
		LEFT JOIN project_assets outputs ON outputs.id=metadata.asset_id
		WHERE inputs.input_asset_id=? AND inputs.removed=0
		ORDER BY metadata.asset_id,inputs.slot_index`, id)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		if len(row) != 4 {
			return nil, fmt.Errorf("asset: expected 4 metadata usage columns")
		}
		outputAssetID, outputOK := row[0].(string)
		outputName, nameOK := row[1].(string)
		slotIndex, slotOK := row[2].(int64)
		role, roleOK := row[3].(string)
		if !outputOK || !nameOK || !slotOK || !roleOK {
			return nil, fmt.Errorf("asset: stored metadata usage has unexpected types")
		}
		out = append(out, AssetUsage{
			Tier:          UsageTierDetachable,
			Kind:          "metadata_input",
			OutputAssetID: outputAssetID,
			OutputName:    outputName,
			Location:      fmt.Sprintf("metadata_input:%d:%s", slotIndex, role),
		})
	}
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
			holders, err := service.blobHolders(ctx, assetRecord.BlobID)
			if err != nil {
				return err
			}
			hasOtherHolder := false
			for _, holder := range holders {
				if holder.Scope == "project_asset" && holder.HolderID == id {
					continue
				}
				hasOtherHolder = true
				break
			}
			if !hasOtherHolder {
				statements = append(statements, sqlite.Statement{
					SQL: "DELETE FROM blobs WHERE id=?", Args: []any{assetRecord.BlobID},
				})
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
			managedPath := filepath.Join(service.media.Root(), filepath.FromSlash(removedBlobPath))
			if removeErr := os.Remove(managedPath); removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
				log.Printf("asset: remove deleted blob %s: %v", managedPath, removeErr)
			}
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
