package node

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type NodeConfigPatch struct {
	ExpectedRevision   *int                         `json:"expected_revision,omitempty"`
	ExpectedProviderID *string                      `json:"expected_provider_id,omitempty"`
	ExpectedModelID    *string                      `json:"expected_model_id,omitempty"`
	ProviderID         *string                      `json:"provider_id,omitempty"`
	ModelID            *string                      `json:"model_id,omitempty"`
	InputMode          *string                      `json:"input_mode,omitempty"`
	Prompt             *[]generation.PromptToken    `json:"prompt,omitempty"`
	Params             map[string]string            `json:"params,omitempty"`
	DeleteParamKeys    []string                     `json:"delete_param_keys,omitempty"`
	ReplaceParams      bool                         `json:"replace_params,omitempty"`
	References         *[]ReferenceSlot             `json:"references,omitempty"`
	ExpectedPrompt     *[]generation.PromptToken    `json:"-"`
	ExpectedNodeType   string                       `json:"-"`
	ParamStash         map[string]map[string]string `json:"-"`
	DeleteStashKeys    []string                     `json:"-"`
	ReferenceRestore   *ReferenceRestorePatch       `json:"-"`
}

func (service *Service) UpdateNodeConfig(ctx context.Context, nodeID string, patch NodeConfigPatch) (NodeConfig, error) {
	saved, _, _, err := service.commitNodeConfigPatch(ctx, nodeID, patch, true)
	return saved, err
}

func (service *Service) UpdateNodeConfigWithTransition(ctx context.Context, nodeID string, patch NodeConfigPatch) (NodeConfig, NodeConfigTransition, error) {
	saved, transition, _, err := service.commitNodeConfigPatch(ctx, nodeID, patch, true)
	return saved, transition, err
}

// 按字段字面值恢复配置，不触发前向模型切换参数推导，供内存撤销栈执行字段级逆操作
func (service *Service) RestoreNodeConfigFields(ctx context.Context, nodeID string, patch NodeConfigPatch) (NodeConfig, error) {
	saved, _, _, err := service.commitNodeConfigPatch(ctx, nodeID, patch, false)
	return saved, err
}

// RestoreNodeConfigFieldsChecked 与 RestoreNodeConfigFields 相同，并额外返回本次是否实际写入变更（例如仅恢复提示词但当前提示词已被后续手动修改时返回 applied=false）
func (service *Service) RestoreNodeConfigFieldsChecked(ctx context.Context, nodeID string, patch NodeConfigPatch) (NodeConfig, bool, error) {
	saved, _, applied, err := service.commitNodeConfigPatch(ctx, nodeID, patch, false)
	return saved, applied, err
}

func (service *Service) CommitPromptEdit(
	ctx context.Context,
	nodeID string,
	expectedRevision int,
	baselinePrompt, finalPrompt []generation.PromptToken,
) (NodeConfig, error) {
	saved, _, err := service.CommitPromptEditWithTransition(ctx, nodeID, expectedRevision, baselinePrompt, finalPrompt)
	return saved, err
}

// 提示词编辑会话结算：仅在归一化最终值与已存提示词不同时写库并递增 revision，事务提交前先构造完整视图
func (service *Service) CommitPromptEditWithTransition(
	ctx context.Context,
	nodeID string,
	expectedRevision int,
	baselinePrompt, finalPrompt []generation.PromptToken,
) (NodeConfig, NodeConfigTransition, error) {
	var (
		saved      NodeConfig
		transition NodeConfigTransition
		persisted  bool
	)
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		target, err := service.loadConfigTarget(ctx, nodeID)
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
		if expectedRevision != revision {
			return ErrConfigRevisionConflict
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, target.nodeType))
			revision = 0
		}
		baseline := generation.NormalizePromptTokens(baselinePrompt)
		final := generation.NormalizePromptTokens(finalPrompt)
		preparedRecord := Node{
			ID:             nodeID,
			ProjectID:      target.projectID,
			Type:           target.nodeType,
			NodeReferences: target.linkedReferences,
		}
		if err := service.attachMediaPreviews(ctx, []*Node{&preparedRecord}); err != nil {
			return err
		}
		if generation.PromptTokensEqual(config.Prompt, final) {
			prepared, err := service.completeConfigViewWithAssets(ctx, preparedRecord, config, revision, exists, nil)
			if err != nil {
				return err
			}
			saved = prepared
		} else {
			nextConfig := config
			nextConfig.Prompt = generation.ClonePromptTokens(final)
			statements, err := nodeConfigStatements(nodeID, nextConfig, revision+1)
			if err != nil {
				return err
			}
			prepared, err := service.completeConfigViewWithAssets(ctx, preparedRecord, nextConfig, revision+1, true, nil)
			if err != nil {
				return err
			}
			if _, err := service.store.Transaction(ctx, statements); err != nil {
				return err
			}
			persisted = true
			saved = prepared
		}
		beforeView := nodeConfigFromStored(config)
		beforeView.Prompt = generation.ClonePromptTokens(baseline)
		afterView := nodeConfigFromStored(config)
		afterView.Prompt = generation.ClonePromptTokens(final)
		transition = NodeConfigTransition{
			ProjectID: target.projectID,
			NodeType:  target.nodeType,
			Before:    beforeView,
			After:     afterView,
		}
		return nil
	})
	if persisted && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	if err != nil {
		return NodeConfig{}, NodeConfigTransition{}, err
	}
	return saved, transition, nil
}

func (service *Service) commitNodeConfigPatch(
	ctx context.Context,
	nodeID string,
	patch NodeConfigPatch,
	applyModelRules bool,
) (NodeConfig, NodeConfigTransition, bool, error) {
	var (
		saved      NodeConfig
		transition NodeConfigTransition
		applied    bool
	)
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		target, err := service.loadConfigTarget(ctx, nodeID)
		if err != nil {
			return err
		}
		if patch.ExpectedNodeType != "" && target.nodeType != patch.ExpectedNodeType {
			return platform.WrapAppError("undo_target_type_changed", nil, ErrUndoTargetChanged)
		}
		if err := generation.EnsureNodeWritable(ctx, service.store, nodeID); err != nil {
			return err
		}
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if patch.ExpectedRevision != nil && *patch.ExpectedRevision != revision {
			return ErrConfigRevisionConflict
		}
		// 整表替换参考槽位必须携带规划基线修订号，防止覆盖随后由画布队列提交的连线
		if applyModelRules && patch.References != nil && patch.ExpectedRevision == nil {
			return ErrConfigRevisionConflict
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, target.nodeType))
			revision = 0
		}
		if patch.ExpectedProviderID != nil && config.ProviderID != *patch.ExpectedProviderID {
			return ErrConfigRevisionConflict
		}
		if patch.ExpectedModelID != nil && config.ModelID != *patch.ExpectedModelID {
			return ErrConfigRevisionConflict
		}
		beforeSnapshot := configSnapshotForUndo(config, target.linkedReferences, revision)

		statements, nextConfig, preparedRecord, assetsByID, didChange, err := service.planNodeConfigCommit(
			ctx, nodeID, target, config, revision, patch, applyModelRules,
		)
		if err != nil {
			return err
		}
		if !applyModelRules && !didChange {
			prepared, err := service.completeConfigViewWithAssets(ctx, preparedRecord, config, revision, exists, assetsByID)
			if err != nil {
				return err
			}
			saved = prepared
			return nil
		}
		prepared, err := service.completeConfigViewWithAssets(ctx, preparedRecord, nextConfig, revision+1, true, assetsByID)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		applied = true
		saved = prepared
		transition = NodeConfigTransition{
			ProjectID: target.projectID,
			NodeType:  target.nodeType,
			Before:    beforeSnapshot,
			After:     configSnapshotForUndo(nextConfig, preparedRecord.NodeReferences, revision+1),
		}
		return nil
	})
	if applied && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	if err != nil {
		return NodeConfig{}, NodeConfigTransition{}, false, err
	}
	return saved, transition, applied, nil
}

func (service *Service) planNodeConfigCommit(
	ctx context.Context,
	nodeID string,
	target configTarget,
	config storedNodeConfig,
	revision int,
	patch NodeConfigPatch,
	applyModelRules bool,
) ([]sqlite.Statement, storedNodeConfig, Node, map[string]asset.Asset, bool, error) {
	nextConfig, err := service.applyNodeConfigPatch(ctx, target, config, patch, applyModelRules)
	if err != nil {
		return nil, storedNodeConfig{}, Node{}, nil, false, err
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
		refsDiff   bool
	)
	switch {
	case patch.ReferenceRestore != nil:
		currentMerged := sanitizeReferenceSlots(mergeLinkedReferencesIntoConfig(config.References, target.linkedReferences))
		restoredSlots := mergeReferenceRestore(
			sanitizeReferenceSlots(patch.ReferenceRestore.Before),
			sanitizeReferenceSlots(patch.ReferenceRestore.After),
			currentMerged,
		)
		nextConfig.References = sanitizeReferenceSlots(ensureReferenceSlotIDs(restoredSlots))
		refStatements, nextRefs, loadedAssets, err := service.prepareReferenceRestoreStatements(
			ctx, nodeID, target.projectID, target.linkedReferences, nextConfig.References,
		)
		if err != nil {
			return nil, storedNodeConfig{}, Node{}, nil, false, err
		}
		statements = append(statements, refStatements...)
		preparedRecord.NodeReferences = nextRefs
		assetsByID = loadedAssets
		refsDiff = len(refStatements) > 0 || !slices.Equal(sanitizeReferenceSlots(config.References), nextConfig.References)
	case patch.References != nil:
		refStatements, nextRefs, loadedAssets, err := service.prepareConfigReferences(ctx, nodeID, target.projectID, nextConfig.References)
		if err != nil {
			return nil, storedNodeConfig{}, Node{}, nil, false, err
		}
		statements = append(statements, refStatements...)
		preparedRecord.NodeReferences = nextRefs
		assetsByID = loadedAssets
		nextConfig.References = sanitizeReferenceSlots(nextConfig.References)
		if applyModelRules {
			service.normalizeDedicatedImageRoleOrder(ctx, preparedRecord, &nextConfig, assetsByID)
		}
		refsDiff = true
	default:
		if err := service.attachMediaPreviews(ctx, []*Node{&preparedRecord}); err != nil {
			return nil, storedNodeConfig{}, Node{}, nil, false, err
		}
	}

	didChange := applyModelRules || refsDiff || !nodeConfigEqual(config, nextConfig)
	if !didChange {
		return nil, nextConfig, preparedRecord, assetsByID, false, nil
	}
	configStatements, err := nodeConfigStatements(nodeID, nextConfig, revision+1)
	if err != nil {
		return nil, storedNodeConfig{}, Node{}, nil, false, err
	}
	statements = append(statements, configStatements...)
	return statements, nextConfig, preparedRecord, assetsByID, true, nil
}

func (service *Service) ValidateNodeConfig(ctx context.Context, nodeID string, patch NodeConfigPatch) (generation.ValidationResult, error) {
	if service.catalog == nil {
		return generation.ValidationResult{}, platform.NewAppError("generation_service_unavailable", nil)
	}
	var result generation.ValidationResult
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		record, config, _, exists, err := service.loadNodeConfigSnapshot(ctx, nodeID)
		if err != nil {
			return err
		}
		target := configTarget{
			projectID:        record.ProjectID,
			nodeType:         record.Type,
			linkedReferences: record.NodeReferences,
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, target.nodeType))
		}
		candidate, err := service.applyNodeConfigPatch(ctx, target, config, patch, true)
		if err != nil {
			return err
		}
		candidateRecord := record
		if patch.References != nil {
			_, nextRefs, loadedAssets, err := service.prepareConfigReferences(ctx, nodeID, target.projectID, candidate.References)
			if err != nil {
				return err
			}
			candidateRecord.NodeReferences = nextRefs
			candidate.References = sanitizeReferenceSlots(candidate.References)
			service.normalizeDedicatedImageRoleOrder(ctx, candidateRecord, &candidate, loadedAssets)
		}

		model, resolved, err := service.resolveConfigModel(ctx, target.nodeType, candidate.ProviderID, candidate.ModelID)
		if err != nil {
			return err
		}
		mode, modeFound := referenceInputMode(model, candidate.InputMode)
		if !resolved || !modeFound {
			result = generation.ValidationResult{
				Valid: false,
				Errors: []generation.ValidationIssue{{
					Severity: "error",
					Code:     "model_or_mode_unavailable",
					Field:    "model_id",
				}},
				Warnings: []generation.ValidationIssue{},
			}
			return nil
		}

		inputs, _, err := service.generationInputs(ctx, candidateRecord, candidate)
		if err != nil {
			return err
		}
		result, err = service.catalog.ValidateConfig(ctx, generation.ValidationRequest{
			ProviderID: model.ProviderID,
			ModelID:    model.ID,
			NodeKind:   target.nodeType,
			InputMode:  mode.ID,
			Prompt:     candidate.Prompt,
			Params:     candidate.Params,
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
	target configTarget,
	current storedNodeConfig,
	patch NodeConfigPatch,
	applyModelRules bool,
) (storedNodeConfig, error) {
	next := storedNodeConfig{
		ProviderID: current.ProviderID,
		ModelID:    current.ModelID,
		InputMode:  current.InputMode,
		Prompt:     generation.ClonePromptTokens(current.Prompt),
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
				return storedNodeConfig{}, switchModelResolveError(err)
			}
			requestedMode := ""
			if patch.InputMode != nil {
				requestedMode = *patch.InputMode
			}
			currentView := nodeConfigFromStored(next)
			inputMode := selectSwitchModelInputMode(model, currentView, requestedMode)
			mode, modeFound := referenceInputMode(model, inputMode)
			next.ParamStash[ParamStashKey(next.ProviderID, next.ModelID)] = cloneStringMap(next.Params)
			stashed := next.ParamStash[ParamStashKey(model.ProviderID, model.ID)]
			next.Params = resolveSwitchModelParams(currentView, model, mode, modeFound, stashed)
			next.ProviderID = model.ProviderID
			next.ModelID = model.ID
			next.InputMode = inputMode
			if patch.References == nil && modeFound {
				next.References = mergeLinkedReferencesIntoConfig(next.References, target.linkedReferences)
				kinds, err := service.resolveConfigReferenceKinds(ctx, next.References, nil, target.linkedReferences)
				if err != nil {
					return storedNodeConfig{}, err
				}
				next.References = remapReferencesForMode(next.References, kinds, mode)
			}
		} else {
			if service.catalog != nil && providerID != "" && modelID != "" {
				model, resolveErr := service.catalog.ResolveProviderModel(ctx, providerID, modelID, "")
				switch {
				case resolveErr == nil:
					if model.NodeKind != target.nodeType {
						return storedNodeConfig{}, platform.NewAppError("model_node_kind_mismatch", nil)
					}
				case errors.Is(resolveErr, generation.ErrProviderNotFound), errors.Is(resolveErr, generation.ErrModelNotFound):
				default:
					return storedNodeConfig{}, resolveErr
				}
			}
			next.ProviderID = providerID
			next.ModelID = modelID
			if patch.InputMode != nil {
				if applyModelRules {
					if err := service.validateInputModeForCurrentModel(ctx, target.nodeType, next, *patch.InputMode); err != nil {
						return storedNodeConfig{}, err
					}
				}
				next.InputMode = *patch.InputMode
				if applyModelRules && patch.References == nil {
					if err := service.remapConfigReferencesForMode(ctx, target, &next); err != nil {
						return storedNodeConfig{}, err
					}
				}
			}
		}
	} else if patch.InputMode != nil {
		if applyModelRules {
			if err := service.validateInputModeForCurrentModel(ctx, target.nodeType, next, *patch.InputMode); err != nil {
				return storedNodeConfig{}, err
			}
		}
		next.InputMode = *patch.InputMode
		if applyModelRules && patch.References == nil {
			if err := service.remapConfigReferencesForMode(ctx, target, &next); err != nil {
				return storedNodeConfig{}, err
			}
		}
	}

	if patch.Prompt != nil {
		if patch.ExpectedPrompt == nil || generation.PromptTokensEqual(current.Prompt, *patch.ExpectedPrompt) {
			next.Prompt = generation.NormalizePromptTokens(*patch.Prompt)
		}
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
	for _, key := range patch.DeleteStashKeys {
		delete(next.ParamStash, key)
	}
	for key, entry := range patch.ParamStash {
		next.ParamStash[key] = cloneStringMap(entry)
	}
	if patch.References != nil {
		if err := validateUniqueReferenceSlotIDs(*patch.References); err != nil {
			return storedNodeConfig{}, err
		}
		next.References = ensureReferenceSlotIDs(cloneReferenceSlots(*patch.References))
	}
	return next, nil
}

func (service *Service) validateInputModeForCurrentModel(ctx context.Context, nodeType string, config storedNodeConfig, requestedMode string) error {
	model, resolved, err := service.resolveConfigModel(ctx, nodeType, config.ProviderID, config.ModelID)
	if err != nil || !resolved {
		return err
	}
	if _, ok := referenceInputMode(model, requestedMode); !ok {
		return platform.NewAppError("input_mode_unsupported", nil)
	}
	return nil
}

func (service *Service) remapConfigReferencesForMode(ctx context.Context, target configTarget, config *storedNodeConfig) error {
	model, resolved, err := service.resolveConfigModel(ctx, target.nodeType, config.ProviderID, config.ModelID)
	if err != nil || !resolved {
		return err
	}
	mode, ok := referenceInputMode(model, config.InputMode)
	if !ok {
		return nil
	}
	config.References = mergeLinkedReferencesIntoConfig(config.References, target.linkedReferences)
	kinds, err := service.resolveConfigReferenceKinds(ctx, config.References, nil, target.linkedReferences)
	if err != nil {
		return err
	}
	config.References = remapReferencesForMode(config.References, kinds, mode)
	return nil
}

func mergeLinkedReferencesIntoConfig(references []ReferenceSlot, linked []NodeReference) []ReferenceSlot {
	linkedSet := make(map[string]bool, len(linked))
	for _, ref := range linked {
		linkedSet[ref.SourceNodeID] = true
	}
	merged := make([]ReferenceSlot, 0, len(references)+len(linked))
	seenSources := make(map[string]bool, len(linked))
	for _, slot := range references {
		if slot.Kind == "node_reference" {
			if !linkedSet[slot.SourceNodeID] || seenSources[slot.SourceNodeID] {
				continue
			}
			seenSources[slot.SourceNodeID] = true
			if slot.Role == "" {
				slot.Role = "reference"
			}
		}
		merged = append(merged, slot)
	}
	for _, ref := range linked {
		if seenSources[ref.SourceNodeID] {
			continue
		}
		seenSources[ref.SourceNodeID] = true
		merged = append(merged, ReferenceSlot{
			ID:           newReferenceSlotID(),
			Kind:         "node_reference",
			SourceNodeID: ref.SourceNodeID,
			Role:         "reference",
		})
	}
	return merged
}

func independentReferenceSlots(slots []ReferenceSlot) []ReferenceSlot {
	out := make([]ReferenceSlot, 0, len(slots))
	for _, slot := range slots {
		if slot.Kind == "independent_asset" {
			out = append(out, ReferenceSlot{
				ID:      slot.ID,
				Kind:    slot.Kind,
				AssetID: slot.AssetID,
				Role:    slot.Role,
			})
		}
	}
	return out
}

// 对 (before, after, current) 执行三路合并，仅逆转本次配置命令实际改动的槽位，保留随后通过画布增删的 node_references
func mergeReferenceRestore(before, after, current []ReferenceSlot) []ReferenceSlot {
	beforeWire := make(map[string]ReferenceSlot)
	for _, slot := range before {
		if slot.Kind == "node_reference" {
			beforeWire[slot.SourceNodeID] = slot
		}
	}
	afterWire := make(map[string]ReferenceSlot)
	for _, slot := range after {
		if slot.Kind == "node_reference" {
			afterWire[slot.SourceNodeID] = slot
		}
	}
	currentWire := make(map[string]ReferenceSlot)
	for _, slot := range current {
		if slot.Kind == "node_reference" {
			currentWire[slot.SourceNodeID] = slot
		}
	}

	beforeIndep := independentReferenceSlots(before)
	afterIndep := independentReferenceSlots(after)
	currentIndep := independentReferenceSlots(current)
	indepChanged := !slices.Equal(beforeIndep, afterIndep)
	preserveCurrentIndep := !indepChanged && !slices.Equal(currentIndep, afterIndep)

	afterIndepIDs := make(map[string]bool, len(afterIndep))
	for _, slot := range afterIndep {
		afterIndepIDs[slot.ID] = true
	}
	var extraCurrent []ReferenceSlot
	for _, slot := range current {
		switch slot.Kind {
		case "node_reference":
			if _, inBefore := beforeWire[slot.SourceNodeID]; !inBefore {
				if _, inAfter := afterWire[slot.SourceNodeID]; !inAfter {
					extraCurrent = append(extraCurrent, slot)
				}
			}
		case "independent_asset":
			if preserveCurrentIndep {
				continue
			}
			if afterIndepIDs[slot.ID] {
				continue
			}
			extraCurrent = append(extraCurrent, slot)
		}
	}

	result := make([]ReferenceSlot, 0, len(before)+len(extraCurrent))
	for _, slot := range before {
		switch slot.Kind {
		case "node_reference":
			afterSlot, wasInAfter := afterWire[slot.SourceNodeID]
			if !wasInAfter {
				// 本次配置编辑移除了该连线，撤销时恢复；随后经画布重新建立时保留新槽位身份
				if curSlot, stillInCurrent := currentWire[slot.SourceNodeID]; stillInCurrent && curSlot.ID != "" {
					slot.ID = curSlot.ID
				}
				result = append(result, slot)
				continue
			}
			curSlot, stillInCurrent := currentWire[slot.SourceNodeID]
			if !stillInCurrent {
				// 本次编辑未移除该连线，而是随后经画布删除，不得复活
				continue
			}
			role := curSlot.Role
			if slot.Role != afterSlot.Role {
				role = slot.Role
			}
			// 身份被本次编辑改变时恢复编辑前 id，否则保留当前实时身份
			id := slot.ID
			if slot.ID == afterSlot.ID && curSlot.ID != "" {
				id = curSlot.ID
			}
			result = append(result, ReferenceSlot{
				ID:           id,
				Kind:         "node_reference",
				SourceNodeID: slot.SourceNodeID,
				Role:         role,
			})
		case "independent_asset":
			if preserveCurrentIndep {
				continue
			}
			result = append(result, slot)
		}
	}
	if preserveCurrentIndep {
		result = append(result, currentIndep...)
	}
	result = append(result, extraCurrent...)
	return result
}

func (service *Service) prepareReferenceRestoreStatements(
	ctx context.Context,
	nodeID, projectID string,
	currentLinked []NodeReference,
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

	currentSet := make(map[string]bool, len(currentLinked))
	for _, ref := range currentLinked {
		currentSet[ref.SourceNodeID] = true
	}
	nextSet := make(map[string]bool, len(sourceNodeIDs))
	nodeRefs := make([]NodeReference, 0, len(references))
	var statements []sqlite.Statement

	for _, slot := range references {
		switch slot.Kind {
		case "independent_asset":
			if slot.SourceNodeID != "" {
				return nil, nil, nil, platform.NewAppError("independent_asset_invalid", nil)
			}
			assetRecord, ok := assetsByID[slot.AssetID]
			if !ok {
				return nil, nil, nil, fmt.Errorf("%w: %s", asset.ErrAssetNotFound, slot.AssetID)
			}
			if !assetReady(assetRecord) || assetRecord.Kind == "text" || assetRecord.ProjectID != projectID {
				return nil, nil, nil, platform.NewAppError("project_media_asset_required", nil)
			}
		case "node_reference":
			source, ok := sourcesByID[slot.SourceNodeID]
			if !ok {
				return nil, nil, nil, platform.NewAppError("node_not_found", nil)
			}
			if slot.SourceNodeID == nodeID || source.projectID != projectID {
				return nil, nil, nil, platform.NewAppError("incompatible_node_reference", nil)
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
			nextSet[slot.SourceNodeID] = true
			if !currentSet[slot.SourceNodeID] {
				statements = append(statements, sqlite.Statement{
					SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?) ON CONFLICT DO NOTHING",
					Args: []any{slot.SourceNodeID, nodeID},
				})
			}
		default:
			return nil, nil, nil, platform.NewAppError("unknown_reference_slot_kind", nil)
		}
	}
	for _, ref := range currentLinked {
		if !nextSet[ref.SourceNodeID] {
			statements = append(statements, sqlite.Statement{
				SQL:  "DELETE FROM node_references WHERE source_node_id=? AND target_node_id=?",
				Args: []any{ref.SourceNodeID, nodeID},
			})
		}
	}
	return statements, nodeRefs, assetsByID, nil
}

func nodeConfigEqual(left, right storedNodeConfig) bool {
	if left.ProviderID != right.ProviderID ||
		left.ModelID != right.ModelID ||
		left.InputMode != right.InputMode ||
		!generation.PromptTokensEqual(left.Prompt, right.Prompt) ||
		!maps.Equal(left.Params, right.Params) ||
		!slices.Equal(sanitizeReferenceSlots(left.References), sanitizeReferenceSlots(right.References)) {
		return false
	}
	if len(left.ParamStash) != len(right.ParamStash) {
		return false
	}
	for key, leftEntry := range left.ParamStash {
		rightEntry, ok := right.ParamStash[key]
		if !ok || !maps.Equal(leftEntry, rightEntry) {
			return false
		}
	}
	return true
}

func (service *Service) prepareConfigReferences(
	ctx context.Context,
	nodeID, projectID string,
	references []ReferenceSlot,
) ([]sqlite.Statement, []NodeReference, map[string]asset.Asset, error) {
	if err := validateUniqueReferenceSlotIDs(references); err != nil {
		return nil, nil, nil, err
	}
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
				return nil, nil, nil, platform.NewAppError("independent_asset_invalid", nil)
			}
			assetRecord, ok := assetsByID[slot.AssetID]
			if !ok {
				return nil, nil, nil, fmt.Errorf("%w: %s", asset.ErrAssetNotFound, slot.AssetID)
			}
			if !assetReady(assetRecord) || assetRecord.Kind == "text" || assetRecord.ProjectID != projectID {
				return nil, nil, nil, platform.NewAppError("project_media_asset_required", nil)
			}
		case "node_reference":
			source, ok := sourcesByID[slot.SourceNodeID]
			if !ok {
				return nil, nil, nil, platform.NewAppError("node_not_found", nil)
			}
			if slot.SourceNodeID == nodeID || source.projectID != projectID {
				return nil, nil, nil, platform.NewAppError("incompatible_node_reference", nil)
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
			return nil, nil, nil, platform.NewAppError("unknown_reference_slot_kind", nil)
		}
	}
	return statements, nodeRefs, assetsByID, nil
}
