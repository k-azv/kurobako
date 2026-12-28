package node

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type NodeConfigPatch struct {
	ExpectedRevision   *int                      `json:"expected_revision,omitempty"`
	ExpectedProviderID *string                   `json:"expected_provider_id,omitempty"`
	ExpectedModelID    *string                   `json:"expected_model_id,omitempty"`
	ProviderID         *string                   `json:"provider_id,omitempty"`
	ModelID            *string                   `json:"model_id,omitempty"`
	InputMode          *string                   `json:"input_mode,omitempty"`
	CandidateCount     *int                      `json:"candidate_count,omitempty"`
	Prompt             *[]generation.PromptToken `json:"prompt,omitempty"`
	Params             map[string]string         `json:"params,omitempty"`
	DeleteParamKeys    []string                  `json:"delete_param_keys,omitempty"`
	ReplaceParams      bool                      `json:"replace_params,omitempty"`
	References         *[]ReferenceSlot          `json:"references,omitempty"`
	ExpectedPrompt     *[]generation.PromptToken `json:"-"`
	ExpectedNodeType   string                    `json:"-"`
	ReferenceRestore   *ReferenceRestorePatch    `json:"-"`
	// ExpectedPromptSlotSources 记录待恢复提示词引用槽位的期望来源，回放前检测槽位身份是否被外部占用改绑
	ExpectedPromptSlotSources map[string]PromptSlotSource `json:"-"`
}

// PromptSlotSource 按槽位类型比较来源身份：node_reference 比对 Kind+SourceNodeID，independent_asset 比对 Kind+AssetID，design_sheet 比对 Kind+DesignSheetID
type PromptSlotSource struct {
	Kind          string
	SourceNodeID  string
	AssetID       string
	DesignSheetID string
}

func PromptSlotSourceFor(slot ReferenceSlot) PromptSlotSource {
	switch slot.Kind {
	case "node_reference":
		return PromptSlotSource{Kind: slot.Kind, SourceNodeID: slot.SourceNodeID}
	case "design_sheet":
		return PromptSlotSource{Kind: slot.Kind, DesignSheetID: slot.DesignSheetID}
	default:
		return PromptSlotSource{Kind: slot.Kind, AssetID: slot.AssetID}
	}
}

func ExtractPromptSlotSources(prompt []generation.PromptToken, references []ReferenceSlot) map[string]PromptSlotSource {
	referenced := make(map[string]bool, len(prompt))
	for _, token := range generation.NormalizePromptTokens(prompt) {
		if token.Type == generation.PromptTokenTypeRef && token.SlotID != "" {
			referenced[token.SlotID] = true
		}
	}
	sources := map[string]PromptSlotSource{}
	if len(referenced) == 0 {
		return sources
	}
	for _, slot := range references {
		if slot.ID != "" && referenced[slot.ID] {
			sources[slot.ID] = PromptSlotSourceFor(slot)
		}
	}
	return sources
}

// guardPromptSlotSources 仅当待恢复提示词引用的槽位仍存在于最终 References 且来源与期望不符（含期望未记录该槽位来源）时判冲突，槽位不存在时放行保留断链引用
func guardPromptSlotSources(prompt []generation.PromptToken, references []ReferenceSlot, expected map[string]PromptSlotSource) bool {
	if len(prompt) == 0 {
		return false
	}
	actual := make(map[string]PromptSlotSource, len(references))
	for _, slot := range references {
		if slot.ID != "" {
			actual[slot.ID] = PromptSlotSourceFor(slot)
		}
	}
	for _, token := range generation.NormalizePromptTokens(prompt) {
		if token.Type != generation.PromptTokenTypeRef || token.SlotID == "" {
			continue
		}
		source, exists := actual[token.SlotID]
		if !exists {
			continue
		}
		expectedSource, ok := expected[token.SlotID]
		if !ok || expectedSource != source {
			return true
		}
	}
	return false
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
	saved, _, applied, err := service.RestoreNodeConfigFieldsWithTransition(ctx, nodeID, patch)
	return saved, applied, err
}

// RestoreNodeConfigFieldsWithTransition 在字面恢复配置字段的同时返回事务内实际提交的前后快照，供撤销栈构造下一方向字段级补丁
func (service *Service) RestoreNodeConfigFieldsWithTransition(ctx context.Context, nodeID string, patch NodeConfigPatch) (NodeConfig, NodeConfigTransition, bool, error) {
	return service.commitNodeConfigPatch(ctx, nodeID, patch, false)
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
			statements = append(statements, platform.TouchProjectStatement(target.projectID, time.Now().UnixMilli()))
			if _, err := service.store.Transaction(ctx, statements); err != nil {
				return err
			}
			persisted = true
			saved = prepared
		}
		snapshot := configSnapshotForUndo(config, target.linkedReferences, revision)
		beforeView := snapshot
		beforeView.Prompt = generation.ClonePromptTokens(baseline)
		afterView := snapshot
		afterView.Prompt = generation.ClonePromptTokens(final)
		if persisted {
			afterView.Revision = revision + 1
			afterView.ExpectedRevision = revision + 1
		}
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
		saved             NodeConfig
		transition        NodeConfigTransition
		applied           bool
		reclaimedAssetIDs []string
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
		statements = append(statements, platform.TouchProjectStatement(target.projectID, time.Now().UnixMilli()))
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
		var reclaimErr error
		reclaimedAssetIDs, reclaimErr = service.ReclaimUnreferencedInternalAssets(ctx, removedIndependentAssetIDs(config.References, nextConfig.References))
		return reclaimErr
	})
	if applied && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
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
		currentMerged := SanitizeReferenceSlots(mergeLinkedReferencesIntoConfig(config.References, target.linkedReferences))
		restoredSlots := mergeReferenceRestore(
			SanitizeReferenceSlots(patch.ReferenceRestore.Before),
			SanitizeReferenceSlots(patch.ReferenceRestore.After),
			currentMerged,
		)
		nextConfig.References = SanitizeReferenceSlots(ensureReferenceSlotIDs(restoredSlots))
		refStatements, nextRefs, loadedAssets, err := service.prepareReferenceRestoreStatements(
			ctx, nodeID, target.projectID, target.linkedReferences, nextConfig.References,
		)
		if err != nil {
			return nil, storedNodeConfig{}, Node{}, nil, false, err
		}
		statements = append(statements, refStatements...)
		preparedRecord.NodeReferences = nextRefs
		assetsByID = loadedAssets
		refsDiff = len(refStatements) > 0 || !slices.EqualFunc(SanitizeReferenceSlots(config.References), nextConfig.References, ReferenceSlotEqual)
	case patch.References != nil || !referenceSlotsEqual(config.References, nextConfig.References):
		refStatements, nextRefs, loadedAssets, err := service.prepareConfigReferences(ctx, nodeID, target.projectID, nextConfig.References)
		if err != nil {
			return nil, storedNodeConfig{}, Node{}, nil, false, err
		}
		statements = append(statements, refStatements...)
		preparedRecord.NodeReferences = nextRefs
		assetsByID = loadedAssets
		nextConfig.References = SanitizeReferenceSlots(nextConfig.References)
		if applyModelRules {
			service.normalizeDedicatedImageRoleOrder(ctx, preparedRecord, &nextConfig, assetsByID)
		}
		refsDiff = true
	default:
		if err := service.attachMediaPreviews(ctx, []*Node{&preparedRecord}); err != nil {
			return nil, storedNodeConfig{}, Node{}, nil, false, err
		}
	}

	if !applyModelRules && patch.Prompt != nil &&
		guardPromptSlotSources(nextConfig.Prompt, nextConfig.References, patch.ExpectedPromptSlotSources) {
		nextConfig.Prompt = generation.ClonePromptTokens(config.Prompt)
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

func (service *Service) applyNodeConfigPatch(
	ctx context.Context,
	target configTarget,
	current storedNodeConfig,
	patch NodeConfigPatch,
	applyModelRules bool,
) (storedNodeConfig, error) {
	next := storedNodeConfig{
		ProviderID:     current.ProviderID,
		ModelID:        current.ModelID,
		InputMode:      current.InputMode,
		CandidateCount: normalizeCandidateCount(target.nodeType, current.CandidateCount),
		Prompt:         generation.ClonePromptTokens(current.Prompt),
		Params:         cloneStringMap(current.Params),
		References:     cloneReferenceSlots(current.References),
	}
	previousInputMode := current.InputMode
	modelSwitched := false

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
			resolved, err := service.resolveSelectableModel(ctx, target.nodeType, providerID, modelID)
			if err != nil {
				return storedNodeConfig{}, err
			}
			requestedMode := ""
			if patch.InputMode != nil {
				requestedMode = *patch.InputMode
			}
			candidate := next
			if patch.References == nil {
				candidate.References = mergeLinkedReferencesIntoConfig(candidate.References, target.linkedReferences)
			}
			kinds, err := service.resolveConfigReferenceKinds(ctx, candidate.References, nil, target.linkedReferences)
			if err != nil {
				return storedNodeConfig{}, err
			}
			designSheets, err := service.loadDesignSheetsForSlots(ctx, target.projectID, candidate.References)
			if err != nil {
				return storedNodeConfig{}, err
			}
			switched, err := applyCleanModelSwitch(candidate, resolved, kinds, requestedMode, designSheets)
			if err != nil {
				return storedNodeConfig{}, err
			}
			next = switched
			modelSwitched = true
		} else {
			if service.catalog != nil && providerID != "" && modelID != "" {
				resolved := service.catalog.ResolveModelForNode(ctx, providerID, modelID, target.nodeType)
				if !resolved.ProtectedMode && resolved.NodeKindMismatch {
					return storedNodeConfig{}, platform.NewAppError("model_node_kind_mismatch", nil)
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
	if applyModelRules && service.catalog != nil && next.ProviderID != "" && next.ModelID != "" {
		resolved := service.catalog.ResolveModelForNode(ctx, next.ProviderID, next.ModelID, target.nodeType)
		if !resolved.ProtectedMode && resolved.Status != generation.ResolvedModelStatusUnavailable && !resolved.NodeKindMismatch {
			if mode, ok := schemaModeSpec(resolved.Capabilities, next.InputMode); ok {
				changedKeys := map[string]bool{}
				for key := range patch.Params {
					changedKeys[key] = true
				}
				next.Params = autoSnapParamsForMode(
					resolved.Capabilities, mode, next.Params, changedKeys, modelSwitched || next.InputMode != previousInputMode,
				)
			}
		}
	}
	if patch.CandidateCount != nil {
		next.CandidateCount = normalizeCandidateCount(target.nodeType, *patch.CandidateCount)
	}
	if patch.References != nil {
		if err := validateUniqueReferenceSlotIDs(*patch.References); err != nil {
			return storedNodeConfig{}, err
		}
		next.References = ensureReferenceSlotIDs(cloneReferenceSlots(*patch.References))
	}
	next.CandidateCount = normalizeCandidateCount(target.nodeType, next.CandidateCount)
	return next, nil
}

func (service *Service) validateInputModeForCurrentModel(ctx context.Context, nodeType string, config storedNodeConfig, requestedMode string) error {
	resolved, ok, err := service.resolveConfigModel(ctx, nodeType, config.ProviderID, config.ModelID)
	if err != nil || !ok {
		return err
	}
	if _, ok := schemaModeSpec(resolved.Capabilities, requestedMode); !ok {
		return platform.NewAppError("input_mode_unsupported", nil)
	}
	return nil
}

func (service *Service) remapConfigReferencesForMode(ctx context.Context, target configTarget, config *storedNodeConfig) error {
	resolved, ok, err := service.resolveConfigModel(ctx, target.nodeType, config.ProviderID, config.ModelID)
	if err != nil || !ok {
		return err
	}
	mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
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

func nonWireReferenceSlots(slots []ReferenceSlot) []ReferenceSlot {
	out := make([]ReferenceSlot, 0, len(slots))
	for _, slot := range slots {
		switch slot.Kind {
		case "independent_asset":
			out = append(out, ReferenceSlot{
				ID:      slot.ID,
				Kind:    slot.Kind,
				AssetID: slot.AssetID,
				Role:    slot.Role,
			})
		case "design_sheet":
			out = append(out, ReferenceSlot{
				ID:            slot.ID,
				Kind:          slot.Kind,
				DesignSheetID: slot.DesignSheetID,
				Role:          "reference",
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

	beforeNonWire := nonWireReferenceSlots(before)
	afterNonWire := nonWireReferenceSlots(after)
	currentNonWire := nonWireReferenceSlots(current)
	nonWireChanged := !slices.EqualFunc(beforeNonWire, afterNonWire, ReferenceSlotEqual)
	preserveCurrentNonWire := !nonWireChanged && !slices.EqualFunc(currentNonWire, afterNonWire, ReferenceSlotEqual)

	afterNonWireIDs := make(map[string]bool, len(afterNonWire))
	for _, slot := range afterNonWire {
		afterNonWireIDs[slot.ID] = true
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
		case "independent_asset", "design_sheet":
			if preserveCurrentNonWire {
				continue
			}
			if afterNonWireIDs[slot.ID] {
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
		case "independent_asset", "design_sheet":
			if preserveCurrentNonWire {
				continue
			}
			result = append(result, slot)
		}
	}
	if preserveCurrentNonWire {
		result = append(result, currentNonWire...)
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
		case "design_sheet":
			if err := validateDesignSheetSlot(slot); err != nil {
				return nil, nil, nil, err
			}
		default:
			return nil, nil, nil, platform.NewAppError("unknown_reference_slot_kind", nil)
		}
	}
	if err := validateNoDuplicateDesignSheetIDs(references); err != nil {
		return nil, nil, nil, err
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
	return left.ProviderID == right.ProviderID &&
		left.ModelID == right.ModelID &&
		left.InputMode == right.InputMode &&
		normalizeCandidateCountValue(left.CandidateCount) == normalizeCandidateCountValue(right.CandidateCount) &&
		generation.PromptTokensEqual(left.Prompt, right.Prompt) &&
		maps.Equal(left.Params, right.Params) &&
		referenceSlotsEqual(left.References, right.References)
}

func (service *Service) prepareConfigReferences(
	ctx context.Context,
	nodeID, projectID string,
	references []ReferenceSlot,
) ([]sqlite.Statement, []NodeReference, map[string]asset.Asset, error) {
	if err := validateUniqueReferenceSlotIDs(references); err != nil {
		return nil, nil, nil, err
	}
	if err := validateNoDuplicateDesignSheetIDs(references); err != nil {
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
		case "design_sheet":
			if err := validateDesignSheetSlot(slot); err != nil {
				return nil, nil, nil, err
			}
		default:
			return nil, nil, nil, platform.NewAppError("unknown_reference_slot_kind", nil)
		}
	}
	return statements, nodeRefs, assetsByID, nil
}
