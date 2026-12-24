package node

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	designSheetCodeMissing            = "design_sheet_missing"
	designSheetCodeUnavailableInMode  = "design_sheet_unavailable_in_mode"
	designSheetCodeNoCompatibleInputs = "design_sheet_no_compatible_inputs"
	designSheetReasonMissing          = "missing_design_sheet"
	designSheetReasonUnavailable      = "unavailable_in_mode"
)

type designSheetSlotProblem struct {
	errorCode    string
	promptReason string
}

type evaluationDesignSheetExtras struct {
	slotProblems         map[string]designSheetSlotProblem
	implicitDescriptions []string
}

type designSheetProjection struct {
	preview         ReferenceDesignSheetPreview
	compatibleItems []DesignSheetMediaItem
	promptOnly      bool
	hasDescription  bool
	description     string
	valid           bool
	errorCode       string
	promptReason    string
}

func isDesignSheetModeAllowed(mode generation.ModeSpec) bool {
	if len(dedicatedImageRoleOrder(mode)) > 0 {
		return false
	}
	allowed, hasRef := mode.Roles["reference"]
	return hasRef && len(allowed) > 0
}

func cloneDesignSheetMediaItem(item DesignSheetMediaItem) DesignSheetMediaItem {
	if item.Media != nil {
		media := *item.Media
		item.Media = &media
	}
	return item
}

func cloneReferenceDesignSheetPreview(preview *ReferenceDesignSheetPreview) *ReferenceDesignSheetPreview {
	if preview == nil {
		return nil
	}
	copied := *preview
	copied.Items = make([]DesignSheetMediaItem, len(preview.Items))
	for index, item := range preview.Items {
		copied.Items[index] = cloneDesignSheetMediaItem(item)
	}
	return &copied
}

func designSheetPtr(sheets map[string]DesignSheetData, id string) *DesignSheetData {
	if len(sheets) == 0 || id == "" {
		return nil
	}
	sheet, ok := sheets[id]
	if !ok {
		return nil
	}
	return &sheet
}

func projectDesignSheetSlot(slot ReferenceSlot, sheet *DesignSheetData, mode generation.ModeSpec, modeFound bool) designSheetProjection {
	if sheet == nil {
		return designSheetProjection{
			preview: ReferenceDesignSheetPreview{
				ID:      slot.DesignSheetID,
				Missing: true,
				Items:   []DesignSheetMediaItem{},
			},
			valid:        false,
			errorCode:    designSheetCodeMissing,
			promptReason: designSheetReasonMissing,
		}
	}
	items := make([]DesignSheetMediaItem, len(sheet.Items))
	for index, item := range sheet.Items {
		copied := cloneDesignSheetMediaItem(item)
		copied.Compatible = false
		items[index] = copied
	}
	preview := ReferenceDesignSheetPreview{
		ID:          sheet.ID,
		Scope:       sheet.Scope,
		Name:        sheet.Name,
		Description: sheet.Description,
		Missing:     false,
		Items:       items,
	}
	if !modeFound {
		return designSheetProjection{preview: preview, valid: true}
	}
	if !isDesignSheetModeAllowed(mode) {
		return designSheetProjection{
			preview:      preview,
			valid:        false,
			errorCode:    designSheetCodeUnavailableInMode,
			promptReason: designSheetReasonUnavailable,
		}
	}
	allowed := mode.Roles["reference"]
	compatible := make([]DesignSheetMediaItem, 0, len(preview.Items))
	for index := range preview.Items {
		if slices.Contains(allowed, preview.Items[index].Kind) {
			preview.Items[index].Compatible = true
			compatible = append(compatible, preview.Items[index])
		}
	}
	description := strings.TrimSpace(sheet.Description)
	if len(compatible) == 0 {
		if slices.Contains(allowed, generation.NodeKindText) && description != "" {
			return designSheetProjection{
				preview:        preview,
				promptOnly:     true,
				hasDescription: true,
				description:    description,
				valid:          true,
			}
		}
		return designSheetProjection{
			preview:      preview,
			valid:        false,
			errorCode:    designSheetCodeNoCompatibleInputs,
			promptReason: designSheetReasonUnavailable,
		}
	}
	return designSheetProjection{
		preview:         preview,
		compatibleItems: compatible,
		hasDescription:  description != "",
		description:     description,
		valid:           true,
	}
}

func appendDesignSheetEvalContribution(slotID string, proj designSheetProjection, inputs *[]generation.Input, extras *evaluationDesignSheetExtras) {
	if !proj.valid {
		if extras.slotProblems == nil {
			extras.slotProblems = map[string]designSheetSlotProblem{}
		}
		extras.slotProblems[slotID] = designSheetSlotProblem{
			errorCode:    proj.errorCode,
			promptReason: proj.promptReason,
		}
		return
	}
	if proj.promptOnly {
		*inputs = append(*inputs, generation.Input{
			Role:              "reference",
			SlotID:            slotID,
			PromptContextOnly: true,
		})
	} else {
		for _, item := range proj.compatibleItems {
			*inputs = append(*inputs, generation.Input{
				Kind:   item.Kind,
				Role:   "reference",
				SlotID: slotID,
			})
		}
	}
	if proj.hasDescription {
		extras.implicitDescriptions = append(extras.implicitDescriptions, proj.description)
	}
}

func (service *Service) loadDesignSheetsForSlots(ctx context.Context, projectID string, references []ReferenceSlot) (map[string]DesignSheetData, error) {
	if service.designSheets == nil {
		return map[string]DesignSheetData{}, nil
	}
	ids := make([]string, 0, len(references))
	seen := map[string]bool{}
	for _, slot := range references {
		if slot.Kind != "design_sheet" || slot.DesignSheetID == "" || seen[slot.DesignSheetID] {
			continue
		}
		seen[slot.DesignSheetID] = true
		ids = append(ids, slot.DesignSheetID)
	}
	if len(ids) == 0 {
		return map[string]DesignSheetData{}, nil
	}
	loaded, err := service.designSheets.GetAuthorizedDesignSheets(ctx, ids, projectID)
	if err != nil {
		return nil, err
	}
	if loaded == nil {
		return map[string]DesignSheetData{}, nil
	}
	return loaded, nil
}

func validateDesignSheetSlot(slot ReferenceSlot) error {
	if slot.SourceNodeID != "" || slot.AssetID != "" || slot.DesignSheetID == "" {
		return platform.NewAppError("design_sheet_invalid", nil)
	}
	return nil
}

func validateNoDuplicateDesignSheetIDs(references []ReferenceSlot) error {
	seen := map[string]bool{}
	for _, slot := range references {
		if slot.Kind != "design_sheet" || slot.DesignSheetID == "" {
			continue
		}
		if seen[slot.DesignSheetID] {
			return platform.NewAppError("design_sheet_already_referenced", nil)
		}
		seen[slot.DesignSheetID] = true
	}
	return nil
}

func checkDesignSheetQuota(roleCounts, kindCounts map[string]int, mediaUsed int, proj designSheetProjection, mode generation.ModeSpec) (ConfigReferenceAdmissionResult, *platform.AppError, map[string]int, map[string]int, int) {
	if !proj.valid {
		return ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: proj.errorCode},
			platform.NewAppError(proj.errorCode, nil), roleCounts, kindCounts, mediaUsed
	}
	if proj.promptOnly {
		return ConfigReferenceAdmissionResult{Allowed: true, Role: "reference"},
			nil, roleCounts, kindCounts, mediaUsed
	}
	nextRoles := cloneIntMap(roleCounts)
	nextKinds := cloneIntMap(kindCounts)
	nextMedia := mediaUsed
	for _, item := range proj.compatibleItems {
		roleKnown, kindCompatible := configRoleCompatible("reference", item.Kind, mode, true)
		if !roleKnown {
			return ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: admissionReasonNoAvailableRole},
				platform.NewAppError("reference_role_unsupported", map[string]string{"role": "reference"}), roleCounts, kindCounts, mediaUsed
		}
		if !kindCompatible {
			return ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: admissionReasonMediaNotAccepted},
				platform.NewAppError("reference_kind_role_incompatible", map[string]string{"kind": item.Kind, "role": "reference"}), roleCounts, kindCounts, mediaUsed
		}
		if exceedsConfigRoleMax("reference", nextRoles, mode.RoleRules) {
			return ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: admissionReasonNoAvailableRole},
				platform.NewAppError("reference_role_limit_exceeded", map[string]string{
					"max": strconv.Itoa(mode.RoleRules["reference"].Max), "role": "reference",
				}), roleCounts, kindCounts, mediaUsed
		}
		if referenceRoleExclusive("reference", nextRoles, mode.RoleRules) {
			return ConfigReferenceAdmissionResult{Allowed: false, ReasonCode: admissionReasonNoAvailableRole},
				platform.NewAppError("reference_role_exclusive", map[string]string{"role": "reference"}), roleCounts, kindCounts, mediaUsed
		}
		if limit, hasLimit := mode.Limits[item.Kind]; hasLimit && nextKinds[item.Kind]+1 > limit {
			return ConfigReferenceAdmissionResult{
				Allowed:      false,
				ReasonCode:   admissionReasonKindLimitReached,
				ReasonParams: map[string]string{"limit": strconv.Itoa(limit), "kind": item.Kind},
			}, platform.NewAppError("reference_kind_limit_exceeded", map[string]string{
				"max": strconv.Itoa(limit), "kind": item.Kind,
			}), roleCounts, kindCounts, mediaUsed
		}
		if mode.MaxTotalMedia > 0 && isReferenceMediaKind(item.Kind) && nextMedia+1 > mode.MaxTotalMedia {
			return ConfigReferenceAdmissionResult{
				Allowed:      false,
				ReasonCode:   admissionReasonMediaLimitReached,
				ReasonParams: map[string]string{"limit": strconv.Itoa(mode.MaxTotalMedia)},
			}, platform.NewAppError("reference_media_limit_exceeded", map[string]string{
				"max": strconv.Itoa(mode.MaxTotalMedia),
			}), roleCounts, kindCounts, mediaUsed
		}
		nextRoles["reference"]++
		nextKinds[item.Kind]++
		if isReferenceMediaKind(item.Kind) {
			nextMedia++
		}
	}
	return ConfigReferenceAdmissionResult{Allowed: true, Role: "reference"}, nil, nextRoles, nextKinds, nextMedia
}

func cloneIntMap(values map[string]int) map[string]int {
	clone := make(map[string]int, len(values))
	for key, value := range values {
		clone[key] = value
	}
	return clone
}

func (service *Service) AddConfigDesignSheetReference(ctx context.Context, nodeID, designSheetID string, expectedRevision int) (AddConfigDesignSheetReferenceResult, error) {
	result, _, err := service.AddConfigDesignSheetReferenceWithTransition(ctx, nodeID, designSheetID, expectedRevision)
	return result, err
}

func (service *Service) AddConfigDesignSheetReferenceWithTransition(ctx context.Context, nodeID, designSheetID string, expectedRevision int) (result AddConfigDesignSheetReferenceResult, transition NodeConfigTransition, err error) {
	if service.designSheets == nil {
		return AddConfigDesignSheetReferenceResult{}, NodeConfigTransition{}, platform.NewAppError("library_service_unavailable", nil)
	}
	designSheetID = strings.TrimSpace(designSheetID)
	if designSheetID == "" {
		return AddConfigDesignSheetReferenceResult{}, NodeConfigTransition{}, platform.NewAppError("design_sheet_not_found", nil)
	}
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if expectedRevision != revision {
			return ErrConfigRevisionConflict
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, record.Type))
		}
		beforeSnapshot := configSnapshotForUndo(config, record.NodeReferences, revision)
		sheet, err := service.designSheets.GetAuthorizedDesignSheet(ctx, designSheetID, record.ProjectID)
		if err != nil {
			return err
		}
		for _, slot := range config.References {
			if slot.Kind == "design_sheet" && slot.DesignSheetID == sheet.ID {
				return platform.NewAppError("design_sheet_already_referenced", nil)
			}
		}
		if service.catalog != nil {
			if config.ProviderID == "" || config.ModelID == "" {
				return platform.NewAppError("node_config_not_loaded", nil)
			}
			resolved, err := service.resolveSelectableModel(ctx, record.Type, config.ProviderID, config.ModelID)
			if err != nil {
				return err
			}
			mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
			if !ok {
				return platform.NewAppError("input_mode_unsupported", nil)
			}
			proj := projectDesignSheetSlot(ReferenceSlot{Kind: "design_sheet", DesignSheetID: sheet.ID}, &sheet, mode, true)
			existingInputs, err := service.configReferenceInputs(ctx, record, config, mode, true)
			if err != nil {
				return err
			}
			roleCounts, kindCounts := countInputsByRoleAndKind(existingInputs, "")
			mediaUsed := kindCounts["image"] + kindCounts["video"] + kindCounts["audio"]
			admission, rejection, _, _, _ := checkDesignSheetQuota(roleCounts, kindCounts, mediaUsed, proj, mode)
			if !admission.Allowed {
				return rejection
			}
		}
		slotID := newReferenceSlotID()
		config.References = append(config.References, ReferenceSlot{
			ID:            slotID,
			Kind:          "design_sheet",
			DesignSheetID: sheet.ID,
			Role:          "reference",
		})
		configStatements, err := nodeConfigStatements(nodeID, config, revision+1)
		if err != nil {
			return err
		}
		prepared, err := service.completeConfigViewWithAssets(ctx, record, config, revision+1, true, nil)
		if err != nil {
			return err
		}
		statements := append(configStatements, platform.TouchProjectStatement(record.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		result = AddConfigDesignSheetReferenceResult{Config: prepared, SlotID: slotID}
		transition = NodeConfigTransition{
			ProjectID: record.ProjectID,
			NodeType:  record.Type,
			Before:    beforeSnapshot,
			After:     configSnapshotForUndo(config, record.NodeReferences, revision+1),
		}
		return nil
	})
	if err != nil {
		return AddConfigDesignSheetReferenceResult{}, NodeConfigTransition{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	return result, transition, nil
}
