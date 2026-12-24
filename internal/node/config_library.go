package node

import (
	"context"
	"strconv"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) AddConfigLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (NodeConfig, error) {
	saved, _, err := service.AddConfigLibraryReferenceWithTransition(ctx, nodeID, expectedRevision, itemID, role)
	return saved, err
}

func (service *Service) AddConfigLibraryReferenceWithTransition(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (saved NodeConfig, transition NodeConfigTransition, err error) {
	if service.libraryItems == nil {
		return NodeConfig{}, NodeConfigTransition{}, platform.NewAppError("library_service_unavailable", nil)
	}
	createdAssetID := ""
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if expectedRevision != revision {
			return ErrConfigRevisionConflict
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, record.Type))
		}
		beforeSnapshot := configSnapshotForUndo(config, record.NodeReferences, revision)
		if role == "" {
			role = "reference"
		}
		item, err := service.libraryItems.GetLibraryMediaItem(ctx, itemID, record.ProjectID)
		if err != nil {
			return err
		}
		if item.Kind == "text" {
			return platform.NewAppError("text_asset_cannot_be_config_reference", nil)
		}
		if err := service.validateConfigLibraryReference(ctx, record, config, item, role); err != nil {
			return err
		}
		assetRecord, reuseStatements, created, err := service.assets.ReuseBlobInProjectStatements(ctx, record.ProjectID, item.BlobID, item.Name)
		if err != nil {
			return err
		}
		if assetRecord.Kind == "text" {
			return platform.NewAppError("text_asset_cannot_be_config_reference", nil)
		}
		config.References = append(config.References, ReferenceSlot{
			ID: newReferenceSlotID(), Kind: "independent_asset", AssetID: assetRecord.ID, Role: role,
		})
		service.normalizeDedicatedImageRoleOrder(ctx, record, &config, nil)
		configStatements, err := nodeConfigStatements(nodeID, config, revision+1)
		if err != nil {
			return err
		}
		pendingAssets := map[string]asset.Asset{}
		if created {
			pendingAssets[assetRecord.ID] = assetRecord
		}
		prepared, err := service.completeConfigViewWithAssets(ctx, record, config, revision+1, true, pendingAssets)
		if err != nil {
			return err
		}
		statements := append(reuseStatements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(record.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		saved = prepared
		transition = NodeConfigTransition{
			ProjectID: record.ProjectID,
			NodeType:  record.Type,
			Before:    beforeSnapshot,
			After:     configSnapshotForUndo(config, record.NodeReferences, revision+1),
		}
		if created {
			createdAssetID = assetRecord.ID
		}
		return nil
	})
	if err != nil {
		return NodeConfig{}, NodeConfigTransition{}, err
	}
	if createdAssetID != "" {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: createdAssetID, Kind: "created"})
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return saved, transition, nil
}

func (service *Service) validateConfigLibraryReference(ctx context.Context, record Node, config storedNodeConfig, item LibraryItemMedia, role string) error {
	if service.catalog == nil || config.ProviderID == "" || config.ModelID == "" {
		return nil
	}
	resolved, err := service.resolveSelectableModel(ctx, record.Type, config.ProviderID, config.ModelID)
	if err != nil {
		return err
	}
	mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
	if !ok {
		return platform.NewAppError("input_mode_unsupported", nil)
	}
	roleKnown, kindCompatible := configRoleCompatible(role, item.Kind, mode, false)
	if !roleKnown {
		return platform.NewAppError("reference_role_unsupported", map[string]string{"role": role})
	}
	if !kindCompatible {
		return platform.NewAppError("reference_kind_role_incompatible", map[string]string{"kind": item.Kind, "role": role})
	}
	roleCounts, kindCounts := service.countConfigReferences(ctx, record, config, mode, true)
	if exceedsConfigRoleMax(role, roleCounts, mode.RoleRules) {
		return platform.NewAppError("reference_role_limit_exceeded", map[string]string{
			"max": strconv.Itoa(mode.RoleRules[role].Max), "role": role,
		})
	}
	if referenceRoleExclusive(role, roleCounts, mode.RoleRules) {
		return platform.NewAppError("reference_role_exclusive", map[string]string{"role": role})
	}
	if limit, hasLimit := mode.Limits[item.Kind]; hasLimit && kindCounts[item.Kind]+1 > limit {
		return platform.NewAppError("reference_kind_limit_exceeded", map[string]string{
			"max": strconv.Itoa(limit), "kind": item.Kind,
		})
	}
	if mode.MaxTotalMedia > 0 && isReferenceMediaKind(item.Kind) {
		mediaUsed := kindCounts["image"] + kindCounts["video"] + kindCounts["audio"]
		if mediaUsed+1 > mode.MaxTotalMedia {
			return platform.NewAppError("reference_media_limit_exceeded", map[string]string{
				"max": strconv.Itoa(mode.MaxTotalMedia),
			})
		}
	}
	return nil
}

func (service *Service) countConfigReferences(ctx context.Context, record Node, config storedNodeConfig, mode generation.ModeSpec, modeFound bool) (map[string]int, map[string]int) {
	inputs, err := service.configReferenceInputs(ctx, record, config, mode, modeFound)
	if err != nil {
		return map[string]int{}, map[string]int{}
	}
	return countInputsByRoleAndKind(inputs, "reference")
}

func (service *Service) configReferenceInputs(ctx context.Context, record Node, config storedNodeConfig, mode generation.ModeSpec, modeFound bool) ([]generation.Input, error) {
	designSheets, err := service.loadDesignSheetsForSlots(ctx, record.ProjectID, config.References)
	if err != nil {
		return nil, err
	}
	inputs := make([]generation.Input, 0, len(config.References)+len(record.NodeReferences))
	linked := make(map[string]NodeReference, len(record.NodeReferences))
	for _, reference := range record.NodeReferences {
		linked[reference.SourceNodeID] = reference
	}
	extras := evaluationDesignSheetExtras{}
	for _, slot := range config.References {
		switch slot.Kind {
		case "node_reference":
			reference, ok := linked[slot.SourceNodeID]
			if !ok {
				continue
			}
			delete(linked, slot.SourceNodeID)
			inputs = append(inputs, generation.Input{Kind: reference.SourceType, Role: slot.Role})
		case "independent_asset":
			assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
			if err != nil {
				continue
			}
			inputs = append(inputs, generation.Input{Kind: assetRecord.Kind, Role: slot.Role})
		case "design_sheet":
			proj := projectDesignSheetSlot(slot, designSheetPtr(designSheets, slot.DesignSheetID), mode, modeFound)
			appendDesignSheetEvalContribution(slot.ID, proj, &inputs, &extras)
		}
	}
	for _, reference := range record.NodeReferences {
		if _, ok := linked[reference.SourceNodeID]; !ok {
			continue
		}
		inputs = append(inputs, generation.Input{Kind: reference.SourceType, Role: "reference"})
	}
	return inputs, nil
}
