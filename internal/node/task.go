package node

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
)

func (service *Service) resolveNodeReferenceAsset(ctx context.Context, assetIDs ...string) (asset.Asset, bool, error) {
	for _, assetID := range assetIDs {
		if assetID == "" {
			continue
		}
		assetRecord, err := service.assets.GetAsset(ctx, assetID)
		switch {
		case errors.Is(err, asset.ErrAssetNotFound):
			continue
		case err != nil:
			return asset.Asset{}, false, err
		case assetRecord.Kind == generation.NodeKindText && strings.TrimSpace(assetRecord.TextBody) == "":
			return assetRecord, true, nil
		default:
			return assetRecord, false, nil
		}
	}
	return asset.Asset{}, true, nil
}

func (service *Service) independentGenerationAsset(ctx context.Context, projectID, assetID string) (asset.Asset, error) {
	assetRecord, err := service.assets.GetAsset(ctx, assetID)
	if err != nil {
		return asset.Asset{}, err
	}
	if !assetReady(assetRecord) {
		return asset.Asset{}, platform.WrapAppError("asset_not_ready", nil, ErrAssetNotReady)
	}
	if assetRecord.Kind == generation.NodeKindText || assetRecord.ProjectID != projectID {
		return asset.Asset{}, platform.NewAppError("project_media_asset_required", nil)
	}
	return assetRecord, nil
}

func (service *Service) SubmitNodeTask(ctx context.Context, id string) (summary generation.TaskSummary, err error) {
	var afterCommit func()
	err = service.withWritableNode(ctx, id, func(ctx context.Context, record Node) error {
		if service.catalog == nil {
			return platform.NewAppError("generation_service_unavailable", nil)
		}
		config, _, exists, err := service.loadNodeConfig(ctx, id)
		if err != nil {
			return err
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, record.Type))
		}
		inputs, plan, err := service.generationInputs(ctx, record, config)
		if err != nil {
			return err
		}
		evaluated, err := service.evaluateConfig(ctx, record.Type, config, inputs)
		if err != nil {
			return err
		}
		if !evaluated.Evaluated.CanSubmit {
			return submitPreflightError(evaluated)
		}
		prompt, err := archivePromptTokens(config.Prompt, plan.slotIndices, plan.labels)
		if err != nil {
			return err
		}
		var commit func()
		summary, commit, err = service.catalog.SubmitTask(ctx, generation.TaskSubmission{
			ProjectID:      record.ProjectID,
			NodeID:         record.ID,
			NodeKind:       record.Type,
			ProviderID:     config.ProviderID,
			ModelID:        config.ModelID,
			InputMode:      config.InputMode,
			Prompt:         prompt,
			Params:         generation.EffectiveParamValues(evaluated.Resolved.Capabilities, config.InputMode, config.Params),
			Inputs:         plan.frozen,
			CandidateCount: normalizeCandidateCount(record.Type, config.CandidateCount),
		})
		if err != nil {
			return err
		}
		afterCommit = commit
		return nil
	})
	if err != nil {
		return generation.TaskSummary{}, err
	}
	if afterCommit == nil {
		return generation.TaskSummary{}, fmt.Errorf("node: generation submission returned no commit callback")
	}
	afterCommit()
	return summary, nil
}

func submitPreflightError(result evaluatedConfigResult) error {
	if result.Evaluated.ProtectedMode || result.Resolved.ProtectedMode {
		return generation.ErrProviderStoreProtected
	}
	switch result.Resolved.Status {
	case generation.ResolvedModelStatusDisabled:
		return generation.ErrModelDisabled
	case generation.ResolvedModelStatusUnavailable:
		if result.Resolved.ProviderID != "" {
			if !result.Resolved.ProviderExists {
				return platform.WrapAppError("provider_unavailable_reselect", nil, generation.ErrProviderNotFound)
			}
			if result.Resolved.ModelID != "" {
				return platform.WrapAppError("model_unavailable_reselect", nil, generation.ErrModelNotFound)
			}
		}
	case generation.ResolvedModelStatusAvailable:
		if result.Resolved.NodeKindMismatch {
			return generation.ErrModelNodeKind
		}
	}
	issues := make([]platform.ErrorIssue, 0, len(result.Evaluated.SubmitErrors))
	for _, issue := range result.Evaluated.SubmitErrors {
		if issue.Severity != "error" {
			continue
		}
		issues = append(issues, platform.ErrorIssue{
			Code: issue.Code, Field: issue.Field, Params: maps.Clone(issue.Params),
		})
	}
	return platform.NewValidationAppError(issues)
}

type frozenInputPlan struct {
	frozen      []generation.FrozenInput
	slotIndices map[string]int
	labels      map[string]string
}

func (service *Service) generationInputs(ctx context.Context, record Node, config storedNodeConfig) ([]generation.Input, frozenInputPlan, error) {
	type resolvedSlot struct {
		slotID       string
		role         string
		kind         string
		label        string
		asset        asset.Asset
		empty        bool
		frozen       bool
		sourceNodeID string
	}
	sourceNames, err := service.sourceNodeNames(ctx, record)
	if err != nil {
		return nil, frozenInputPlan{}, err
	}
	resolveNodeReference := func(reference NodeReference, role, slotID string) (resolvedSlot, error) {
		resolved := resolvedSlot{
			slotID: slotID, role: role, kind: reference.SourceType,
			label:        strings.TrimSpace(sourceNames[reference.SourceNodeID]),
			sourceNodeID: reference.SourceNodeID,
		}
		assetRecord, empty, err := service.resolveNodeReferenceAsset(ctx, reference.CurrentAssetID)
		if err != nil {
			return resolvedSlot{}, err
		}
		if assetRecord.ID != "" {
			resolved.kind = assetRecord.Kind
		}
		resolved.asset = assetRecord
		resolved.empty = empty
		resolved.frozen = !empty
		return resolved, nil
	}
	linked := make(map[string]NodeReference, len(record.NodeReferences))
	for _, reference := range record.NodeReferences {
		linked[reference.SourceNodeID] = reference
	}
	slots := make([]resolvedSlot, 0, len(config.References)+len(record.NodeReferences))
	kindFallbackCount := make(map[string]int)
	for _, slot := range config.References {
		role := slot.Role
		if role == "" {
			role = "reference"
		}
		switch slot.Kind {
		case "node_reference":
			reference, ok := linked[slot.SourceNodeID]
			if !ok {
				continue
			}
			delete(linked, slot.SourceNodeID)
			resolved, err := resolveNodeReference(reference, role, slot.ID)
			if err != nil {
				return nil, frozenInputPlan{}, err
			}
			slots = append(slots, resolved)
		case "independent_asset":
			assetRecord, err := service.independentGenerationAsset(ctx, record.ProjectID, slot.AssetID)
			if err != nil {
				return nil, frozenInputPlan{}, err
			}
			label := nodeNameWithoutExtension(filepath.Base(assetRecord.Name))
			if isMechanicalMediaStem(label) {
				kindFallbackCount[assetRecord.Kind]++
				label = locales.NodeDefaultNumberedName(
					nodeKindNamePrefix(assetRecord.Kind), kindFallbackCount[assetRecord.Kind])
			}
			slots = append(slots, resolvedSlot{
				slotID: slot.ID, role: role, kind: assetRecord.Kind,
				label: label,
				asset: assetRecord, frozen: true,
			})
		default:
			return nil, frozenInputPlan{}, platform.NewAppError("unknown_reference_slot_kind", nil)
		}
	}
	for _, reference := range record.NodeReferences {
		if _, ok := linked[reference.SourceNodeID]; !ok {
			continue
		}
		resolved, err := resolveNodeReference(reference, "reference", "")
		if err != nil {
			return nil, frozenInputPlan{}, err
		}
		slots = append(slots, resolved)
	}
	inputs := make([]generation.Input, 0, len(slots))
	frozen := make([]generation.FrozenInput, 0, len(slots))
	frozenSlotIndices := make(map[string]int, len(slots))
	labels := make(map[string]string, len(slots))
	for _, slot := range slots {
		inputs = append(inputs, generation.Input{
			Kind: slot.kind, Role: slot.role, SlotID: slot.slotID, Empty: slot.empty,
		})
		if slot.slotID != "" {
			labels[slot.slotID] = slot.label
		}
		if !slot.frozen {
			continue
		}
		if slot.slotID != "" {
			frozenSlotIndices[slot.slotID] = len(frozen)
		}
		name := strings.TrimSpace(slot.asset.Name)
		if name == "" {
			name = strings.TrimSpace(slot.label)
		}
		frozen = append(frozen, generation.FrozenInput{
			SlotIndex: len(frozen), Role: slot.role, Kind: slot.kind,
			Name: name, AssetID: slot.asset.ID, BlobID: slot.asset.BlobID,
			SourceNodeID: slot.sourceNodeID,
		})
	}
	return inputs, frozenInputPlan{
		frozen: frozen, slotIndices: frozenSlotIndices, labels: labels,
	}, nil
}

// sourceNodeNames 与输入冻结处于同一次读边界，冻结源节点当前名称供 fallback_label 使用
func (service *Service) sourceNodeNames(ctx context.Context, record Node) (map[string]string, error) {
	ids := make([]string, 0, len(record.NodeReferences))
	seen := make(map[string]bool, len(record.NodeReferences))
	for _, reference := range record.NodeReferences {
		if reference.SourceNodeID == "" || seen[reference.SourceNodeID] {
			continue
		}
		seen[reference.SourceNodeID] = true
		ids = append(ids, reference.SourceNodeID)
	}
	names := make(map[string]string, len(ids))
	if len(ids) == 0 {
		return names, nil
	}
	args := make([]any, len(ids))
	for index, id := range ids {
		args[index] = id
	}
	rows, err := service.store.Query(ctx,
		`SELECT id,name FROM nodes WHERE id IN (`+platform.SQLPlaceholders(len(ids))+`)`, args...)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		if len(row) != 2 {
			return nil, fmt.Errorf("node: expected 2 node name columns")
		}
		id, idOK := row[0].(string)
		name, nameOK := row[1].(string)
		if !idOK || !nameOK {
			return nil, fmt.Errorf("node: stored node name has unexpected type")
		}
		names[id] = name
	}
	return names, nil
}

// archivePromptTokens 把配置提示词改写为冻结索引空间；引用无法解析为冻结输入时拒绝提交
func archivePromptTokens(
	prompt []generation.PromptToken,
	frozenSlotIndices map[string]int,
	labels map[string]string,
) ([]asset.ArchivedPromptToken, error) {
	archived := make([]asset.ArchivedPromptToken, 0, len(prompt))
	for _, token := range prompt {
		switch token.Type {
		case generation.PromptTokenTypeText:
			archived = append(archived, asset.NewArchivedTextToken(token.Text))
		case generation.PromptTokenTypeRef:
			index, ok := frozenSlotIndices[token.SlotID]
			if !ok {
				return nil, platform.NewAppError("prompt_ref_not_frozen", nil)
			}
			label := labels[token.SlotID]
			if label == "" {
				label = token.FallbackLabel
			}
			archived = append(archived, asset.NewArchivedRefToken(index, label))
		}
	}
	return archived, nil
}
