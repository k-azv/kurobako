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
	projectID        string
	nodeType         string
	req              PlanNodeDraftEditRequest
	linkedReferences []NodeReference
}

type draftPlanTarget struct {
	projectID        string
	nodeType         string
	linkedReferences []NodeReference
}

type draftEditPlanFunc func(
	service *Service,
	ctx context.Context,
	draft NodeDraft,
	planCtx plannedEditContext,
) (NodeDraft, []string, error)

func lookupDraftEditPlanner(operation string) (draftEditPlanFunc, bool) {
	switch operation {
	case DraftEditSwitchInputMode:
		return (*Service).applySwitchInputModePlan, true
	case DraftEditSwitchModel:
		return (*Service).applySwitchModelPlan, true
	case DraftEditReorderReferences:
		return (*Service).applyReorderReferencesPlan, true
	case DraftEditSetReferenceRole:
		return (*Service).applySetReferenceRolePlan, true
	case DraftEditRemoveReference:
		return (*Service).applyRemoveReferencePlan, true
	case DraftEditAddIndependentAsset:
		return (*Service).applyAddIndependentAssetPlan, true
	case DraftEditRefreshView:
		return (*Service).applyRefreshViewPlan, true
	default:
		return nil, false
	}
}

// PlanNodeDraftEdit 基于传入的当前有效草稿推演单次草稿编辑结果，不写入存储、不递增 revision，也不发布变更通知
func (service *Service) PlanNodeDraftEdit(ctx context.Context, nodeID string, req PlanNodeDraftEditRequest) (NodeDraft, error) {
	planner, ok := lookupDraftEditPlanner(req.Operation)
	if !ok {
		return NodeDraft{}, fmt.Errorf("node: unsupported draft edit operation %q", req.Operation)
	}
	target, err := service.loadNodePlanTarget(ctx, nodeID)
	if err != nil {
		return NodeDraft{}, err
	}
	planCtx := plannedEditContext{
		projectID:        target.projectID,
		nodeType:         target.nodeType,
		req:              req,
		linkedReferences: target.linkedReferences,
	}
	draft, kinds, err := planner(service, ctx, preparePlannedDraft(req), planCtx)
	if err != nil {
		return NodeDraft{}, err
	}
	return service.finishPlannedDraft(ctx, target.nodeType, draft, kinds, target.linkedReferences, req.SourceTypes)
}

// AssessDraftReferenceAdmission evaluates one candidate media kind against the
// supplied effective draft without locking the node, writing storage, bumping
// the revision, or publishing a change notification.
func (service *Service) AssessDraftReferenceAdmission(ctx context.Context, nodeID string, req AssessDraftReferenceAdmissionRequest) (DraftReferenceAdmissionResult, error) {
	target, err := service.loadNodePlanTarget(ctx, nodeID)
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
		req.ReservedPendingKinds[req.Kind],
	)
	return result, err
}

// assessDraftAdmissionForTarget resolves the current model, mode, and reference
// kinds before applying the shared admission rules. An unresolved draft returns
// a not-loaded result rather than an error.
func (service *Service) assessDraftAdmissionForTarget(
	ctx context.Context,
	nodeType string,
	draft NodeDraft,
	sourceTypes map[string]string,
	linked []NodeReference,
	kind string,
	reservedCount int,
) (DraftReferenceAdmissionResult, []string, generation.InputMode, error) {
	notLoaded := DraftReferenceAdmissionResult{Allowed: false, Reason: "节点草稿尚未加载"}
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
	inputs := make([]generation.Input, len(draft.References))
	for index, slot := range draft.References {
		inputs[index] = generation.Input{Kind: kinds[index], Role: slot.Role}
	}
	admission := buildDraftReferenceAdmission(mode, inputs)
	return evaluateReferenceAdmission(admission, kind, reservedCount), kinds, mode, nil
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
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少 from_slot_index")
	}
	if planCtx.req.ToSlotIndex == nil {
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少 to_slot_index")
	}
	if err := validateDraftSlotIndex("from_slot_index", *planCtx.req.FromSlotIndex, len(draft.References)); err != nil {
		return NodeDraft{}, nil, err
	}
	if err := validateDraftSlotIndex("to_slot_index", *planCtx.req.ToSlotIndex, len(draft.References)); err != nil {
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
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少 slot_index")
	}
	if err := validateDraftSlotIndex("slot_index", *planCtx.req.SlotIndex, len(draft.References)); err != nil {
		return NodeDraft{}, nil, err
	}
	if strings.TrimSpace(planCtx.req.Role) == "" {
		return NodeDraft{}, nil, fmt.Errorf("node: role 不能为空")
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
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少 slot_index")
	}
	if err := validateDraftSlotIndex("slot_index", *planCtx.req.SlotIndex, len(draft.References)); err != nil {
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
		return NodeDraft{}, nil, fmt.Errorf("node: 缺少 asset_id")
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
		planCtx.req.ReservedPendingKinds[kind],
	)
	if err != nil {
		return NodeDraft{}, nil, err
	}
	if !result.Allowed {
		return NodeDraft{}, nil, fmt.Errorf("node: %s", result.Reason)
	}
	draft.References = append(draft.References, ReferenceSlot{
		Kind: "independent_asset", AssetID: assetID, Role: result.Role, Media: media,
	})
	kinds = append(kinds, kind)
	if len(dedicatedImageRoleOrder(mode)) > 0 {
		draft.References = applyDedicatedImageRoleOrder(draft.References, kinds, mode)
	}
	return draft, kinds, nil
}

func (service *Service) applyRefreshViewPlan(
	_ context.Context,
	draft NodeDraft,
	_ plannedEditContext,
) (NodeDraft, []string, error) {
	return draft, nil, nil
}

func (service *Service) loadNodePlanTarget(ctx context.Context, id string) (draftPlanTarget, error) {
	rows, err := service.store.Query(ctx, "SELECT project_id,type FROM nodes WHERE id=?", id)
	if err != nil {
		return draftPlanTarget{}, err
	}
	if len(rows.Values) == 0 {
		return draftPlanTarget{}, fmt.Errorf("node: not found: %s", id)
	}
	projectID, ok := rows.Values[0][0].(string)
	if !ok {
		return draftPlanTarget{}, fmt.Errorf("node: stored project_id has unexpected type %T", rows.Values[0][0])
	}
	nodeType, ok := rows.Values[0][1].(string)
	if !ok {
		return draftPlanTarget{}, fmt.Errorf("node: stored type has unexpected type %T", rows.Values[0][1])
	}
	references, err := service.listNodeReferences(ctx, id)
	if err != nil {
		return draftPlanTarget{}, err
	}
	return draftPlanTarget{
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

func mediaPreviewKind(media *asset.MediaPreview) string {
	if media == nil {
		return ""
	}
	switch {
	case strings.HasPrefix(media.MIMEType, "image/"):
		return "image"
	case strings.HasPrefix(media.MIMEType, "video/"):
		return "video"
	case strings.HasPrefix(media.MIMEType, "audio/"):
		return "audio"
	default:
		return ""
	}
}

func preparePlannedDraft(req PlanNodeDraftEditRequest) NodeDraft {
	draft := cloneNodeDraft(req.Draft)
	draft.ProviderAvailable = false
	draft.ProviderName = ""
	draft.ModelAvailable = false
	draft.OrderedImageMode = false
	draft.ReferenceAdmission = nil
	draft.Errors = []string{}
	draft.Warnings = []string{}
	return draft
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
	return service.finishDraftEditPlan(ctx, nodeType, draft, kinds)
}

func (service *Service) finishDraftEditPlan(ctx context.Context, nodeType string, draft NodeDraft, kinds []string) (NodeDraft, error) {
	inputs := make([]generation.Input, len(draft.References))
	for index, slot := range draft.References {
		inputs[index] = generation.Input{
			Kind:  kinds[index],
			Role:  slot.Role,
			Empty: slot.Kind == "node_reference" && slot.AssetID == "",
		}
	}
	if err := service.populateDraftDiagnostics(ctx, nodeType, &draft, inputs); err != nil {
		return NodeDraft{}, err
	}
	return draft, nil
}

func validateDraftSlotIndex(field string, index, length int) error {
	if index < 0 || index >= length {
		return fmt.Errorf("node: %s 超出参考槽位范围", field)
	}
	return nil
}

func isDraftTextReference(slot ReferenceSlot, kind string) bool {
	return slot.Kind == "node_reference" && kind == "text"
}

func reorderDraftReferences(references []ReferenceSlot, kinds []string, positions []int, from, to int) {
	order := arrayMove(positions, from, to)
	originalReferences := cloneReferenceSlots(references)
	originalKinds := slices.Clone(kinds)
	for index, position := range positions {
		references[position] = originalReferences[order[index]]
		kinds[position] = originalKinds[order[index]]
	}
}

func arrayMove(values []int, from, to int) []int {
	moved := slices.Clone(values)
	value := moved[from]
	moved = slices.Delete(moved, from, from+1)
	return slices.Insert(moved, to, value)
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

func selectSwitchModelInputMode(model generation.ModelCapabilities, draft NodeDraft, requested string) string {
	if requested != "" {
		if _, ok := referenceInputMode(model, requested); ok {
			return requested
		}
	}
	if _, ok := referenceInputMode(model, draft.InputMode); ok {
		return draft.InputMode
	}
	if len(model.Modes) > 0 {
		return model.Modes[0].ID
	}
	return ""
}

func resolveSwitchModelParams(draft NodeDraft, model generation.ModelCapabilities, mode generation.InputMode, modeFound bool, stashed map[string]string) map[string]string {
	params := map[string]string{}
	for _, parameter := range model.Parameters {
		override, overridden := mode.ParameterOverrides[parameter.Key]
		if modeFound && overridden && override.Disabled {
			if existing, ok := draft.Params[parameter.Key]; ok {
				params[parameter.Key] = existing
			}
			continue
		}
		options := parameter.Options
		if modeFound && overridden && len(override.Options) > 0 {
			options = override.Options
		}
		if stashedValue, ok := stashed[parameter.Key]; ok && validDraftParameterValue(parameter, options, stashedValue) {
			params[parameter.Key] = stashedValue
			continue
		}
		if inherited, ok := draft.Params[parameter.Key]; ok &&
			validDraftParameterValue(parameter, options, inherited) &&
			(!parameter.DynamicOptions || model.ProviderID == draft.ProviderID) {
			params[parameter.Key] = inherited
			continue
		}
		defaultValue := parameter.Default
		if modeFound && overridden && override.Default != "" {
			defaultValue = override.Default
		}
		params[parameter.Key] = defaultValue
	}
	return params
}

func validDraftParameterValue(parameter generation.Parameter, options []generation.ParameterOption, value string) bool {
	if value == "" {
		return false
	}
	if len(options) == 0 {
		return parameter.DynamicOptions
	}
	return slices.ContainsFunc(options, func(option generation.ParameterOption) bool {
		return option.Value == value
	})
}

func switchModelResolveError(err error) error {
	switch {
	case errors.Is(err, generation.ErrProviderNotFound):
		return fmt.Errorf("node: 所选服务商不可用: %w", err)
	case errors.Is(err, generation.ErrModelNotFound):
		return fmt.Errorf("node: 所选模型不可用: %w", err)
	case errors.Is(err, generation.ErrModelNodeKind):
		return fmt.Errorf("node: 所选模型与节点类型不匹配: %w", err)
	default:
		return err
	}
}
