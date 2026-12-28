package node

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

var ErrVersionNotFound = platform.NewAppError("version_not_found", nil)

var ErrCannotDeleteSelectedVersion = platform.NewAppError("cannot_delete_selected_version", nil)

var ErrSelectedVersionChanged = platform.NewAppError("selected_version_changed", nil)

type NodeVersion struct {
	ID            string              `json:"id"`
	ProjectID     string              `json:"project_id"`
	NodeID        string              `json:"node_id"`
	TaskID        string              `json:"task_id"`
	BatchID       string              `json:"batch_id"`
	BatchIndex    int                 `json:"batch_index"`
	VersionNumber int                 `json:"version_number"`
	OutputAssetID string              `json:"output_asset_id"`
	CreatedAt     int64               `json:"created_at"`
	Selected      bool                `json:"selected"`
	Media         *asset.MediaPreview `json:"media,omitempty"`
}

func nodeVersionFromRow(version generation.VersionRow, selectedID string) NodeVersion {
	return NodeVersion{
		ID:            version.ID,
		ProjectID:     version.ProjectID,
		NodeID:        version.NodeID,
		TaskID:        version.TaskID,
		BatchID:       version.BatchID,
		BatchIndex:    version.BatchIndex,
		VersionNumber: version.VersionNumber,
		OutputAssetID: version.OutputAssetID,
		CreatedAt:     version.CreatedAt,
		Selected:      version.ID == selectedID,
	}
}

type ApplyVersionConfigResult struct {
	Config                  NodeConfig `json:"config"`
	SkippedRemovedCount     int        `json:"skipped_removed_count"`
	SkippedRemovedNames     []string   `json:"skipped_removed_names"`
	SkippedUnwiredTextCount int        `json:"skipped_unwired_text_count"`
	SkippedUnwiredTextNames []string   `json:"skipped_unwired_text_names"`
	UndoCommandID           string     `json:"undo_command_id,omitempty"`
}

func (service *Service) ListNodeVersions(ctx context.Context, nodeID string) ([]NodeVersion, error) {
	versions := []NodeVersion{}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx,
			"SELECT COALESCE(selected_version_id,'') FROM nodes WHERE id=?", nodeID)
		if err != nil {
			return err
		}
		if len(rows.Values) == 0 {
			return platform.NewAppError("node_not_found", nil)
		}
		selectedID, ok := rows.Values[0][0].(string)
		if !ok {
			return fmt.Errorf("node: stored selected version has unexpected type")
		}
		versionRows, err := generation.ListNodeVersionRows(ctx, service.store, nodeID)
		if err != nil {
			return err
		}
		assetIDs := make([]string, 0, len(versionRows))
		for _, version := range versionRows {
			assetIDs = append(assetIDs, version.OutputAssetID)
		}
		previews, err := service.assets.GetMediaPreviews(ctx, assetIDs)
		if err != nil {
			return err
		}
		for _, version := range versionRows {
			item := nodeVersionFromRow(version, selectedID)
			if preview, ok := previews[version.OutputAssetID]; ok {
				item.Media = &preview
			}
			versions = append(versions, item)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return versions, nil
}

func (service *Service) SelectNodeVersion(ctx context.Context, nodeID, versionID string) (Node, error) {
	updated, _, err := service.SelectNodeVersionCaptured(ctx, nodeID, versionID)
	return updated, err
}

func (service *Service) committedVersionNode(current Node, assetRecord asset.Asset, versionID string) Node {
	updated := current
	updated.CurrentAssetID = assetRecord.ID
	updated.SelectedVersionID = versionID
	updated.TypeLocked = true
	updated.TextBody = assetRecord.TextBody
	if updated.Type == "text" {
		updated.Media = nil
	} else {
		updated.Media = service.assets.Preview(assetRecord)
	}
	return updated
}

func (service *Service) SelectNodeVersionCaptured(ctx context.Context, nodeID, versionID string) (nodeRecord Node, before NodeContentSnapshot, err error) {
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		version, err := generation.GetNodeVersionRow(ctx, service.store, nodeID, versionID)
		if errors.Is(err, generation.ErrVersionNotFound) {
			return ErrVersionNotFound
		}
		if err != nil {
			return err
		}
		if version.ProjectID != current.ProjectID {
			return ErrVersionNotFound
		}
		assetRecord, err := service.assets.GetAsset(ctx, version.OutputAssetID)
		if err != nil {
			return err
		}
		rule, known := rules[current.Type]
		if !known || assetRecord.Kind != rule.ContentKind || assetRecord.ProjectID != current.ProjectID {
			return platform.NewAppError("version_output_incompatible", nil)
		}
		if _, err := service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=?,type_locked=1 WHERE id=?",
			Args: []any{assetRecord.ID, version.ID, nodeID},
		}, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli())}); err != nil {
			return err
		}
		nodeRecord = service.committedVersionNode(current, assetRecord, version.ID)
		return nil
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return nodeRecord, before, nil
}

func (service *Service) DeleteGenerationVersion(ctx context.Context, nodeID, versionID string) ([]NodeVersion, error) {
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		if current.SelectedVersionID == versionID {
			return ErrCannotDeleteSelectedVersion
		}
		if _, err := generation.GetNodeVersionRow(ctx, service.store, nodeID, versionID); err != nil {
			if errors.Is(err, generation.ErrVersionNotFound) {
				return ErrVersionNotFound
			}
			return err
		}
		_, err := service.store.Transaction(ctx, []sqlite.Statement{
			generation.DeleteGenerationVersionStatement(nodeID, versionID),
			platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli()),
		})
		return err
	})
	if err != nil {
		return nil, err
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return service.ListNodeVersions(ctx, nodeID)
}

type SelectVersionResult struct {
	Node          Node                      `json:"node"`
	AppliedConfig bool                      `json:"applied_config"`
	ApplyResult   *ApplyVersionConfigResult `json:"apply_result,omitempty"`
	UndoCommandID string                    `json:"undo_command_id,omitempty"`
}

func (service *Service) SelectNodeVersionWithConfig(ctx context.Context, nodeID, versionID string, applyConfig bool, expectedConfigRevision int64, expectedWireSignature string) (SelectVersionResult, error) {
	result, _, _, err := service.SelectNodeVersionWithConfigCaptured(ctx, nodeID, versionID, applyConfig, expectedConfigRevision, expectedWireSignature)
	return result, err
}

func (service *Service) SelectNodeVersionWithConfigCaptured(
	ctx context.Context,
	nodeID, versionID string,
	applyConfig bool,
	expectedConfigRevision int64,
	expectedWireSignature string,
) (SelectVersionResult, NodeContentSnapshot, *NodeConfigTransition, error) {
	var (
		out               SelectVersionResult
		beforeNode        NodeContentSnapshot
		transition        *NodeConfigTransition
		committed         bool
		reclaimedAssetIDs []string
	)
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		beforeNode = snapshotFromNode(current)
		version, err := generation.GetNodeVersionRow(ctx, service.store, nodeID, versionID)
		if errors.Is(err, generation.ErrVersionNotFound) {
			return ErrVersionNotFound
		}
		if err != nil {
			return err
		}
		if version.ProjectID != current.ProjectID {
			return ErrVersionNotFound
		}
		assetRecord, err := service.assets.GetAsset(ctx, version.OutputAssetID)
		if err != nil {
			return err
		}
		rule, known := rules[current.Type]
		if !assetReady(assetRecord) || !known || assetRecord.Kind != rule.ContentKind || assetRecord.ProjectID != current.ProjectID {
			return platform.NewAppError("version_output_incompatible", nil)
		}
		statements := []sqlite.Statement{{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=?,type_locked=1 WHERE id=?",
			Args: []any{assetRecord.ID, version.ID, nodeID},
		}}
		var removedAssetIDs []string
		if applyConfig {
			config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
			if err != nil {
				return err
			}
			overwriteCtx, err := service.prepareOverwriteContext(ctx, current, config, revision, exists)
			if err != nil {
				return err
			}
			if err := verifyOverwriteBasis(int64(overwriteCtx.revision), overwriteCtx.wireSignature, expectedConfigRevision, expectedWireSignature); err != nil {
				return err
			}
			planned, err := service.planConfigOverwrite(ctx, overwriteCtx, ConfigOverwriteTarget{
				Kind: ConfigOverwriteTargetVersion, VersionID: versionID,
			})
			if err != nil {
				return err
			}
			next := planned.NextStored
			configStatements, err := nodeConfigStatements(nodeID, next, overwriteCtx.revision+1)
			if err != nil {
				return err
			}
			prepared, err := service.completeConfigViewWithAssets(ctx, overwriteCtx.record, next, overwriteCtx.revision+1, true, nil)
			if err != nil {
				return err
			}
			applyResult := ApplyVersionConfigResult{
				Config:                  prepared,
				SkippedRemovedCount:     planned.SkippedRemovedCount,
				SkippedRemovedNames:     planned.SkippedRemovedNames,
				SkippedUnwiredTextCount: planned.SkippedUnwiredTextCount,
				SkippedUnwiredTextNames: planned.SkippedUnwiredTextNames,
			}
			statements = append(statements, configStatements...)
			removedAssetIDs = removedIndependentAssetIDs(overwriteCtx.config.References, next.References)
			out.AppliedConfig = true
			out.ApplyResult = &applyResult
			cfgTransition := NodeConfigTransition{
				ProjectID: current.ProjectID,
				NodeType:  current.Type,
				Before:    configSnapshotForUndo(overwriteCtx.config, overwriteCtx.record.NodeReferences, overwriteCtx.revision),
				After:     configSnapshotForUndo(next, overwriteCtx.record.NodeReferences, overwriteCtx.revision+1),
			}
			transition = &cfgTransition
		}
		statements = append(statements, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		committed = true
		updated := service.committedVersionNode(current, assetRecord, version.ID)
		if applyConfig && out.ApplyResult != nil {
			cfg := out.ApplyResult.Config
			updated.Config = &cfg
		}
		out.Node = updated
		reclaimedAssetIDs, err = service.ReclaimUnreferencedInternalAssets(ctx, removedAssetIDs)
		return err
	})
	if committed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
	}
	if err != nil {
		return SelectVersionResult{}, NodeContentSnapshot{}, nil, err
	}
	return out, beforeNode, transition, nil
}

func (service *Service) ApplyVersionConfig(ctx context.Context, nodeID, versionID string, expectedRevision int64, expectedWireSignature, expectedSelectedVersionID string) (ApplyVersionConfigResult, error) {
	result, _, err := service.ApplyVersionConfigWithTransition(ctx, nodeID, versionID, expectedRevision, expectedWireSignature, expectedSelectedVersionID)
	return result, err
}

func (service *Service) ApplyVersionConfigWithTransition(
	ctx context.Context,
	nodeID, versionID string,
	expectedRevision int64,
	expectedWireSignature string,
	expectedSelectedVersionID string,
) (result ApplyVersionConfigResult, transition NodeConfigTransition, err error) {
	committed := false
	var reclaimedAssetIDs []string
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		if expectedSelectedVersionID != "" && record.SelectedVersionID != expectedSelectedVersionID {
			return ErrSelectedVersionChanged
		}
		config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		overwriteCtx, err := service.prepareOverwriteContext(ctx, record, config, revision, exists)
		if err != nil {
			return err
		}
		if err := verifyOverwriteBasis(int64(overwriteCtx.revision), overwriteCtx.wireSignature, expectedRevision, expectedWireSignature); err != nil {
			return err
		}
		planned, err := service.planConfigOverwrite(ctx, overwriteCtx, ConfigOverwriteTarget{
			Kind: ConfigOverwriteTargetVersion, VersionID: versionID,
		})
		if err != nil {
			return err
		}
		next := planned.NextStored
		configStatements, err := nodeConfigStatements(nodeID, next, overwriteCtx.revision+1)
		if err != nil {
			return err
		}
		prepared, err := service.completeConfigViewWithAssets(ctx, overwriteCtx.record, next, overwriteCtx.revision+1, true, nil)
		if err != nil {
			return err
		}
		configStatements = append(configStatements, platform.TouchProjectStatement(record.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, configStatements); err != nil {
			return err
		}
		committed = true
		result = ApplyVersionConfigResult{
			Config:                  prepared,
			SkippedRemovedCount:     planned.SkippedRemovedCount,
			SkippedRemovedNames:     planned.SkippedRemovedNames,
			SkippedUnwiredTextCount: planned.SkippedUnwiredTextCount,
			SkippedUnwiredTextNames: planned.SkippedUnwiredTextNames,
		}
		transition = NodeConfigTransition{
			ProjectID: record.ProjectID,
			NodeType:  record.Type,
			Before:    configSnapshotForUndo(overwriteCtx.config, overwriteCtx.record.NodeReferences, overwriteCtx.revision),
			After:     configSnapshotForUndo(next, overwriteCtx.record.NodeReferences, overwriteCtx.revision+1),
		}
		reclaimedAssetIDs, err = service.ReclaimUnreferencedInternalAssets(ctx, removedIndependentAssetIDs(overwriteCtx.config.References, next.References))
		return err
	})
	if committed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
	}
	if err != nil {
		return ApplyVersionConfigResult{}, NodeConfigTransition{}, err
	}
	return result, transition, nil
}

const (
	VersionBranchConfigFallbackMissing = "metadata_missing"
	VersionBranchConfigFallbackInvalid = "metadata_invalid"
)

type PreparedNodeFromVersion struct {
	Node                    Node
	Statements              []sqlite.Statement
	ConfigRestored          bool
	ConfigFallbackReason    string
	SkippedRemovedCount     int
	SkippedRemovedNames     []string
	SkippedUnwiredTextCount int
	SkippedUnwiredTextNames []string
}

// PrepareNodeFromVersionStatements 须在调用方 Store.WithWrite 内执行；
// 只读源节点归档版本并构造全新独立节点语句，绝不检查源节点任务锁或修改源节点与素材表
func (service *Service) PrepareNodeFromVersionStatements(
	ctx context.Context,
	projectID, sourceNodeID, versionID string,
) (PreparedNodeFromVersion, error) {
	sourceNode, err := service.getNode(ctx, sourceNodeID)
	if err != nil {
		return PreparedNodeFromVersion{}, err
	}
	if sourceNode.ProjectID != projectID {
		return PreparedNodeFromVersion{}, platform.NewAppError("node_wrong_project", nil)
	}
	version, err := generation.GetNodeVersionRow(ctx, service.store, sourceNodeID, versionID)
	if errors.Is(err, generation.ErrVersionNotFound) {
		return PreparedNodeFromVersion{}, ErrVersionNotFound
	}
	if err != nil {
		return PreparedNodeFromVersion{}, err
	}
	if version.ProjectID != projectID {
		return PreparedNodeFromVersion{}, ErrVersionNotFound
	}
	outputAsset, err := service.assets.GetAsset(ctx, version.OutputAssetID)
	if err != nil {
		return PreparedNodeFromVersion{}, err
	}
	if !assetReady(outputAsset) {
		return PreparedNodeFromVersion{}, ErrAssetNotReady
	}
	rule, known := rules[sourceNode.Type]
	if !known || outputAsset.Kind == "text" || outputAsset.Kind != rule.ContentKind || outputAsset.ProjectID != projectID {
		return PreparedNodeFromVersion{}, platform.NewAppError("version_output_incompatible", nil)
	}
	baseName := strings.TrimSpace(sourceNode.Name)
	if baseName == "" {
		baseName = nodeKindNamePrefix(sourceNode.Type)
	}
	preferred := fmt.Sprintf("%s V%d", baseName, version.VersionNumber)
	name, err := service.allocateAutomaticNodeName(ctx, projectID, sourceNode.Type, preferred, "")
	if err != nil {
		return PreparedNodeFromVersion{}, err
	}

	created := NewNode(projectID, sourceNode.Type)
	created.Name = name
	created.NameIsAuto = true
	created.CurrentAssetID = outputAsset.ID
	created.TypeLocked = true
	created.Media = service.assets.Preview(outputAsset)
	created.NodeReferences = []NodeReference{}

	result := PreparedNodeFromVersion{
		SkippedRemovedNames:     []string{},
		SkippedUnwiredTextNames: []string{},
	}
	metadata, err := service.assets.GetAssetMetadata(ctx, version.OutputAssetID)
	if err != nil {
		return PreparedNodeFromVersion{}, err
	}
	switch {
	case metadata == nil:
		result.ConfigFallbackReason = VersionBranchConfigFallbackMissing
	case metadata.ProjectID != projectID:
		result.ConfigFallbackReason = VersionBranchConfigFallbackInvalid
	default:
		params, paramErr := parseVersionParamsJSON(metadata.ParamsJSON)
		if paramErr != nil {
			result.ConfigFallbackReason = VersionBranchConfigFallbackInvalid
			break
		}
		derived, deriveErr := service.deriveInputsFromAssetMetadata(ctx, metadata, nil)
		if deriveErr != nil {
			return PreparedNodeFromVersion{}, deriveErr
		}
		storedCfg := storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, created.Type))
		storedCfg.ProviderID = metadata.ProviderID
		storedCfg.ModelID = metadata.ModelID
		storedCfg.InputMode = metadata.InputMode
		storedCfg.Prompt = restoreArchivedPromptTokens(metadata.Prompt, derived.slotIDByArchivedIndex)
		storedCfg.Params = cloneStringMap(params)
		storedCfg.References = SanitizeReferenceSlots(derived.independent)
		preparedConfig, configErr := service.completeConfigViewWithAssets(ctx, created, storedCfg, 1, true, nil)
		if configErr != nil {
			return PreparedNodeFromVersion{}, configErr
		}
		created.Config = &preparedConfig
		result.ConfigRestored = true
		result.SkippedRemovedCount = derived.skippedRemovedCount
		result.SkippedRemovedNames = derived.skippedRemovedNames
		result.SkippedUnwiredTextCount = derived.skippedUnwiredTextCount
		result.SkippedUnwiredTextNames = derived.skippedUnwiredTextNames
	}
	statements, err := service.CreateNodeStatements(created)
	if err != nil {
		return PreparedNodeFromVersion{}, err
	}
	result.Node = created
	result.Statements = statements
	return result, nil
}

func restoreArchivedPromptTokens(tokens []asset.ArchivedPromptToken, slotIDByArchivedIndex map[int]string) []generation.PromptToken {
	restored := make([]generation.PromptToken, 0, len(tokens))
	for _, token := range tokens {
		switch token.Type {
		case asset.ArchivedPromptTokenTypeText:
			restored = append(restored, generation.PromptToken{
				Type: generation.PromptTokenTypeText,
				Text: token.Text,
			})
		case asset.ArchivedPromptTokenTypeRef:
			targetSlotID := ""
			if token.SlotIndex != nil && *token.SlotIndex >= 0 {
				targetSlotID = slotIDByArchivedIndex[*token.SlotIndex]
			}
			if targetSlotID == "" {
				// 孤立占位 ID 不在 config.References 中：允许非阻断应用与保存，但在提交校验时作为失效引用拦截
				targetSlotID = newReferenceSlotID()
			}
			restored = append(restored, generation.PromptToken{
				Type:          generation.PromptTokenTypeRef,
				SlotID:        targetSlotID,
				FallbackLabel: token.FallbackLabel,
			})
		}
	}
	return restored
}
