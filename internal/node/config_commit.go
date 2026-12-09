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

type NodeConfigPatch struct {
	ProviderID      *string           `json:"provider_id,omitempty"`
	ModelID         *string           `json:"model_id,omitempty"`
	InputMode       *string           `json:"input_mode,omitempty"`
	Prompt          *string           `json:"prompt,omitempty"`
	Params          map[string]string `json:"params,omitempty"`
	DeleteParamKeys []string          `json:"delete_param_keys,omitempty"`
	ReplaceParams   bool              `json:"replace_params,omitempty"`
	References      *[]ReferenceSlot  `json:"references,omitempty"`
}

func (service *Service) UpdateNodeConfig(ctx context.Context, nodeID string, patch NodeConfigPatch) (NodeDraft, error) {
	return service.commitNodeConfigPatch(ctx, nodeID, patch, true)
}

// 按字段字面值恢复配置，不触发前向模型切换参数推导，供内存撤销栈执行字段级逆操作
func (service *Service) RestoreNodeConfigFields(ctx context.Context, nodeID string, patch NodeConfigPatch) (NodeDraft, error) {
	return service.commitNodeConfigPatch(ctx, nodeID, patch, false)
}

func (service *Service) commitNodeConfigPatch(ctx context.Context, nodeID string, patch NodeConfigPatch, applyModelRules bool) (NodeDraft, error) {
	var saved NodeDraft
	committed := false
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		target, err := service.loadDraftTarget(ctx, nodeID)
		if err != nil {
			return err
		}
		if err := generation.EnsureNodeWritable(ctx, service.store, nodeID); err != nil {
			return err
		}
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, target.nodeType))
			revision = 0
		}

		nextConfig, err := service.applyNodeConfigPatch(ctx, target, config, patch, applyModelRules)
		if err != nil {
			return err
		}

		preparedRecord := Node{
			ID:             nodeID,
			ProjectID:      target.projectID,
			Type:           target.nodeType,
			NodeReferences: target.linkedReferences,
		}
		var (
			statements []sqlite.Statement
			assetsByID map[string]asset.Asset
		)
		if patch.References != nil {
			refStatements, nextRefs, loadedAssets, err := service.prepareConfigReferences(ctx, nodeID, target.projectID, nextConfig.References)
			if err != nil {
				return err
			}
			statements = append(statements, refStatements...)
			preparedRecord.NodeReferences = nextRefs
			assetsByID = loadedAssets
			nextConfig.References = sanitizeReferenceSlots(nextConfig.References)
			if applyModelRules {
				service.normalizeDedicatedImageRoleOrder(ctx, preparedRecord, &nextConfig, assetsByID)
			}
		} else {
			if err := service.attachMediaPreviews(ctx, []*Node{&preparedRecord}); err != nil {
				return err
			}
		}

		configStatements, err := nodeConfigStatements(nodeID, nextConfig, revision+1)
		if err != nil {
			return err
		}
		statements = append(statements, configStatements...)
		prepared, err := service.completeDraftViewWithAssets(ctx, preparedRecord, nextConfig, revision+1, true, assetsByID)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		committed = true
		saved = prepared
		return nil
	})
	if committed && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	if err != nil {
		return NodeDraft{}, err
	}
	return saved, nil
}

func (service *Service) ValidateNodeConfig(ctx context.Context, nodeID string, patch NodeConfigPatch) (generation.ValidationResult, error) {
	if service.catalog == nil {
		return generation.ValidationResult{}, fmt.Errorf("node: 生成服务不可用")
	}
	var result generation.ValidationResult
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		target, err := service.loadDraftTarget(ctx, nodeID)
		if err != nil {
			return err
		}
		config, _, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, target.nodeType))
		}
		candidate, err := service.applyNodeConfigPatch(ctx, target, config, patch, true)
		if err != nil {
			return err
		}
		draft := draftFromConfig(candidate)
		model, resolved, err := service.resolveDraftModel(ctx, target.nodeType, draft)
		if err != nil {
			return err
		}
		mode, modeFound := referenceInputMode(model, draft.InputMode)
		if !resolved || !modeFound {
			result = generation.ValidationResult{
				Valid: false,
				Errors: []generation.ValidationIssue{{
					Severity: "error",
					Code:     "model_or_mode_unavailable",
					Message:  "请选择可用的服务商与模型",
					Field:    "model_id",
				}},
				Warnings: []generation.ValidationIssue{},
			}
			return nil
		}

		linkedBySource := make(map[string]NodeReference, len(target.linkedReferences))
		for _, reference := range target.linkedReferences {
			linkedBySource[reference.SourceNodeID] = reference
		}
		inputs := make([]generation.Input, len(draft.References))
		for index, slot := range draft.References {
			input := generation.Input{Role: slot.Role}
			switch slot.Kind {
			case "independent_asset":
				assetRecord, err := service.independentGenerationAsset(ctx, target.projectID, slot.AssetID)
				if err != nil {
					return err
				}
				if !assetReady(assetRecord) {
					return fmt.Errorf("node: 参考素材尚未上传完成")
				}
				input.Kind = assetRecord.Kind
			case "node_reference":
				assetRecord, empty, err := service.resolveNodeReferenceAsset(
					ctx, validationAssetCandidates(slot, nil, linkedBySource)...,
				)
				if err != nil {
					return err
				}
				input.Empty = empty
				input.Kind = assetRecord.Kind
				if input.Kind == "" {
					if ref, ok := linkedBySource[slot.SourceNodeID]; ok {
						input.Kind = ref.SourceType
					}
				}
			default:
				return fmt.Errorf("node: 未知参考素材类型")
			}
			inputs[index] = input
		}
		result, err = service.catalog.ValidateDraft(ctx, generation.ValidationRequest{
			ProviderID: model.ProviderID,
			ModelID:    model.ID,
			NodeKind:   target.nodeType,
			InputMode:  mode.ID,
			Prompt:     draft.Prompt,
			Params:     draft.Params,
			Inputs:     inputs,
			ForSubmit:  true,
		})
		return err
	})
	if err != nil {
		return generation.ValidationResult{}, err
	}
	return result, nil
}

func (service *Service) applyNodeConfigPatch(
	ctx context.Context,
	target draftTarget,
	current nodeConfig,
	patch NodeConfigPatch,
	applyModelRules bool,
) (nodeConfig, error) {
	next := nodeConfig{
		ProviderID: current.ProviderID,
		ModelID:    current.ModelID,
		InputMode:  current.InputMode,
		Prompt:     current.Prompt,
		Params:     cloneStringMap(current.Params),
		ParamStash: cloneStash(current.ParamStash),
		References: cloneReferenceSlots(current.References),
	}

	if patch.ProviderID != nil || patch.ModelID != nil {
		providerID := next.ProviderID
		if patch.ProviderID != nil {
			providerID = *patch.ProviderID
		}
		modelID := next.ModelID
		if patch.ModelID != nil {
			modelID = *patch.ModelID
		}
		if applyModelRules && (providerID != next.ProviderID || modelID != next.ModelID) &&
			service.catalog != nil && providerID != "" && modelID != "" {
			model, err := service.catalog.ResolveProviderModel(ctx, providerID, modelID, target.nodeType)
			if err != nil {
				return nodeConfig{}, switchModelResolveError(err)
			}
			requestedMode := ""
			if patch.InputMode != nil {
				requestedMode = *patch.InputMode
			}
			currentDraft := draftFromConfig(next)
			inputMode := selectSwitchModelInputMode(model, currentDraft, requestedMode)
			mode, modeFound := referenceInputMode(model, inputMode)
			next.ParamStash[ParamStashKey(next.ProviderID, next.ModelID)] = cloneStringMap(next.Params)
			stashed := next.ParamStash[ParamStashKey(model.ProviderID, model.ID)]
			next.Params = resolveSwitchModelParams(currentDraft, model, mode, modeFound, stashed)
			next.ProviderID = model.ProviderID
			next.ModelID = model.ID
			next.InputMode = inputMode
			if patch.References == nil && modeFound {
				kinds, err := service.resolveDraftReferenceKinds(ctx, next.References, nil, target.linkedReferences)
				if err != nil {
					return nodeConfig{}, err
				}
				next.References = remapReferencesForMode(next.References, kinds, mode)
			}
		} else {
			if applyModelRules && service.catalog != nil && providerID != "" && modelID != "" {
				model, resolveErr := service.catalog.ResolveProviderModel(ctx, providerID, modelID, "")
				switch {
				case resolveErr == nil:
					if model.NodeKind != target.nodeType {
						return nodeConfig{}, fmt.Errorf("node: 模型与节点类型不兼容")
					}
				case errors.Is(resolveErr, generation.ErrProviderNotFound), errors.Is(resolveErr, generation.ErrModelNotFound):
				default:
					return nodeConfig{}, resolveErr
				}
			}
			next.ProviderID = providerID
			next.ModelID = modelID
			if patch.InputMode != nil {
				next.InputMode = *patch.InputMode
				if applyModelRules && patch.References == nil {
					if err := service.remapConfigReferencesForMode(ctx, target, &next); err != nil {
						return nodeConfig{}, err
					}
				}
			}
		}
	} else if patch.InputMode != nil {
		next.InputMode = *patch.InputMode
		if applyModelRules && patch.References == nil {
			if err := service.remapConfigReferencesForMode(ctx, target, &next); err != nil {
				return nodeConfig{}, err
			}
		}
	}

	if patch.Prompt != nil {
		next.Prompt = *patch.Prompt
	}
	if patch.ReplaceParams {
		next.Params = cloneStringMap(patch.Params)
	} else {
		for _, key := range patch.DeleteParamKeys {
			delete(next.Params, key)
		}
		for key, value := range patch.Params {
			next.Params[key] = value
		}
	}
	if patch.References != nil {
		next.References = cloneReferenceSlots(*patch.References)
	}
	return next, nil
}

func (service *Service) remapConfigReferencesForMode(ctx context.Context, target draftTarget, config *nodeConfig) error {
	model, resolved, err := service.resolveDraftModel(ctx, target.nodeType, draftFromConfig(*config))
	if err != nil || !resolved {
		return err
	}
	mode, ok := referenceInputMode(model, config.InputMode)
	if !ok {
		return nil
	}
	kinds, err := service.resolveDraftReferenceKinds(ctx, config.References, nil, target.linkedReferences)
	if err != nil {
		return err
	}
	config.References = remapReferencesForMode(config.References, kinds, mode)
	return nil
}

func (service *Service) prepareConfigReferences(
	ctx context.Context,
	nodeID, projectID string,
	references []ReferenceSlot,
) ([]sqlite.Statement, []NodeReference, map[string]asset.Asset, error) {
	independentAssetIDs := make([]string, 0, len(references))
	sourceNodeIDs := make([]string, 0, len(references))
	for _, slot := range references {
		switch slot.Kind {
		case "independent_asset":
			if slot.AssetID != "" {
				independentAssetIDs = append(independentAssetIDs, slot.AssetID)
			}
		case "node_reference":
			if slot.SourceNodeID != "" {
				sourceNodeIDs = append(sourceNodeIDs, slot.SourceNodeID)
			}
		}
	}
	assetsByID, err := service.assets.GetAssets(ctx, independentAssetIDs)
	if err != nil {
		return nil, nil, nil, err
	}
	sourcesByID, err := service.nodeReferenceSources(ctx, sourceNodeIDs)
	if err != nil {
		return nil, nil, nil, err
	}
	sourceAssetIDs := make([]string, 0, len(sourcesByID))
	for _, source := range sourcesByID {
		if source.sourceType != "text" && source.currentAssetID != "" {
			sourceAssetIDs = append(sourceAssetIDs, source.currentAssetID)
		}
	}
	sourcePreviews, err := service.assets.GetMediaPreviews(ctx, sourceAssetIDs)
	if err != nil {
		return nil, nil, nil, err
	}

	statements := []sqlite.Statement{
		{SQL: "DELETE FROM node_references WHERE target_node_id=?", Args: []any{nodeID}},
	}
	nodeRefs := make([]NodeReference, 0, len(references))
	for _, slot := range references {
		switch slot.Kind {
		case "independent_asset":
			if slot.SourceNodeID != "" {
				return nil, nil, nil, fmt.Errorf("node: independent assets only reference an asset id")
			}
			assetRecord, ok := assetsByID[slot.AssetID]
			if !ok {
				return nil, nil, nil, fmt.Errorf("%w: %s", asset.ErrAssetNotFound, slot.AssetID)
			}
			if !assetReady(assetRecord) || assetRecord.Kind == "text" || assetRecord.ProjectID != projectID {
				return nil, nil, nil, fmt.Errorf("node: 请选择本项目媒体素材")
			}
		case "node_reference":
			source, ok := sourcesByID[slot.SourceNodeID]
			if !ok {
				return nil, nil, nil, fmt.Errorf("node: not found: %s", slot.SourceNodeID)
			}
			if slot.SourceNodeID == nodeID || source.projectID != projectID {
				return nil, nil, nil, fmt.Errorf("node: 节点引用不兼容")
			}
			var sourceMedia *asset.MediaPreview
			if source.sourceType != "text" && source.currentAssetID != "" {
				if preview, exists := sourcePreviews[source.currentAssetID]; exists {
					copyPreview := preview
					sourceMedia = &copyPreview
				}
			}
			nodeRefs = append(nodeRefs, NodeReference{
				SourceNodeID:   slot.SourceNodeID,
				SourceType:     source.sourceType,
				CurrentAssetID: source.currentAssetID,
				SourceMedia:    sourceMedia,
			})
			statements = append(statements, sqlite.Statement{
				SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
				Args: []any{slot.SourceNodeID, nodeID},
			})
		default:
			return nil, nil, nil, fmt.Errorf("node: 未知参考素材类型")
		}
	}
	return statements, nodeRefs, assetsByID, nil
}
