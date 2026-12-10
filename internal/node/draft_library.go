package node

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) AddDraftLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (NodeDraft, error) {
	saved, _, err := service.AddDraftLibraryReferenceWithTransition(ctx, nodeID, expectedRevision, itemID, role)
	return saved, err
}

func (service *Service) AddDraftLibraryReferenceWithTransition(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (saved NodeDraft, transition NodeConfigTransition, err error) {
	if service.libraryItems == nil {
		return NodeDraft{}, NodeConfigTransition{}, fmt.Errorf("node: 资源库服务不可用")
	}
	createdAssetID := ""
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if expectedRevision != revision {
			return ErrDraftRevisionConflict
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, record.Type))
		}
		beforeSnapshot := draftSnapshotForUndo(config, record.NodeReferences, revision)
		if role == "" {
			role = "reference"
		}
		item, err := service.libraryItems.GetLibraryMediaItem(ctx, itemID, record.ProjectID)
		if err != nil {
			return err
		}
		if item.Kind == "text" {
			return fmt.Errorf("node: 文本素材不能作为配置参考")
		}
		if err := service.validateDraftLibraryReference(ctx, record, config, item, role); err != nil {
			return err
		}
		assetRecord, reuseStatements, created, err := service.assets.ReuseBlobInProjectStatements(ctx, record.ProjectID, item.BlobID, item.Name)
		if err != nil {
			return err
		}
		if assetRecord.Kind == "text" {
			return fmt.Errorf("node: 文本素材不能作为配置参考")
		}
		config.References = append(config.References, ReferenceSlot{
			ID: newReferenceSlotID(), Kind: "independent_asset", AssetID: assetRecord.ID, Role: role,
		})
		service.normalizeDedicatedImageRoleOrder(ctx, record, &config, nil)
		draftStatements, err := nodeConfigStatements(nodeID, config, revision+1)
		if err != nil {
			return err
		}
		pendingAssets := map[string]asset.Asset{}
		if created {
			pendingAssets[assetRecord.ID] = assetRecord
		}
		prepared, err := service.completeDraftViewWithAssets(ctx, record, config, revision+1, true, pendingAssets)
		if err != nil {
			return err
		}
		statements := append(reuseStatements, draftStatements...)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		saved = prepared
		transition = NodeConfigTransition{
			ProjectID: record.ProjectID,
			NodeType:  record.Type,
			Before:    beforeSnapshot,
			After:     draftSnapshotForUndo(config, record.NodeReferences, revision+1),
		}
		if created {
			createdAssetID = assetRecord.ID
		}
		return nil
	})
	if err != nil {
		return NodeDraft{}, NodeConfigTransition{}, err
	}
	if createdAssetID != "" {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: createdAssetID, Kind: "created"})
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return saved, transition, nil
}

func (service *Service) validateDraftLibraryReference(ctx context.Context, record Node, config nodeConfig, item LibraryItemMedia, role string) error {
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
	if mode.MaxTotalMedia > 0 && isReferenceMediaKind(item.Kind) {
		mediaUsed := kindCounts["image"] + kindCounts["video"] + kindCounts["audio"]
		if mediaUsed+1 > mode.MaxTotalMedia {
			return fmt.Errorf("node: 该输入模式最多支持 %d 个参考媒体", mode.MaxTotalMedia)
		}
	}
	return nil
}

func (service *Service) countDraftReferences(ctx context.Context, record Node, config nodeConfig) (map[string]int, map[string]int) {
	return countInputsByRoleAndKind(service.draftReferenceInputs(ctx, record, config), "reference")
}

func (service *Service) draftReferenceInputs(ctx context.Context, record Node, config nodeConfig) []generation.Input {
	inputs := make([]generation.Input, 0, len(config.References)+len(record.NodeReferences))
	linked := make(map[string]NodeReference, len(record.NodeReferences))
	textAssetIDs := make([]string, 0, len(record.NodeReferences))
	for _, reference := range record.NodeReferences {
		linked[reference.SourceNodeID] = reference
		if reference.SourceType == generation.NodeKindText && reference.CurrentAssetID != "" {
			textAssetIDs = append(textAssetIDs, reference.CurrentAssetID)
		}
	}
	textAssets := map[string]asset.Asset{}
	if len(textAssetIDs) > 0 {
		if loaded, err := service.assets.GetAssets(ctx, textAssetIDs); err == nil {
			textAssets = loaded
		}
	}
	isNodeRefEmpty := func(reference NodeReference) bool {
		if reference.CurrentAssetID == "" {
			return true
		}
		if reference.SourceType != generation.NodeKindText {
			return false
		}
		textAsset, ok := textAssets[reference.CurrentAssetID]
		return !ok || (textAsset.Kind == generation.NodeKindText && strings.TrimSpace(textAsset.TextBody) == "")
	}
	for _, slot := range config.References {
		switch slot.Kind {
		case "node_reference":
			reference, ok := linked[slot.SourceNodeID]
			if !ok {
				continue
			}
			delete(linked, slot.SourceNodeID)
			inputs = append(inputs, generation.Input{
				Kind:  reference.SourceType,
				Role:  slot.Role,
				Empty: isNodeRefEmpty(reference),
			})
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
		inputs = append(inputs, generation.Input{
			Kind:  reference.SourceType,
			Role:  "reference",
			Empty: isNodeRefEmpty(reference),
		})
	}
	return inputs
}
