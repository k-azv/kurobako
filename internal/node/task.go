package node

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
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

// SubmitNodeOptions 控制提交生成任务时的非持久化协作选项（如外部 CLI 绕过桌面撤销栈）
type SubmitNodeOptions struct {
	SkipUndo bool
}

func (service *Service) SubmitNodeTask(ctx context.Context, id string) (generation.TaskSummary, error) {
	tasks, err := service.SubmitNodeTasks(ctx, id, SubmitNodeOptions{})
	if err != nil {
		return generation.TaskSummary{}, err
	}
	return tasks[0], nil
}

func (service *Service) SubmitNodeTasks(ctx context.Context, id string, opts SubmitNodeOptions) (tasks []generation.TaskSummary, err error) {
	var (
		afterCommit     func()
		createdAssetIDs []string
	)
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
		inputs, plan, extras, err := service.generationInputs(ctx, record, config)
		if err != nil {
			return err
		}
		evaluated, err := service.evaluateConfig(ctx, record.Type, config, inputs, extras)
		if err != nil {
			return err
		}
		if !evaluated.Evaluated.CanSubmit {
			return submitPreflightError(evaluated)
		}
		prompt, err := archivePromptTokens(config.Prompt, plan)
		if err != nil {
			return err
		}
		var commit func()
		tasks, commit, err = service.catalog.SubmitTaskBatch(ctx, generation.TaskSubmission{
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
			PreStatements:  plan.preStatements,
			PendingAssets:  plan.pendingAssets,
			SkipUndo:       opts.SkipUndo,
		})
		if err != nil {
			return err
		}
		createdAssetIDs = plan.createdAssetIDs
		afterCommit = commit
		return nil
	})
	if err != nil {
		return nil, err
	}
	if afterCommit == nil {
		return nil, fmt.Errorf("node: generation submission returned no commit callback")
	}
	for _, assetID := range createdAssetIDs {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "created"})
	}
	afterCommit()
	return tasks, nil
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

type designSheetSubmissionInfo struct {
	indices     []int
	labels      []string
	description string
}

type frozenInputPlan struct {
	frozen          []generation.FrozenInput
	slotIndices     map[string]int
	labels          map[string]string
	designSheets    map[string]designSheetSubmissionInfo
	sheetOrder      []string
	preStatements   []sqlite.Statement
	pendingAssets   map[string]asset.AssetRecord
	createdAssetIDs []string
}

func (service *Service) generationInputs(ctx context.Context, record Node, config storedNodeConfig) ([]generation.Input, frozenInputPlan, evaluationDesignSheetExtras, error) {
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
	var (
		activeMode generation.ModeSpec
		modeFound  bool
	)
	if resolved, ok, resolveErr := service.resolveConfigModel(ctx, record.Type, config.ProviderID, config.ModelID); resolveErr != nil {
		return nil, frozenInputPlan{}, evaluationDesignSheetExtras{}, resolveErr
	} else if ok {
		activeMode, modeFound = schemaModeSpec(resolved.Capabilities, config.InputMode)
	}
	designSheets, err := service.loadDesignSheetsForSlots(ctx, record.ProjectID, config.References)
	if err != nil {
		return nil, frozenInputPlan{}, evaluationDesignSheetExtras{}, err
	}
	sourceNames, err := service.sourceNodeNames(ctx, record)
	if err != nil {
		return nil, frozenInputPlan{}, evaluationDesignSheetExtras{}, err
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
	mediaLabel := func(name, kind string, counts map[string]int) string {
		label := nodeNameWithoutExtension(filepath.Base(name))
		if isMechanicalMediaStem(label) {
			counts[kind]++
			label = locales.NodeDefaultNumberedName(nodeKindNamePrefix(kind), counts[kind])
		}
		return label
	}
	linked := make(map[string]NodeReference, len(record.NodeReferences))
	for _, reference := range record.NodeReferences {
		linked[reference.SourceNodeID] = reference
	}
	inputs := make([]generation.Input, 0, len(config.References)+len(record.NodeReferences))
	frozen := make([]generation.FrozenInput, 0, len(config.References)+len(record.NodeReferences))
	frozenSlotIndices := make(map[string]int, len(config.References))
	labels := make(map[string]string, len(config.References))
	sheetInfos := map[string]designSheetSubmissionInfo{}
	sheetOrder := []string{}
	extras := evaluationDesignSheetExtras{}
	reusedByBlob := map[string]asset.Asset{}
	preStatements := []sqlite.Statement{}
	pendingAssets := map[string]asset.AssetRecord{}
	createdAssetIDs := []string{}
	kindFallbackCount := make(map[string]int)

	appendResolved := func(slot resolvedSlot) {
		inputs = append(inputs, generation.Input{
			Kind: slot.kind, Role: slot.role, SlotID: slot.slotID, Empty: slot.empty,
		})
		if slot.slotID != "" {
			labels[slot.slotID] = slot.label
		}
		if !slot.frozen {
			return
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
				return nil, frozenInputPlan{}, evaluationDesignSheetExtras{}, err
			}
			appendResolved(resolved)
		case "independent_asset":
			assetRecord, err := service.independentGenerationAsset(ctx, record.ProjectID, slot.AssetID)
			if err != nil {
				return nil, frozenInputPlan{}, evaluationDesignSheetExtras{}, err
			}
			appendResolved(resolvedSlot{
				slotID: slot.ID, role: role, kind: assetRecord.Kind,
				label: mediaLabel(assetRecord.Name, assetRecord.Kind, kindFallbackCount),
				asset: assetRecord, frozen: true,
			})
		case "design_sheet":
			proj := projectDesignSheetSlot(slot, designSheetPtr(designSheets, slot.DesignSheetID), activeMode, modeFound)
			appendDesignSheetEvalContribution(slot.ID, proj, &inputs, &extras)
			if !proj.valid || !modeFound {
				continue
			}
			info := designSheetSubmissionInfo{description: proj.description}
			if !proj.promptOnly {
				for _, item := range proj.compatibleItems {
					assetRecord, cached := reusedByBlob[item.BlobID]
					if !cached {
						var (
							reuseStatements []sqlite.Statement
							created         bool
						)
						assetRecord, reuseStatements, created, err = service.assets.ReuseBlobInProjectStatements(
							ctx, record.ProjectID, item.BlobID, item.Name,
						)
						if err != nil {
							return nil, frozenInputPlan{}, evaluationDesignSheetExtras{}, err
						}
						reusedByBlob[item.BlobID] = assetRecord
						if created {
							preStatements = append(preStatements, reuseStatements...)
							createdAssetIDs = append(createdAssetIDs, assetRecord.ID)
							pendingAssets[assetRecord.ID] = asset.AssetRecord{
								ID: assetRecord.ID, ProjectID: assetRecord.ProjectID, Kind: assetRecord.Kind,
								Status: assetRecord.Status, BlobID: assetRecord.BlobID, TextBody: assetRecord.TextBody,
							}
						}
					}
					labelName := item.Name
					if strings.TrimSpace(labelName) == "" {
						labelName = assetRecord.Name
					}
					label := mediaLabel(labelName, item.Kind, kindFallbackCount)
					frozenName := strings.TrimSpace(assetRecord.Name)
					if frozenName == "" {
						frozenName = strings.TrimSpace(label)
					}
					index := len(frozen)
					frozen = append(frozen, generation.FrozenInput{
						SlotIndex: index, Role: "reference", Kind: item.Kind,
						Name: frozenName, AssetID: assetRecord.ID, BlobID: assetRecord.BlobID,
					})
					info.indices = append(info.indices, index)
					info.labels = append(info.labels, label)
				}
			}
			sheetInfos[slot.ID] = info
			sheetOrder = append(sheetOrder, slot.ID)
		default:
			return nil, frozenInputPlan{}, evaluationDesignSheetExtras{}, platform.NewAppError("unknown_reference_slot_kind", nil)
		}
	}
	for _, reference := range record.NodeReferences {
		if _, ok := linked[reference.SourceNodeID]; !ok {
			continue
		}
		resolved, err := resolveNodeReference(reference, "reference", "")
		if err != nil {
			return nil, frozenInputPlan{}, evaluationDesignSheetExtras{}, err
		}
		appendResolved(resolved)
	}
	if len(createdAssetIDs) > 0 {
		preStatements = append(preStatements, platform.TouchProjectStatement(record.ProjectID, time.Now().UnixMilli()))
	}
	return inputs, frozenInputPlan{
		frozen:          frozen,
		slotIndices:     frozenSlotIndices,
		labels:          labels,
		designSheets:    sheetInfos,
		sheetOrder:      sheetOrder,
		preStatements:   preStatements,
		pendingAssets:   pendingAssets,
		createdAssetIDs: createdAssetIDs,
	}, extras, nil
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

// archivePromptTokens 把配置提示词改写为冻结索引空间；设定卡引用原位展开为兼容媒体序词加冻结描述，未引用设定卡描述按槽位顺序附于末尾
func archivePromptTokens(
	prompt []generation.PromptToken,
	plan frozenInputPlan,
) ([]asset.ArchivedPromptToken, error) {
	archived := make([]asset.ArchivedPromptToken, 0, len(prompt)+len(plan.sheetOrder))
	referencedSheets := map[string]bool{}
	for _, token := range prompt {
		switch token.Type {
		case generation.PromptTokenTypeText:
			archived = append(archived, asset.NewArchivedTextToken(token.Text))
		case generation.PromptTokenTypeRef:
			if info, isSheet := plan.designSheets[token.SlotID]; isSheet {
				referencedSheets[token.SlotID] = true
				if len(info.indices) > 0 {
					for i, index := range info.indices {
						if i > 0 {
							archived = append(archived, asset.NewArchivedTextToken("、"))
						}
						label := info.labels[i]
						if label == "" {
							label = token.FallbackLabel
						}
						archived = append(archived, asset.NewArchivedRefToken(index, label))
					}
					if info.description != "" {
						archived = append(archived, asset.NewArchivedTextToken("（"+info.description+"）"))
					}
					continue
				}
				if info.description != "" {
					archived = append(archived, asset.NewArchivedTextToken(info.description))
					continue
				}
				return nil, platform.NewAppError("prompt_ref_not_frozen", nil)
			}
			index, ok := plan.slotIndices[token.SlotID]
			if !ok {
				return nil, platform.NewAppError("prompt_ref_not_frozen", nil)
			}
			label := plan.labels[token.SlotID]
			if label == "" {
				label = token.FallbackLabel
			}
			archived = append(archived, asset.NewArchivedRefToken(index, label))
		}
	}
	for _, slotID := range plan.sheetOrder {
		if referencedSheets[slotID] {
			continue
		}
		info := plan.designSheets[slotID]
		if info.description == "" {
			continue
		}
		if hasArchivedPromptContent(archived) {
			archived = append(archived, asset.NewArchivedTextToken("\n"+info.description))
		} else {
			archived = append(archived, asset.NewArchivedTextToken(info.description))
		}
	}
	return archived, nil
}

func hasArchivedPromptContent(tokens []asset.ArchivedPromptToken) bool {
	for _, token := range tokens {
		if token.Type == asset.ArchivedPromptTokenTypeRef || strings.TrimSpace(token.Text) != "" {
			return true
		}
	}
	return false
}
