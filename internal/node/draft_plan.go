package node

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

const (
	DraftEditSwitchInputMode     = "switch_input_mode"
	DraftEditSwitchModel         = "switch_model"
	DraftEditReorderReferences   = "reorder_references"
	DraftEditSetReferenceRole    = "set_reference_role"
	DraftEditRemoveReference     = "remove_reference"
	DraftEditAddIndependentAsset = "add_independent_asset"
	DraftEditRefreshView         = "refresh_view"
)

type PlanNodeDraftEditRequest struct {
	Operation            string            `json:"operation"`
	Draft                NodeDraft         `json:"draft"`
	SourceTypes          map[string]string `json:"source_types,omitempty"`
	TargetModeID         string            `json:"target_mode_id,omitempty"`
	ProviderID           string            `json:"provider_id,omitempty"`
	ModelID              string            `json:"model_id,omitempty"`
	SlotIndex            *int              `json:"slot_index,omitempty"`
	FromSlotIndex        *int              `json:"from_slot_index,omitempty"`
	ToSlotIndex          *int              `json:"to_slot_index,omitempty"`
	Role                 string            `json:"role,omitempty"`
	AssetID              string            `json:"asset_id,omitempty"`
	Kind                 string            `json:"kind,omitempty"`
	ReservedPendingKinds map[string]int    `json:"reserved_pending_kinds,omitempty"`
}

type AssessDraftReferenceAdmissionRequest struct {
	Draft                NodeDraft         `json:"draft"`
	SourceTypes          map[string]string `json:"source_types,omitempty"`
	Kind                 string            `json:"kind"`
	ReservedPendingKinds map[string]int    `json:"reserved_pending_kinds,omitempty"`
}

type DraftReferenceAdmissionResult struct {
	Allowed bool   `json:"allowed"`
	Role    string `json:"role,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

type plannedEditContext struct {
	draftTarget
	req PlanNodeDraftEditRequest
}

type draftTarget struct {
	projectID        string
	nodeType         string
	linkedReferences []NodeReference
}

func (service *Service) PlanNodeDraftEdit(ctx context.Context, nodeID string, req PlanNodeDraftEditRequest) (NodeDraft, error) {
	var edit func(context.Context, NodeDraft, plannedEditContext) (NodeDraft, []string, error)
	switch req.Operation {
	case DraftEditSwitchInputMode:
		edit = service.applySwitchInputModePlan
	case DraftEditSwitchModel:
		edit = service.applySwitchModelPlan
	case DraftEditReorderReferences:
		edit = service.applyReorderReferencesPlan
	case DraftEditSetReferenceRole:
		edit = service.applySetReferenceRolePlan
	case DraftEditRemoveReference:
		edit = service.applyRemoveReferencePlan
	case DraftEditAddIndependentAsset:
		edit = service.applyAddIndependentAssetPlan
	case DraftEditRefreshView:
		// Refresh only assembles the view from the supplied draft below.
	default:
		return NodeDraft{}, fmt.Errorf("node: unsupported draft edit operation %q", req.Operation)
	}
	target, err := service.loadDraftTarget(ctx, nodeID)
	if err != nil {
		return NodeDraft{}, err
	}
	planCtx := plannedEditContext{draftTarget: target, req: req}
	draft := preparePlannedDraft(req)
	var kinds []string
	if edit != nil {
		draft, kinds, err = edit(ctx, draft, planCtx)
		if err != nil {
			return NodeDraft{}, err
		}
	}
	return service.finishPlannedDraft(ctx, target.nodeType, draft, kinds, target.linkedReferences, req.SourceTypes)
}

func (service *Service) AssessDraftReferenceAdmission(ctx context.Context, nodeID string, req AssessDraftReferenceAdmissionRequest) (DraftReferenceAdmissionResult, error) {
	target, err := service.loadDraftTarget(ctx, nodeID)
	if err != nil {
		return DraftReferenceAdmissionResult{}, err
	}
	result, _, _, err := service.assessDraftAdmissionForTarget(
		ctx,
		target.nodeType,
		req.Draft,
		req.SourceTypes,
		target.linkedReferences,
		req.Kind,
		req.ReservedPendingKinds,
	)
	return result, err
}

func (service *Service) assessDraftAdmissionForTarget(
	ctx context.Context,
	nodeType string,
	draft NodeDraft,
	sourceTypes map[string]string,
	linked []NodeReference,
	kind string,
	reservedKinds map[string]int,
) (DraftReferenceAdmissionResult, []string, generation.InputMode, error) {
	notLoaded := DraftReferenceAdmissionResult{Allowed: false, Reason: "节点配置尚未加载"}
	model, resolved, err := service.resolveDraftModel(ctx, nodeType, draft)
	if err != nil {
		return DraftReferenceAdmissionResult{}, nil, generation.InputMode{}, err
	}
	if !resolved || model.NodeKind != nodeType {
		return notLoaded, nil, generation.InputMode{}, nil
	}
	mode, ok := referenceInputMode(model, draft.InputMode)
	if !ok {
		return notLoaded, nil, generation.InputMode{}, nil
	}
	kinds, err := service.resolveDraftReferenceKinds(ctx, draft.References, sourceTypes, linked)
	if err != nil {
		return DraftReferenceAdmissionResult{}, nil, generation.InputMode{}, err
	}
	inputs, err := service.buildDraftInputs(ctx, draft.References, kinds, linked)
	if err != nil {
		return DraftReferenceAdmissionResult{}, nil, generation.InputMode{}, err
	}
	admission := buildDraftReferenceAdmission(mode, inputs)
	return evaluateReferenceAdmission(admission, kind, reservedKinds), kinds, mode, nil
}

func (service *Service) applySwitchInputModePlan(
	ctx context.Context,
	draft NodeDraft,
	planCtx plannedEditContext,
) (NodeDraft, []string, error) {
	draft.InputMode = planCtx.req.TargetModeID
	model, modelResolved, err := service.resolveDraftModel(ctx, planCtx.nodeType, draft)
	if err != nil {
		return NodeDraft{}, nil, err
	}
	if !modelResolved {
		return draft, nil, nil
	}
	mode, ok := referenceInputMode(model, planCtx.req.TargetModeID)
	if !ok {
		return draft, nil, nil
	}
	kinds, err := service.resolveDraftReferenceKinds(ctx, draft.References, planCtx.req.SourceTypes, planCtx.linkedReferences)
	if err != nil {
		return NodeDraft{}, nil, err
	}
	draft.References = remapReferencesForMode(draft.References, kinds, mode)
	return draft, kinds, nil
}

func (service *Service) applySwitchModelPlan(
	ctx context.Context,
	draft NodeDraft,
	planCtx plannedEditContext,
) (NodeDraft, []string, error) {
	if service.catalog == nil {
		return NodeDraft{}, nil, fmt.Errorf("node: 生成服务不可用")
	}
	model, err := service.catalog.ResolveProviderModel(ctx, planCtx.req.ProviderID, planCtx.req.ModelID, planCtx.nodeType)
	if err != nil {
		return NodeDraft{}, nil, switchModelResolveError(err)
	}
	inputMode := selectSwitchModelInputMode(model, draft, planCtx.req.TargetModeID)
	mode, modeFound := referenceInputMode(model, inputMode)
	draft.ParamStash[ParamStashKey(draft.ProviderID, draft.ModelID)] = cloneStringMap(draft.Params)
	stashed := draft.ParamStash[ParamStashKey(model.ProviderID, model.ID)]
	nextParams := resolveSwitchModelParams(draft, model, mode, modeFound, stashed)
	draft.ProviderID = model.ProviderID
	draft.ModelID = model.ID
	draft.InputMode = inputMode
	draft.Params = nextParams

	kinds, err := service.resolveDraftReferenceKinds(ctx, draft.References, planCtx.req.SourceTypes, planCtx.linkedReferences)
	if err != nil {
		return NodeDraft{}, nil, err
	}
	if modeFound {
		draft.References = remapReferencesForMode(draft.References, kinds, mode)
	}
	return draft, kinds, nil
}

func (service *Service) applyReorderReferencesPlan(
	ctx context.Context,
	draft NodeDraft,
	planCtx plannedEditContext,
) (NodeDraft, []string, error) {
	if planCtx.req.FromSlotIndex == nil {
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少参考槽位序号")
	}
	if planCtx.req.ToSlotIndex == nil {
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少参考槽位序号")
	}
	if err := validateDraftSlotIndex(*planCtx.req.FromSlotIndex, len(draft.References)); err != nil {
		return NodeDraft{}, nil, err
	}
	if err := validateDraftSlotIndex(*planCtx.req.ToSlotIndex, len(draft.References)); err != nil {
		return NodeDraft{}, nil, err
	}
	kinds, err := service.resolveDraftReferenceKinds(ctx, draft.References, planCtx.req.SourceTypes, planCtx.linkedReferences)
	if err != nil {
		return NodeDraft{}, nil, err
	}
	for _, index := range []int{*planCtx.req.FromSlotIndex, *planCtx.req.ToSlotIndex} {
		if isDraftTextReference(draft.References[index], kinds[index]) {
			return NodeDraft{}, nil, fmt.Errorf("node: 参考槽位 %d 是文本引用，不能参与重排", index)
		}
	}
	mediaPositions := make([]int, 0, len(draft.References))
	fromPosition, toPosition := -1, -1
	for index, slot := range draft.References {
		if isDraftTextReference(slot, kinds[index]) {
			continue
		}
		if index == *planCtx.req.FromSlotIndex {
			fromPosition = len(mediaPositions)
		}
		if index == *planCtx.req.ToSlotIndex {
			toPosition = len(mediaPositions)
		}
		mediaPositions = append(mediaPositions, index)
	}
	reorderDraftReferences(draft.References, kinds, mediaPositions, fromPosition, toPosition)
	if err := service.applyDedicatedImageRoleOrderForDraft(ctx, planCtx.nodeType, &draft, kinds); err != nil {
		return NodeDraft{}, nil, err
	}
	return draft, kinds, nil
}

func (service *Service) applySetReferenceRolePlan(
	_ context.Context,
	draft NodeDraft,
	planCtx plannedEditContext,
) (NodeDraft, []string, error) {
	if planCtx.req.SlotIndex == nil {
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少参考槽位序号")
	}
	if err := validateDraftSlotIndex(*planCtx.req.SlotIndex, len(draft.References)); err != nil {
		return NodeDraft{}, nil, err
	}
	if strings.TrimSpace(planCtx.req.Role) == "" {
		return NodeDraft{}, nil, fmt.Errorf("node: 参考用途不能为空")
	}
	draft.References[*planCtx.req.SlotIndex].Role = planCtx.req.Role
	return draft, nil, nil
}

func (service *Service) applyRemoveReferencePlan(
	ctx context.Context,
	draft NodeDraft,
	planCtx plannedEditContext,
) (NodeDraft, []string, error) {
	if planCtx.req.SlotIndex == nil {
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少参考槽位序号")
	}
	if err := validateDraftSlotIndex(*planCtx.req.SlotIndex, len(draft.References)); err != nil {
		return NodeDraft{}, nil, err
	}
	draft.References = slices.Delete(draft.References, *planCtx.req.SlotIndex, *planCtx.req.SlotIndex+1)
	if service.catalog == nil {
		return draft, nil, nil
	}
	kinds, err := service.resolveDraftReferenceKinds(ctx, draft.References, planCtx.req.SourceTypes, planCtx.linkedReferences)
	if err != nil {
		return NodeDraft{}, nil, err
	}
	if err := service.applyDedicatedImageRoleOrderForDraft(ctx, planCtx.nodeType, &draft, kinds); err != nil {
		return NodeDraft{}, nil, err
	}
	return draft, kinds, nil
}

func (service *Service) applyAddIndependentAssetPlan(
	ctx context.Context,
	draft NodeDraft,
	planCtx plannedEditContext,
) (NodeDraft, []string, error) {
	assetID := strings.TrimSpace(planCtx.req.AssetID)
	if assetID == "" {
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少参考素材")
	}
	kind := planCtx.req.Kind
	var media *asset.MediaPreview
	if service.assets != nil {
		assetRecord, err := service.assets.GetAsset(ctx, assetID)
		if err != nil {
			return NodeDraft{}, nil, err
		}
		if assetRecord.Kind == "text" || assetRecord.ProjectID != planCtx.projectID {
			return NodeDraft{}, nil, fmt.Errorf("node: 请选择本项目媒体素材")
		}
		kind = assetRecord.Kind
		media = service.assets.Preview(assetRecord)
	}
	result, kinds, mode, err := service.assessDraftAdmissionForTarget(
		ctx,
		planCtx.nodeType,
		draft,
		planCtx.req.SourceTypes,
		planCtx.linkedReferences,
		kind,
		planCtx.req.ReservedPendingKinds,
	)
	if err != nil {
		return NodeDraft{}, nil, err
	}
	if !result.Allowed {
		return NodeDraft{}, nil, fmt.Errorf("node: %s", result.Reason)
	}
	draft.References = append(draft.References, ReferenceSlot{
		ID: newReferenceSlotID(), Kind: "independent_asset", AssetID: assetID, Role: result.Role, Media: media,
	})
	kinds = append(kinds, kind)
	if len(dedicatedImageRoleOrder(mode)) > 0 {
		draft.References = applyDedicatedImageRoleOrder(draft.References, kinds, mode)
	}
	return draft, kinds, nil
}

func (service *Service) loadDraftTarget(ctx context.Context, id string) (draftTarget, error) {
	rows, err := service.store.Query(ctx, "SELECT project_id,type FROM nodes WHERE id=?", id)
	if err != nil {
		return draftTarget{}, err
	}
	if len(rows.Values) == 0 {
		return draftTarget{}, fmt.Errorf("node: not found: %s", id)
	}
	projectID, ok := rows.Values[0][0].(string)
	if !ok {
		return draftTarget{}, fmt.Errorf("node: stored project_id has unexpected type %T", rows.Values[0][0])
	}
	nodeType, ok := rows.Values[0][1].(string)
	if !ok {
		return draftTarget{}, fmt.Errorf("node: stored type has unexpected type %T", rows.Values[0][1])
	}
	references, err := service.listNodeReferences(ctx, id)
	if err != nil {
		return draftTarget{}, err
	}
	return draftTarget{
		projectID:        projectID,
		nodeType:         nodeType,
		linkedReferences: references,
	}, nil
}

func (service *Service) resolveDraftReferenceKinds(ctx context.Context, references []ReferenceSlot, sourceTypes map[string]string, linked []NodeReference) ([]string, error) {
	linkedTypes := make(map[string]string, len(linked))
	for _, reference := range linked {
		linkedTypes[reference.SourceNodeID] = reference.SourceType
	}
	nodeTypes := map[string]string{}
	kinds := make([]string, len(references))
	for index, slot := range references {
		kind := mediaPreviewKind(slot.Media)
		if kind == "" && (slot.Kind == "node_reference" || slot.SourceNodeID != "") {
			kind = sourceTypes[slot.SourceNodeID]
			if kind == "" {
				kind = linkedTypes[slot.SourceNodeID]
			}
			if kind == "" {
				cached, ok := nodeTypes[slot.SourceNodeID]
				if !ok {
					rows, err := service.store.Query(ctx, "SELECT type FROM nodes WHERE id=?", slot.SourceNodeID)
					if err != nil {
						return nil, err
					}
					if len(rows.Values) > 0 {
						cached, ok = rows.Values[0][0].(string)
						if !ok {
							return nil, fmt.Errorf("node: stored type has unexpected type %T", rows.Values[0][0])
						}
					}
					nodeTypes[slot.SourceNodeID] = cached
				}
				kind = cached
			}
		}
		if kind == "" && slot.AssetID != "" {
			if assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID); err == nil {
				kind = assetRecord.Kind
			}
		}
		if kind == "" {
			kind = "image"
		}
		kinds[index] = kind
	}
	return kinds, nil
}

func (service *Service) finishPlannedDraft(ctx context.Context, nodeType string, draft NodeDraft, kinds []string, linked []NodeReference, sourceTypes map[string]string) (NodeDraft, error) {
	if service.catalog == nil {
		return draft, nil
	}
	if kinds == nil {
		var err error
		kinds, err = service.resolveDraftReferenceKinds(ctx, draft.References, sourceTypes, linked)
		if err != nil {
			return NodeDraft{}, err
		}
	}
	return service.finishDraftEditPlan(ctx, nodeType, draft, kinds, linked)
}

func (service *Service) buildDraftInputs(
	ctx context.Context,
	references []ReferenceSlot,
	kinds []string,
	linked []NodeReference,
) ([]generation.Input, error) {
	linkedBySource := make(map[string]NodeReference, len(linked))
	for _, reference := range linked {
		linkedBySource[reference.SourceNodeID] = reference
	}
	assetIDs := make([]string, len(references))
	textAssetIDs := []string{}
	for index, slot := range references {
		if slot.Kind != "node_reference" {
			continue
		}
		assetID := slot.AssetID
		if reference, ok := linkedBySource[slot.SourceNodeID]; ok {
			assetID = reference.CurrentAssetID
		}
		assetIDs[index] = assetID
		if kinds[index] == generation.NodeKindText && assetID != "" {
			textAssetIDs = append(textAssetIDs, assetID)
		}
	}
	textAssets := map[string]asset.Asset{}
	if len(textAssetIDs) > 0 {
		var err error
		textAssets, err = service.assets.GetAssets(ctx, textAssetIDs)
		if err != nil {
			return nil, err
		}
	}
	inputs := make([]generation.Input, len(references))
	for index, slot := range references {
		empty := false
		if slot.Kind == "node_reference" {
			assetID := assetIDs[index]
			if kinds[index] == generation.NodeKindText {
				textAsset, ok := textAssets[assetID]
				empty = assetID == "" || !ok ||
					(textAsset.Kind == generation.NodeKindText && strings.TrimSpace(textAsset.TextBody) == "")
			} else {
				empty = assetID == ""
			}
		}
		inputs[index] = generation.Input{Kind: kinds[index], Role: slot.Role, SlotID: slot.ID, Empty: empty}
	}
	return inputs, nil
}

func (service *Service) finishDraftEditPlan(ctx context.Context, nodeType string, draft NodeDraft, kinds []string, linked []NodeReference) (NodeDraft, error) {
	inputs, err := service.buildDraftInputs(ctx, draft.References, kinds, linked)
	if err != nil {
		return NodeDraft{}, err
	}
	if err := service.populateDraftDiagnostics(ctx, nodeType, &draft, inputs); err != nil {
		return NodeDraft{}, err
	}
	return draft, nil
}

func (service *Service) resolveDraftModel(ctx context.Context, nodeType string, draft NodeDraft) (generation.ModelCapabilities, bool, error) {
	if service.catalog == nil || draft.ProviderID == "" || draft.ModelID == "" {
		return generation.ModelCapabilities{}, false, nil
	}
	model, err := service.catalog.ResolveProviderModel(ctx, draft.ProviderID, draft.ModelID, nodeType)
	switch {
	case err == nil:
		return model, true, nil
	case errors.Is(err, generation.ErrProviderNotFound),
		errors.Is(err, generation.ErrModelNotFound),
		errors.Is(err, generation.ErrModelNodeKind):
		return generation.ModelCapabilities{}, false, nil
	default:
		return generation.ModelCapabilities{}, false, err
	}
}

func (service *Service) applyDedicatedImageRoleOrderForDraft(ctx context.Context, nodeType string, draft *NodeDraft, kinds []string) error {
	model, resolved, err := service.resolveDraftModel(ctx, nodeType, *draft)
	if err != nil || !resolved {
		return err
	}
	mode, ok := referenceInputMode(model, draft.InputMode)
	if !ok || len(dedicatedImageRoleOrder(mode)) == 0 {
		return nil
	}
	draft.References = applyDedicatedImageRoleOrder(draft.References, kinds, mode)
	return nil
}
