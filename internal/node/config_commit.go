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

type NodeContentRestore struct {
	AssetID           string
	SelectedVersionID string
	TypeLocked        bool
	RestoreName       bool
	Name              string
	NameIsAuto        bool
}

func assetReady(record asset.Asset) bool {
	return record.Status == "" || record.Status == asset.StatusReady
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
		config, revision, exists, err := service.loadDraftConfig(ctx, nodeID)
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

		draftStatements, err := draftConfigStatements(nodeID, nextConfig, revision+1)
		if err != nil {
			return err
		}
		statements = append(statements, draftStatements...)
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
		config, _, exists, err := service.loadDraftConfig(ctx, nodeID)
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
	current draftConfig,
	patch NodeConfigPatch,
	applyModelRules bool,
) (draftConfig, error) {
	next := draftConfig{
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
				return draftConfig{}, switchModelResolveError(err)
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
					return draftConfig{}, err
				}
				next.References = remapReferencesForMode(next.References, kinds, mode)
			}
		} else {
			if applyModelRules && service.catalog != nil && providerID != "" && modelID != "" {
				model, resolveErr := service.catalog.ResolveProviderModel(ctx, providerID, modelID, "")
				switch {
				case resolveErr == nil:
					if model.NodeKind != target.nodeType {
						return draftConfig{}, fmt.Errorf("node: 模型与节点类型不兼容")
					}
				case errors.Is(resolveErr, generation.ErrProviderNotFound), errors.Is(resolveErr, generation.ErrModelNotFound):
				default:
					return draftConfig{}, resolveErr
				}
			}
			next.ProviderID = providerID
			next.ModelID = modelID
			if patch.InputMode != nil {
				next.InputMode = *patch.InputMode
				if applyModelRules && patch.References == nil {
					if err := service.remapConfigReferencesForMode(ctx, target, &next); err != nil {
						return draftConfig{}, err
					}
				}
			}
		}
	} else if patch.InputMode != nil {
		next.InputMode = *patch.InputMode
		if applyModelRules && patch.References == nil {
			if err := service.remapConfigReferencesForMode(ctx, target, &next); err != nil {
				return draftConfig{}, err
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

func (service *Service) remapConfigReferencesForMode(ctx context.Context, target draftTarget, config *draftConfig) error {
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

func sanitizeReferenceSlots(references []ReferenceSlot) []ReferenceSlot {
	out := make([]ReferenceSlot, len(references))
	for index, slot := range references {
		slot.Media = nil
		if slot.Kind == "node_reference" {
			slot.AssetID = ""
		}
		out[index] = slot
	}
	return out
}

func (service *Service) RestoreNodeContent(ctx context.Context, nodeID string, state NodeContentRestore) (Node, error) {
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		if state.AssetID != "" {
			assetRecord, err := service.assets.GetAsset(ctx, state.AssetID)
			if err != nil {
				return err
			}
			if !assetReady(assetRecord) || rules[current.Type].ContentKind != assetRecord.Kind || current.ProjectID != assetRecord.ProjectID {
				return fmt.Errorf("node: incompatible content")
			}
		}
		selectedVersionID := ""
		if state.SelectedVersionID != "" && state.AssetID != "" {
			version, err := generation.GetNodeVersionRow(ctx, service.store, nodeID, state.SelectedVersionID)
			switch {
			case err == nil && version.ProjectID == current.ProjectID && version.OutputAssetID == state.AssetID:
				selectedVersionID = version.ID
			case errors.Is(err, generation.ErrVersionNotFound):
				// 目标版本已被显式删除时仅恢复对应素材指针，避免破坏撤销
			case err != nil:
				return err
			}
		}
		// 节点一旦存在生成版本或非空内容，不可解除 type_locked
		typeLocked := state.TypeLocked || state.AssetID != "" || current.VersionCount > 0
		var stmt sqlite.Statement
		if state.RestoreName {
			stmt = sqlite.Statement{
				SQL: `UPDATE nodes
					SET current_asset_id=NULLIF(?,''),
						selected_version_id=NULLIF(?,''),
						type_locked=?,
						name=?,
						name_is_auto=?
					WHERE id=?`,
				Args: []any{state.AssetID, selectedVersionID, typeLocked, state.Name, state.NameIsAuto, nodeID},
			}
		} else {
			stmt = sqlite.Statement{
				SQL: `UPDATE nodes
					SET current_asset_id=NULLIF(?,''),
						selected_version_id=NULLIF(?,''),
						type_locked=?
					WHERE id=?`,
				Args: []any{state.AssetID, selectedVersionID, typeLocked, nodeID},
			}
		}
		_, err := service.store.Transaction(ctx, []sqlite.Statement{stmt})
		return err
	})
	if err != nil {
		return Node{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	return service.GetNode(ctx, nodeID)
}

func (service *Service) RestoreNodeName(ctx context.Context, nodeID, name string, nameIsAuto bool) (Node, error) {
	var updated Node
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.getNode(ctx, nodeID)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE nodes SET name=?,name_is_auto=? WHERE id=?",
			Args: []any{name, nameIsAuto, nodeID},
		}}); err != nil {
			return err
		}
		current.Name = name
		current.NameIsAuto = nameIsAuto
		updated = current
		return nil
	})
	if err != nil {
		return Node{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "renamed"})
	}
	return updated, nil
}

func (service *Service) RestoreNodeReference(ctx context.Context, ref DeletedReferenceSnapshot) error {
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		source, err := service.getNode(ctx, ref.SourceNodeID)
		if err != nil {
			return err
		}
		target, err := service.getNode(ctx, ref.TargetNodeID)
		if err != nil {
			return err
		}
		if ref.SourceNodeID == ref.TargetNodeID || source.ProjectID != target.ProjectID {
			return fmt.Errorf("node: incompatible reference")
		}
		if err := generation.EnsureNodeWritable(ctx, service.store, ref.TargetNodeID); err != nil {
			return err
		}
		config, revision, exists, err := service.loadDraftConfig(ctx, ref.TargetNodeID)
		if err != nil {
			return err
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, target.Type))
			revision = 0
		}
		role := ref.Role
		if role == "" {
			role = "reference"
		}
		found := false
		for index := range config.References {
			if config.References[index].Kind == "node_reference" && config.References[index].SourceNodeID == ref.SourceNodeID {
				config.References[index].Role = role
				found = true
				break
			}
		}
		if !found {
			slotIndex := ref.SlotIndex
			if slotIndex < 0 || slotIndex > len(config.References) {
				slotIndex = len(config.References)
			}
			config.References = append(config.References, ReferenceSlot{})
			copy(config.References[slotIndex+1:], config.References[slotIndex:])
			config.References[slotIndex] = ReferenceSlot{
				Kind:         "node_reference",
				SourceNodeID: ref.SourceNodeID,
				Role:         role,
			}
		}
		draftStatements, err := draftConfigStatements(ref.TargetNodeID, config, revision+1)
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?) ON CONFLICT DO NOTHING",
			Args: []any{ref.SourceNodeID, ref.TargetNodeID},
		}}
		_, err = service.store.Transaction(ctx, append(statements, draftStatements...))
		return err
	})
	if err == nil && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: ref.TargetNodeID, Kind: "updated"})
	}
	return err
}

func (service *Service) RestoreNodeType(ctx context.Context, nodeID, prevType, prevName string, prevNameIsAuto bool, prevConfig *NodeConfigPatch) (Node, error) {
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		if current.TypeLocked {
			return fmt.Errorf("node: type locked")
		}
		if _, ok := rules[prevType]; !ok {
			return fmt.Errorf("node: invalid type")
		}
		statements := []sqlite.Statement{{
			SQL:  "UPDATE nodes SET type=?,name=?,name_is_auto=? WHERE id=?",
			Args: []any{prevType, prevName, prevNameIsAuto, nodeID},
		}}
		if prevConfig != nil {
			config, revision, exists, err := service.loadDraftConfig(ctx, nodeID)
			if err != nil {
				return err
			}
			if !exists {
				config = configFromDraft(service.defaultDraft(ctx, prevType))
				revision = 0
			}
			target := draftTarget{projectID: current.ProjectID, nodeType: prevType, linkedReferences: current.NodeReferences}
			restoredConfig, err := service.applyNodeConfigPatch(ctx, target, config, *prevConfig, false)
			if err != nil {
				return err
			}
			draftStatements, err := draftConfigStatements(nodeID, restoredConfig, revision+1)
			if err != nil {
				return err
			}
			statements = append(statements, draftStatements...)
		}
		_, err := service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return Node{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	return service.GetNode(ctx, nodeID)
}
