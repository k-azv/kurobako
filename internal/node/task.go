package node

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

type DraftSourceFact struct {
	Type           string `json:"type"`
	CurrentAssetID string `json:"current_asset_id"`
}

type ValidateNodeDraftRequest struct {
	Draft   NodeDraft                  `json:"draft"`
	Sources map[string]DraftSourceFact `json:"sources,omitempty"`
}

func (service *Service) ValidateNodeDraft(ctx context.Context, nodeID string, req ValidateNodeDraftRequest) (generation.ValidationResult, error) {
	if service.catalog == nil {
		return generation.ValidationResult{}, fmt.Errorf("node: 生成服务不可用")
	}
	target, err := service.loadDraftTarget(ctx, nodeID)
	if err != nil {
		return generation.ValidationResult{}, err
	}
	draft := cloneNodeDraft(req.Draft)
	model, resolved, err := service.resolveDraftModel(ctx, target.nodeType, draft)
	if err != nil {
		return generation.ValidationResult{}, err
	}
	mode, modeFound := referenceInputMode(model, draft.InputMode)
	if !resolved || !modeFound {
		return generation.ValidationResult{
			Valid: false,
			Errors: []generation.ValidationIssue{{
				Severity: "error",
				Code:     "model_or_mode_unavailable",
				Message:  "请选择可用的服务商与模型",
				Field:    "model_id",
			}},
			Warnings: []generation.ValidationIssue{},
		}, nil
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
				return generation.ValidationResult{}, err
			}
			input.Kind = assetRecord.Kind
		case "node_reference":
			assetRecord, empty, err := service.resolveNodeReferenceAsset(
				ctx, validationAssetCandidates(slot, req.Sources, linkedBySource)...,
			)
			if err != nil {
				return generation.ValidationResult{}, err
			}
			input.Empty = empty
			input.Kind = assetRecord.Kind
		default:
			return generation.ValidationResult{}, fmt.Errorf("node: 未知参考素材类型")
		}
		input.SlotID = slot.ID
		inputs[index] = input
	}
	return service.catalog.ValidateDraft(ctx, generation.ValidationRequest{
		ProviderID: model.ProviderID,
		ModelID:    model.ID,
		NodeKind:   target.nodeType,
		InputMode:  mode.ID,
		Prompt:     draft.Prompt,
		Params:     draft.Params,
		Inputs:     inputs,
		ForSubmit:  true,
	})
}

func validationAssetCandidates(
	slot ReferenceSlot,
	sources map[string]DraftSourceFact,
	linkedBySource map[string]NodeReference,
) []string {
	candidates := make([]string, 0, 3)
	if source, ok := sources[slot.SourceNodeID]; ok && source.CurrentAssetID != "" {
		candidates = append(candidates, source.CurrentAssetID)
	}
	if reference, ok := linkedBySource[slot.SourceNodeID]; ok && reference.CurrentAssetID != "" {
		candidates = append(candidates, reference.CurrentAssetID)
	}
	if slot.AssetID != "" {
		candidates = append(candidates, slot.AssetID)
	}
	return candidates
}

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
		return asset.Asset{}, fmt.Errorf("node: 参考素材尚未上传完成")
	}
	if assetRecord.Kind == generation.NodeKindText || assetRecord.ProjectID != projectID {
		return asset.Asset{}, fmt.Errorf("node: 请选择本项目媒体素材")
	}
	return assetRecord, nil
}

func (service *Service) SubmitNodeTask(ctx context.Context, id string) (summary generation.TaskSummary, err error) {
	var afterCommit func()
	err = service.withWritableNode(ctx, id, func(ctx context.Context, record Node) error {
		if service.catalog == nil {
			return fmt.Errorf("node: generation service is unavailable")
		}
		config, _, exists, err := service.loadNodeConfig(ctx, id)
		if err != nil {
			return err
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, record.Type))
		}
		model, err := service.catalog.ResolveProviderModel(ctx, config.ProviderID, config.ModelID, record.Type)
		if err != nil {
			return err
		}
		inputs, frozen, archivedPrompt, err := service.generationInputs(ctx, record, config)
		if err != nil {
			return err
		}
		result, err := service.catalog.ValidateDraft(ctx, generation.ValidationRequest{
			ProviderID: config.ProviderID,
			ModelID:    config.ModelID,
			NodeKind:   record.Type,
			InputMode:  config.InputMode,
			Prompt:     config.Prompt,
			Params:     config.Params,
			Inputs:     inputs,
			ForSubmit:  true,
		})
		if err != nil {
			return err
		}
		if !result.Valid {
			messages := make([]string, 0, len(result.Errors))
			for _, issue := range result.Errors {
				messages = append(messages, issue.Message)
			}
			return fmt.Errorf("node: %s", strings.Join(messages, "；"))
		}
		var commit func()
		summary, commit, err = service.catalog.SubmitTask(ctx, generation.TaskSubmission{
			ProjectID:      record.ProjectID,
			NodeID:         record.ID,
			NodeKind:       record.Type,
			ProviderID:     config.ProviderID,
			ModelID:        config.ModelID,
			InputMode:      config.InputMode,
			Prompt:         archivedPrompt,
			Params:         generation.EffectiveParams(model, config.InputMode, config.Params),
			Inputs:         frozen,
			SupportsCancel: model.SupportsCancel,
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

func (service *Service) generationInputs(ctx context.Context, record Node, config nodeConfig) ([]generation.Input, []generation.FrozenInput, []asset.ArchivedPromptToken, error) {
	type resolvedSlot struct {
		slotID       string
		sourceNodeID string
		role         string
		kind         string
		asset        asset.Asset
		empty        bool
		frozen       bool
	}
	resolveNodeReference := func(reference NodeReference, role, slotID string) (resolvedSlot, error) {
		resolved := resolvedSlot{slotID: slotID, sourceNodeID: reference.SourceNodeID, role: role, kind: reference.SourceType}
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
				return nil, nil, nil, err
			}
			slots = append(slots, resolved)
		case "independent_asset":
			assetRecord, err := service.independentGenerationAsset(ctx, record.ProjectID, slot.AssetID)
			if err != nil {
				return nil, nil, nil, err
			}
			slots = append(slots, resolvedSlot{
				slotID: slot.ID, role: role, kind: assetRecord.Kind, asset: assetRecord, frozen: true,
			})
		default:
			return nil, nil, nil, fmt.Errorf("node: 未知参考素材类型")
		}
	}
	for _, reference := range record.NodeReferences {
		if _, ok := linked[reference.SourceNodeID]; !ok {
			continue
		}
		resolved, err := resolveNodeReference(reference, "reference", "")
		if err != nil {
			return nil, nil, nil, err
		}
		slots = append(slots, resolved)
	}
	type frozenSlotMeta struct {
		slotIndex    int
		sourceNodeID string
		assetName    string
		kind         string
	}
	inputs := make([]generation.Input, 0, len(slots))
	frozen := make([]generation.FrozenInput, 0, len(slots))
	slotIndexByID := make(map[string]frozenSlotMeta, len(slots))
	for _, slot := range slots {
		inputs = append(inputs, generation.Input{
			Kind: slot.kind, Role: slot.role, SlotID: slot.slotID, Empty: slot.empty,
		})
		if !slot.frozen {
			continue
		}
		frozenIndex := len(frozen)
		frozen = append(frozen, generation.FrozenInput{
			SlotIndex: frozenIndex, Role: slot.role, Kind: slot.kind,
			Name: slot.asset.Name, AssetID: slot.asset.ID, BlobID: slot.asset.BlobID,
		})
		if slot.slotID != "" {
			slotIndexByID[slot.slotID] = frozenSlotMeta{
				slotIndex:    frozenIndex,
				sourceNodeID: slot.sourceNodeID,
				assetName:    slot.asset.Name,
				kind:         slot.kind,
			}
		}
	}
	archivedPrompt := make([]asset.ArchivedPromptToken, 0, len(config.Prompt))
	for _, token := range config.Prompt {
		switch token.Type {
		case generation.PromptTokenTypeText:
			archivedPrompt = append(archivedPrompt, asset.NewArchivedTextToken(token.Text))
		case generation.PromptTokenTypeRef:
			if meta, ok := slotIndexByID[token.SlotID]; ok {
				label, err := service.freezeRefFallbackLabel(ctx, meta.sourceNodeID, meta.assetName, meta.kind, token.FallbackLabel)
				if err != nil {
					return nil, nil, nil, err
				}
				archivedPrompt = append(archivedPrompt, asset.NewArchivedRefToken(meta.slotIndex, label))
			} else {
				label := strings.TrimSpace(token.FallbackLabel)
				if label == "" {
					label = "参考"
				}
				archivedPrompt = append(archivedPrompt, asset.NewArchivedRefToken(-1, label))
			}
		}
	}
	return inputs, frozen, archivedPrompt, nil
}

func (service *Service) freezeRefFallbackLabel(ctx context.Context, sourceNodeID, assetName, kind, draftFallback string) (string, error) {
	if stem := stripAssetExtension(assetName); stem != "" && !isDefaultGeneratedAssetStem(stem) {
		return stem, nil
	}
	if sourceNodeID != "" {
		rows, err := service.store.Query(ctx, "SELECT name FROM nodes WHERE id=?", sourceNodeID)
		if err != nil {
			return "", err
		}
		if len(rows.Values) == 1 && len(rows.Values[0]) == 1 {
			if name, ok := rows.Values[0][0].(string); ok && strings.TrimSpace(name) != "" {
				return strings.TrimSpace(name), nil
			}
		}
	}
	if label := strings.TrimSpace(draftFallback); label != "" {
		return label, nil
	}
	if stem := stripAssetExtension(assetName); stem != "" {
		return stem, nil
	}
	switch kind {
	case "text":
		return "文本", nil
	case "image":
		return "图片", nil
	case "video":
		return "视频", nil
	case "audio":
		return "音频", nil
	default:
		return "参考", nil
	}
}

func stripAssetExtension(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return ""
	}
	ext := filepath.Ext(trimmed)
	if ext == "" || len(ext) >= len(trimmed) {
		return trimmed
	}
	return strings.TrimSpace(strings.TrimSuffix(trimmed, ext))
}

func isDefaultGeneratedAssetStem(stem string) bool {
	if strings.HasPrefix(stem, "kurobako-clipboard-") {
		return true
	}
	if rest, ok := strings.CutPrefix(stem, "media-"); ok && rest != "" {
		for _, ch := range rest {
			if ch < '0' || ch > '9' {
				return false
			}
		}
		return true
	}
	return false
}
