package node

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

var ErrVersionNotFound = errors.New("node: generation version not found")

var ErrCannotDeleteSelectedVersion = errors.New("当前选用的生成版本不能删除")

var ErrSelectedVersionChanged = errors.New("node: selected version changed")

type wireSignatureSlot struct {
	SourceNodeID string `json:"source_node_id"`
	AssetID      string `json:"asset_id"`
}

func encodeWireSignature(references []ReferenceSlot) (string, error) {
	slots := make([]wireSignatureSlot, 0, len(references))
	for _, slot := range references {
		if slot.Kind != "node_reference" {
			continue
		}
		slots = append(slots, wireSignatureSlot{
			SourceNodeID: slot.SourceNodeID,
			AssetID:      slot.AssetID,
		})
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(slots); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buf.String(), "\n"), nil
}

type NodeVersion struct {
	ID            string              `json:"id"`
	ProjectID     string              `json:"project_id"`
	NodeID        string              `json:"node_id"`
	TaskID        string              `json:"task_id"`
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
		VersionNumber: version.VersionNumber,
		OutputAssetID: version.OutputAssetID,
		CreatedAt:     version.CreatedAt,
		Selected:      version.ID == selectedID,
	}
}

type ApplyVersionConfigResult struct {
	Draft                   NodeDraft `json:"draft"`
	SkippedRemovedCount     int       `json:"skipped_removed_count"`
	SkippedRemovedNames     []string  `json:"skipped_removed_names"`
	SkippedUnwiredTextCount int       `json:"skipped_unwired_text_count"`
	SkippedUnwiredTextNames []string  `json:"skipped_unwired_text_names"`
	UndoCommandID           string    `json:"undo_command_id,omitempty"`
	UndoScope               string    `json:"undo_scope,omitempty"`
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
			return fmt.Errorf("node: not found: %s", nodeID)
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
			return fmt.Errorf("node: generation version output is incompatible")
		}
		_, err = service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=?,type_locked=1 WHERE id=?",
			Args: []any{assetRecord.ID, version.ID, nodeID},
		}})
		return err
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	updated, err := service.GetNode(ctx, nodeID)
	return updated, before, err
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
	UndoScope     string                    `json:"undo_scope,omitempty"`
}

func (service *Service) SelectNodeVersionWithConfig(ctx context.Context, nodeID, versionID string, applyConfig bool, expectedDraftRevision int, expectedWireSignature string) (SelectVersionResult, error) {
	result, _, _, err := service.SelectNodeVersionWithConfigCaptured(ctx, nodeID, versionID, applyConfig, expectedDraftRevision, expectedWireSignature)
	return result, err
}

func (service *Service) SelectNodeVersionWithConfigCaptured(
	ctx context.Context,
	nodeID, versionID string,
	applyConfig bool,
	expectedDraftRevision int,
	expectedWireSignature string,
) (SelectVersionResult, NodeContentSnapshot, *NodeConfigTransition, error) {
	var (
		out        SelectVersionResult
		beforeNode NodeContentSnapshot
		transition *NodeConfigTransition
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
			return fmt.Errorf("node: generation version output is incompatible")
		}
		statements := []sqlite.Statement{{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=?,type_locked=1 WHERE id=?",
			Args: []any{assetRecord.ID, version.ID, nodeID},
		}}
		if applyConfig {
			applyResult, draftStatements, cfgTransition, err := service.planApplyVersionConfig(ctx, current, version, true, expectedDraftRevision, expectedWireSignature)
			if err != nil {
				return err
			}
			statements = append(statements, draftStatements...)
			out.AppliedConfig = true
			out.ApplyResult = &applyResult
			transition = &cfgTransition
		}
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return SelectVersionResult{}, NodeContentSnapshot{}, nil, err
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	updated, err := service.GetNode(ctx, nodeID)
	if err != nil {
		return SelectVersionResult{}, NodeContentSnapshot{}, nil, err
	}
	out.Node = updated
	return out, beforeNode, transition, nil
}

func (service *Service) ApplyVersionConfigToDraft(ctx context.Context, nodeID, versionID string, expectedRevision int, expectedSelectedVersionID string) (ApplyVersionConfigResult, error) {
	result, _, err := service.ApplyVersionConfigToDraftWithTransition(ctx, nodeID, versionID, expectedRevision, expectedSelectedVersionID)
	return result, err
}

func (service *Service) ApplyVersionConfigToDraftWithTransition(ctx context.Context, nodeID, versionID string, expectedRevision int, expectedSelectedVersionID string) (result ApplyVersionConfigResult, transition NodeConfigTransition, err error) {
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, record Node) error {
		if expectedSelectedVersionID != "" && record.SelectedVersionID != expectedSelectedVersionID {
			return ErrSelectedVersionChanged
		}
		version, err := generation.GetNodeVersionRow(ctx, service.store, nodeID, versionID)
		if errors.Is(err, generation.ErrVersionNotFound) {
			return ErrVersionNotFound
		}
		if err != nil {
			return err
		}
		if version.ProjectID != record.ProjectID {
			return ErrVersionNotFound
		}
		planned, draftStatements, cfgTransition, err := service.planApplyVersionConfig(ctx, record, version, true, expectedRevision, "")
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(ctx, draftStatements); err != nil {
			return err
		}
		result = planned
		transition = cfgTransition
		return nil
	})
	if err != nil {
		return ApplyVersionConfigResult{}, NodeConfigTransition{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return result, transition, nil
}

func (service *Service) planApplyVersionConfig(
	ctx context.Context,
	record Node,
	version generation.VersionRow,
	checkRevision bool,
	expectedRevision int,
	expectedWireSignature string,
) (ApplyVersionConfigResult, []sqlite.Statement, NodeConfigTransition, error) {
	result := ApplyVersionConfigResult{
		SkippedRemovedNames:     []string{},
		SkippedUnwiredTextNames: []string{},
	}
	config, revision, exists, err := service.loadNodeConfig(ctx, record.ID)
	if err != nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
	}
	if checkRevision && expectedRevision != revision {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, ErrDraftRevisionConflict
	}
	if !exists {
		config = configFromDraft(service.defaultDraft(ctx, record.Type))
	}
	references := preservedNodeReferenceSlots(record, config.References)
	if expectedWireSignature != "" {
		currentSignature, err := encodeWireSignature(references)
		if err != nil {
			return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
		}
		if currentSignature != expectedWireSignature {
			return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, ErrDraftRevisionConflict
		}
	}
	beforeSnapshot := draftSnapshotForUndo(config, record.NodeReferences, revision)
	metadata, err := service.assets.GetAssetMetadata(ctx, version.OutputAssetID)
	if err != nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
	}
	if metadata == nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, fmt.Errorf("node: 生成版本缺少素材元数据")
	}
	if metadata.ProjectID != record.ProjectID {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, fmt.Errorf("node: 生成版本的素材元数据不属于当前项目")
	}
	params := map[string]string{}
	if err := json.Unmarshal([]byte(metadata.ParamsJSON), &params); err != nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, fmt.Errorf("node: 生成版本参数不是有效的 JSON 对象: %w", err)
	}
	if params == nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, fmt.Errorf("node: 生成版本参数不是有效的 JSON 对象")
	}

	// 同 Blob 去重仅作用于保留的连线，metadata 中同一 Blob 担任多角色的槽位保持独立
	wiredAssetIDs := map[string]bool{}
	wiredBlobIDs := map[string]bool{}
	resolvedWires := map[string]bool{}
	for _, slot := range references {
		if slot.Kind != "node_reference" || slot.AssetID == "" || resolvedWires[slot.AssetID] {
			continue
		}
		resolvedWires[slot.AssetID] = true
		wiredAssetIDs[slot.AssetID] = true
		assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
		if err != nil {
			return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
		}
		if assetRecord.BlobID != "" {
			wiredBlobIDs[assetRecord.BlobID] = true
		}
	}

	inputs := append([]asset.AssetMetadataInput(nil), metadata.Inputs...)
	sort.SliceStable(inputs, func(left, right int) bool {
		return inputs[left].SlotIndex < inputs[right].SlotIndex
	})
	independent := []ReferenceSlot{}
	for _, input := range inputs {
		if input.Kind == "text" {
			if input.Removed {
				result.SkippedRemovedCount++
				result.SkippedRemovedNames = append(result.SkippedRemovedNames, input.Name)
				continue
			}
			if input.InputAssetID == "" || !wiredAssetIDs[input.InputAssetID] {
				result.SkippedUnwiredTextCount++
				result.SkippedUnwiredTextNames = append(result.SkippedUnwiredTextNames, input.Name)
			}
			continue
		}
		if input.Removed || input.InputAssetID == "" {
			result.SkippedRemovedCount++
			result.SkippedRemovedNames = append(result.SkippedRemovedNames, input.Name)
			continue
		}
		assetRecord, err := service.assets.GetAsset(ctx, input.InputAssetID)
		if errors.Is(err, asset.ErrAssetNotFound) {
			result.SkippedRemovedCount++
			result.SkippedRemovedNames = append(result.SkippedRemovedNames, input.Name)
			continue
		}
		if err != nil {
			return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
		}
		if !assetReady(assetRecord) {
			result.SkippedRemovedCount++
			result.SkippedRemovedNames = append(result.SkippedRemovedNames, input.Name)
			continue
		}
		if wiredAssetIDs[assetRecord.ID] ||
			(assetRecord.BlobID != "" && wiredBlobIDs[assetRecord.BlobID]) {
			continue
		}
		independent = append(independent, ReferenceSlot{
			ID: newReferenceSlotID(), Kind: "independent_asset", AssetID: assetRecord.ID, Role: input.Role,
		})
	}

	config.ProviderID = metadata.ProviderID
	config.ModelID = metadata.ModelID
	config.InputMode = metadata.InputMode
	config.Prompt = generation.PromptTokensFromText(metadata.Prompt)
	config.Params = cloneStringMap(params)
	config.References = sanitizeReferenceSlots(append(references, independent...))
	draftStatements, err := nodeConfigStatements(record.ID, config, revision+1)
	if err != nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
	}
	prepared, err := service.completeDraftViewWithAssets(
		ctx, record, config, revision+1, true, nil,
	)
	if err != nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
	}
	result.Draft = prepared
	transition := NodeConfigTransition{
		ProjectID: record.ProjectID,
		NodeType:  record.Type,
		Before:    beforeSnapshot,
		After:     draftSnapshotForUndo(config, record.NodeReferences, revision+1),
	}
	return result, draftStatements, transition, nil
}
