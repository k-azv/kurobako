package node

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	ConfigOverwriteTargetVersion     = "version"
	ConfigOverwriteTargetSavedPrompt = "saved_prompt"
)

type ConfigOverwriteTarget struct {
	Kind          string `json:"kind"`
	VersionID     string `json:"version_id,omitempty"`
	SavedPromptID string `json:"saved_prompt_id,omitempty"`
}

type ConfigOverwriteBasis struct {
	Revision      int64  `json:"revision"`
	WireSignature string `json:"wire_signature"`
}

type ConfigOverwriteModelSummary struct {
	ProviderID       string `json:"provider_id"`
	ProviderName     string `json:"provider_name"`
	ModelID          string `json:"model_id"`
	ModelDisplayName string `json:"model_display_name"`
	ModelStatus      string `json:"model_status"`
	ProtectedMode    bool   `json:"protected_mode,omitempty"`
	InputMode        string `json:"input_mode"`
}

type ConfigOverwriteReferenceItem struct {
	Key     string `json:"key"`
	AssetID string `json:"asset_id"`
	BlobID  string `json:"blob_id"`
	Name    string `json:"name"`
	Kind    string `json:"kind"`
	Role    string `json:"role"`
	Reason  string `json:"reason,omitempty"`
}

type ConfigOverwritePreviewResult struct {
	NeedsConfirm         bool                           `json:"needs_confirm"`
	Basis                ConfigOverwriteBasis           `json:"basis"`
	SourceKind           string                         `json:"source_kind"`
	VersionNumber        int                            `json:"version_number,omitempty"`
	SourceName           string                         `json:"source_name,omitempty"`
	BeforeModel          ConfigOverwriteModelSummary    `json:"before_model"`
	AfterModel           ConfigOverwriteModelSummary    `json:"after_model"`
	ModelChanged         bool                           `json:"model_changed"`
	PromptBefore         []generation.PromptToken       `json:"prompt_before"`
	PromptAfter          []generation.PromptToken       `json:"prompt_after"`
	PromptChanged        bool                           `json:"prompt_changed"`
	ChangedParameterKeys []string                       `json:"changed_parameter_keys"`
	PreservedWireCount   int                            `json:"preserved_wire_count"`
	Replaced             []ConfigOverwriteReferenceItem `json:"replaced"`
	Added                []ConfigOverwriteReferenceItem `json:"added"`
	Skipped              []ConfigOverwriteReferenceItem `json:"skipped"`
}

type canonicalWireEntry struct {
	SourceNodeID string `json:"source_node_id"`
	AssetID      string `json:"asset_id"`
	Role         string `json:"role"`
}

// encodeWireSignature 只编码已对齐并水合的 node_reference 槽位；空连线固定为 "[]" 以区分非法空基线
func encodeWireSignature(references []ReferenceSlot) string {
	entries := make([]canonicalWireEntry, 0, len(references))
	for _, slot := range references {
		if slot.Kind != "node_reference" {
			continue
		}
		entries = append(entries, canonicalWireEntry{
			SourceNodeID: slot.SourceNodeID,
			AssetID:      slot.AssetID,
			Role:         normalizeSlotRole(slot.Role),
		})
	}
	encoded, _ := json.Marshal(entries)
	return string(encoded)
}

func normalizeSlotRole(role string) string {
	if role == "" {
		return "reference"
	}
	return role
}

func verifyOverwriteBasis(actualRevision int64, actualWireSignature string, expectedRevision int64, expectedWireSignature string) error {
	if expectedRevision != actualRevision || expectedWireSignature == "" || expectedWireSignature != actualWireSignature {
		return ErrConfigRevisionConflict
	}
	return nil
}

func validateConfigOverwriteTarget(target ConfigOverwriteTarget) error {
	switch target.Kind {
	case ConfigOverwriteTargetVersion:
		if strings.TrimSpace(target.VersionID) == "" {
			return ErrVersionNotFound
		}
		return nil
	case ConfigOverwriteTargetSavedPrompt:
		if strings.TrimSpace(target.SavedPromptID) == "" {
			return platform.NewAppError("saved_prompt_not_found", nil)
		}
		return nil
	default:
		return platform.NewAppError("config_overwrite_target_invalid", nil)
	}
}

type overwriteContext struct {
	record          Node
	config          storedNodeConfig
	revision        int
	alignedRefs     []ReferenceSlot
	wireRefs        []ReferenceSlot
	wireSignature   string
	sourceNodeNames map[string]string
	baseline        NodeConfig
}

type plannedOverwrite struct {
	Preview                 ConfigOverwritePreviewResult
	NextStored              storedNodeConfig
	AttachmentPlan          *savedPromptAttachmentPlan
	SkippedRemovedCount     int
	SkippedRemovedNames     []string
	SkippedUnwiredTextCount int
	SkippedUnwiredTextNames []string
}

func (service *Service) PreviewConfigOverwrite(ctx context.Context, nodeID string, target ConfigOverwriteTarget) (ConfigOverwritePreviewResult, error) {
	if err := validateConfigOverwriteTarget(target); err != nil {
		return ConfigOverwritePreviewResult{}, err
	}
	var result ConfigOverwritePreviewResult
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		record, config, revision, exists, err := service.loadNodeConfigSnapshot(ctx, nodeID)
		if err != nil {
			return err
		}
		overwriteCtx, err := service.prepareOverwriteContext(ctx, record, config, revision, exists)
		if err != nil {
			return err
		}
		planned, err := service.planConfigOverwrite(ctx, overwriteCtx, target)
		if err != nil {
			return err
		}
		result = planned.Preview
		return nil
	})
	if err != nil {
		return ConfigOverwritePreviewResult{}, err
	}
	return result, nil
}

func (service *Service) prepareOverwriteContext(ctx context.Context, record Node, config storedNodeConfig, revision int, exists bool) (overwriteContext, error) {
	if !exists {
		config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, record.Type))
	}
	hydrated, err := service.hydrateNodeReferences(ctx, record.ID)
	if err != nil {
		return overwriteContext{}, err
	}
	record.NodeReferences = mergeHydratedReferenceMedia(hydrated, record.NodeReferences)
	aligned := alignOverwriteReferences(record.NodeReferences, config.References)
	wireRefs := make([]ReferenceSlot, 0, len(aligned))
	for _, slot := range aligned {
		if slot.Kind == "node_reference" {
			wireRefs = append(wireRefs, cloneReferenceSlot(slot))
		}
	}
	names, err := service.sourceNodeNames(ctx, record)
	if err != nil {
		return overwriteContext{}, err
	}
	return overwriteContext{
		record:          record,
		config:          config,
		revision:        revision,
		alignedRefs:     aligned,
		wireRefs:        wireRefs,
		wireSignature:   encodeWireSignature(wireRefs),
		sourceNodeNames: names,
		baseline:        service.defaultNodeConfig(ctx, record.Type),
	}, nil
}

func (service *Service) hydrateNodeReferences(ctx context.Context, nodeID string) ([]NodeReference, error) {
	rows, err := service.store.Query(ctx, `SELECT r.source_node_id,s.type,COALESCE(s.current_asset_id,'')
		FROM node_references r JOIN nodes s ON s.id=r.source_node_id
		WHERE r.target_node_id=? ORDER BY r.source_node_id`, nodeID)
	if err != nil {
		return nil, err
	}
	references := make([]NodeReference, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 3 {
			return nil, fmt.Errorf("node: expected 3 hydrated reference columns")
		}
		sourceID, sourceOK := row[0].(string)
		sourceType, typeOK := row[1].(string)
		assetID, assetOK := row[2].(string)
		if !sourceOK || !typeOK || !assetOK {
			return nil, fmt.Errorf("node: hydrated reference has unexpected column types")
		}
		references = append(references, NodeReference{
			SourceNodeID: sourceID, SourceType: sourceType, CurrentAssetID: assetID,
		})
	}
	return references, nil
}

func mergeHydratedReferenceMedia(hydrated []NodeReference, previous []NodeReference) []NodeReference {
	previousBySource := make(map[string]NodeReference, len(previous))
	for _, reference := range previous {
		previousBySource[reference.SourceNodeID] = reference
	}
	merged := make([]NodeReference, len(hydrated))
	for index, reference := range hydrated {
		if prior, ok := previousBySource[reference.SourceNodeID]; ok &&
			prior.CurrentAssetID == reference.CurrentAssetID && prior.SourceMedia != nil {
			media := *prior.SourceMedia
			reference.SourceMedia = &media
		}
		merged[index] = reference
	}
	return merged
}

func alignOverwriteReferences(linked []NodeReference, configured []ReferenceSlot) []ReferenceSlot {
	bySource := make(map[string]NodeReference, len(linked))
	for _, reference := range linked {
		if _, exists := bySource[reference.SourceNodeID]; !exists {
			bySource[reference.SourceNodeID] = reference
		}
	}
	aligned := make([]ReferenceSlot, 0, len(configured)+len(linked))
	seen := make(map[string]bool, len(linked))
	for _, slot := range configured {
		if slot.Kind == "node_reference" {
			reference, ok := bySource[slot.SourceNodeID]
			if !ok || seen[slot.SourceNodeID] {
				continue
			}
			seen[slot.SourceNodeID] = true
			aligned = append(aligned, ReferenceSlot{
				ID: slot.ID, Kind: "node_reference", SourceNodeID: reference.SourceNodeID,
				AssetID: reference.CurrentAssetID, Role: normalizeSlotRole(slot.Role),
			})
			continue
		}
		aligned = append(aligned, cloneReferenceSlot(slot))
	}
	for _, reference := range linked {
		if seen[reference.SourceNodeID] {
			continue
		}
		seen[reference.SourceNodeID] = true
		aligned = append(aligned, ReferenceSlot{
			ID: newReferenceSlotID(), Kind: "node_reference", SourceNodeID: reference.SourceNodeID,
			AssetID: reference.CurrentAssetID, Role: "reference",
		})
	}
	return ensureReferenceSlotIDs(aligned)
}

func overwriteNeedsConfirm(ctx overwriteContext) bool {
	validSlots := make(map[string]bool, len(ctx.alignedRefs))
	for _, slot := range ctx.alignedRefs {
		if slot.ID != "" {
			validSlots[slot.ID] = true
		}
	}
	if generation.PromptTokensHaveContent(ctx.config.Prompt, validSlots) {
		return true
	}
	for _, slot := range ctx.alignedRefs {
		if slot.Kind == "independent_asset" || slot.Kind == "design_sheet" {
			return true
		}
	}
	if ctx.baseline.ProviderID != "" && ctx.baseline.ModelID != "" {
		if ctx.config.ProviderID != ctx.baseline.ProviderID ||
			ctx.config.ModelID != ctx.baseline.ModelID ||
			ctx.config.InputMode != ctx.baseline.InputMode {
			return true
		}
	}
	return !sameNonEmptyParams(ctx.config.Params, ctx.baseline.Params)
}

func nonEmptyParamValue(params map[string]string, key string) string {
	return strings.TrimSpace(params[key])
}

func sameNonEmptyParams(left, right map[string]string) bool {
	keys := make(map[string]struct{}, len(left)+len(right))
	for key := range left {
		keys[key] = struct{}{}
	}
	for key := range right {
		keys[key] = struct{}{}
	}
	for key := range keys {
		if nonEmptyParamValue(left, key) != nonEmptyParamValue(right, key) {
			return false
		}
	}
	return true
}

func changedParamKeys(before, after map[string]string) []string {
	keys := make(map[string]struct{}, len(before)+len(after))
	for key := range before {
		keys[key] = struct{}{}
	}
	for key := range after {
		keys[key] = struct{}{}
	}
	changed := make([]string, 0)
	for key := range keys {
		if nonEmptyParamValue(before, key) != nonEmptyParamValue(after, key) {
			changed = append(changed, key)
		}
	}
	slices.Sort(changed)
	return changed
}

func (service *Service) planConfigOverwrite(ctx context.Context, oc overwriteContext, target ConfigOverwriteTarget) (plannedOverwrite, error) {
	promptBefore, err := service.resolvePromptBefore(ctx, oc)
	if err != nil {
		return plannedOverwrite{}, err
	}
	preview := ConfigOverwritePreviewResult{
		Basis:                ConfigOverwriteBasis{Revision: int64(oc.revision), WireSignature: oc.wireSignature},
		SourceKind:           target.Kind,
		PromptBefore:         promptBefore,
		PromptAfter:          []generation.PromptToken{},
		ChangedParameterKeys: []string{},
		PreservedWireCount:   len(oc.wireRefs),
		Replaced:             []ConfigOverwriteReferenceItem{},
		Added:                []ConfigOverwriteReferenceItem{},
		Skipped:              []ConfigOverwriteReferenceItem{},
		NeedsConfirm:         overwriteNeedsConfirm(oc),
	}
	preview.BeforeModel = service.overwriteModelSummary(ctx, oc.record.Type, oc.config.ProviderID, oc.config.ModelID, oc.config.InputMode)
	replaced, err := service.overwriteReplacedReferences(ctx, oc.record.ProjectID, oc.alignedRefs)
	if err != nil {
		return plannedOverwrite{}, err
	}
	preview.Replaced = replaced
	switch target.Kind {
	case ConfigOverwriteTargetVersion:
		return service.planVersionOverwrite(ctx, oc, target.VersionID, preview)
	case ConfigOverwriteTargetSavedPrompt:
		return service.planSavedPromptOverwrite(ctx, oc, target.SavedPromptID, preview)
	default:
		return plannedOverwrite{}, platform.NewAppError("config_overwrite_target_invalid", nil)
	}
}

func (service *Service) overwriteModelSummary(ctx context.Context, nodeType, providerID, modelID, inputMode string) ConfigOverwriteModelSummary {
	summary := ConfigOverwriteModelSummary{ProviderID: providerID, ModelID: modelID, InputMode: inputMode}
	if providerID == "" && modelID == "" {
		return summary
	}
	if service.catalog == nil {
		summary.ModelDisplayName = modelID
		summary.ModelStatus = generation.ResolvedModelStatusUnavailable
		return summary
	}
	resolved := service.catalog.ResolveModelForNode(ctx, providerID, modelID, nodeType)
	summary.ProviderName = resolved.ProviderName
	summary.ModelDisplayName = resolved.ModelDisplayName
	if summary.ModelDisplayName == "" {
		summary.ModelDisplayName = modelID
	}
	summary.ModelStatus = resolved.Status
	summary.ProtectedMode = resolved.ProtectedMode
	return summary
}

func (service *Service) overwriteReplacedReferences(ctx context.Context, projectID string, references []ReferenceSlot) ([]ConfigOverwriteReferenceItem, error) {
	designSheets, err := service.loadDesignSheetsForSlots(ctx, projectID, references)
	if err != nil {
		return nil, err
	}
	items := []ConfigOverwriteReferenceItem{}
	index := 0
	dsIndex := 0
	for _, slot := range references {
		switch slot.Kind {
		case "independent_asset":
			item := ConfigOverwriteReferenceItem{
				Key:     fmt.Sprintf("independent:%d:%s", index, slot.AssetID),
				AssetID: slot.AssetID, Role: slot.Role,
			}
			index++
			if slot.AssetID != "" {
				assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
				if err == nil {
					item.BlobID = assetRecord.BlobID
					item.Name = assetRecord.Name
					item.Kind = assetRecord.Kind
				} else if !errors.Is(err, asset.ErrAssetNotFound) {
					return nil, err
				}
			}
			if item.Name == "" && slot.Media != nil {
				item.Name = slot.Media.Name
			}
			if item.Kind == "" && slot.Media != nil {
				item.Kind = mediaPreviewKind(slot.Media)
			}
			items = append(items, item)
		case "design_sheet":
			item := ConfigOverwriteReferenceItem{
				Key:  fmt.Sprintf("design_sheet:%d:%s", dsIndex, slot.DesignSheetID),
				Kind: "design_sheet",
				Role: normalizeSlotRole(slot.Role),
			}
			dsIndex++
			if sheet, ok := designSheets[slot.DesignSheetID]; ok {
				item.Name = sheet.Name
			} else {
				item.Reason = designSheetReasonMissing
			}
			items = append(items, item)
		}
	}
	return items, nil
}

func (service *Service) resolvePromptBefore(ctx context.Context, oc overwriteContext) ([]generation.PromptToken, error) {
	slots := make(map[string]ReferenceSlot, len(oc.alignedRefs))
	for _, slot := range oc.alignedRefs {
		if slot.ID != "" {
			slots[slot.ID] = slot
		}
	}
	designSheets, err := service.loadDesignSheetsForSlots(ctx, oc.record.ProjectID, oc.alignedRefs)
	if err != nil {
		return nil, err
	}
	independentNames := map[string]string{}
	tokens := make([]generation.PromptToken, 0, len(oc.config.Prompt))
	for _, token := range oc.config.Prompt {
		if token.Type != generation.PromptTokenTypeRef {
			tokens = append(tokens, token)
			continue
		}
		label := token.FallbackLabel
		if slot, ok := slots[token.SlotID]; ok {
			switch slot.Kind {
			case "node_reference":
				if name := strings.TrimSpace(oc.sourceNodeNames[slot.SourceNodeID]); name != "" {
					label = name
				}
			case "design_sheet":
				if sheet, exists := designSheets[slot.DesignSheetID]; exists {
					if name := strings.TrimSpace(sheet.Name); name != "" {
						label = name
					}
				}
			case "independent_asset":
				if cached, known := independentNames[slot.AssetID]; known {
					if cached != "" {
						label = cached
					}
				} else if slot.AssetID != "" {
					assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
					if err == nil {
						stem := nodeNameWithoutExtension(assetRecord.Name)
						if isMechanicalMediaStem(stem) {
							stem = ""
						}
						independentNames[slot.AssetID] = stem
						if stem != "" {
							label = stem
						}
					} else if errors.Is(err, asset.ErrAssetNotFound) {
						independentNames[slot.AssetID] = ""
					} else {
						return nil, err
					}
				}
			}
		}
		tokens = append(tokens, generation.PromptToken{
			Type: generation.PromptTokenTypeRef, SlotID: token.SlotID, FallbackLabel: label,
		})
	}
	return tokens, nil
}

func parseVersionParamsJSON(paramsJSON string) (map[string]string, error) {
	params := map[string]string{}
	if err := json.Unmarshal([]byte(paramsJSON), &params); err != nil {
		return nil, platform.NewAppError("invalid_params_json", nil)
	}
	if params == nil {
		return nil, platform.NewAppError("invalid_params_json", nil)
	}
	return params, nil
}

type archivedPromptSlot struct {
	SlotIndex int
	Name      string
	Removed   bool
}

func archivedInputSlots(inputs []asset.AssetMetadataInput) []archivedPromptSlot {
	slots := make([]archivedPromptSlot, 0, len(inputs))
	for _, input := range inputs {
		slots = append(slots, archivedPromptSlot{
			SlotIndex: input.SlotIndex, Name: input.Name, Removed: input.Removed,
		})
	}
	return slots
}

func archivedAttachmentSlots(attachments []SavedPromptAttachmentRecipe) []archivedPromptSlot {
	slots := make([]archivedPromptSlot, 0, len(attachments))
	for _, attachment := range attachments {
		slots = append(slots, archivedPromptSlot{
			SlotIndex: attachment.SlotIndex, Name: attachment.Name,
		})
	}
	return slots
}

func archivedPromptRawLabel(token asset.ArchivedPromptToken, slotsByIndex map[int]archivedPromptSlot) string {
	fallback := strings.TrimSpace(token.FallbackLabel)
	if token.SlotIndex == nil || *token.SlotIndex < 0 {
		return fallback
	}
	input, ok := slotsByIndex[*token.SlotIndex]
	if !ok {
		return fallback
	}
	inputStem := nodeNameWithoutExtension(input.Name)
	readable := inputStem
	if isMechanicalMediaStem(readable) {
		readable = ""
	}
	if !input.Removed {
		if readable != "" {
			return readable
		}
		if fallback != "" {
			return fallback
		}
		return inputStem
	}
	if fallback != "" {
		return fallback
	}
	if readable != "" {
		return readable
	}
	return inputStem
}

func currentPromptComparisonKey(tokens []generation.PromptToken) string {
	entries := make([][]string, 0, len(tokens))
	for _, token := range tokens {
		if token.Type == generation.PromptTokenTypeRef {
			entries = append(entries, []string{"ref", token.FallbackLabel})
		} else {
			entries = append(entries, []string{"text", token.Text})
		}
	}
	encoded, _ := json.Marshal(entries)
	return string(encoded)
}

func archivedPromptComparisonKey(tokens []asset.ArchivedPromptToken, slots []archivedPromptSlot) string {
	slotsByIndex := make(map[int]archivedPromptSlot, len(slots))
	for _, slot := range slots {
		slotsByIndex[slot.SlotIndex] = slot
	}
	entries := make([][]string, 0, len(tokens))
	for _, token := range tokens {
		if token.Type == asset.ArchivedPromptTokenTypeRef {
			entries = append(entries, []string{"ref", archivedPromptRawLabel(token, slotsByIndex)})
		} else {
			entries = append(entries, []string{"text", token.Text})
		}
	}
	encoded, _ := json.Marshal(entries)
	return string(encoded)
}

func archivedPromptTokensForPreview(
	tokens []asset.ArchivedPromptToken,
	slotIDByArchivedIndex map[int]string,
	slots []archivedPromptSlot,
) []generation.PromptToken {
	slotsByIndex := make(map[int]archivedPromptSlot, len(slots))
	for _, slot := range slots {
		slotsByIndex[slot.SlotIndex] = slot
	}
	converted := make([]generation.PromptToken, 0, len(tokens))
	for _, token := range tokens {
		switch token.Type {
		case asset.ArchivedPromptTokenTypeText:
			converted = append(converted, generation.PromptToken{
				Type: generation.PromptTokenTypeText, Text: token.Text,
			})
		case asset.ArchivedPromptTokenTypeRef:
			targetSlotID := ""
			if token.SlotIndex != nil && *token.SlotIndex >= 0 {
				targetSlotID = slotIDByArchivedIndex[*token.SlotIndex]
			}
			if targetSlotID == "" {
				targetSlotID = newReferenceSlotID()
			}
			converted = append(converted, generation.PromptToken{
				Type: generation.PromptTokenTypeRef, SlotID: targetSlotID,
				FallbackLabel: archivedPromptRawLabel(token, slotsByIndex),
			})
		}
	}
	return converted
}

type derivedMetadataInputs struct {
	independent             []ReferenceSlot
	slotIDByArchivedIndex   map[int]string
	added                   []ConfigOverwriteReferenceItem
	skipped                 []ConfigOverwriteReferenceItem
	skippedRemovedCount     int
	skippedRemovedNames     []string
	skippedUnwiredTextCount int
	skippedUnwiredTextNames []string
}

func skippedMetadataInputName(input asset.AssetMetadataInput, promptFallbackBySlot map[int]string) string {
	if name := strings.TrimSpace(input.Name); name != "" {
		return name
	}
	return promptFallbackBySlot[input.SlotIndex]
}

// deriveInputsFromAssetMetadata 按 SlotIndex 升序推导直接输入：wireRefs 为空时不参与连线去重，
// 存活且就绪的媒体输入全部转为新建的 independent_asset 槽位并生成对应 slot_id 映射
func (service *Service) deriveInputsFromAssetMetadata(
	ctx context.Context,
	metadata *asset.AssetMetadata,
	wireRefs []ReferenceSlot,
) (derivedMetadataInputs, error) {
	type existingWire struct {
		slotID  string
		assetID string
		blobID  string
		role    string
		used    bool
	}
	wires := make([]existingWire, 0, len(wireRefs))
	for _, slot := range wireRefs {
		if slot.AssetID == "" {
			continue
		}
		assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
		if err != nil {
			return derivedMetadataInputs{}, err
		}
		wires = append(wires, existingWire{
			slotID: slot.ID, assetID: slot.AssetID, blobID: assetRecord.BlobID,
			role: normalizeSlotRole(slot.Role),
		})
	}

	promptFallbackBySlot := make(map[int]string, len(metadata.Prompt))
	for _, token := range metadata.Prompt {
		if token.Type != asset.ArchivedPromptTokenTypeRef || token.SlotIndex == nil || *token.SlotIndex < 0 {
			continue
		}
		if label := strings.TrimSpace(token.FallbackLabel); label != "" && promptFallbackBySlot[*token.SlotIndex] == "" {
			promptFallbackBySlot[*token.SlotIndex] = label
		}
	}

	inputs := append([]asset.AssetMetadataInput(nil), metadata.Inputs...)
	sort.SliceStable(inputs, func(left, right int) bool {
		return inputs[left].SlotIndex < inputs[right].SlotIndex
	})
	type survivingMediaInput struct {
		input       asset.AssetMetadataInput
		role        string
		assetRecord asset.Asset
		matchedWire string
	}
	mediaInputs := make([]survivingMediaInput, 0, len(inputs))
	derived := derivedMetadataInputs{
		independent:             []ReferenceSlot{},
		slotIDByArchivedIndex:   make(map[int]string, len(inputs)),
		added:                   []ConfigOverwriteReferenceItem{},
		skipped:                 []ConfigOverwriteReferenceItem{},
		skippedRemovedNames:     []string{},
		skippedUnwiredTextNames: []string{},
	}
	recordSkipped := func(input asset.AssetMetadataInput, reason string) {
		name := skippedMetadataInputName(input, promptFallbackBySlot)
		if reason == "unwired_text" {
			derived.skippedUnwiredTextCount++
			if name != "" {
				derived.skippedUnwiredTextNames = append(derived.skippedUnwiredTextNames, name)
			}
		} else {
			derived.skippedRemovedCount++
			if name != "" {
				derived.skippedRemovedNames = append(derived.skippedRemovedNames, name)
			}
		}
		derived.skipped = append(derived.skipped, metadataSkippedReference(input, reason, name))
	}
	for _, input := range inputs {
		inputRole := normalizeSlotRole(input.Role)
		if input.Kind == "text" {
			if input.Removed {
				recordSkipped(input, "removed")
				continue
			}
			matchedWireID := ""
			if input.InputAssetID != "" {
				for index := range wires {
					if wires[index].used || wires[index].assetID != input.InputAssetID {
						continue
					}
					wires[index].used = true
					matchedWireID = wires[index].slotID
					break
				}
			}
			if matchedWireID == "" {
				recordSkipped(input, "unwired_text")
				continue
			}
			derived.slotIDByArchivedIndex[input.SlotIndex] = matchedWireID
			continue
		}
		if input.Removed || input.InputAssetID == "" {
			recordSkipped(input, "removed")
			continue
		}
		assetRecord, err := service.assets.GetAsset(ctx, input.InputAssetID)
		if errors.Is(err, asset.ErrAssetNotFound) {
			recordSkipped(input, "removed")
			continue
		}
		if err != nil {
			return derivedMetadataInputs{}, err
		}
		if !assetReady(assetRecord) {
			recordSkipped(input, "removed")
			continue
		}
		mediaInputs = append(mediaInputs, survivingMediaInput{
			input: input, role: inputRole, assetRecord: assetRecord,
		})
	}
	// Pass 1 优先精确匹配 (asset_id, role)，防止排在前面的同 Blob 输入抢占后续精确连线
	for idx := range mediaInputs {
		item := &mediaInputs[idx]
		for wireIdx := range wires {
			if wires[wireIdx].used || wires[wireIdx].role != item.role || wires[wireIdx].assetID != item.assetRecord.ID {
				continue
			}
			wires[wireIdx].used = true
			item.matchedWire = wires[wireIdx].slotID
			derived.slotIDByArchivedIndex[item.input.SlotIndex] = wires[wireIdx].slotID
			break
		}
	}
	for idx := range mediaInputs {
		item := &mediaInputs[idx]
		if item.matchedWire != "" || item.assetRecord.BlobID == "" {
			continue
		}
		for wireIdx := range wires {
			if wires[wireIdx].used || wires[wireIdx].role != item.role || wires[wireIdx].blobID != item.assetRecord.BlobID {
				continue
			}
			wires[wireIdx].used = true
			item.matchedWire = wires[wireIdx].slotID
			derived.slotIDByArchivedIndex[item.input.SlotIndex] = wires[wireIdx].slotID
			break
		}
	}
	for _, item := range mediaInputs {
		if item.matchedWire != "" {
			continue
		}
		newSlot := ReferenceSlot{
			ID: newReferenceSlotID(), Kind: "independent_asset", AssetID: item.assetRecord.ID, Role: item.input.Role,
		}
		derived.independent = append(derived.independent, newSlot)
		derived.slotIDByArchivedIndex[item.input.SlotIndex] = newSlot.ID
		name := item.input.Name
		if name == "" {
			name = item.assetRecord.Name
		}
		kind := item.input.Kind
		if kind == "" {
			kind = item.assetRecord.Kind
		}
		blobID := item.assetRecord.BlobID
		if blobID == "" {
			blobID = item.input.InputBlobID
		}
		derived.added = append(derived.added, ConfigOverwriteReferenceItem{
			Key: fmt.Sprintf("metadata:%d", item.input.SlotIndex), AssetID: item.assetRecord.ID,
			BlobID: blobID, Name: name, Kind: kind, Role: item.input.Role,
		})
	}
	return derived, nil
}

func (service *Service) planVersionOverwrite(ctx context.Context, oc overwriteContext, versionID string, preview ConfigOverwritePreviewResult) (plannedOverwrite, error) {
	version, err := generation.GetNodeVersionRow(ctx, service.store, oc.record.ID, versionID)
	if errors.Is(err, generation.ErrVersionNotFound) {
		return plannedOverwrite{}, ErrVersionNotFound
	}
	if err != nil {
		return plannedOverwrite{}, err
	}
	if version.ProjectID != oc.record.ProjectID {
		return plannedOverwrite{}, ErrVersionNotFound
	}
	metadata, err := service.assets.GetAssetMetadata(ctx, version.OutputAssetID)
	if err != nil {
		return plannedOverwrite{}, err
	}
	if metadata == nil {
		return plannedOverwrite{}, platform.NewAppError("version_missing_metadata", nil)
	}
	if metadata.ProjectID != oc.record.ProjectID {
		return plannedOverwrite{}, platform.NewAppError("version_metadata_wrong_project", nil)
	}
	params, err := parseVersionParamsJSON(metadata.ParamsJSON)
	if err != nil {
		return plannedOverwrite{}, err
	}
	derived, err := service.deriveInputsFromAssetMetadata(ctx, metadata, oc.wireRefs)
	if err != nil {
		return plannedOverwrite{}, err
	}

	next := oc.config
	next.ProviderID = metadata.ProviderID
	next.ModelID = metadata.ModelID
	next.InputMode = metadata.InputMode
	next.Prompt = restoreArchivedPromptTokens(metadata.Prompt, derived.slotIDByArchivedIndex)
	next.Params = cloneStringMap(params)
	next.References = SanitizeReferenceSlots(append(cloneReferenceSlots(oc.wireRefs), derived.independent...))

	preview.SourceKind = ConfigOverwriteTargetVersion
	preview.VersionNumber = version.VersionNumber
	preview.AfterModel = service.overwriteModelSummary(ctx, oc.record.Type, metadata.ProviderID, metadata.ModelID, metadata.InputMode)
	preview.ModelChanged = modelSummaryChanged(preview.BeforeModel, preview.AfterModel)
	preview.PromptChanged = currentPromptComparisonKey(oc.config.Prompt) !=
		archivedPromptComparisonKey(metadata.Prompt, archivedInputSlots(metadata.Inputs))
	preview.ChangedParameterKeys = changedParamKeys(oc.config.Params, params)
	preview.PromptAfter = archivedPromptTokensForPreview(metadata.Prompt, derived.slotIDByArchivedIndex, archivedInputSlots(metadata.Inputs))
	preview.Added = derived.added
	preview.Skipped = append(preview.Skipped, derived.skipped...)
	return plannedOverwrite{
		Preview: preview, NextStored: next,
		SkippedRemovedCount:     derived.skippedRemovedCount,
		SkippedRemovedNames:     derived.skippedRemovedNames,
		SkippedUnwiredTextCount: derived.skippedUnwiredTextCount,
		SkippedUnwiredTextNames: derived.skippedUnwiredTextNames,
	}, nil
}

func metadataSkippedReference(input asset.AssetMetadataInput, reason, name string) ConfigOverwriteReferenceItem {
	return ConfigOverwriteReferenceItem{
		Key: fmt.Sprintf("metadata:%d", input.SlotIndex), AssetID: input.InputAssetID,
		BlobID: input.InputBlobID, Name: name, Kind: input.Kind, Role: input.Role, Reason: reason,
	}
}

func modelSummaryChanged(before, after ConfigOverwriteModelSummary) bool {
	return before.ProviderID != after.ProviderID ||
		before.ModelID != after.ModelID ||
		before.InputMode != after.InputMode
}

func (service *Service) planSavedPromptOverwrite(ctx context.Context, oc overwriteContext, savedPromptID string, preview ConfigOverwritePreviewResult) (plannedOverwrite, error) {
	if service.savedPrompts == nil {
		return plannedOverwrite{}, platform.NewAppError("saved_prompt_service_unavailable", nil)
	}
	recipe, err := service.savedPrompts.GetSavedPromptRecipe(ctx, savedPromptID, oc.record.ProjectID)
	if err != nil {
		return plannedOverwrite{}, err
	}
	if oc.record.Type != recipe.NodeKind {
		return plannedOverwrite{}, platform.NewAppError("saved_prompt_node_kind_mismatch", nil)
	}
	params, err := parseSavedPromptParams(recipe.ParamsJSON)
	if err != nil {
		return plannedOverwrite{}, err
	}
	wires := make([]existingSavedPromptWire, 0, len(oc.wireRefs))
	for _, slot := range oc.wireRefs {
		if slot.AssetID == "" {
			continue
		}
		assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
		if err != nil {
			return plannedOverwrite{}, err
		}
		if assetRecord.BlobID == "" {
			continue
		}
		wires = append(wires, existingSavedPromptWire{
			slotID: slot.ID, blobID: assetRecord.BlobID, role: normalizeSlotRole(slot.Role),
		})
	}
	references := cloneReferenceSlots(oc.wireRefs)
	attachmentPlan, err := service.planSavedPromptAttachments(ctx, recipe, references, wires)
	if err != nil {
		return plannedOverwrite{}, err
	}
	added := make([]ConfigOverwriteReferenceItem, 0, len(attachmentPlan.pending))
	for _, pending := range attachmentPlan.pending {
		key := "attachment:" + pending.attachment.ID
		if pending.attachment.ID == "" {
			key = fmt.Sprintf("attachment:%d", pending.attachment.SlotIndex)
		}
		item := ConfigOverwriteReferenceItem{
			Key: key, BlobID: pending.attachment.BlobID, Name: pending.attachment.Name,
			Kind: pending.attachment.Kind, Role: pending.attachment.Role,
		}
		if existingID, found, err := service.findProjectAssetIDByBlob(ctx, oc.record.ProjectID, pending.attachment.BlobID); err != nil {
			return plannedOverwrite{}, err
		} else if found {
			item.AssetID = existingID
		}
		added = append(added, item)
	}
	next := oc.config
	next.ProviderID = recipe.ProviderID
	next.ModelID = recipe.ModelID
	next.InputMode = recipe.InputMode
	next.Prompt = restoreArchivedPromptTokens(recipe.Prompt, attachmentPlan.slotIDBySavedIndex)
	next.Params = cloneStringMap(params)
	next.References = SanitizeReferenceSlots(attachmentPlan.references)

	preview.SourceKind = ConfigOverwriteTargetSavedPrompt
	preview.SourceName = recipe.Name
	preview.AfterModel = service.overwriteModelSummary(ctx, oc.record.Type, recipe.ProviderID, recipe.ModelID, recipe.InputMode)
	preview.ModelChanged = modelSummaryChanged(preview.BeforeModel, preview.AfterModel)
	preview.PromptChanged = currentPromptComparisonKey(oc.config.Prompt) !=
		archivedPromptComparisonKey(recipe.Prompt, archivedAttachmentSlots(recipe.Attachments))
	preview.ChangedParameterKeys = changedParamKeys(oc.config.Params, params)
	preview.PromptAfter = archivedPromptTokensForPreview(recipe.Prompt, attachmentPlan.slotIDBySavedIndex, archivedAttachmentSlots(recipe.Attachments))
	preview.Added = added
	preview.Skipped = []ConfigOverwriteReferenceItem{}
	return plannedOverwrite{
		Preview: preview, NextStored: next, AttachmentPlan: &attachmentPlan,
		SkippedRemovedNames: []string{}, SkippedUnwiredTextNames: []string{},
	}, nil
}

func (service *Service) findProjectAssetIDByBlob(ctx context.Context, projectID, blobID string) (string, bool, error) {
	rows, err := service.store.Query(ctx, `SELECT id FROM project_assets
		WHERE project_id=? AND blob_id=? AND visibility='project' ORDER BY created_at,id LIMIT 1`, projectID, blobID)
	if err != nil {
		return "", false, err
	}
	if len(rows.Values) == 0 {
		return "", false, nil
	}
	id, ok := rows.Values[0][0].(string)
	if !ok {
		return "", false, fmt.Errorf("asset: stored asset id has unexpected type")
	}
	return id, true, nil
}
