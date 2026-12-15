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

var ErrVersionNotFound = platform.NewAppError("version_not_found", nil)

var ErrCannotDeleteSelectedVersion = platform.NewAppError("cannot_delete_selected_version", nil)

var ErrSelectedVersionChanged = platform.NewAppError("selected_version_changed", nil)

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
		}}); err != nil {
			return err
		}
		updated := current
		updated.CurrentAssetID = assetRecord.ID
		updated.SelectedVersionID = version.ID
		updated.TypeLocked = true
		updated.TextBody = assetRecord.TextBody
		if updated.Type == "text" {
			updated.Media = nil
		} else {
			updated.Media = service.assets.Preview(assetRecord)
		}
		nodeRecord = updated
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

func (service *Service) SelectNodeVersionWithConfig(ctx context.Context, nodeID, versionID string, applyConfig bool, expectedConfigRevision int, expectedWireSignature string) (SelectVersionResult, error) {
	result, _, _, err := service.SelectNodeVersionWithConfigCaptured(ctx, nodeID, versionID, applyConfig, expectedConfigRevision, expectedWireSignature)
	return result, err
}

func (service *Service) SelectNodeVersionWithConfigCaptured(
	ctx context.Context,
	nodeID, versionID string,
	applyConfig bool,
	expectedConfigRevision int,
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
			return platform.NewAppError("version_output_incompatible", nil)
		}
		statements := []sqlite.Statement{{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=?,type_locked=1 WHERE id=?",
			Args: []any{assetRecord.ID, version.ID, nodeID},
		}}
		if applyConfig {
			applyResult, configStatements, cfgTransition, err := service.planApplyVersionConfig(ctx, current, version, true, expectedConfigRevision, expectedWireSignature)
			if err != nil {
				return err
			}
			statements = append(statements, configStatements...)
			out.AppliedConfig = true
			out.ApplyResult = &applyResult
			transition = &cfgTransition
		}
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		updated := current
		updated.CurrentAssetID = assetRecord.ID
		updated.SelectedVersionID = version.ID
		updated.TypeLocked = true
		updated.TextBody = assetRecord.TextBody
		if updated.Type == "text" {
			updated.Media = nil
		} else {
			updated.Media = service.assets.Preview(assetRecord)
		}
		if applyConfig && out.ApplyResult != nil {
			cfg := out.ApplyResult.Config
			updated.Config = &cfg
		}
		out.Node = updated
		return nil
	})
	if err != nil {
		return SelectVersionResult{}, NodeContentSnapshot{}, nil, err
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return out, beforeNode, transition, nil
}

func (service *Service) ApplyVersionConfig(ctx context.Context, nodeID, versionID string, expectedRevision int, expectedSelectedVersionID string) (ApplyVersionConfigResult, error) {
	result, _, err := service.ApplyVersionConfigWithTransition(ctx, nodeID, versionID, expectedRevision, expectedSelectedVersionID)
	return result, err
}

func (service *Service) ApplyVersionConfigWithTransition(ctx context.Context, nodeID, versionID string, expectedRevision int, expectedSelectedVersionID string) (result ApplyVersionConfigResult, transition NodeConfigTransition, err error) {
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
		planned, configStatements, cfgTransition, err := service.planApplyVersionConfig(ctx, record, version, true, expectedRevision, "")
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(ctx, configStatements); err != nil {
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
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, ErrConfigRevisionConflict
	}
	if !exists {
		config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, record.Type))
	}
	references := ensureReferenceSlotIDs(preservedNodeReferenceSlots(record, config.References))
	if expectedWireSignature != "" {
		currentSignature, err := encodeWireSignature(references)
		if err != nil {
			return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
		}
		if currentSignature != expectedWireSignature {
			return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, ErrConfigRevisionConflict
		}
	}
	beforeSnapshot := configSnapshotForUndo(config, record.NodeReferences, revision)
	metadata, err := service.assets.GetAssetMetadata(ctx, version.OutputAssetID)
	if err != nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
	}
	if metadata == nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, platform.NewAppError("version_missing_metadata", nil)
	}
	if metadata.ProjectID != record.ProjectID {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, platform.NewAppError("version_metadata_wrong_project", nil)
	}
	params := map[string]string{}
	if err := json.Unmarshal([]byte(metadata.ParamsJSON), &params); err != nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, platform.NewAppError("invalid_params_json", nil)
	}
	if params == nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, platform.NewAppError("invalid_params_json", nil)
	}

	// 已有画布连线按 (asset_id/blob_id, role) 一对一消费复用，避免同素材多槽被去重折叠或错绑
	type existingWire struct {
		slotID  string
		assetID string
		blobID  string
		role    string
		used    bool
	}
	wires := make([]existingWire, 0, len(references))
	for _, slot := range references {
		if slot.Kind != "node_reference" || slot.AssetID == "" {
			continue
		}
		assetRecord, err := service.assets.GetAsset(ctx, slot.AssetID)
		if err != nil {
			return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
		}
		wires = append(wires, existingWire{
			slotID:  slot.ID,
			assetID: slot.AssetID,
			blobID:  assetRecord.BlobID,
			role:    normalizeVersionInputRole(slot.Role),
		})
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
	slotIDByArchivedIndex := make(map[int]string, len(inputs))
	for _, input := range inputs {
		inputRole := normalizeVersionInputRole(input.Role)
		if input.Kind == "text" {
			if input.Removed {
				result.SkippedRemovedCount++
				result.SkippedRemovedNames = append(result.SkippedRemovedNames, input.Name)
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
				result.SkippedUnwiredTextCount++
				result.SkippedUnwiredTextNames = append(result.SkippedUnwiredTextNames, input.Name)
				continue
			}
			slotIDByArchivedIndex[input.SlotIndex] = matchedWireID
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
		mediaInputs = append(mediaInputs, survivingMediaInput{
			input:       input,
			role:        inputRole,
			assetRecord: assetRecord,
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
			slotIDByArchivedIndex[item.input.SlotIndex] = wires[wireIdx].slotID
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
			slotIDByArchivedIndex[item.input.SlotIndex] = wires[wireIdx].slotID
			break
		}
	}
	independent := []ReferenceSlot{}
	for _, item := range mediaInputs {
		if item.matchedWire != "" {
			continue
		}
		newSlot := ReferenceSlot{
			ID: newReferenceSlotID(), Kind: "independent_asset", AssetID: item.assetRecord.ID, Role: item.input.Role,
		}
		independent = append(independent, newSlot)
		slotIDByArchivedIndex[item.input.SlotIndex] = newSlot.ID
	}

	config.ProviderID = metadata.ProviderID
	config.ModelID = metadata.ModelID
	config.InputMode = metadata.InputMode
	config.Prompt = restoreArchivedPromptTokens(metadata.Prompt, slotIDByArchivedIndex)
	config.Params = cloneStringMap(params)
	config.References = sanitizeReferenceSlots(append(references, independent...))
	configStatements, err := nodeConfigStatements(record.ID, config, revision+1)
	if err != nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
	}
	prepared, err := service.completeConfigViewWithAssets(
		ctx, record, config, revision+1, true, nil,
	)
	if err != nil {
		return ApplyVersionConfigResult{}, nil, NodeConfigTransition{}, err
	}
	result.Config = prepared
	transition := NodeConfigTransition{
		ProjectID: record.ProjectID,
		NodeType:  record.Type,
		Before:    beforeSnapshot,
		After:     configSnapshotForUndo(config, record.NodeReferences, revision+1),
	}
	return result, configStatements, transition, nil
}

func normalizeVersionInputRole(role string) string {
	if role == "" {
		return "reference"
	}
	return role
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
