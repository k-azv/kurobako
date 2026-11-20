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

type promptInputKey struct {
	blobID string
	role   string
}

// ApplySavedPrompt restores a saved generation recipe while preserving every
// live canvas wire. Recipe attachments consume matching wire inputs by blob
// and role before creating independent project assets.
func (service *Service) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int, savedPromptID string) (saved NodeDraft, err error) {
	createdAssetIDs := []string{}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		record, err := service.GetNode(ctx, nodeID)
		if err != nil {
			return err
		}
		config, revision, exists, err := service.loadDraftConfig(ctx, nodeID)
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
		paramsJSON := strings.TrimSpace(recipe.ParamsJSON)
		if paramsJSON == "" {
			paramsJSON = "{}"
		}
		params := map[string]string{}
		if err := json.Unmarshal([]byte(paramsJSON), &params); err != nil {
			return fmt.Errorf("node: 已保存提示词参数不是有效的 JSON 对象: %w", err)
		}
		if params == nil {
			return fmt.Errorf("node: 已保存提示词参数不是有效的 JSON 对象")
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, record.Type))
		}

		references := preservedNodeReferenceSlots(record, config.References)
		wireCounts := map[promptInputKey]int{}
		for _, slot := range references {
			if slot.Kind != "node_reference" || slot.AssetID == "" {
				continue
			}
			assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
			if err != nil {
				return err
			}
			if assetRecord.BlobID != "" {
				wireCounts[promptInputKey{blobID: assetRecord.BlobID, role: slot.Role}]++
			}
		}

		attachments := append([]SavedPromptAttachmentRecipe(nil), recipe.Attachments...)
		sort.SliceStable(attachments, func(left, right int) bool {
			return attachments[left].SlotIndex < attachments[right].SlotIndex
		})
		reusedByBlob := map[string]asset.Asset{}
		pendingAssets := map[string]asset.Asset{}
		statements := []sqlite.Statement{}
		draftAssets := []DraftAsset{}
		for _, attachment := range attachments {
			key := promptInputKey{blobID: attachment.BlobID, role: attachment.Role}
			if wireCounts[key] > 0 {
				wireCounts[key]--
				continue
			}
			assetRecord, cached := reusedByBlob[attachment.BlobID]
			if !cached {
				var reuseStatements []sqlite.Statement
				var created bool
				assetRecord, reuseStatements, created, err = service.assets.ReuseBlobInProjectStatements(
					ctx, record.ProjectID, attachment.BlobID, attachment.Name,
				)
				if err != nil {
					return err
				}
				if assetRecord.Kind == "text" {
					return fmt.Errorf("node: 文本素材不能作为已保存提示词附件")
				}
				reusedByBlob[attachment.BlobID] = assetRecord
				pendingAssets[assetRecord.ID] = assetRecord
				statements = append(statements, reuseStatements...)
				if created {
					createdAssetIDs = append(createdAssetIDs, assetRecord.ID)
				}
			}
			if attachment.Kind != "" && attachment.Kind != assetRecord.Kind {
				return fmt.Errorf("node: 已保存提示词附件类型与素材不兼容")
			}
			slot := ReferenceSlot{
				Kind: "independent_asset", AssetID: assetRecord.ID, Role: attachment.Role,
			}
			references = append(references, slot)
			draftAssets = append(draftAssets, DraftAsset{
				Slot:    fmt.Sprintf("reference:%d:%s", attachment.SlotIndex, attachment.Role),
				AssetID: assetRecord.ID,
			})
		}

		config.ProviderID = recipe.ProviderID
		config.ModelID = recipe.ModelID
		config.InputMode = recipe.InputMode
		config.Prompt = recipe.Prompt
		config.Params = cloneStringMap(params)
		config.References = references
		encoded, err := encodeDraftConfig(config)
		if err != nil {
			return err
		}
		preparedRecord := record
		preparedRecord.DraftAssets = draftAssets
		prepared, err := service.completeDraftViewWithAssets(ctx, preparedRecord, config, revision+1, true, pendingAssets)
		if err != nil {
			return err
		}
		statements = append(statements, sqlite.Statement{
			SQL: "DELETE FROM node_drafts WHERE node_id=?", Args: []any{nodeID},
		})
		for _, draftAsset := range draftAssets {
			statements = append(statements, sqlite.Statement{
				SQL:  "INSERT INTO node_drafts(node_id,slot,asset_id) VALUES(?,?,?)",
				Args: []any{nodeID, draftAsset.Slot, draftAsset.AssetID},
			})
		}
		statements = append(statements, draftConfigStatement(nodeID, encoded, revision+1))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		saved = prepared
		return nil
	})
	if err != nil {
		return NodeDraft{}, err
	}
	for _, assetID := range createdAssetIDs {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "created"})
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return saved, nil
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
			Kind: "node_reference", SourceNodeID: reference.SourceNodeID,
			AssetID: reference.CurrentAssetID, Role: role,
		})
	}
	for _, reference := range record.NodeReferences {
		if seen[reference.SourceNodeID] {
			continue
		}
		seen[reference.SourceNodeID] = true
		preserved = append(preserved, ReferenceSlot{
			Kind: "node_reference", SourceNodeID: reference.SourceNodeID,
			AssetID: reference.CurrentAssetID, Role: "reference",
		})
	}
	return preserved
}
