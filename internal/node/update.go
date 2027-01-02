package node

import (
	"context"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type NodeUpdateRequest struct {
	HasName          bool
	Name             string
	Type             string
	HasText          bool
	Text             string
	FilePath         string
	AssetID          string
	SavedPromptID    string
	ProviderID       *string
	ModelID          *string
	InputMode        *string
	CandidateCount   *int
	HasPrompt        bool
	Prompt           string
	Params           map[string]string
	DeleteParamKeys  []string
	ExpectedRevision *int
}

// PreparedNodeUpdateInput 持有锁外校验结果与未提交受管媒体所有权；事务未提交时必须调用 Release
type PreparedNodeUpdateInput struct {
	nodeID        string
	req           NodeUpdateRequest
	parsedPrompt  *[]generation.PromptToken
	preparedMedia *PreparedNodeMedia
}

func (prepared *PreparedNodeUpdateInput) Release() {
	if prepared != nil && prepared.preparedMedia != nil {
		prepared.preparedMedia.Release()
	}
}

type NodeUpdatePlan struct {
	Node              Node
	Statements        []sqlite.Statement
	Changes           []platform.Change
	CommitMedia       func()
	ReclaimCandidates []string
}

func (req NodeUpdateRequest) touchesWritableState() bool {
	return req.Type != "" ||
		req.HasText || req.FilePath != "" || req.AssetID != "" ||
		req.SavedPromptID != "" ||
		req.ProviderID != nil || req.ModelID != nil || req.InputMode != nil ||
		req.CandidateCount != nil || req.HasPrompt ||
		len(req.Params) > 0 || len(req.DeleteParamKeys) > 0
}

func (req NodeUpdateRequest) hasExplicitConfigPatch() bool {
	return req.ProviderID != nil || req.ModelID != nil || req.InputMode != nil ||
		req.CandidateCount != nil || req.HasPrompt ||
		len(req.Params) > 0 || len(req.DeleteParamKeys) > 0
}

// PrepareNodeUpdate 在写锁外完成参数校验、提示词语法解析与本地媒体文件暂存
func (service *Service) PrepareNodeUpdate(ctx context.Context, nodeID string, req NodeUpdateRequest) (*PreparedNodeUpdateInput, error) {
	nodeID = strings.TrimSpace(nodeID)
	if nodeID == "" {
		return nil, platform.NewAppError("node_not_found", nil)
	}
	req.Type = strings.TrimSpace(req.Type)
	req.FilePath = strings.TrimSpace(req.FilePath)
	req.AssetID = strings.TrimSpace(req.AssetID)
	req.SavedPromptID = strings.TrimSpace(req.SavedPromptID)

	contentSources := 0
	for _, set := range []bool{req.HasText, req.FilePath != "", req.AssetID != ""} {
		if set {
			contentSources++
		}
	}
	if contentSources > 1 {
		return nil, platform.NewAppError("invalid_args", map[string]string{"reason": "mutually_exclusive_content"})
	}
	if req.Type != "" {
		if _, ok := rules[req.Type]; !ok {
			return nil, platform.NewAppError("invalid_node_type", nil)
		}
	}
	if req.CandidateCount != nil && (*req.CandidateCount < 1 || *req.CandidateCount > generation.MaxCandidateCount) {
		return nil, platform.NewAppError("invalid_args", map[string]string{"flag": "count"})
	}
	for key := range req.Params {
		if strings.TrimSpace(key) == "" {
			return nil, platform.NewAppError("invalid_args", map[string]string{"flag": "param"})
		}
	}

	var parsedPrompt *[]generation.PromptToken
	if req.HasPrompt {
		tokens, err := generation.ParsePromptTokens(req.Prompt)
		if err != nil {
			return nil, err
		}
		parsedPrompt = &tokens
	}

	var preparedMedia *PreparedNodeMedia
	if req.FilePath != "" {
		projectID, err := service.NodeProjectID(ctx, nodeID)
		if err != nil {
			return nil, err
		}
		preparedMedia, err = service.PrepareMediaFromFile(ctx, projectID, req.FilePath)
		if err != nil {
			return nil, err
		}
	}

	return &PreparedNodeUpdateInput{
		nodeID:        nodeID,
		req:           req,
		parsedPrompt:  parsedPrompt,
		preparedMedia: preparedMedia,
	}, nil
}

// PlanNodeUpdate 须在调用方 Store.WithWrite 内执行，构造单事务更新语句而不直接提交 SQLite
func (service *Service) PlanNodeUpdate(ctx context.Context, prepared *PreparedNodeUpdateInput) (NodeUpdatePlan, error) {
	nodeID := prepared.nodeID
	req := prepared.req

	current, err := service.getNode(ctx, nodeID)
	if err != nil {
		return NodeUpdatePlan{}, err
	}
	if req.touchesWritableState() {
		if err := generation.EnsureNodeWritable(ctx, service.store, nodeID); err != nil {
			return NodeUpdatePlan{}, err
		}
	}
	originalConfig, currentRevision, configExists, err := service.loadNodeConfig(ctx, nodeID)
	if err != nil {
		return NodeUpdatePlan{}, err
	}
	if req.ExpectedRevision != nil && *req.ExpectedRevision != currentRevision {
		return NodeUpdatePlan{}, ErrConfigRevisionConflict
	}
	if !configExists {
		originalConfig = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, current.Type))
		currentRevision = 0
	}

	workingConfig := storedNodeConfig{
		ProviderID:     originalConfig.ProviderID,
		ModelID:        originalConfig.ModelID,
		InputMode:      originalConfig.InputMode,
		CandidateCount: normalizeCandidateCount(current.Type, originalConfig.CandidateCount),
		Prompt:         generation.ClonePromptTokens(originalConfig.Prompt),
		Params:         cloneStringMap(originalConfig.Params),
		References:     cloneReferenceSlots(originalConfig.References),
	}
	workingRecord := current
	var (
		statements      []sqlite.Statement
		changes         []platform.Change
		commitMedia     func()
		pendingAssets   = map[string]asset.Asset{}
		typeChanged     bool
		nameChanged     bool
		contentChanged  bool
		savedPromptDone bool
		refsChanged     bool
	)

	// 1. Type change (unlocked empty nodes only).
	if req.Type != "" && req.Type != workingRecord.Type {
		if workingRecord.TypeLocked {
			return NodeUpdatePlan{}, platform.NewAppError("node_type_locked", nil)
		}
		typeChanged = true
		workingRecord.Type = req.Type
		defaults := storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, req.Type))
		defaults.References = mergeLinkedReferencesIntoConfig(defaults.References, workingRecord.NodeReferences)
		workingConfig = defaults
		if workingRecord.NameIsAuto && workingRecord.CurrentAssetID == "" && !req.HasName {
			newName, nameErr := service.allocateAutomaticNodeName(ctx, workingRecord.ProjectID, workingRecord.Type, "", nodeID)
			if nameErr != nil {
				return NodeUpdatePlan{}, nameErr
			}
			if newName != workingRecord.Name {
				workingRecord.Name = newName
				nameChanged = true
			}
		}
	}

	if req.CandidateCount != nil && workingRecord.Type == generation.NodeKindText && *req.CandidateCount != 1 {
		return NodeUpdatePlan{}, platform.NewAppError("invalid_args", map[string]string{"flag": "count"})
	}

	// 2. Explicit name update.
	if req.HasName {
		trimmed := strings.TrimSpace(req.Name)
		if trimmed == "" {
			newName, nameErr := service.allocateAutomaticNodeName(ctx, workingRecord.ProjectID, workingRecord.Type, "", nodeID)
			if nameErr != nil {
				return NodeUpdatePlan{}, nameErr
			}
			if newName != workingRecord.Name || !workingRecord.NameIsAuto {
				workingRecord.Name = newName
				workingRecord.NameIsAuto = true
				nameChanged = true
			}
		} else if trimmed != workingRecord.Name || workingRecord.NameIsAuto {
			workingRecord.Name = trimmed
			workingRecord.NameIsAuto = false
			nameChanged = true
		}
	}

	// 3. Content replacement (checked against effective post-update node type).
	switch {
	case req.HasText:
		if workingRecord.Type != generation.NodeKindText {
			return NodeUpdatePlan{}, platform.NewAppError("text_node_required", nil)
		}
		var (
			assetRecord    asset.Asset
			textStatements []sqlite.Statement
			changeKind     = "created"
		)
		if workingRecord.CurrentAssetID == "" {
			assetRecord, textStatements, err = service.assets.CreateTextStatements(ctx, workingRecord.ProjectID, req.Text)
		} else {
			assetRecord, textStatements, err = service.assets.EditTextStatements(ctx, workingRecord.CurrentAssetID, nodeID, req.Text)
			changeKind = "updated"
			if assetRecord.ID != workingRecord.CurrentAssetID {
				changeKind = "created"
			}
		}
		if err != nil {
			return NodeUpdatePlan{}, err
		}
		statements = append(statements, textStatements...)
		changes = append(changes, platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: changeKind})
		workingRecord.CurrentAssetID = assetRecord.ID
		workingRecord.SelectedVersionID = ""
		workingRecord.TypeLocked = true
		workingRecord.TextBody = req.Text
		workingRecord.Media = nil
		contentChanged = true

	case prepared.preparedMedia != nil:
		media := prepared.preparedMedia.prepared
		if workingRecord.Type == generation.NodeKindText || rules[workingRecord.Type].ContentKind != media.Asset.Kind || workingRecord.ProjectID != media.Asset.ProjectID {
			return NodeUpdatePlan{}, platform.NewAppError("node_content_incompatible", nil)
		}
		if workingRecord.CurrentAssetID == "" && workingRecord.NameIsAuto && !req.HasName {
			newName, nameErr := service.allocateAutomaticNodeName(ctx, workingRecord.ProjectID, workingRecord.Type, assetNodeName(media.Asset), nodeID)
			if nameErr != nil {
				return NodeUpdatePlan{}, nameErr
			}
			if newName != workingRecord.Name {
				workingRecord.Name = newName
				nameChanged = true
			}
		}
		statements = append(statements, media.Statements...)
		changes = append(changes, platform.Change{Resource: platform.AssetResource, ID: media.Asset.ID, Kind: "created"})
		workingRecord.CurrentAssetID = media.Asset.ID
		workingRecord.SelectedVersionID = ""
		workingRecord.TypeLocked = true
		workingRecord.TextBody = ""
		workingRecord.Media = service.assets.Preview(media.Asset)
		commitMedia = prepared.preparedMedia.Commit
		contentChanged = true

	case req.AssetID != "":
		assetRecord, assetErr := service.assets.GetAsset(ctx, req.AssetID)
		if assetErr != nil {
			return NodeUpdatePlan{}, assetErr
		}
		if !assetReady(assetRecord) {
			return NodeUpdatePlan{}, ErrAssetNotReady
		}
		if workingRecord.Type == generation.NodeKindText || rules[workingRecord.Type].ContentKind != assetRecord.Kind || assetRecord.ProjectID != workingRecord.ProjectID {
			return NodeUpdatePlan{}, platform.NewAppError("node_content_incompatible", nil)
		}
		if workingRecord.CurrentAssetID == "" && workingRecord.NameIsAuto && !req.HasName {
			newName, nameErr := service.allocateAutomaticNodeName(ctx, workingRecord.ProjectID, workingRecord.Type, assetNodeName(assetRecord), nodeID)
			if nameErr != nil {
				return NodeUpdatePlan{}, nameErr
			}
			if newName != workingRecord.Name {
				workingRecord.Name = newName
				nameChanged = true
			}
		}
		workingRecord.CurrentAssetID = assetRecord.ID
		workingRecord.SelectedVersionID = ""
		workingRecord.TypeLocked = true
		workingRecord.TextBody = assetRecord.TextBody
		workingRecord.Media = service.assets.Preview(assetRecord)
		contentChanged = true
	}

	if typeChanged || nameChanged || contentChanged {
		statements = append(statements, sqlite.Statement{
			SQL: `UPDATE nodes SET type=?,name=?,name_is_auto=?,current_asset_id=NULLIF(?,''),
				selected_version_id=NULLIF(?,''),type_locked=? WHERE id=?`,
			Args: []any{
				workingRecord.Type, workingRecord.Name, workingRecord.NameIsAuto,
				workingRecord.CurrentAssetID, workingRecord.SelectedVersionID,
				workingRecord.TypeLocked, nodeID,
			},
		})
	}

	// 4. Saved prompt base application (before explicit config field overrides).
	if req.SavedPromptID != "" {
		overwriteCtx, ovErr := service.prepareOverwriteContext(ctx, workingRecord, workingConfig, currentRevision, configExists || typeChanged)
		if ovErr != nil {
			return NodeUpdatePlan{}, ovErr
		}
		planned, ovErr := service.planConfigOverwrite(ctx, overwriteCtx, ConfigOverwriteTarget{
			Kind: ConfigOverwriteTargetSavedPrompt, SavedPromptID: req.SavedPromptID,
		})
		if ovErr != nil {
			return NodeUpdatePlan{}, ovErr
		}
		workingConfig = planned.NextStored
		if planned.AttachmentPlan != nil {
			matStatements, createdIDs, matAssets, matErr := service.materializeSavedPromptAttachments(ctx, workingRecord.ProjectID, planned.AttachmentPlan)
			if matErr != nil {
				return NodeUpdatePlan{}, matErr
			}
			statements = append(statements, matStatements...)
			for _, id := range createdIDs {
				changes = append(changes, platform.Change{Resource: platform.AssetResource, ID: id, Kind: "created"})
			}
			for id, rec := range matAssets {
				pendingAssets[id] = rec
			}
			workingConfig.References = SanitizeReferenceSlots(planned.AttachmentPlan.references)
		}
		savedPromptDone = true
	}

	// 5. Explicit config patch (model switch, mode, prompt, params, candidate count).
	if req.hasExplicitConfigPatch() {
		target := configTarget{
			projectID:        workingRecord.ProjectID,
			nodeType:         workingRecord.Type,
			linkedReferences: workingRecord.NodeReferences,
		}
		patch := NodeConfigPatch{
			ProviderID:      req.ProviderID,
			ModelID:         req.ModelID,
			InputMode:       req.InputMode,
			CandidateCount:  req.CandidateCount,
			Prompt:          prepared.parsedPrompt,
			Params:          req.Params,
			DeleteParamKeys: req.DeleteParamKeys,
		}
		beforePatchRefs := workingConfig.References
		nextConfig, patchErr := service.applyNodeConfigPatch(ctx, target, workingConfig, patch, true)
		if patchErr != nil {
			return NodeUpdatePlan{}, patchErr
		}
		if !referenceSlotsEqual(beforePatchRefs, nextConfig.References) {
			refsChanged = true
			// Sync node_references without re-querying uncommitted saved-prompt project_assets.
			refStmts, nextLinked := syncLinkedReferencesStatements(nodeID, workingRecord.NodeReferences, nextConfig.References)
			statements = append(statements, refStmts...)
			workingRecord.NodeReferences = nextLinked
			nextConfig.References = SanitizeReferenceSlots(nextConfig.References)
			service.normalizeDedicatedImageRoleOrder(ctx, workingRecord, &nextConfig, pendingAssets)
		}
		workingConfig = nextConfig
	}

	var reclaimCandidates []string
	if typeChanged || savedPromptDone || refsChanged {
		reclaimCandidates = removedIndependentAssetIDs(originalConfig.References, workingConfig.References)
	}

	writeConfig := typeChanged || savedPromptDone || refsChanged || !nodeConfigEqual(originalConfig, workingConfig)
	if writeConfig {
		cfgStatements, cfgErr := nodeConfigStatements(nodeID, workingConfig, currentRevision+1)
		if cfgErr != nil {
			return NodeUpdatePlan{}, cfgErr
		}
		statements = append(statements, cfgStatements...)
	}

	if typeChanged || contentChanged || writeConfig {
		changes = append(changes, platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	if nameChanged {
		changes = append(changes, platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "renamed"})
	}

	return NodeUpdatePlan{
		Node:              workingRecord,
		Statements:        statements,
		Changes:           changes,
		CommitMedia:       commitMedia,
		ReclaimCandidates: reclaimCandidates,
	}, nil
}

func syncLinkedReferencesStatements(nodeID string, currentLinked []NodeReference, references []ReferenceSlot) ([]sqlite.Statement, []NodeReference) {
	linkedBySource := make(map[string]NodeReference, len(currentLinked))
	for _, ref := range currentLinked {
		linkedBySource[ref.SourceNodeID] = ref
	}
	keptSet := make(map[string]bool, len(references))
	nextLinked := make([]NodeReference, 0, len(currentLinked))
	var statements []sqlite.Statement
	for _, slot := range references {
		if slot.Kind != "node_reference" || slot.SourceNodeID == "" || keptSet[slot.SourceNodeID] {
			continue
		}
		keptSet[slot.SourceNodeID] = true
		if ref, ok := linkedBySource[slot.SourceNodeID]; ok {
			nextLinked = append(nextLinked, ref)
		}
	}
	for _, ref := range currentLinked {
		if !keptSet[ref.SourceNodeID] {
			statements = append(statements, sqlite.Statement{
				SQL:  "DELETE FROM node_references WHERE source_node_id=? AND target_node_id=?",
				Args: []any{ref.SourceNodeID, nodeID},
			})
		}
	}
	return statements, nextLinked
}
