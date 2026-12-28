package asset

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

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
	var provenanceUsages []AssetUsage
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		for _, source := range []struct {
			inputTable  string
			parentTable string
			kind        string
		}{
			{inputTable: "asset_metadata_inputs", parentTable: "asset_metadata", kind: "metadata_input"},
			{inputTable: "asset_derivation_inputs", parentTable: "asset_derivations", kind: "derivation_input"},
		} {
			usages, err := service.loadInputUsages(ctx, id, source.inputTable, source.parentTable, source.kind)
			if err != nil {
				return err
			}
			provenanceUsages = append(provenanceUsages, usages...)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	out = append(out, provenanceUsages...)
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

func (service *Service) loadInputUsages(ctx context.Context, assetID, inputTable, parentTable, kind string) ([]AssetUsage, error) {
	type inputUsage struct {
		outputAssetID string
		projectID     string
		slotIndex     int64
		role          string
	}
	rows, err := service.store.Query(ctx, `SELECT
			output_asset_id,project_id,slot_index,role
		FROM `+inputTable+`
		WHERE input_asset_id=? AND removed=0
		ORDER BY output_asset_id,slot_index`, assetID)
	if err != nil {
		return nil, err
	}
	if len(rows.Values) == 0 {
		return nil, nil
	}
	inputs := make([]inputUsage, 0, len(rows.Values))
	outputIDs := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 4 {
			return nil, fmt.Errorf("asset: expected 4 %s usage columns", kind)
		}
		outputAssetID, outputOK := row[0].(string)
		projectID, projectOK := row[1].(string)
		slotIndex, slotOK := row[2].(int64)
		role, roleOK := row[3].(string)
		if !outputOK || !projectOK || !slotOK || !roleOK {
			return nil, fmt.Errorf("asset: stored %s usage has unexpected types", kind)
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
	parents := make(map[string]bool, len(outputIDs))
	err = platform.EachIDBatch(outputIDs, func(batch []string) error {
		args := make([]any, len(batch))
		for index, outputID := range batch {
			args[index] = outputID
		}
		rows, err := service.store.Query(ctx,
			`SELECT asset_id,project_id FROM `+parentTable+` WHERE asset_id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
			args...,
		)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			if len(row) != 2 {
				return fmt.Errorf("asset: expected 2 %s parent columns", kind)
			}
			parentAssetID, assetOK := row[0].(string)
			projectID, projectOK := row[1].(string)
			if !assetOK || !projectOK {
				return fmt.Errorf("asset: stored %s parent has unexpected types", kind)
			}
			parents[parentAssetID+"\x00"+projectID] = true
		}
		return nil
	})
	if err != nil {
		return nil, err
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
				return fmt.Errorf("asset: expected 2 %s output columns", kind)
			}
			outputAssetID, outputOK := row[0].(string)
			name, nameOK := row[1].(string)
			if !outputOK || !nameOK {
				return fmt.Errorf("asset: stored %s output has unexpected types", kind)
			}
			names[outputAssetID] = name
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	usages := make([]AssetUsage, 0, len(inputs))
	for _, input := range inputs {
		if !parents[input.outputAssetID+"\x00"+input.projectID] {
			continue
		}
		usages = append(usages, AssetUsage{
			Tier:          UsageTierDetachable,
			Kind:          kind,
			OutputAssetID: input.outputAssetID,
			OutputName:    names[input.outputAssetID],
			Location:      fmt.Sprintf("%s:%d:%s", kind, input.slotIndex, input.role),
		})
	}
	return usages, nil
}

func (service *Service) DeleteProjectAsset(ctx context.Context, id string, expectedAffectedOutputIDs []string, confirmDetach bool) (result DeleteAssetResult, err error) {
	result.Usages = []AssetUsage{}
	var publishedDeleted bool
	var affectedOutputIDs []string
	var reclaimedInternalIDs []string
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

		inputRows, inputErr := service.store.Query(ctx, `SELECT input_asset_id FROM asset_metadata_inputs
			WHERE output_asset_id=? AND removed=0 AND input_asset_id IS NOT NULL
			UNION
			SELECT input_asset_id FROM asset_derivation_inputs
			WHERE output_asset_id=? AND removed=0 AND input_asset_id IS NOT NULL`, id, id)
		if inputErr != nil {
			return inputErr
		}
		reclaimCandidates := make([]string, 0, len(inputRows.Values))
		for _, row := range inputRows.Values {
			if len(row) != 1 {
				return fmt.Errorf("asset: expected 1 reclaim candidate column")
			}
			inputID, ok := row[0].(string)
			if !ok {
				return fmt.Errorf("asset: stored reclaim candidate has unexpected type")
			}
			reclaimCandidates = append(reclaimCandidates, inputID)
		}

		statements := []sqlite.Statement{
			{
				SQL: `UPDATE asset_metadata_inputs
					SET removed=1,input_asset_id=NULL,input_blob_id=NULL
					WHERE input_asset_id=? AND removed=0`,
				Args: []any{id},
			},
			{
				SQL: `UPDATE asset_derivation_inputs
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
		if assetRecord.Status == StatusReady {
			statements = append(statements, platform.TouchProjectStatement(assetRecord.ProjectID, time.Now().UnixMilli()))
		}
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		result.Deleted = true
		result.BlockedTier = 0
		result.ScopeExpanded = false
		result.Usages = []AssetUsage{}
		publishedDeleted = true
		service.unregisterPending(id)
		if removedBlobPath != "" {
			service.removeManagedBlobBestEffort(removedBlobPath, "deleted blob")
		}
		var reclaimErr error
		reclaimedInternalIDs, reclaimErr = service.ReclaimUnreferencedInternalAssets(ctx, reclaimCandidates)
		return reclaimErr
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
		for _, reclaimedID := range reclaimedInternalIDs {
			service.changes.Publish(platform.Change{
				Resource: platform.AssetResource, ID: reclaimedID, Kind: "deleted",
			})
		}
	}
	return
}

// ReclaimUnreferencedInternalAssets 删除无任何引用（含一级与二级占用）的 internal 素材及归零 Blob；
// 须在引用移除事务提交后执行，复用调用方 Store.WithWrite 避免写锁重入
func (service *Service) ReclaimUnreferencedInternalAssets(ctx context.Context, candidateAssetIDs []string) ([]string, error) {
	ids := uniqueAssetIDs(candidateAssetIDs)
	if len(ids) == 0 {
		return nil, nil
	}
	var reclaimed []string
	var removedBlobPaths []string
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		type internalCandidate struct {
			id     string
			blobID string
		}
		candidates := make([]internalCandidate, 0, len(ids))
		if err := platform.EachIDBatch(ids, func(batch []string) error {
			args := make([]any, 0, len(batch)+1)
			args = append(args, VisibilityInternal)
			for _, id := range batch {
				args = append(args, id)
			}
			rows, err := service.store.Query(ctx,
				`SELECT id,COALESCE(blob_id,'') FROM project_assets
				WHERE visibility=? AND id IN (`+platform.SQLPlaceholders(len(batch))+`) ORDER BY id`,
				args...,
			)
			if err != nil {
				return err
			}
			for _, row := range rows.Values {
				if len(row) != 2 {
					return fmt.Errorf("asset: expected 2 internal reclaim columns, got %d", len(row))
				}
				id, idOK := row[0].(string)
				blobID, blobOK := row[1].(string)
				if !idOK || !blobOK {
					return fmt.Errorf("asset: stored internal reclaim row has unexpected types")
				}
				candidates = append(candidates, internalCandidate{id: id, blobID: blobID})
			}
			return nil
		}); err != nil {
			return err
		}
		if len(candidates) == 0 {
			return nil
		}

		reclaimSet := make(map[string]bool, len(candidates))
		candidateBlobSet := make(map[string]bool, len(candidates))
		statements := make([]sqlite.Statement, 0, len(candidates))
		for _, candidate := range candidates {
			if service.isActivePendingAsset(candidate.id) {
				continue
			}
			usages, err := service.AssetUsages(ctx, candidate.id)
			if err != nil {
				return err
			}
			if len(usages) > 0 {
				continue
			}
			reclaimed = append(reclaimed, candidate.id)
			reclaimSet[candidate.id] = true
			if candidate.blobID != "" {
				candidateBlobSet[candidate.blobID] = true
			}
			statements = append(statements, sqlite.Statement{
				SQL:  "DELETE FROM project_assets WHERE id=? AND visibility=?",
				Args: []any{candidate.id, VisibilityInternal},
			})
		}
		if len(reclaimed) == 0 {
			return nil
		}
		sort.Strings(reclaimed)

		blobIDs := make([]string, 0, len(candidateBlobSet))
		for blobID := range candidateBlobSet {
			blobIDs = append(blobIDs, blobID)
		}
		sort.Strings(blobIDs)
		for _, blobID := range blobIDs {
			if service.isActivePendingBlob(blobID) {
				continue
			}
			holders, err := service.blobHolders(ctx, blobID)
			if err != nil {
				return err
			}
			hasOther := false
			for _, holder := range holders {
				if holder.Scope == "project_asset" && reclaimSet[holder.HolderID] {
					continue
				}
				hasOther = true
				break
			}
			if hasOther {
				continue
			}
			blob, err := service.GetBlob(ctx, blobID)
			if err != nil {
				return err
			}
			statements = append(statements, deleteBlobStatement(blobID))
			removedBlobPaths = append(removedBlobPaths, blob.RelativePath)
		}

		if _, err := service.store.Transaction(ctx, statements); err != nil {
			reclaimed = nil
			removedBlobPaths = nil
			return err
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, relativePath := range removedBlobPaths {
		service.removeManagedBlobBestEffort(relativePath, "reclaimed internal asset blob")
	}
	return reclaimed, nil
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
