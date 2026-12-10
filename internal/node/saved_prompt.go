package node

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type existingSavedPromptWire struct {
	slotID string
	blobID string
	role   string
	used   bool
}

type savedPromptAttachmentPlan struct {
	references         []ReferenceSlot
	draftAssets        []DraftAsset
	statements         []sqlite.Statement
	createdAssetIDs    []string
	pendingAssets      map[string]asset.Asset
	slotIDBySavedIndex map[int]string
}

func parseSavedPromptParams(paramsJSON string) (map[string]string, error) {
	paramsJSON = strings.TrimSpace(paramsJSON)
	if paramsJSON == "" {
		paramsJSON = "{}"
	}
	params := map[string]string{}
	if err := json.Unmarshal([]byte(paramsJSON), &params); err != nil {
		return nil, fmt.Errorf("node: 已保存提示词参数不是有效的 JSON 对象: %w", err)
	}
	if params == nil {
		return nil, fmt.Errorf("node: 已保存提示词参数不是有效的 JSON 对象")
	}
	return params, nil
}

// 须在调用方 Store.WithWrite 内执行以保证素材查重与插入原子性
func (service *Service) prepareSavedPromptAttachments(
	ctx context.Context,
	projectID string,
	recipe SavedPromptRecipe,
	references []ReferenceSlot,
	wires []existingSavedPromptWire,
) (savedPromptAttachmentPlan, error) {
	plan := savedPromptAttachmentPlan{
		references:         references,
		pendingAssets:      map[string]asset.Asset{},
		slotIDBySavedIndex: make(map[int]string, len(recipe.Attachments)),
	}
	attachments := append([]SavedPromptAttachmentRecipe(nil), recipe.Attachments...)
	sort.SliceStable(attachments, func(left, right int) bool {
		return attachments[left].SlotIndex < attachments[right].SlotIndex
	})
	reusedByBlob := map[string]asset.Asset{}
	for _, attachment := range attachments {
		attachmentRole := normalizeVersionInputRole(attachment.Role)
		matchedWireID := ""
		for index := range wires {
			if wires[index].used || wires[index].blobID != attachment.BlobID || wires[index].role != attachmentRole {
				continue
			}
			wires[index].used = true
			matchedWireID = wires[index].slotID
			break
		}
		if matchedWireID != "" {
			plan.slotIDBySavedIndex[attachment.SlotIndex] = matchedWireID
			continue
		}
		assetRecord, cached := reusedByBlob[attachment.BlobID]
		if !cached {
			var reuseStatements []sqlite.Statement
			var created bool
			var err error
			assetRecord, reuseStatements, created, err = service.assets.ReuseBlobInProjectStatements(
				ctx, projectID, attachment.BlobID, attachment.Name,
			)
			if err != nil {
				return savedPromptAttachmentPlan{}, err
			}
			if assetRecord.Kind == "text" {
				return savedPromptAttachmentPlan{}, fmt.Errorf("node: 文本素材不能作为已保存提示词附件")
			}
			reusedByBlob[attachment.BlobID] = assetRecord
			plan.pendingAssets[assetRecord.ID] = assetRecord
			plan.statements = append(plan.statements, reuseStatements...)
			if created {
				plan.createdAssetIDs = append(plan.createdAssetIDs, assetRecord.ID)
			}
		}
		if attachment.Kind != "" && attachment.Kind != assetRecord.Kind {
			return savedPromptAttachmentPlan{}, fmt.Errorf("node: 已保存提示词附件类型与素材不兼容")
		}
		plan.draftAssets = append(plan.draftAssets, DraftAsset{
			Slot:    fmt.Sprintf("reference:%d:%s", len(plan.references), attachment.Role),
			AssetID: assetRecord.ID,
		})
		newSlot := ReferenceSlot{
			ID: newReferenceSlotID(), Kind: "independent_asset", AssetID: assetRecord.ID, Role: attachment.Role,
		}
		plan.references = append(plan.references, newSlot)
		plan.slotIDBySavedIndex[attachment.SlotIndex] = newSlot.ID
	}
	return plan, nil
}

func (service *Service) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int, savedPromptID string) (NodeDraft, error) {
	saved, _, err := service.ApplySavedPromptWithTransition(ctx, nodeID, expectedRevision, savedPromptID)
	return saved, err
}

func (service *Service) ApplySavedPromptWithTransition(ctx context.Context, nodeID string, expectedRevision int, savedPromptID string) (saved NodeDraft, transition NodeConfigTransition, err error) {
	createdAssetIDs := []string{}
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if expectedRevision != revision {
			return ErrDraftRevisionConflict
		}
		if service.savedPrompts == nil {
			return fmt.Errorf("node: 已保存提示词服务不可用")
		}
		recipe, err := service.savedPrompts.GetSavedPromptRecipe(ctx, savedPromptID, record.ProjectID)
		if err != nil {
			return err
		}
		if record.Type != recipe.NodeKind {
			return fmt.Errorf("node: 已保存提示词与节点类型不兼容")
		}
		params, err := parseSavedPromptParams(recipe.ParamsJSON)
		if err != nil {
			return err
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, record.Type))
		}
		beforeSnapshot := draftSnapshotForUndo(config, record.NodeReferences, revision)

		references := preservedNodeReferenceSlots(record, config.References)
		wires := make([]existingSavedPromptWire, 0, len(references))
		for _, slot := range references {
			if slot.Kind != "node_reference" || slot.AssetID == "" {
				continue
			}
			assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
			if err != nil {
				return err
			}
			if assetRecord.BlobID != "" {
				wires = append(wires, existingSavedPromptWire{
					slotID: slot.ID,
					blobID: assetRecord.BlobID,
					role:   normalizeVersionInputRole(slot.Role),
				})
			}
		}

		plan, err := service.prepareSavedPromptAttachments(ctx, record.ProjectID, recipe, references, wires)
		if err != nil {
			return err
		}
		createdAssetIDs = plan.createdAssetIDs

		config.ProviderID = recipe.ProviderID
		config.ModelID = recipe.ModelID
		config.InputMode = recipe.InputMode
		config.Prompt = restoreArchivedPromptTokens(recipe.Prompt, plan.slotIDBySavedIndex)
		config.Params = cloneStringMap(params)
		config.References = sanitizeReferenceSlots(plan.references)
		draftStatements, err := nodeConfigStatements(nodeID, config, revision+1)
		if err != nil {
			return err
		}
		prepared, err := service.completeDraftViewWithAssets(ctx, record, config, revision+1, true, plan.pendingAssets)
		if err != nil {
			return err
		}
		statements := append(plan.statements, draftStatements...)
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
		return nil
	})
	if err != nil {
		return NodeDraft{}, NodeConfigTransition{}, err
	}
	for _, assetID := range createdAssetIDs {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "created"})
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return saved, transition, nil
}

func (service *Service) PrepareNodeFromSavedPromptStatements(ctx context.Context, projectID, savedPromptID string) (Node, []sqlite.Statement, []string, error) {
	if service.savedPrompts == nil {
		return Node{}, nil, nil, fmt.Errorf("node: 已保存提示词服务不可用")
	}
	var created Node
	var statements []sqlite.Statement
	var createdAssetIDs []string
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		recipe, err := service.savedPrompts.GetSavedPromptRecipe(ctx, savedPromptID, projectID)
		if err != nil {
			return err
		}
		if _, ok := rules[recipe.NodeKind]; !ok {
			return fmt.Errorf("node: invalid type")
		}
		params, err := parseSavedPromptParams(recipe.ParamsJSON)
		if err != nil {
			return err
		}
		name, err := service.allocateAutomaticNodeName(ctx, projectID, recipe.NodeKind, "", "")
		if err != nil {
			return err
		}
		created = NewNode(projectID, recipe.NodeKind)
		created.Name = name
		created.NameIsAuto = true

		plan, err := service.prepareSavedPromptAttachments(ctx, projectID, recipe, nil, nil)
		if err != nil {
			return err
		}
		created.DraftAssets = plan.draftAssets

		config := configFromDraft(service.defaultDraft(ctx, recipe.NodeKind))
		config.ProviderID = recipe.ProviderID
		config.ModelID = recipe.ModelID
		config.InputMode = recipe.InputMode
		config.Prompt = restoreArchivedPromptTokens(recipe.Prompt, plan.slotIDBySavedIndex)
		config.Params = cloneStringMap(params)
		config.References = plan.references
		preparedDraft, err := service.completeDraftViewWithAssets(ctx, created, config, 1, true, plan.pendingAssets)
		if err != nil {
			return err
		}
		created.Draft = &preparedDraft
		nodeStatements, err := service.CreateNodeStatements(created)
		if err != nil {
			return err
		}
		createdAssetIDs = plan.createdAssetIDs
		statements = append(plan.statements, nodeStatements...)
		return nil
	})
	if err != nil {
		return Node{}, nil, nil, err
	}
	return created, statements, createdAssetIDs, nil
}

func preservedNodeReferenceSlots(record Node, configured []ReferenceSlot) []ReferenceSlot {
	linked := make(map[string]NodeReference, len(record.NodeReferences))
	for _, reference := range record.NodeReferences {
		linked[reference.SourceNodeID] = reference
	}
	preserved := []ReferenceSlot{}
	seen := map[string]bool{}
	for _, slot := range configured {
		if slot.Kind != "node_reference" {
			continue
		}
		reference, ok := linked[slot.SourceNodeID]
		if !ok || seen[slot.SourceNodeID] {
			continue
		}
		seen[slot.SourceNodeID] = true
		role := slot.Role
		if role == "" {
			role = "reference"
		}
		preserved = append(preserved, ReferenceSlot{
			ID: slot.ID, Kind: "node_reference", SourceNodeID: reference.SourceNodeID,
			AssetID: reference.CurrentAssetID, Role: role,
		})
	}
	for _, reference := range record.NodeReferences {
		if seen[reference.SourceNodeID] {
			continue
		}
		seen[reference.SourceNodeID] = true
		preserved = append(preserved, ReferenceSlot{
			ID: newReferenceSlotID(), Kind: "node_reference", SourceNodeID: reference.SourceNodeID,
			AssetID: reference.CurrentAssetID, Role: "reference",
		})
	}
	return ensureReferenceSlotIDs(preserved)
}
