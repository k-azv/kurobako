package control

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"

	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func registerNodeOps(s *Server) {
	registerOp(s, controlwire.OpNodeGet, s.handleNodeGet)
	registerOp(s, controlwire.OpNodeCreate, s.handleNodeCreate)
	registerOp(s, controlwire.OpNodeUpdate, s.handleNodeUpdate)
	registerOp(s, controlwire.OpNodeDelete, s.handleNodeDelete)
	registerOp(s, controlwire.OpNodeRefAdd, s.handleNodeRefAdd)
	registerOp(s, controlwire.OpNodeRefUpdate, s.handleNodeRefUpdate)
	registerOp(s, controlwire.OpNodeRefRemove, s.handleNodeRefRemove)
	registerOp(s, controlwire.OpNodeVersionList, s.handleNodeVersionList)
	registerOp(s, controlwire.OpNodeVersionSelect, s.handleNodeVersionSelect)
	registerOp(s, controlwire.OpNodeVersionDelete, s.handleNodeVersionDelete)
	registerOp(s, controlwire.OpNodeExtractFrame, s.handleNodeExtractFrame)
}

func (s *Server) handleNodeGet(ctx context.Context, req controlwire.NodeGetRequest) (controlwire.NodeGetResult, error) {
	nodeID := strings.TrimSpace(req.NodeID)
	if nodeID == "" {
		return controlwire.NodeGetResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"arg": "node_id"})
	}
	return s.loadNodeGetResult(ctx, nodeID, req.IncludeSchema, req.AllOptions)
}

func (s *Server) handleNodeUpdate(ctx context.Context, req controlwire.NodeUpdateRequest) (controlwire.NodeGetResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeGetResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	nodeID := strings.TrimSpace(req.NodeID)
	if nodeID == "" {
		return controlwire.NodeGetResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"arg": "node_id"})
	}
	filePath := strings.TrimSpace(req.FilePath)
	if filePath != "" {
		if err := validateLocalRegularFile(filePath); err != nil {
			return controlwire.NodeGetResult{}, err
		}
	}
	if _, err := services.Projects.UpdateCanvasNode(ctx, project.UpdateCanvasNodeRequest{
		NodeID:           nodeID,
		HasName:          req.HasName,
		Name:             req.Name,
		Type:             req.Type,
		X:                req.X,
		Y:                req.Y,
		Width:            req.Width,
		Height:           req.Height,
		HasText:          req.HasText,
		Text:             req.Text,
		FilePath:         filePath,
		AssetID:          req.AssetID,
		SavedPromptID:    req.SavedPromptID,
		ProviderID:       req.ProviderID,
		ModelID:          req.ModelID,
		InputMode:        req.InputMode,
		CandidateCount:   req.CandidateCount,
		HasPrompt:        req.HasPrompt,
		Prompt:           req.Prompt,
		Params:           req.Params,
		DeleteParamKeys:  req.DeleteParamKeys,
		ExpectedRevision: req.ExpectedRevision,
	}); err != nil {
		return controlwire.NodeGetResult{}, err
	}
	return s.loadNodeGetResult(ctx, nodeID, false, false)
}

func (s *Server) loadNodeGetResult(ctx context.Context, nodeID string, includeSchema, allOptions bool) (controlwire.NodeGetResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeGetResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	record, err := services.Nodes.GetNode(ctx, nodeID)
	if err != nil {
		return controlwire.NodeGetResult{}, err
	}
	placement, _, err := services.Projects.GetCanvasNodePlacement(ctx, record.ProjectID, record.ID)
	if err != nil {
		return controlwire.NodeGetResult{}, err
	}
	cfg, err := services.Nodes.GetNodeConfig(ctx, record.ID)
	if err != nil {
		return controlwire.NodeGetResult{}, err
	}

	mediaAssetIDs := make([]string, 0, 1+len(cfg.References))
	if record.Type != generation.NodeKindText && record.CurrentAssetID != "" {
		mediaAssetIDs = append(mediaAssetIDs, record.CurrentAssetID)
	}
	for _, slot := range cfg.References {
		if slot.Media != nil && slot.AssetID != "" {
			mediaAssetIDs = append(mediaAssetIDs, slot.AssetID)
		}
	}
	assetsByID := map[string]asset.Asset{}
	if len(mediaAssetIDs) > 0 {
		assetsByID, err = services.Assets.GetAssets(ctx, mediaAssetIDs)
		if err != nil {
			return controlwire.NodeGetResult{}, err
		}
	}

	var latestTask *controlwire.CanvasLatestTaskSummary
	if services.Catalog != nil {
		snap, snapErr := services.Catalog.GetProjectTasksSnapshot(ctx, record.ProjectID, 1)
		if snapErr != nil {
			return controlwire.NodeGetResult{}, snapErr
		}
		latestTask = pickLatestTasksByNode(snap.NodeLatestTasks)[record.ID]
	}

	res := controlwire.NodeGetResult{
		ID:                record.ID,
		ProjectID:         record.ProjectID,
		Name:              record.Name,
		Type:              record.Type,
		TypeLocked:        record.TypeLocked,
		GroupID:           placement.GroupID,
		X:                 placement.X,
		Y:                 placement.Y,
		Width:             placement.Width,
		Height:            placement.Height,
		SelectedVersionID: record.SelectedVersionID,
		VersionCount:      record.VersionCount,
		LatestTask:        latestTask,
	}
	if record.Type == generation.NodeKindText {
		body := record.TextBody
		res.TextBody = &body
	} else {
		res.CurrentAssetID = record.CurrentAssetID
		if record.Media != nil {
			res.Media = projectNodeMediaDetail(ctx, services, record.CurrentAssetID, record.Media, assetsByID)
		}
	}

	params := maps.Clone(cfg.Params)
	if params == nil {
		params = map[string]string{}
	}
	refs := make([]controlwire.NodeReferenceDetail, 0, len(cfg.References))
	for _, slot := range cfg.References {
		refs = append(refs, projectNodeReferenceDetail(ctx, services, slot, assetsByID))
	}

	res.Config = &controlwire.NodeConfigDetail{
		Revision:       cfg.Revision,
		ProviderID:     cfg.ProviderID,
		ProviderName:   cfg.ProviderName,
		ModelID:        cfg.ModelID,
		InputMode:      cfg.InputMode,
		CandidateCount: cfg.CandidateCount,
		Prompt:         generation.FormatPromptTokens(cfg.Prompt),
		Params:         params,
		References:     refs,
		Validation: controlwire.NodeConfigValidation{
			ModelStatus:      cfg.Evaluated.ModelStatus,
			CanSubmit:        cfg.Evaluated.CanSubmit,
			SubmitErrors:     projectValidationIssues(cfg.Evaluated.SubmitErrors),
			Warnings:         projectValidationIssues(cfg.Evaluated.Warnings),
			PromptSlotIssues: projectValidationIssueMap(cfg.PromptSlotIssues),
		},
	}
	if includeSchema {
		res.Schema = projectNodeConfigSchema(cfg, allOptions)
	}
	return res, nil
}

func projectNodeMediaDetail(
	ctx context.Context,
	services *app.Services,
	assetID string,
	preview *asset.MediaPreview,
	assetsByID map[string]asset.Asset,
) *controlwire.NodeMediaDetail {
	if preview == nil {
		return nil
	}
	detail := &controlwire.NodeMediaDetail{
		MIMEType:        preview.MIMEType,
		Width:           preview.Width,
		Height:          preview.Height,
		DurationMS:      preview.DurationMS,
		VideoDurationMS: preview.VideoDurationMS,
		FPS:             preview.FPS,
		SizeBytes:       preview.SizeBytes,
		ReadOnly:        true,
	}
	if assetRec, ok := assetsByID[assetID]; ok && assetRec.BlobID != "" {
		if diskPath, err := services.Assets.ResolveBlobPath(ctx, assetRec.BlobID); err == nil {
			detail.FilePath = diskPath
		}
	}
	return detail
}

func projectValidationIssues(issues []generation.ValidationIssue) []controlwire.NodeValidationIssue {
	out := make([]controlwire.NodeValidationIssue, 0, len(issues))
	for _, issue := range issues {
		out = append(out, controlwire.NodeValidationIssue{
			Severity: issue.Severity,
			Code:     issue.Code,
			Field:    issue.Field,
			Params:   maps.Clone(issue.Params),
		})
	}
	return out
}

func projectValidationIssueMap(issues map[string]generation.ValidationIssue) map[string]controlwire.NodeValidationIssue {
	if len(issues) == 0 {
		return nil
	}
	out := make(map[string]controlwire.NodeValidationIssue, len(issues))
	for slotID, issue := range issues {
		out[slotID] = controlwire.NodeValidationIssue{
			Severity: issue.Severity,
			Code:     issue.Code,
			Field:    issue.Field,
			Params:   maps.Clone(issue.Params),
		}
	}
	return out
}

func projectNodeConfigSchema(cfg node.NodeConfig, allOptions bool) *controlwire.NodeConfigSchema {
	modes := make([]controlwire.NodeModeSchema, 0, len(cfg.Evaluated.Modes))
	for _, mode := range cfg.Evaluated.Modes {
		roles, baseRules, limits := cloneModeSpecBase(mode.Roles, mode.RoleRules, mode.Limits)
		roleRules := make(map[string]controlwire.NodeModeRoleRule, len(baseRules))
		for role, rule := range baseRules {
			roleRules[role] = controlwire.NodeModeRoleRule(rule)
		}
		modes = append(modes, controlwire.NodeModeSchema{
			ID:            mode.ID,
			Roles:         roles,
			RoleRules:     roleRules,
			Limits:        limits,
			MaxTotalMedia: mode.MaxTotalMedia,
		})
	}

	var admission *controlwire.NodeReferenceAdmissionSchema
	if cfg.ReferenceAdmission != nil {
		kinds := make(map[string]controlwire.NodeReferenceKindAdmission, len(cfg.ReferenceAdmission.Kinds))
		for kind, item := range cfg.ReferenceAdmission.Kinds {
			kinds[kind] = controlwire.NodeReferenceKindAdmission{
				Accepted:      item.Accepted,
				Used:          item.Used,
				HasLimit:      item.HasLimit,
				Limit:         item.Limit,
				RoleAvailable: item.RoleAvailable,
				DefaultRole:   item.DefaultRole,
			}
		}
		admission = &controlwire.NodeReferenceAdmissionSchema{
			Ready:                  cfg.ReferenceAdmission.Ready,
			Kinds:                  kinds,
			MediaUsed:              cfg.ReferenceAdmission.MediaUsed,
			HasMediaLimit:          cfg.ReferenceAdmission.HasMediaLimit,
			MediaLimit:             cfg.ReferenceAdmission.MediaLimit,
			DesignSheetAccepted:    cfg.ReferenceAdmission.DesignSheetAccepted,
			ReferenceAcceptedKinds: slices.Clone(cfg.ReferenceAdmission.ReferenceAcceptedKinds),
		}
	}

	params := make([]controlwire.NodeParamSchema, 0, len(cfg.Evaluated.Parameters))
	for _, param := range cfg.Evaluated.Parameters {
		srcOpts, total, truncated := truncateOptions(param.Options, allOptions)
		opts := make([]controlwire.NodeParamOptionSchema, 0, len(srcOpts))
		for _, opt := range srcOpts {
			opts = append(opts, controlwire.NodeParamOptionSchema{
				Value:                opt.Value,
				Disabled:             opt.Disabled,
				DisabledReasonCode:   opt.DisabledReasonCode,
				DisabledReasonParams: maps.Clone(opt.DisabledReasonParams),
			})
		}
		params = append(params, controlwire.NodeParamSchema{
			Key:                  param.Key,
			Kind:                 string(param.Kind),
			EffectiveValue:       param.EffectiveValue,
			DefaultValue:         param.DefaultValue,
			Locked:               param.Locked,
			Disabled:             param.Disabled,
			DisabledReasonCode:   param.DisabledReasonCode,
			DisabledReasonParams: maps.Clone(param.DisabledReasonParams),
			AllowCustomValue:     param.AllowCustomValue,
			DynamicOptions:       param.DynamicOptions,
			Options:              opts,
			OptionsTotal:         total,
			OptionsTruncated:     truncated,
			Issues:               projectValidationIssues(param.Issues),
		})
	}

	return &controlwire.NodeConfigSchema{
		ActiveMode:         cfg.Evaluated.ActiveMode,
		Modes:              modes,
		ReferenceAdmission: admission,
		Parameters:         params,
	}
}

func (s *Server) handleNodeCreate(ctx context.Context, req controlwire.NodeCreateRequest) (controlwire.NodeCreateResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeCreateResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	projectID := strings.TrimSpace(req.ProjectID)
	if projectID == "" {
		return controlwire.NodeCreateResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"flag": "project"})
	}
	nodeType := strings.TrimSpace(req.Type)
	nearNodeID := strings.TrimSpace(req.NearNodeID)
	filePath := strings.TrimSpace(req.FilePath)
	assetID := strings.TrimSpace(req.AssetID)
	libItemID := strings.TrimSpace(req.LibraryItemID)
	savedPromptID := strings.TrimSpace(req.SavedPromptID)
	fromNodeID := strings.TrimSpace(req.FromNodeID)
	fromVersionID := strings.TrimSpace(req.FromVersionID)
	hasFromVersion := fromNodeID != "" || fromVersionID != ""
	hasSourceNodes := len(req.SourceNodeIDs) > 0

	sourceCount := 0
	for _, set := range []bool{req.HasText, filePath != "", assetID != "", libItemID != "", savedPromptID != "", hasFromVersion, hasSourceNodes} {
		if set {
			sourceCount++
		}
	}
	if sourceCount > 1 {
		return controlwire.NodeCreateResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "mutually_exclusive_sources"})
	}

	var (
		created              project.CanvasNode
		connectedSourceIDs   []string
		configRestored       *bool
		configFallbackReason string
		err                  error
	)
	switch {
	case req.HasText:
		if nodeType != "" && nodeType != generation.NodeKindText {
			return controlwire.NodeCreateResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "text_requires_text_type"})
		}
		created, err = services.Projects.CreateCanvasNodeWithTextAuto(ctx, projectID, req.Text, nearNodeID)
	case filePath != "":
		created, err = services.Projects.CreateCanvasNodeFromMediaFileAuto(ctx, projectID, filePath, nearNodeID)
	case assetID != "":
		created, err = services.Projects.CreateCanvasNodeFromAssetAuto(ctx, projectID, assetID, nearNodeID)
	case libItemID != "":
		item, lookupErr := services.Libraries.GetAssetItem(ctx, libItemID)
		if lookupErr != nil {
			return controlwire.NodeCreateResult{}, lookupErr
		}
		if item.Kind == generation.NodeKindText {
			created, err = services.Projects.CreateCanvasNodeFromLibraryTextItemAuto(ctx, projectID, libItemID, nearNodeID)
		} else {
			created, err = services.Projects.CreateCanvasNodeFromLibraryItemAuto(ctx, projectID, libItemID, nearNodeID)
		}
	case savedPromptID != "":
		created, err = services.Projects.CreateCanvasNodeFromSavedPromptAuto(ctx, projectID, savedPromptID, nearNodeID)
	case hasFromVersion:
		if fromNodeID == "" || fromVersionID == "" {
			return controlwire.NodeCreateResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "from_node_and_version_required"})
		}
		var res project.CreateCanvasNodeFromVersionResult
		res, err = services.Projects.CreateCanvasNodeFromVersionAuto(ctx, projectID, fromNodeID, fromVersionID, nearNodeID)
		created = res.Node
		if err == nil {
			restored := res.ConfigRestored
			configRestored = &restored
			configFallbackReason = res.ConfigFallbackReason
		}
	case hasSourceNodes:
		if nodeType == "" {
			return controlwire.NodeCreateResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"flag": "type"})
		}
		var res project.CreateCanvasNodeWithReferencesResult
		res, err = services.Projects.CreateCanvasNodeWithReferencesAuto(ctx, projectID, nodeType, req.SourceNodeIDs, nearNodeID)
		created = res.Node
		connectedSourceIDs = res.ConnectedSourceIDs
	default:
		if nodeType == "" {
			return controlwire.NodeCreateResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"flag": "type"})
		}
		created, err = services.Projects.CreateCanvasNodeAuto(ctx, projectID, nodeType, nearNodeID)
	}
	if err != nil {
		return controlwire.NodeCreateResult{}, err
	}
	return controlwire.NodeCreateResult{
		ID:                   created.Node.ID,
		ProjectID:            created.Node.ProjectID,
		Name:                 created.Node.Name,
		Type:                 created.Node.Type,
		TypeLocked:           created.Node.TypeLocked,
		X:                    created.X,
		Y:                    created.Y,
		Width:                created.Width,
		Height:               created.Height,
		ZIndex:               created.ZIndex,
		CurrentAssetID:       created.Node.CurrentAssetID,
		ConnectedSourceIDs:   connectedSourceIDs,
		ConfigRestored:       configRestored,
		ConfigFallbackReason: configFallbackReason,
	}, nil
}

func (s *Server) handleNodeDelete(ctx context.Context, req controlwire.NodeDeleteRequest) (controlwire.NodeDeleteResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeDeleteResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	uniqueIDs := make([]string, 0, len(req.NodeIDs))
	seen := make(map[string]bool, len(req.NodeIDs))
	for _, rawID := range req.NodeIDs {
		id := strings.TrimSpace(rawID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		uniqueIDs = append(uniqueIDs, id)
	}
	if len(uniqueIDs) == 0 {
		return controlwire.NodeDeleteResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"arg": "node_id"})
	}

	projectID := strings.TrimSpace(req.ProjectID)
	records := make([]node.Node, 0, len(uniqueIDs))
	for _, id := range uniqueIDs {
		rec, err := services.Nodes.GetNode(ctx, id)
		if err != nil {
			return controlwire.NodeDeleteResult{}, err
		}
		if projectID == "" {
			projectID = rec.ProjectID
		} else if rec.ProjectID != projectID {
			return controlwire.NodeDeleteResult{}, platform.NewAppError("node_wrong_project", map[string]string{"node_id": id})
		}
		records = append(records, rec)
	}

	canvas, err := services.Projects.GetCanvas(ctx, projectID)
	if err != nil {
		return controlwire.NodeDeleteResult{}, err
	}
	groupByNode := make(map[string]string, len(canvas.Nodes))
	membersByGroup := map[string][]string{}
	onCanvas := make(map[string]bool, len(canvas.Nodes))
	for _, entry := range canvas.Nodes {
		onCanvas[entry.Node.ID] = true
		if entry.GroupID != "" {
			groupByNode[entry.Node.ID] = entry.GroupID
			membersByGroup[entry.GroupID] = append(membersByGroup[entry.GroupID], entry.Node.ID)
		}
	}

	targets := make([]controlwire.NodeDeleteTarget, 0, len(records))
	lockedIDs := make([]string, 0)
	for _, rec := range records {
		if !onCanvas[rec.ID] {
			return controlwire.NodeDeleteResult{}, platform.NewAppError("node_not_on_canvas", map[string]string{"node_id": rec.ID})
		}
		targets = append(targets, controlwire.NodeDeleteTarget{
			ID:           rec.ID,
			Name:         rec.Name,
			Type:         rec.Type,
			GroupID:      groupByNode[rec.ID],
			VersionCount: rec.VersionCount,
		})
		if err := generation.EnsureNodeWritable(ctx, services.Store, rec.ID); err != nil {
			lockedIDs = append(lockedIDs, rec.ID)
		}
	}

	affectedEdges := make([]controlwire.CanvasEdgeSummary, 0)
	affectedNodeSet := map[string]bool{}
	for _, entry := range canvas.Nodes {
		cfg, cfgErr := services.Nodes.GetNodeConfig(ctx, entry.Node.ID)
		if cfgErr != nil {
			return controlwire.NodeDeleteResult{}, cfgErr
		}
		for _, slot := range cfg.References {
			if slot.Kind != "node_reference" || slot.SourceNodeID == "" {
				continue
			}
			if !seen[slot.SourceNodeID] && !seen[entry.Node.ID] {
				continue
			}
			affectedEdges = append(affectedEdges, controlwire.CanvasEdgeSummary{
				SourceNodeID: slot.SourceNodeID,
				TargetNodeID: entry.Node.ID,
				SlotID:       slot.ID,
				Role:         slot.Role,
			})
			if !seen[entry.Node.ID] {
				affectedNodeSet[entry.Node.ID] = true
			}
		}
	}
	affectedNodeIDs := make([]string, 0, len(affectedNodeSet))
	for id := range affectedNodeSet {
		affectedNodeIDs = append(affectedNodeIDs, id)
	}
	slices.Sort(affectedNodeIDs)

	emptyGroupIDs := make([]string, 0)
	for _, g := range canvas.Groups {
		members := membersByGroup[g.ID]
		if len(members) == 0 {
			continue
		}
		allDeleted := true
		for _, memberID := range members {
			if !seen[memberID] {
				allDeleted = false
				break
			}
		}
		if allDeleted {
			emptyGroupIDs = append(emptyGroupIDs, g.ID)
		}
	}

	if !req.Apply {
		return controlwire.NodeDeleteResult{
			DryRun:          true,
			Deleted:         false,
			ProjectID:       projectID,
			Nodes:           targets,
			AffectedEdges:   affectedEdges,
			AffectedNodeIDs: affectedNodeIDs,
			EmptyGroupIDs:   emptyGroupIDs,
			LockedNodeIDs:   lockedIDs,
		}, nil
	}

	if _, err := services.Projects.DeleteCanvasSelection(ctx, projectID, uniqueIDs, nil); err != nil {
		return controlwire.NodeDeleteResult{}, err
	}
	return controlwire.NodeDeleteResult{
		DryRun:          false,
		Deleted:         true,
		ProjectID:       projectID,
		Nodes:           targets,
		AffectedEdges:   affectedEdges,
		AffectedNodeIDs: affectedNodeIDs,
		EmptyGroupIDs:   emptyGroupIDs,
	}, nil
}

func projectNodeReferenceDetail(
	ctx context.Context,
	services *app.Services,
	slot node.ReferenceSlot,
	assetsByID map[string]asset.Asset,
) controlwire.NodeReferenceDetail {
	detail := controlwire.NodeReferenceDetail{
		SlotID:        slot.ID,
		Kind:          slot.Kind,
		Role:          slot.Role,
		SourceNodeID:  slot.SourceNodeID,
		AssetID:       slot.AssetID,
		DesignSheetID: slot.DesignSheetID,
	}
	if slot.Media != nil {
		detail.Media = projectNodeMediaDetail(ctx, services, slot.AssetID, slot.Media, assetsByID)
	}
	if slot.DesignSheet != nil {
		detail.DesignSheet = &controlwire.NodeDesignSheetSummary{
			ID:        slot.DesignSheet.ID,
			Name:      slot.DesignSheet.Name,
			Missing:   slot.DesignSheet.Missing,
			ItemCount: len(slot.DesignSheet.Items),
		}
	}
	return detail
}

func projectRefResultFromConfig(
	ctx context.Context,
	services *app.Services,
	nodeID, slotID string,
	cfg node.NodeConfig,
) (controlwire.NodeRefResult, error) {
	var matched *node.ReferenceSlot
	for i := range cfg.References {
		if cfg.References[i].ID == slotID {
			matched = &cfg.References[i]
			break
		}
	}
	if matched == nil {
		return controlwire.NodeRefResult{}, platform.NewAppError("reference_slot_not_found", map[string]string{"slot_id": slotID})
	}
	assetsByID := map[string]asset.Asset{}
	if matched.Media != nil && matched.AssetID != "" {
		var err error
		assetsByID, err = services.Assets.GetAssets(ctx, []string{matched.AssetID})
		if err != nil {
			return controlwire.NodeRefResult{}, err
		}
	}
	return controlwire.NodeRefResult{
		NodeID:    nodeID,
		SlotID:    slotID,
		Revision:  cfg.Revision,
		Reference: projectNodeReferenceDetail(ctx, services, *matched, assetsByID),
	}, nil
}

func (s *Server) handleNodeRefAdd(ctx context.Context, req controlwire.NodeRefAddRequest) (controlwire.NodeRefResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeRefResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	nodeID := strings.TrimSpace(req.NodeID)
	if nodeID == "" {
		return controlwire.NodeRefResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"flag": "node"})
	}
	filePath := strings.TrimSpace(req.FilePath)
	sourceCount := 0
	for _, set := range []bool{
		strings.TrimSpace(req.SourceNodeID) != "",
		strings.TrimSpace(req.AssetID) != "",
		strings.TrimSpace(req.LibraryItemID) != "",
		filePath != "",
		strings.TrimSpace(req.DesignSheetID) != "",
	} {
		if set {
			sourceCount++
		}
	}
	if sourceCount != 1 {
		return controlwire.NodeRefResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "require_single_reference_source"})
	}
	if filePath != "" {
		if err := validateLocalRegularFile(filePath); err != nil {
			return controlwire.NodeRefResult{}, err
		}
	}
	res, err := services.Nodes.AddConfigReference(ctx, nodeID, node.AddConfigReferenceRequest{
		SourceNodeID:     req.SourceNodeID,
		AssetID:          req.AssetID,
		LibraryItemID:    req.LibraryItemID,
		FilePath:         filePath,
		DesignSheetID:    req.DesignSheetID,
		Role:             req.Role,
		ExpectedRevision: req.ExpectedRevision,
	})
	if err != nil {
		return controlwire.NodeRefResult{}, err
	}
	return projectRefResultFromConfig(ctx, services, nodeID, res.SlotID, res.Config)
}

func (s *Server) handleNodeRefUpdate(ctx context.Context, req controlwire.NodeRefUpdateRequest) (controlwire.NodeRefResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeRefResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	nodeID := strings.TrimSpace(req.NodeID)
	slotID := strings.TrimSpace(req.SlotID)
	role := strings.TrimSpace(req.Role)
	if nodeID == "" || slotID == "" || role == "" {
		return controlwire.NodeRefResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "node_slot_role_required"})
	}
	cfg, err := services.Nodes.UpdateConfigReferenceRole(ctx, nodeID, slotID, role, req.ExpectedRevision)
	if err != nil {
		return controlwire.NodeRefResult{}, err
	}
	return projectRefResultFromConfig(ctx, services, nodeID, slotID, cfg)
}

func (s *Server) handleNodeRefRemove(ctx context.Context, req controlwire.NodeRefRemoveRequest) (controlwire.NodeRefRemoveResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeRefRemoveResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	nodeID := strings.TrimSpace(req.NodeID)
	slotID := strings.TrimSpace(req.SlotID)
	if nodeID == "" || slotID == "" {
		return controlwire.NodeRefRemoveResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "node_and_slot_required"})
	}
	res, err := services.Nodes.RemoveConfigReference(ctx, nodeID, slotID, req.ExpectedRevision)
	if err != nil {
		return controlwire.NodeRefRemoveResult{}, err
	}
	return controlwire.NodeRefRemoveResult{
		NodeID:        nodeID,
		SlotID:        slotID,
		Removed:       true,
		Revision:      res.Config.Revision,
		Kind:          res.Removed.Kind,
		SourceNodeID:  res.Removed.SourceNodeID,
		AssetID:       res.Removed.AssetID,
		DesignSheetID: res.Removed.DesignSheetID,
	}, nil
}

func (s *Server) handleNodeVersionList(ctx context.Context, req controlwire.NodeVersionListRequest) (controlwire.NodeVersionListResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeVersionListResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	nodeID := strings.TrimSpace(req.NodeID)
	if nodeID == "" {
		return controlwire.NodeVersionListResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"arg": "node_id"})
	}
	limit, offset, ok := controlwire.NormalizePagination(req.Limit, req.Offset)
	if !ok {
		return controlwire.NodeVersionListResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"field": "limit/offset"})
	}
	versions, err := services.Nodes.ListNodeVersions(ctx, nodeID)
	if err != nil {
		return controlwire.NodeVersionListResult{}, err
	}
	total := len(versions)
	page, hasMore := controlwire.SlicePage(versions, limit, offset)
	assetIDs := make([]string, 0, len(page))
	for _, v := range page {
		if v.OutputAssetID != "" {
			assetIDs = append(assetIDs, v.OutputAssetID)
		}
	}
	assetsByID := map[string]asset.Asset{}
	if len(assetIDs) > 0 {
		assetsByID, err = services.Assets.GetAssets(ctx, assetIDs)
		if err != nil {
			return controlwire.NodeVersionListResult{}, err
		}
	}
	items := make([]controlwire.NodeVersionItem, 0, len(page))
	for _, v := range page {
		item := controlwire.NodeVersionItem{
			ID:            v.ID,
			ProjectID:     v.ProjectID,
			NodeID:        v.NodeID,
			TaskID:        v.TaskID,
			BatchID:       v.BatchID,
			BatchIndex:    v.BatchIndex,
			VersionNumber: v.VersionNumber,
			OutputAssetID: v.OutputAssetID,
			CreatedAt:     v.CreatedAt,
			Selected:      v.Selected,
			Media:         previewMediaSpec(v.Media),
		}
		if rec, exists := assetsByID[v.OutputAssetID]; exists && rec.Kind != generation.NodeKindText && rec.BlobID != "" && (rec.Status == "" || rec.Status == asset.StatusReady) {
			if diskPath, pathErr := resolveAbsBlobPath(ctx, services.Assets, rec.BlobID); pathErr == nil {
				item.FilePath = diskPath
				item.ReadOnly = true
			}
		}
		items = append(items, item)
	}
	return controlwire.NodeVersionListResult{
		Items:   items,
		Total:   total,
		Limit:   limit,
		Offset:  offset,
		HasMore: hasMore,
	}, nil
}

func (s *Server) handleNodeVersionSelect(ctx context.Context, req controlwire.NodeVersionSelectRequest) (controlwire.NodeVersionSelectResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeVersionSelectResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	nodeID := strings.TrimSpace(req.NodeID)
	versionID := strings.TrimSpace(req.VersionID)
	if nodeID == "" || versionID == "" {
		return controlwire.NodeVersionSelectResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "node_and_version_required"})
	}
	updated, err := services.Nodes.SelectNodeVersion(ctx, nodeID, versionID)
	if err != nil {
		return controlwire.NodeVersionSelectResult{}, err
	}
	versions, err := services.Nodes.ListNodeVersions(ctx, nodeID)
	if err != nil {
		return controlwire.NodeVersionSelectResult{}, err
	}
	var versionNumber int
	for _, v := range versions {
		if v.ID == versionID {
			versionNumber = v.VersionNumber
			break
		}
	}
	res := controlwire.NodeVersionSelectResult{
		NodeID:            updated.ID,
		VersionID:         versionID,
		VersionNumber:     versionNumber,
		OutputAssetID:     updated.CurrentAssetID,
		SelectedVersionID: updated.SelectedVersionID,
		TypeLocked:        updated.TypeLocked,
		Media:             previewMediaSpec(updated.Media),
	}
	if updated.Type != generation.NodeKindText && updated.CurrentAssetID != "" {
		if rec, assetErr := services.Assets.GetAsset(ctx, updated.CurrentAssetID); assetErr == nil && rec.BlobID != "" {
			if diskPath, pathErr := resolveAbsBlobPath(ctx, services.Assets, rec.BlobID); pathErr == nil {
				res.FilePath = diskPath
				res.ReadOnly = true
			}
		}
	}
	return res, nil
}

func (s *Server) handleNodeVersionDelete(ctx context.Context, req controlwire.NodeVersionDeleteRequest) (controlwire.NodeVersionDeleteResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeVersionDeleteResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	nodeID := strings.TrimSpace(req.NodeID)
	versionID := strings.TrimSpace(req.VersionID)
	if nodeID == "" || versionID == "" {
		return controlwire.NodeVersionDeleteResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "node_and_version_required"})
	}
	record, err := services.Nodes.GetNode(ctx, nodeID)
	if err != nil {
		return controlwire.NodeVersionDeleteResult{}, err
	}
	versions, err := services.Nodes.ListNodeVersions(ctx, nodeID)
	if err != nil {
		return controlwire.NodeVersionDeleteResult{}, err
	}
	var target *node.NodeVersion
	for i := range versions {
		if versions[i].ID == versionID {
			target = &versions[i]
			break
		}
	}
	if target == nil {
		return controlwire.NodeVersionDeleteResult{}, node.ErrVersionNotFound
	}
	selected := record.SelectedVersionID == versionID
	locked := generation.EnsureNodeWritable(ctx, services.Store, nodeID) != nil
	if !req.Apply {
		blockedReason := ""
		switch {
		case selected:
			blockedReason = "cannot_delete_selected_version"
		case locked:
			blockedReason = controlwire.CodeNodeLocked
		}
		return controlwire.NodeVersionDeleteResult{
			DryRun:        true,
			Deleted:       false,
			NodeID:        nodeID,
			VersionID:     target.ID,
			VersionNumber: target.VersionNumber,
			OutputAssetID: target.OutputAssetID,
			Selected:      selected,
			Locked:        locked,
			CanDelete:     blockedReason == "",
			BlockedReason: blockedReason,
			Remaining:     len(versions),
		}, nil
	}
	remaining, err := services.Nodes.DeleteGenerationVersion(ctx, nodeID, versionID)
	if err != nil {
		return controlwire.NodeVersionDeleteResult{}, err
	}
	return controlwire.NodeVersionDeleteResult{
		DryRun:        false,
		Deleted:       true,
		NodeID:        nodeID,
		VersionID:     target.ID,
		VersionNumber: target.VersionNumber,
		OutputAssetID: target.OutputAssetID,
		Selected:      false,
		CanDelete:     true,
		Remaining:     len(remaining),
	}, nil
}

func (s *Server) handleNodeExtractFrame(ctx context.Context, req controlwire.NodeExtractFrameRequest) (controlwire.NodeExtractFrameResult, error) {
	services := s.opts.Services
	if services == nil {
		return controlwire.NodeExtractFrameResult{}, platform.NewAppError(controlwire.CodeInternalError, nil)
	}
	nodeID := strings.TrimSpace(req.NodeID)
	if nodeID == "" {
		return controlwire.NodeExtractFrameResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"arg": "node_id"})
	}
	mode := strings.TrimSpace(req.Mode)
	if mode == "" {
		if req.HasTimestamp {
			mode = string(asset.VideoFrameModeCurrent)
		} else {
			mode = string(asset.VideoFrameModeFirst)
		}
	}
	switch asset.VideoFrameMode(mode) {
	case asset.VideoFrameModeFirst:
		if req.HasTimestamp && req.TimestampMS != 0 {
			return controlwire.NodeExtractFrameResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "first_mode_requires_zero_timestamp"})
		}
	case asset.VideoFrameModeLast:
		if req.HasTimestamp {
			return controlwire.NodeExtractFrameResult{}, platform.NewAppError(controlwire.CodeInvalidArgs, map[string]string{"reason": "last_mode_disallows_timestamp"})
		}
	case asset.VideoFrameModeCurrent:
		if req.TimestampMS < 0 {
			return controlwire.NodeExtractFrameResult{}, platform.NewAppError("invalid_video_frame_timestamp", nil)
		}
	default:
		return controlwire.NodeExtractFrameResult{}, platform.NewAppError("invalid_video_frame_mode", nil)
	}

	sourceNode, err := services.Nodes.GetNode(ctx, nodeID)
	if err != nil {
		return controlwire.NodeExtractFrameResult{}, err
	}
	if sourceNode.Type != generation.NodeKindVideo {
		return controlwire.NodeExtractFrameResult{}, platform.NewAppError(controlwire.CodeInvalidMediaKind, map[string]string{"node_type": sourceNode.Type})
	}
	if sourceNode.CurrentAssetID == "" {
		return controlwire.NodeExtractFrameResult{}, platform.NewAppError("source_node_empty", nil)
	}
	res, err := services.Projects.ExtractVideoFrameNodeAuto(ctx, project.ExtractVideoFrameNodeRequest{
		ProjectID:     sourceNode.ProjectID,
		SourceNodeID:  sourceNode.ID,
		SourceAssetID: sourceNode.CurrentAssetID,
		Mode:          mode,
		TimestampMS:   req.TimestampMS,
	})
	if err != nil {
		return controlwire.NodeExtractFrameResult{}, err
	}
	created := res.Node
	createdAsset, err := services.Assets.GetAsset(ctx, created.Node.CurrentAssetID)
	if err != nil {
		return controlwire.NodeExtractFrameResult{}, err
	}
	filePath, err := resolveAbsBlobPath(ctx, services.Assets, createdAsset.BlobID)
	if err != nil {
		return controlwire.NodeExtractFrameResult{}, err
	}
	deriv, err := services.Assets.GetAssetDerivation(ctx, createdAsset.ID)
	if err != nil {
		return controlwire.NodeExtractFrameResult{}, err
	}
	if deriv == nil {
		return controlwire.NodeExtractFrameResult{}, errors.New("control: missing video extract frame derivation")
	}
	var params node.VideoExtractFrameParams
	if err := json.Unmarshal([]byte(deriv.ParamsJSON), &params); err != nil {
		return controlwire.NodeExtractFrameResult{}, err
	}
	return controlwire.NodeExtractFrameResult{
		ID:             created.Node.ID,
		ProjectID:      created.Node.ProjectID,
		SourceNodeID:   sourceNode.ID,
		SourceAssetID:  sourceNode.CurrentAssetID,
		Name:           created.Node.Name,
		Type:           created.Node.Type,
		TypeLocked:     created.Node.TypeLocked,
		X:              created.X,
		Y:              created.Y,
		Width:          created.Width,
		Height:         created.Height,
		ZIndex:         created.ZIndex,
		CurrentAssetID: created.Node.CurrentAssetID,
		Mode:           mode,
		TimestampMS:    params.TimestampMS,
		FilePath:       filePath,
		ReadOnly:       true,
		Media:          assetMediaSpec(createdAsset),
	}, nil
}
