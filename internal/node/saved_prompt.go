package node

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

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

type pendingSavedPromptAttachment struct {
	attachment     SavedPromptAttachmentRecipe
	referenceIndex int
}

type savedPromptAttachmentPlan struct {
	references         []ReferenceSlot
	statements         []sqlite.Statement
	createdAssetIDs    []string
	pendingAssets      map[string]asset.Asset
	slotIDBySavedIndex map[int]string
	pending            []pendingSavedPromptAttachment
}

func parseSavedPromptParams(paramsJSON string) (map[string]string, error) {
	paramsJSON = strings.TrimSpace(paramsJSON)
	if paramsJSON == "" {
		paramsJSON = "{}"
	}
	params := map[string]string{}
	if err := json.Unmarshal([]byte(paramsJSON), &params); err != nil {
		return nil, platform.NewAppError("invalid_params_json", nil)
	}
	if params == nil {
		return nil, platform.NewAppError("invalid_params_json", nil)
	}
	return params, nil
}

func (service *Service) planSavedPromptAttachments(
	ctx context.Context,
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
	for _, attachment := range attachments {
		attachmentRole := normalizeSlotRole(attachment.Role)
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
		blob, err := service.assets.GetBlob(ctx, attachment.BlobID)
		if err != nil {
			return savedPromptAttachmentPlan{}, err
		}
		if blob.Kind == "text" {
			return savedPromptAttachmentPlan{}, platform.NewAppError("text_asset_cannot_be_prompt_attachment", nil)
		}
		if attachment.Kind != "" && attachment.Kind != blob.Kind {
			return savedPromptAttachmentPlan{}, platform.NewAppError("saved_prompt_attachment_incompatible", nil)
		}
		newSlot := ReferenceSlot{ID: newReferenceSlotID(), Kind: "independent_asset", Role: attachment.Role}
		plan.references = append(plan.references, newSlot)
		plan.slotIDBySavedIndex[attachment.SlotIndex] = newSlot.ID
		plan.pending = append(plan.pending, pendingSavedPromptAttachment{
			attachment: attachment, referenceIndex: len(plan.references) - 1,
		})
	}
	return plan, nil
}

// 须在调用方 Store.WithWrite 内执行以保证素材查重与插入原子性
func (service *Service) materializeSavedPromptAttachments(
	ctx context.Context,
	projectID string,
	plan *savedPromptAttachmentPlan,
) (statements []sqlite.Statement, createdAssetIDs []string, pendingAssets map[string]asset.Asset, err error) {
	pendingAssets = map[string]asset.Asset{}
	reusedByBlob := map[string]asset.Asset{}
	for _, pending := range plan.pending {
		attachment := pending.attachment
		assetRecord, cached := reusedByBlob[attachment.BlobID]
		if !cached {
			var reuseStatements []sqlite.Statement
			var created bool
			assetRecord, reuseStatements, created, err = service.assets.ReuseBlobInProjectStatements(
				ctx, projectID, attachment.BlobID, attachment.Name,
			)
			if err != nil {
				return nil, nil, nil, err
			}
			if assetRecord.Kind == "text" {
				return nil, nil, nil, platform.NewAppError("text_asset_cannot_be_prompt_attachment", nil)
			}
			if attachment.Kind != "" && attachment.Kind != assetRecord.Kind {
				return nil, nil, nil, platform.NewAppError("saved_prompt_attachment_incompatible", nil)
			}
			reusedByBlob[attachment.BlobID] = assetRecord
			pendingAssets[assetRecord.ID] = assetRecord
			statements = append(statements, reuseStatements...)
			if created {
				createdAssetIDs = append(createdAssetIDs, assetRecord.ID)
			}
		}
		plan.references[pending.referenceIndex].AssetID = assetRecord.ID
	}
	return statements, createdAssetIDs, pendingAssets, nil
}

// 须在调用方 Store.WithWrite 内执行以保证素材查重与插入原子性
func (service *Service) prepareSavedPromptAttachments(
	ctx context.Context,
	projectID string,
	recipe SavedPromptRecipe,
	references []ReferenceSlot,
	wires []existingSavedPromptWire,
) (savedPromptAttachmentPlan, error) {
	plan, err := service.planSavedPromptAttachments(ctx, recipe, references, wires)
	if err != nil {
		return savedPromptAttachmentPlan{}, err
	}
	statements, created, pendingAssets, err := service.materializeSavedPromptAttachments(ctx, projectID, &plan)
	if err != nil {
		return savedPromptAttachmentPlan{}, err
	}
	plan.statements = statements
	plan.createdAssetIDs = created
	plan.pendingAssets = pendingAssets
	return plan, nil
}

func (service *Service) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int64, expectedWireSignature string, savedPromptID string) (NodeConfig, error) {
	saved, _, err := service.ApplySavedPromptWithTransition(ctx, nodeID, expectedRevision, expectedWireSignature, savedPromptID)
	return saved, err
}

func (service *Service) ApplySavedPromptWithTransition(
	ctx context.Context,
	nodeID string,
	expectedRevision int64,
	expectedWireSignature string,
	savedPromptID string,
) (saved NodeConfig, transition NodeConfigTransition, err error) {
	createdAssetIDs := []string{}
	committed := false
	var reclaimedAssetIDs []string
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		overwriteCtx, err := service.prepareOverwriteContext(ctx, record, config, revision, exists)
		if err != nil {
			return err
		}
		if err := verifyOverwriteBasis(int64(overwriteCtx.revision), overwriteCtx.wireSignature, expectedRevision, expectedWireSignature); err != nil {
			return err
		}
		planned, err := service.planConfigOverwrite(ctx, overwriteCtx, ConfigOverwriteTarget{
			Kind: ConfigOverwriteTargetSavedPrompt, SavedPromptID: savedPromptID,
		})
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{}
		pendingAssets := map[string]asset.Asset{}
		next := planned.NextStored
		if planned.AttachmentPlan != nil {
			materializedStatements, created, assetsMap, err := service.materializeSavedPromptAttachments(
				ctx, record.ProjectID, planned.AttachmentPlan,
			)
			if err != nil {
				return err
			}
			createdAssetIDs = created
			pendingAssets = assetsMap
			statements = append(statements, materializedStatements...)
			next.References = SanitizeReferenceSlots(planned.AttachmentPlan.references)
		}
		configStatements, err := nodeConfigStatements(nodeID, next, overwriteCtx.revision+1)
		if err != nil {
			return err
		}
		prepared, err := service.completeConfigViewWithAssets(ctx, overwriteCtx.record, next, overwriteCtx.revision+1, true, pendingAssets)
		if err != nil {
			return err
		}
		statements = append(statements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(record.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		committed = true
		saved = prepared
		transition = NodeConfigTransition{
			ProjectID: record.ProjectID,
			NodeType:  record.Type,
			Before:    configSnapshotForUndo(overwriteCtx.config, overwriteCtx.record.NodeReferences, overwriteCtx.revision),
			After:     configSnapshotForUndo(next, overwriteCtx.record.NodeReferences, overwriteCtx.revision+1),
		}
		reclaimedAssetIDs, err = service.ReclaimUnreferencedInternalAssets(ctx, removedIndependentAssetIDs(overwriteCtx.config.References, next.References))
		return err
	})
	if committed {
		for _, assetID := range createdAssetIDs {
			service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "created"})
		}
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
	}
	if err != nil {
		return NodeConfig{}, NodeConfigTransition{}, err
	}
	return saved, transition, nil
}

func (service *Service) PrepareNodeFromSavedPromptStatements(ctx context.Context, projectID, savedPromptID string) (Node, []sqlite.Statement, []string, error) {
	if service.savedPrompts == nil {
		return Node{}, nil, nil, platform.NewAppError("saved_prompt_service_unavailable", nil)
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
			return platform.NewAppError("invalid_node_type", nil)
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
		config := storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, recipe.NodeKind))
		config.ProviderID = recipe.ProviderID
		config.ModelID = recipe.ModelID
		config.InputMode = recipe.InputMode
		config.Prompt = restoreArchivedPromptTokens(recipe.Prompt, plan.slotIDBySavedIndex)
		config.Params = cloneStringMap(params)
		config.References = plan.references
		prepared, err := service.completeConfigViewWithAssets(ctx, created, config, 1, true, plan.pendingAssets)
		if err != nil {
			return err
		}
		created.Config = &prepared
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
