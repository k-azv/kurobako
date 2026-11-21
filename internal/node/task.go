package node

import (
	"context"
	"fmt"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

// SubmitNodeTask rebuilds the saved draft against current references, freezes
// the actual direct inputs, and creates one local generation task.
func (service *Service) SubmitNodeTask(ctx context.Context, id string) (summary generation.TaskSummary, err error) {
	var afterCommit func()
	err = service.withWritableNode(ctx, id, func(ctx context.Context, record Node) error {
		if service.catalog == nil {
			return fmt.Errorf("node: generation service is unavailable")
		}
		config, _, exists, err := service.loadDraftConfig(ctx, id)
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
		inputs, frozen, err := service.generationInputs(ctx, record, config)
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
			Prompt:         config.Prompt,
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

func (service *Service) generationInputs(ctx context.Context, record Node, config draftConfig) ([]generation.Input, []generation.FrozenInput, error) {
	type resolvedSlot struct {
		role   string
		kind   string
		asset  asset.Asset
		empty  bool
		frozen bool
	}
	resolveNodeReference := func(reference NodeReference, role string) resolvedSlot {
		resolved := resolvedSlot{role: role, kind: reference.SourceType}
		if reference.CurrentAssetID == "" {
			resolved.empty = true
			return resolved
		}
		assetRecord, err := service.assets.GetAsset(ctx, reference.CurrentAssetID)
		if err != nil {
			resolved.empty = true
			return resolved
		}
		resolved.kind = assetRecord.Kind
		if assetRecord.Kind == "text" && strings.TrimSpace(assetRecord.TextBody) == "" {
			resolved.empty = true
			return resolved
		}
		resolved.asset = assetRecord
		resolved.frozen = true
		return resolved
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
			slots = append(slots, resolveNodeReference(reference, role))
		case "independent_asset":
			assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
			if err != nil {
				return nil, nil, err
			}
			if assetRecord.Kind == "text" || assetRecord.ProjectID != record.ProjectID {
				return nil, nil, fmt.Errorf("node: 请选择本项目媒体素材")
			}
			slots = append(slots, resolvedSlot{
				role: role, kind: assetRecord.Kind, asset: assetRecord, frozen: true,
			})
		default:
			return nil, nil, fmt.Errorf("node: 未知参考素材类型")
		}
	}
	for _, reference := range record.NodeReferences {
		if _, ok := linked[reference.SourceNodeID]; !ok {
			continue
		}
		slots = append(slots, resolveNodeReference(reference, "reference"))
	}
	inputs := make([]generation.Input, 0, len(slots))
	frozen := make([]generation.FrozenInput, 0, len(slots))
	for _, slot := range slots {
		inputs = append(inputs, generation.Input{
			Kind: slot.kind, Role: slot.role, Empty: slot.empty,
		})
		if !slot.frozen {
			continue
		}
		frozen = append(frozen, generation.FrozenInput{
			SlotIndex: len(frozen), Role: slot.role, Kind: slot.kind,
			Name: slot.asset.Name, AssetID: slot.asset.ID, BlobID: slot.asset.BlobID,
		})
	}
	return inputs, frozen, nil
}
