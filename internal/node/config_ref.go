package node

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

// AddConfigReferenceRequest 描述单次参考槽位挂载的五选一来源与可选修订号检查
type AddConfigReferenceRequest struct {
	SourceNodeID     string
	AssetID          string
	LibraryItemID    string
	FilePath         string
	DesignSheetID    string
	Role             string
	ExpectedRevision *int
}

type AddConfigReferenceResult struct {
	Config NodeConfig
	SlotID string
}

type RemoveConfigReferenceResult struct {
	Config  NodeConfig
	Removed ReferenceSlot
}

func (service *Service) AddConfigReference(ctx context.Context, nodeID string, req AddConfigReferenceRequest) (AddConfigReferenceResult, error) {
	sourceNodeID := strings.TrimSpace(req.SourceNodeID)
	assetID := strings.TrimSpace(req.AssetID)
	libraryItemID := strings.TrimSpace(req.LibraryItemID)
	filePath := strings.TrimSpace(req.FilePath)
	designSheetID := strings.TrimSpace(req.DesignSheetID)

	sourceCount := 0
	for _, set := range []bool{sourceNodeID != "", assetID != "", libraryItemID != "", filePath != "", designSheetID != ""} {
		if set {
			sourceCount++
		}
	}
	if sourceCount != 1 {
		return AddConfigReferenceResult{}, platform.NewAppError("invalid_args", map[string]string{"reason": "require_single_reference_source"})
	}
	role := strings.TrimSpace(req.Role)
	if role == "" {
		role = "reference"
	}

	var preparedFile *asset.PreparedMedia
	if filePath != "" {
		targetMeta, err := service.GetNode(ctx, nodeID)
		if err != nil {
			return AddConfigReferenceResult{}, err
		}
		preparedFile, err = service.assets.PrepareMediaFromFile(ctx, targetMeta.ProjectID, filePath)
		if err != nil {
			return AddConfigReferenceResult{}, err
		}
		defer preparedFile.Release()
		if preparedFile.Asset.Kind == generation.NodeKindText {
			return AddConfigReferenceResult{}, platform.NewAppError("text_asset_cannot_be_config_reference", nil)
		}
	}

	var (
		out            AddConfigReferenceResult
		createdAssetID string
		committed      bool
	)
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if req.ExpectedRevision != nil && *req.ExpectedRevision != revision {
			return ErrConfigRevisionConflict
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, record.Type))
			revision = 0
		}

		slotID := newReferenceSlotID()
		var (
			extraStatements []sqlite.Statement
			pendingAssets   map[string]asset.Asset
			normalizeRoles  bool
		)

		switch {
		case sourceNodeID != "":
			if sourceNodeID == nodeID {
				return platform.NewAppError("cannot_reference_self", nil)
			}
			source, err := service.GetNode(ctx, sourceNodeID)
			if err != nil {
				if appErr, ok := platform.AsAppError(err); ok && appErr.Code == "node_not_found" {
					return platform.NewAppError("source_node_not_found", nil)
				}
				return err
			}
			if source.ProjectID != record.ProjectID {
				return platform.NewAppError("cannot_reference_cross_project", nil)
			}
			for _, existing := range record.NodeReferences {
				if existing.SourceNodeID == sourceNodeID {
					return platform.NewAppError("node_already_referenced", nil)
				}
			}
			for _, slot := range config.References {
				if slot.Kind == "node_reference" && slot.SourceNodeID == sourceNodeID {
					return platform.NewAppError("node_already_referenced", nil)
				}
			}
			if err := service.validateConfigReferenceAdmission(ctx, record, config, source.Type, role, ""); err != nil {
				return err
			}
			config.References = append(config.References, ReferenceSlot{
				ID:           slotID,
				Kind:         "node_reference",
				SourceNodeID: sourceNodeID,
				Role:         role,
			})
			record.NodeReferences = append(record.NodeReferences, NodeReference{
				SourceNodeID:   sourceNodeID,
				SourceType:     source.Type,
				CurrentAssetID: source.CurrentAssetID,
			})
			extraStatements = []sqlite.Statement{{
				SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
				Args: []any{sourceNodeID, nodeID},
			}}
			normalizeRoles = true

		case assetID != "":
			assetRecord, err := service.assets.GetAsset(ctx, assetID)
			if err != nil {
				return err
			}
			if !assetReady(assetRecord) {
				return ErrAssetNotReady
			}
			if assetRecord.ProjectID != record.ProjectID {
				return platform.NewAppError("project_media_asset_required", nil)
			}
			if assetRecord.Kind == generation.NodeKindText {
				return platform.NewAppError("text_asset_cannot_be_config_reference", nil)
			}
			if err := service.validateConfigReferenceAdmission(ctx, record, config, assetRecord.Kind, role, ""); err != nil {
				return err
			}
			config.References = append(config.References, ReferenceSlot{
				ID:      slotID,
				Kind:    "independent_asset",
				AssetID: assetRecord.ID,
				Role:    role,
			})
			normalizeRoles = true

		case libraryItemID != "":
			if service.libraryItems == nil {
				return platform.NewAppError("library_service_unavailable", nil)
			}
			item, err := service.libraryItems.GetLibraryMediaItem(ctx, libraryItemID, record.ProjectID)
			if err != nil {
				return err
			}
			if item.Kind == generation.NodeKindText {
				return platform.NewAppError("text_asset_cannot_be_config_reference", nil)
			}
			if err := service.validateConfigReferenceAdmission(ctx, record, config, item.Kind, role, ""); err != nil {
				return err
			}
			assetRecord, reuseStatements, created, err := service.assets.ReuseBlobInProjectStatements(ctx, record.ProjectID, item.BlobID, item.Name)
			if err != nil {
				return err
			}
			if assetRecord.Kind == generation.NodeKindText {
				return platform.NewAppError("text_asset_cannot_be_config_reference", nil)
			}
			config.References = append(config.References, ReferenceSlot{
				ID:      slotID,
				Kind:    "independent_asset",
				AssetID: assetRecord.ID,
				Role:    role,
			})
			extraStatements = reuseStatements
			if created {
				pendingAssets = map[string]asset.Asset{assetRecord.ID: assetRecord}
				createdAssetID = assetRecord.ID
			}
			normalizeRoles = true

		case filePath != "":
			if preparedFile == nil {
				return platform.NewAppError("source_file_invalid", nil)
			}
			if preparedFile.Asset.ProjectID != record.ProjectID {
				return platform.NewAppError("node_wrong_project", nil)
			}
			if err := service.validateConfigReferenceAdmission(ctx, record, config, preparedFile.Asset.Kind, role, ""); err != nil {
				return err
			}
			config.References = append(config.References, ReferenceSlot{
				ID:      slotID,
				Kind:    "independent_asset",
				AssetID: preparedFile.Asset.ID,
				Role:    role,
			})
			extraStatements = slices.Clone(preparedFile.Statements)
			pendingAssets = map[string]asset.Asset{preparedFile.Asset.ID: preparedFile.Asset}
			createdAssetID = preparedFile.Asset.ID
			normalizeRoles = true

		case designSheetID != "":
			if role != "reference" {
				return platform.NewAppError("reference_role_unsupported", map[string]string{"role": role})
			}
			if service.designSheets == nil {
				return platform.NewAppError("library_service_unavailable", nil)
			}
			sheet, err := service.designSheets.GetAuthorizedDesignSheet(ctx, designSheetID, record.ProjectID)
			if err != nil {
				return err
			}
			for _, slot := range config.References {
				if slot.Kind == "design_sheet" && slot.DesignSheetID == sheet.ID {
					return platform.NewAppError("design_sheet_already_referenced", nil)
				}
			}
			if service.catalog != nil && config.ProviderID != "" && config.ModelID != "" {
				resolved, err := service.resolveSelectableModel(ctx, record.Type, config.ProviderID, config.ModelID)
				if err != nil {
					return err
				}
				mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
				if !ok {
					return platform.NewAppError("input_mode_unsupported", nil)
				}
				proj := projectDesignSheetSlot(ReferenceSlot{Kind: "design_sheet", DesignSheetID: sheet.ID}, &sheet, mode, true)
				existingInputs, err := service.configReferenceInputs(ctx, record, config, mode, true)
				if err != nil {
					return err
				}
				roleCounts, kindCounts := countInputsByRoleAndKind(existingInputs, "")
				mediaUsed := kindCounts["image"] + kindCounts["video"] + kindCounts["audio"]
				admission, rejection, _, _, _ := checkDesignSheetQuota(roleCounts, kindCounts, mediaUsed, proj, mode)
				if !admission.Allowed {
					return rejection
				}
			}
			config.References = append(config.References, ReferenceSlot{
				ID:            slotID,
				Kind:          "design_sheet",
				DesignSheetID: sheet.ID,
				Role:          "reference",
			})
		}

		if normalizeRoles {
			service.normalizeDedicatedImageRoleOrder(ctx, record, &config, pendingAssets)
		}
		if err := service.attachMediaPreviews(ctx, []*Node{&record}); err != nil {
			return err
		}
		configStatements, err := nodeConfigStatements(nodeID, config, revision+1)
		if err != nil {
			return err
		}
		prepared, err := service.completeConfigViewWithAssets(ctx, record, config, revision+1, true, pendingAssets)
		if err != nil {
			return err
		}
		statements := make([]sqlite.Statement, 0, len(extraStatements)+len(configStatements)+1)
		statements = append(statements, extraStatements...)
		statements = append(statements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(record.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		if preparedFile != nil {
			preparedFile.Commit()
		}
		committed = true
		out = AddConfigReferenceResult{Config: prepared, SlotID: slotID}
		return nil
	})
	if err != nil {
		return AddConfigReferenceResult{}, err
	}
	if committed && service.changes != nil {
		if createdAssetID != "" {
			service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: createdAssetID, Kind: "created"})
		}
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	return out, nil
}

func (service *Service) UpdateConfigReferenceRole(ctx context.Context, nodeID, slotID, role string, expectedRevision *int) (NodeConfig, error) {
	slotID = strings.TrimSpace(slotID)
	role = strings.TrimSpace(role)
	if slotID == "" {
		return NodeConfig{}, platform.NewAppError("reference_slot_not_found", nil)
	}
	if role == "" {
		return NodeConfig{}, platform.NewAppError("reference_role_unsupported", map[string]string{"role": role})
	}
	var saved NodeConfig
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if expectedRevision != nil && *expectedRevision != revision {
			return ErrConfigRevisionConflict
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, record.Type))
			revision = 0
		}
		merged := mergeLinkedReferencesIntoConfig(config.References, record.NodeReferences)
		targetIdx := -1
		for i, slot := range merged {
			if slot.ID == slotID {
				targetIdx = i
				break
			}
		}
		if targetIdx < 0 {
			return platform.NewAppError("reference_slot_not_found", map[string]string{"slot_id": slotID})
		}
		slot := merged[targetIdx]
		switch slot.Kind {
		case "design_sheet":
			if role != "reference" {
				return platform.NewAppError("reference_role_unsupported", map[string]string{"role": role})
			}
		case "node_reference":
			kind := ""
			for _, ref := range record.NodeReferences {
				if ref.SourceNodeID == slot.SourceNodeID {
					kind = ref.SourceType
					break
				}
			}
			if kind != "" {
				if err := service.validateConfigReferenceAdmission(ctx, record, config, kind, role, slotID); err != nil {
					return err
				}
			}
		case "independent_asset":
			assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
			if err != nil {
				return err
			}
			if err := service.validateConfigReferenceAdmission(ctx, record, config, assetRecord.Kind, role, slotID); err != nil {
				return err
			}
		}
		merged[targetIdx].Role = role
		config.References = merged
		configStatements, err := nodeConfigStatements(nodeID, config, revision+1)
		if err != nil {
			return err
		}
		if err := service.attachMediaPreviews(ctx, []*Node{&record}); err != nil {
			return err
		}
		prepared, err := service.completeConfigViewWithAssets(ctx, record, config, revision+1, true, nil)
		if err != nil {
			return err
		}
		statements := append(configStatements, platform.TouchProjectStatement(record.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		saved = prepared
		return nil
	})
	if err != nil {
		return NodeConfig{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	return saved, nil
}

func (service *Service) RemoveConfigReference(ctx context.Context, nodeID, slotID string, expectedRevision *int) (RemoveConfigReferenceResult, error) {
	slotID = strings.TrimSpace(slotID)
	if slotID == "" {
		return RemoveConfigReferenceResult{}, platform.NewAppError("reference_slot_not_found", nil)
	}
	var (
		out               RemoveConfigReferenceResult
		reclaimedAssetIDs []string
	)
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if expectedRevision != nil && *expectedRevision != revision {
			return ErrConfigRevisionConflict
		}
		if !exists {
			return platform.NewAppError("reference_slot_not_found", map[string]string{"slot_id": slotID})
		}
		beforeRefs := cloneReferenceSlots(config.References)
		kept := make([]ReferenceSlot, 0, len(config.References))
		var removed *ReferenceSlot
		for _, slot := range config.References {
			if slot.ID == slotID {
				copied := slot
				removed = &copied
				continue
			}
			kept = append(kept, slot)
		}
		if removed == nil {
			return platform.NewAppError("reference_slot_not_found", map[string]string{"slot_id": slotID})
		}
		config.References = kept

		var statements []sqlite.Statement
		if removed.Kind == "node_reference" && removed.SourceNodeID != "" {
			statements = append(statements, sqlite.Statement{
				SQL:  "DELETE FROM node_references WHERE source_node_id=? AND target_node_id=?",
				Args: []any{removed.SourceNodeID, nodeID},
			})
			record.NodeReferences = slices.DeleteFunc(record.NodeReferences, func(ref NodeReference) bool {
				return ref.SourceNodeID == removed.SourceNodeID
			})
		}
		service.normalizeDedicatedImageRoleOrder(ctx, record, &config, nil)
		configStatements, err := nodeConfigStatements(nodeID, config, revision+1)
		if err != nil {
			return err
		}
		if err := service.attachMediaPreviews(ctx, []*Node{&record}); err != nil {
			return err
		}
		prepared, err := service.completeConfigViewWithAssets(ctx, record, config, revision+1, true, nil)
		if err != nil {
			return err
		}
		statements = append(statements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(record.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		if removed.Kind == "independent_asset" {
			var reclaimErr error
			reclaimedAssetIDs, reclaimErr = service.ReclaimUnreferencedInternalAssets(ctx, removedIndependentAssetIDs(beforeRefs, config.References))
			if reclaimErr != nil {
				return reclaimErr
			}
		}
		out = RemoveConfigReferenceResult{Config: prepared, Removed: *removed}
		return nil
	})
	if err != nil {
		return RemoveConfigReferenceResult{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
	}
	return out, nil
}

func (service *Service) validateConfigReferenceAdmission(
	ctx context.Context,
	record Node,
	config storedNodeConfig,
	kind, role, excludeSlotID string,
) error {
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
	roleKnown, kindCompatible := configRoleCompatible(role, kind, mode, false)
	if !roleKnown {
		return platform.NewAppError("reference_role_unsupported", map[string]string{"role": role})
	}
	if !kindCompatible {
		return platform.NewAppError("reference_kind_role_incompatible", map[string]string{"kind": kind, "role": role})
	}

	evalRecord := record
	evalConfig := config
	if excludeSlotID != "" {
		var excludedSourceNodeID string
		filtered := make([]ReferenceSlot, 0, len(config.References))
		for _, slot := range config.References {
			if slot.ID == excludeSlotID {
				if slot.Kind == "node_reference" {
					excludedSourceNodeID = slot.SourceNodeID
				}
				continue
			}
			filtered = append(filtered, slot)
		}
		evalConfig.References = filtered
		if excludedSourceNodeID != "" {
			evalRecord.NodeReferences = slices.DeleteFunc(slices.Clone(record.NodeReferences), func(ref NodeReference) bool {
				return ref.SourceNodeID == excludedSourceNodeID
			})
		}
	}

	roleCounts, kindCounts := service.countConfigReferences(ctx, evalRecord, evalConfig, mode, true)
	if exceedsConfigRoleMax(role, roleCounts, mode.RoleRules) {
		return platform.NewAppError("reference_role_limit_exceeded", map[string]string{
			"max": strconv.Itoa(mode.RoleRules[role].Max), "role": role,
		})
	}
	if referenceRoleExclusive(role, roleCounts, mode.RoleRules) {
		return platform.NewAppError("reference_role_exclusive", map[string]string{"role": role})
	}
	if limit, hasLimit := mode.Limits[kind]; hasLimit && kindCounts[kind]+1 > limit {
		return platform.NewAppError("reference_kind_limit_exceeded", map[string]string{
			"max": strconv.Itoa(limit), "kind": kind,
		})
	}
	if mode.MaxTotalMedia > 0 && isReferenceMediaKind(kind) {
		mediaUsed := kindCounts["image"] + kindCounts["video"] + kindCounts["audio"]
		if mediaUsed+1 > mode.MaxTotalMedia {
			return platform.NewAppError("reference_media_limit_exceeded", map[string]string{
				"max": strconv.Itoa(mode.MaxTotalMedia),
			})
		}
	}
	return nil
}
