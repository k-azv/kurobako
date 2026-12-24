package node

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	ConfigEditSwitchInputMode     = "switch_input_mode"
	ConfigEditSwitchModel         = "switch_model"
	ConfigEditReorderReferences   = "reorder_references"
	ConfigEditSetReferenceRole    = "set_reference_role"
	ConfigEditRemoveReference     = "remove_reference"
	ConfigEditAddIndependentAsset = "add_independent_asset"
	ConfigEditRefreshView         = "refresh_view"
)

type PlanNodeConfigEditRequest struct {
	Operation            string            `json:"operation"`
	Config               NodeConfig        `json:"config"`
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

type AssessConfigReferenceAdmissionRequest struct {
	Config               NodeConfig        `json:"config"`
	SourceTypes          map[string]string `json:"source_types,omitempty"`
	Kind                 string            `json:"kind"`
	ReservedPendingKinds map[string]int    `json:"reserved_pending_kinds,omitempty"`
}

type ConfigReferenceAdmissionResult struct {
	Allowed      bool              `json:"allowed"`
	Role         string            `json:"role,omitempty"`
	ReasonCode   string            `json:"reason_code,omitempty"`
	ReasonParams map[string]string `json:"reason_params,omitempty"`
}

type plannedEditContext struct {
	configTarget
	req PlanNodeConfigEditRequest
}

type configTarget struct {
	projectID        string
	nodeType         string
	linkedReferences []NodeReference
}

func (service *Service) PlanNodeConfigEdit(ctx context.Context, nodeID string, req PlanNodeConfigEditRequest) (NodeConfig, error) {
	var edit func(context.Context, NodeConfig, plannedEditContext) (NodeConfig, []string, error)
	switch req.Operation {
	case ConfigEditSwitchInputMode:
		edit = service.applySwitchInputModePlan
	case ConfigEditSwitchModel:
		edit = service.applySwitchModelPlan
	case ConfigEditReorderReferences:
		edit = service.applyReorderReferencesPlan
	case ConfigEditSetReferenceRole:
		edit = service.applySetReferenceRolePlan
	case ConfigEditRemoveReference:
		edit = service.applyRemoveReferencePlan
	case ConfigEditAddIndependentAsset:
		edit = service.applyAddIndependentAssetPlan
	case ConfigEditRefreshView:
		// Refresh only assembles the view from the supplied config below.
	default:
		return NodeConfig{}, fmt.Errorf("node: unsupported config edit operation %q", req.Operation)
	}
	target, err := service.loadConfigTarget(ctx, nodeID)
	if err != nil {
		return NodeConfig{}, err
	}
	planCtx := plannedEditContext{configTarget: target, req: req}
	config := preparePlannedConfig(req)
	if err := validateNoDuplicateDesignSheetIDs(config.References); err != nil {
		return NodeConfig{}, err
	}
	var kinds []string
	if edit != nil {
		config, kinds, err = edit(ctx, config, planCtx)
		if err != nil {
			return NodeConfig{}, err
		}
	}
	return service.finishPlannedConfig(ctx, target.projectID, target.nodeType, config, kinds, target.linkedReferences, req.SourceTypes)
}

func (service *Service) AssessConfigReferenceAdmission(ctx context.Context, nodeID string, req AssessConfigReferenceAdmissionRequest) (ConfigReferenceAdmissionResult, error) {
	target, err := service.loadConfigTarget(ctx, nodeID)
	if err != nil {
		return ConfigReferenceAdmissionResult{}, err
	}
	result, _, _, err := service.assessConfigAdmissionForTarget(
		ctx,
		target.projectID,
		target.nodeType,
		req.Config,
		req.SourceTypes,
		target.linkedReferences,
		req.Kind,
		req.ReservedPendingKinds,
	)
	return result, err
}

func (service *Service) assessConfigAdmissionForTarget(
	ctx context.Context,
	projectID string,
	nodeType string,
	config NodeConfig,
	sourceTypes map[string]string,
	linked []NodeReference,
	kind string,
	reservedKinds map[string]int,
) (ConfigReferenceAdmissionResult, []string, generation.ModeSpec, error) {
	result, _, kinds, mode, err := service.assessConfigAdmissionDecision(
		ctx, projectID, nodeType, config, sourceTypes, linked, kind, reservedKinds,
	)
	return result, kinds, mode, err
}

func (service *Service) assessConfigAdmissionDecision(
	ctx context.Context,
	projectID string,
	nodeType string,
	config NodeConfig,
	sourceTypes map[string]string,
	linked []NodeReference,
	kind string,
	reservedKinds map[string]int,
) (ConfigReferenceAdmissionResult, *platform.AppError, []string, generation.ModeSpec, error) {
	notLoaded := ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: admissionReasonNotLoaded}
	resolved, ok, err := service.resolveConfigModel(ctx, nodeType, config.ProviderID, config.ModelID)
	if err != nil {
		return ConfigReferenceAdmissionResult{}, nil, nil, generation.ModeSpec{}, err
	}
	if !ok || resolved.NodeKind != nodeType {
		return notLoaded, platform.NewAppError("node_config_not_loaded", nil), nil, generation.ModeSpec{}, nil
	}
	mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
	if !ok {
		return notLoaded, platform.NewAppError("node_config_not_loaded", nil), nil, generation.ModeSpec{}, nil
	}
	kinds, err := service.resolveConfigReferenceKinds(ctx, config.References, sourceTypes, linked)
	if err != nil {
		return ConfigReferenceAdmissionResult{}, nil, nil, generation.ModeSpec{}, err
	}
	designSheets, err := service.loadDesignSheetsForSlots(ctx, projectID, config.References)
	if err != nil {
		return ConfigReferenceAdmissionResult{}, nil, nil, generation.ModeSpec{}, err
	}
	inputs := make([]generation.Input, 0, len(config.References))
	extras := evaluationDesignSheetExtras{}
	for index, slot := range config.References {
		if slot.Kind == "design_sheet" {
			proj := projectDesignSheetSlot(slot, designSheetPtr(designSheets, slot.DesignSheetID), mode, true)
			appendDesignSheetEvalContribution(slot.ID, proj, &inputs, &extras)
			continue
		}
		inputs = append(inputs, generation.Input{Kind: kinds[index], Role: slot.Role})
	}
	admission := buildConfigReferenceAdmission(mode, inputs)
	result, rejection := evaluateReferenceAdmissionResult(admission, kind, reservedKinds)
	return result, rejection, kinds, mode, nil
}

func (service *Service) applySwitchInputModePlan(
	ctx context.Context,
	config NodeConfig,
	planCtx plannedEditContext,
) (NodeConfig, []string, error) {
	config.InputMode = planCtx.req.TargetModeID
	resolved, modelResolved, err := service.resolveConfigModel(ctx, planCtx.nodeType, config.ProviderID, config.ModelID)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	if !modelResolved {
		return config, nil, nil
	}
	mode, ok := schemaModeSpec(resolved.Capabilities, planCtx.req.TargetModeID)
	if !ok {
		return config, nil, nil
	}
	kinds, err := service.resolveConfigReferenceKinds(ctx, config.References, planCtx.req.SourceTypes, planCtx.linkedReferences)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	config.References = remapReferencesForMode(config.References, kinds, mode)
	return config, kinds, nil
}

func (service *Service) applySwitchModelPlan(
	ctx context.Context,
	config NodeConfig,
	planCtx plannedEditContext,
) (NodeConfig, []string, error) {
	if service.catalog == nil {
		return NodeConfig{}, nil, platform.NewAppError("generation_service_unavailable", nil)
	}
	resolved, err := service.resolveSelectableModel(ctx, planCtx.nodeType, planCtx.req.ProviderID, planCtx.req.ModelID)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	kinds, err := service.resolveConfigReferenceKinds(ctx, config.References, planCtx.req.SourceTypes, planCtx.linkedReferences)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	current := storedNodeConfig{
		ProviderID:     config.ProviderID,
		ModelID:        config.ModelID,
		InputMode:      config.InputMode,
		CandidateCount: normalizeCandidateCount(planCtx.nodeType, config.CandidateCount),
		Prompt:         config.Prompt,
		Params:         cloneStringMap(config.Params),
		References:     config.References,
	}
	designSheets, err := service.loadDesignSheetsForSlots(ctx, planCtx.projectID, config.References)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	switched, err := applyCleanModelSwitch(current, resolved, kinds, planCtx.req.TargetModeID, designSheets)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	config.ProviderID = switched.ProviderID
	config.ModelID = switched.ModelID
	config.InputMode = switched.InputMode
	config.CandidateCount = normalizeCandidateCount(planCtx.nodeType, switched.CandidateCount)
	config.Prompt = switched.Prompt
	config.Params = switched.Params
	config.References = switched.References
	keptKinds, err := service.resolveConfigReferenceKinds(ctx, config.References, planCtx.req.SourceTypes, planCtx.linkedReferences)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	return config, keptKinds, nil
}

func (service *Service) applyReorderReferencesPlan(
	ctx context.Context,
	config NodeConfig,
	planCtx plannedEditContext,
) (NodeConfig, []string, error) {
	if planCtx.req.FromSlotIndex == nil {
		return NodeConfig{}, nil, platform.NewAppError("reference_slot_index_required", nil)
	}
	if planCtx.req.ToSlotIndex == nil {
		return NodeConfig{}, nil, platform.NewAppError("reference_slot_index_required", nil)
	}
	if err := validateConfigSlotIndex(*planCtx.req.FromSlotIndex, len(config.References)); err != nil {
		return NodeConfig{}, nil, err
	}
	if err := validateConfigSlotIndex(*planCtx.req.ToSlotIndex, len(config.References)); err != nil {
		return NodeConfig{}, nil, err
	}
	kinds, err := service.resolveConfigReferenceKinds(ctx, config.References, planCtx.req.SourceTypes, planCtx.linkedReferences)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	for _, index := range []int{*planCtx.req.FromSlotIndex, *planCtx.req.ToSlotIndex} {
		if isConfigTextReference(config.References[index], kinds[index]) {
			return NodeConfig{}, nil, platform.NewAppError("text_reference_cannot_reorder", nil)
		}
	}
	mediaPositions := make([]int, 0, len(config.References))
	fromPosition, toPosition := -1, -1
	for index, slot := range config.References {
		if isConfigTextReference(slot, kinds[index]) {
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
	reorderConfigReferences(config.References, kinds, mediaPositions, fromPosition, toPosition)
	if err := service.applyDedicatedImageRoleOrderForConfig(ctx, planCtx.nodeType, &config, kinds); err != nil {
		return NodeConfig{}, nil, err
	}
	return config, kinds, nil
}

func (service *Service) applySetReferenceRolePlan(
	_ context.Context,
	config NodeConfig,
	planCtx plannedEditContext,
) (NodeConfig, []string, error) {
	if planCtx.req.SlotIndex == nil {
		return NodeConfig{}, nil, platform.NewAppError("reference_slot_index_required", nil)
	}
	if err := validateConfigSlotIndex(*planCtx.req.SlotIndex, len(config.References)); err != nil {
		return NodeConfig{}, nil, err
	}
	if strings.TrimSpace(planCtx.req.Role) == "" {
		return NodeConfig{}, nil, platform.NewAppError("reference_role_required", nil)
	}
	config.References[*planCtx.req.SlotIndex].Role = planCtx.req.Role
	return config, nil, nil
}

func (service *Service) applyRemoveReferencePlan(
	ctx context.Context,
	config NodeConfig,
	planCtx plannedEditContext,
) (NodeConfig, []string, error) {
	if planCtx.req.SlotIndex == nil {
		return NodeConfig{}, nil, platform.NewAppError("reference_slot_index_required", nil)
	}
	if err := validateConfigSlotIndex(*planCtx.req.SlotIndex, len(config.References)); err != nil {
		return NodeConfig{}, nil, err
	}
	config.References = slices.Delete(config.References, *planCtx.req.SlotIndex, *planCtx.req.SlotIndex+1)
	if service.catalog == nil {
		return config, nil, nil
	}
	kinds, err := service.resolveConfigReferenceKinds(ctx, config.References, planCtx.req.SourceTypes, planCtx.linkedReferences)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	if err := service.applyDedicatedImageRoleOrderForConfig(ctx, planCtx.nodeType, &config, kinds); err != nil {
		return NodeConfig{}, nil, err
	}
	return config, kinds, nil
}

func (service *Service) applyAddIndependentAssetPlan(
	ctx context.Context,
	config NodeConfig,
	planCtx plannedEditContext,
) (NodeConfig, []string, error) {
	assetID := strings.TrimSpace(planCtx.req.AssetID)
	if assetID == "" {
		return NodeConfig{}, nil, platform.NewAppError("reference_asset_required", nil)
	}
	kind := planCtx.req.Kind
	var media *asset.MediaPreview
	if service.assets != nil {
		assetRecord, err := service.assets.GetAsset(ctx, assetID)
		if err != nil {
			return NodeConfig{}, nil, err
		}
		if assetRecord.Kind == "text" || assetRecord.ProjectID != planCtx.projectID {
			return NodeConfig{}, nil, platform.NewAppError("project_media_asset_required", nil)
		}
		kind = assetRecord.Kind
		media = service.assets.Preview(assetRecord)
	}
	result, rejection, kinds, mode, err := service.assessConfigAdmissionDecision(
		ctx,
		planCtx.projectID,
		planCtx.nodeType,
		config,
		planCtx.req.SourceTypes,
		planCtx.linkedReferences,
		kind,
		planCtx.req.ReservedPendingKinds,
	)
	if err != nil {
		return NodeConfig{}, nil, err
	}
	if !result.Allowed {
		if rejection == nil {
			rejection = platform.NewAppError("no_available_reference_role", nil)
		}
		return NodeConfig{}, nil, rejection
	}
	config.References = append(config.References, ReferenceSlot{
		ID: newReferenceSlotID(), Kind: "independent_asset", AssetID: assetID, Role: result.Role, Media: media,
	})
	kinds = append(kinds, kind)
	if len(dedicatedImageRoleOrder(mode)) > 0 {
		config.References = applyDedicatedImageRoleOrder(config.References, kinds, mode)
	}
	return config, kinds, nil
}

func (service *Service) loadConfigTarget(ctx context.Context, id string) (configTarget, error) {
	rows, err := service.store.Query(ctx, "SELECT project_id,type FROM nodes WHERE id=?", id)
	if err != nil {
		return configTarget{}, err
	}
	if len(rows.Values) == 0 {
		return configTarget{}, platform.NewAppError("node_not_found", nil)
	}
	projectID, ok := rows.Values[0][0].(string)
	if !ok {
		return configTarget{}, fmt.Errorf("node: stored project_id has unexpected type %T", rows.Values[0][0])
	}
	nodeType, ok := rows.Values[0][1].(string)
	if !ok {
		return configTarget{}, fmt.Errorf("node: stored type has unexpected type %T", rows.Values[0][1])
	}
	references, err := service.listNodeReferences(ctx, id)
	if err != nil {
		return configTarget{}, err
	}
	return configTarget{
		projectID:        projectID,
		nodeType:         nodeType,
		linkedReferences: references,
	}, nil
}

func (service *Service) resolveConfigReferenceKinds(ctx context.Context, references []ReferenceSlot, sourceTypes map[string]string, linked []NodeReference) ([]string, error) {
	linkedTypes := make(map[string]string, len(linked))
	for _, reference := range linked {
		linkedTypes[reference.SourceNodeID] = reference.SourceType
	}
	nodeTypes := map[string]string{}
	kinds := make([]string, len(references))
	for index, slot := range references {
		if slot.Kind == "design_sheet" {
			kinds[index] = "design_sheet"
			continue
		}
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

func (service *Service) finishPlannedConfig(ctx context.Context, projectID, nodeType string, config NodeConfig, kinds []string, linked []NodeReference, sourceTypes map[string]string) (NodeConfig, error) {
	if service.catalog == nil {
		return config, nil
	}
	if kinds == nil {
		var err error
		kinds, err = service.resolveConfigReferenceKinds(ctx, config.References, sourceTypes, linked)
		if err != nil {
			return NodeConfig{}, err
		}
	}
	return service.finishConfigEditPlan(ctx, projectID, nodeType, config, kinds, linked)
}

func (service *Service) finishConfigEditPlan(ctx context.Context, projectID, nodeType string, config NodeConfig, kinds []string, linked []NodeReference) (NodeConfig, error) {
	linkedBySource := make(map[string]NodeReference, len(linked))
	for _, reference := range linked {
		linkedBySource[reference.SourceNodeID] = reference
	}
	assetIDs := make([]string, len(config.References))
	textAssetIDs := []string{}
	for index, slot := range config.References {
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
			return NodeConfig{}, err
		}
	}
	designSheets, err := service.loadDesignSheetsForSlots(ctx, projectID, config.References)
	if err != nil {
		return NodeConfig{}, err
	}
	var (
		activeMode generation.ModeSpec
		modeFound  bool
	)
	if resolved, ok, resolveErr := service.resolveConfigModel(ctx, nodeType, config.ProviderID, config.ModelID); resolveErr != nil {
		return NodeConfig{}, resolveErr
	} else if ok {
		activeMode, modeFound = schemaModeSpec(resolved.Capabilities, config.InputMode)
	}
	inputs := make([]generation.Input, 0, len(config.References))
	extras := evaluationDesignSheetExtras{}
	for index, slot := range config.References {
		if slot.Kind == "design_sheet" {
			proj := projectDesignSheetSlot(slot, designSheetPtr(designSheets, slot.DesignSheetID), activeMode, modeFound)
			preview := proj.preview
			config.References[index].SourceNodeID = ""
			config.References[index].AssetID = ""
			config.References[index].Role = "reference"
			config.References[index].Media = nil
			config.References[index].DesignSheet = &preview
			appendDesignSheetEvalContribution(slot.ID, proj, &inputs, &extras)
			continue
		}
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
		inputs = append(inputs, generation.Input{Kind: kinds[index], Role: slot.Role, SlotID: slot.ID, Empty: empty})
	}
	result, err := service.evaluateConfig(ctx, nodeType, storedConfigFromNodeConfig(config), inputs, extras)
	if err != nil {
		return NodeConfig{}, err
	}
	admission := result.Admission
	config.ProviderName = result.ProviderName
	config.OrderedImageMode = result.OrderedImageMode
	config.ReferenceAdmission = &admission
	config.PromptSlotIssues = result.PromptSlotIssues
	config.Evaluated = result.Evaluated
	return config, nil
}

func (service *Service) resolveConfigModel(ctx context.Context, nodeType, providerID, modelID string) (generation.ResolvedNodeModel, bool, error) {
	if service.catalog == nil || providerID == "" || modelID == "" {
		return generation.ResolvedNodeModel{}, false, nil
	}
	resolved := service.catalog.ResolveModelForNode(ctx, providerID, modelID, nodeType)
	if resolved.ProtectedMode || resolved.Status != generation.ResolvedModelStatusAvailable || resolved.NodeKindMismatch {
		return resolved, false, nil
	}
	return resolved, true, nil
}

func (service *Service) resolveSelectableModel(ctx context.Context, nodeType, providerID, modelID string) (generation.ResolvedNodeModel, error) {
	if service.catalog == nil {
		return generation.ResolvedNodeModel{}, platform.NewAppError("generation_service_unavailable", nil)
	}
	resolved := service.catalog.ResolveModelForNode(ctx, providerID, modelID, nodeType)
	return resolved, modelSwitchTargetError(resolved)
}

func (service *Service) applyDedicatedImageRoleOrderForConfig(ctx context.Context, nodeType string, config *NodeConfig, kinds []string) error {
	resolved, ok, err := service.resolveConfigModel(ctx, nodeType, config.ProviderID, config.ModelID)
	if err != nil || !ok {
		return err
	}
	mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
	if !ok || len(dedicatedImageRoleOrder(mode)) == 0 {
		return nil
	}
	config.References = applyDedicatedImageRoleOrder(config.References, kinds, mode)
	return nil
}
