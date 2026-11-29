package node

import (
	"context"
	"errors"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

// AddDraftLibraryReference authorizes a library media item for the node's
// project, checks model input role/kind/quota rules before materializing any
// asset, and appends the slot to the draft in one write scope.
func (service *Service) AddDraftLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (saved NodeDraft, err error) {
	if service.libraryItems == nil {
		return NodeDraft{}, fmt.Errorf("node: 资源库服务不可用")
	}
	createdAssetID := ""
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		config, revision, exists, err := service.loadDraftConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if expectedRevision != revision {
			return ErrDraftRevisionConflict
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, record.Type))
		}
		if role == "" {
			role = "reference"
		}
		item, err := service.libraryItems.GetLibraryMediaItem(ctx, itemID, record.ProjectID)
		if err != nil {
			return err
		}
		if item.Kind == "text" {
			return fmt.Errorf("node: 文本素材不能作为草稿参考")
		}
		if err := service.validateDraftLibraryReference(ctx, record, config, item, role); err != nil {
			return err
		}
		assetRecord, reuseStatements, created, err := service.assets.ReuseBlobInProjectStatements(ctx, record.ProjectID, item.BlobID, item.Name)
		if err != nil {
			return err
		}
		if assetRecord.Kind == "text" {
			return fmt.Errorf("node: 文本素材不能作为草稿参考")
		}
		config.References = append(config.References, ReferenceSlot{
			Kind: "independent_asset", AssetID: assetRecord.ID, Role: role,
		})
		service.normalizeDedicatedImageRoleOrder(ctx, record, &config)
		encoded, err := encodeDraftConfig(config)
		if err != nil {
			return err
		}
		preparedRecord := record
		preparedRecord.DraftAssets = draftAssetsFromConfig(config.References)
		pendingAssets := map[string]asset.Asset{}
		if created {
			pendingAssets[assetRecord.ID] = assetRecord
		}
		prepared, err := service.completeDraftViewWithAssets(ctx, preparedRecord, config, revision+1, true, pendingAssets)
		if err != nil {
			return err
		}
		statements := append([]sqlite.Statement{}, reuseStatements...)
		statements = append(statements, sqlite.Statement{
			SQL: "DELETE FROM node_drafts WHERE node_id=?", Args: []any{nodeID},
		})
		statements = append(statements, draftAssetStatements(nodeID, config.References)...)
		statements = append(statements, draftConfigStatement(nodeID, encoded, revision+1))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		saved = prepared
		if created {
			createdAssetID = assetRecord.ID
		}
		return nil
	})
	if err != nil {
		return NodeDraft{}, err
	}
	if createdAssetID != "" {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: createdAssetID, Kind: "created"})
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return saved, nil
}

func (service *Service) validateDraftLibraryReference(ctx context.Context, record Node, config draftConfig, item LibraryItemMedia, role string) error {
	if service.catalog == nil || config.ProviderID == "" || config.ModelID == "" {
		return nil
	}
	model, err := service.catalog.ResolveProviderModel(ctx, config.ProviderID, config.ModelID, record.Type)
	if err != nil {
		switch {
		case errors.Is(err, generation.ErrProviderNotFound):
			return fmt.Errorf("node: 原服务商已被删除或不可用，请重新选型")
		case errors.Is(err, generation.ErrModelNotFound):
			return fmt.Errorf("node: 所选模型不可用，请重新选型")
		case errors.Is(err, generation.ErrModelNodeKind):
			return fmt.Errorf("node: 所选模型与节点类型不匹配")
		default:
			return err
		}
	}
	mode, ok := referenceInputMode(model, config.InputMode)
	if !ok {
		return fmt.Errorf("node: 所选模型不支持当前输入模式")
	}
	roleKnown, kindCompatible := draftRoleCompatible(role, item.Kind, mode, false)
	if !roleKnown {
		return fmt.Errorf("node: 当前输入模式不支持用途 %s", referenceRoleLabel(role))
	}
	if !kindCompatible {
		return fmt.Errorf("node: %s素材不能作为%s参考", referenceKindLabel(item.Kind), referenceRoleLabel(role))
	}
	roleCounts, kindCounts := service.countDraftReferences(ctx, record, config)
	if exceedsDraftRoleMax(role, roleCounts, mode.RoleRules) {
		return fmt.Errorf("node: %s参考数量已达上限 %d", referenceRoleLabel(role), mode.RoleRules[role].Max)
	}
	if referenceRoleExclusive(role, roleCounts, mode.RoleRules) {
		return fmt.Errorf("node: %s参考与已有参考用途互斥", referenceRoleLabel(role))
	}
	if limit, hasLimit := mode.Limits[item.Kind]; hasLimit && kindCounts[item.Kind]+1 > limit {
		return fmt.Errorf("node: %s参考数量已达上限 %d", referenceKindLabel(item.Kind), limit)
	}
	return nil
}

func (service *Service) countDraftReferences(ctx context.Context, record Node, config draftConfig) (map[string]int, map[string]int) {
	inputs := make([]generation.Input, 0, len(config.References)+len(record.NodeReferences))
	linked := make(map[string]NodeReference, len(record.NodeReferences))
	for _, reference := range record.NodeReferences {
		linked[reference.SourceNodeID] = reference
	}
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
		}
	}
	for _, reference := range record.NodeReferences {
		if _, ok := linked[reference.SourceNodeID]; !ok {
			continue
		}
		inputs = append(inputs, generation.Input{Kind: reference.SourceType, Role: "reference"})
	}
	return countInputsByRoleAndKind(inputs, "reference")
}
