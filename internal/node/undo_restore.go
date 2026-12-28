package node

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sort"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type NodeContentRestore struct {
	AssetID                   string
	SelectedVersionID         string
	TypeLocked                bool
	RestoreName               bool
	Name                      string
	NameIsAuto                bool
	CheckExpectedCurrent      bool
	ExpectedAssetID           string
	ExpectedSelectedVersionID string
	CheckExpectedTextBody     bool
	ExpectedTextBody          string
}

type TextBodyRestore struct {
	PrevAssetID               string
	PrevSelectedVersionID     string
	PrevTypeLocked            bool
	PrevTextBody              string
	CheckExpectedCurrent      bool
	ExpectedAssetID           string
	ExpectedSelectedVersionID string
	ExpectedTextBody          string
}

type RestoreVersionAndConfigRequest struct {
	Content             NodeContentRestore
	InverseConfig       *NodeConfigPatch
	ExpectedAfterConfig *NodeConfig
}

type RestoreVersionAndConfigResult struct {
	Node             Node
	BeforeContent    NodeContentSnapshot
	ConfigRestored   bool
	ConfigSkipped    bool
	ConfigTransition *NodeConfigTransition
	Applied          bool
}

type nodeContentRestoreState struct {
	assetID           string
	selectedVersionID string
	typeLocked        bool
}

func (service *Service) planNodeContentRestore(ctx context.Context, nodeID string, current Node, state NodeContentRestore) (sqlite.Statement, nodeContentRestoreState, error) {
	if state.CheckExpectedCurrent &&
		(current.CurrentAssetID != state.ExpectedAssetID || current.SelectedVersionID != state.ExpectedSelectedVersionID) {
		return sqlite.Statement{}, nodeContentRestoreState{}, platform.WrapAppError("undo_target_content_changed", nil, ErrUndoTargetChanged)
	}
	if state.CheckExpectedTextBody && current.TextBody != state.ExpectedTextBody {
		return sqlite.Statement{}, nodeContentRestoreState{}, platform.WrapAppError("undo_target_content_changed", nil, ErrUndoTargetChanged)
	}
	if state.AssetID != "" {
		assetRecord, err := service.assets.GetAsset(ctx, state.AssetID)
		if err != nil {
			return sqlite.Statement{}, nodeContentRestoreState{}, err
		}
		if !assetReady(assetRecord) || rules[current.Type].ContentKind != assetRecord.Kind || current.ProjectID != assetRecord.ProjectID {
			return sqlite.Statement{}, nodeContentRestoreState{}, platform.NewAppError("node_content_incompatible", nil)
		}
	}
	selectedVersionID := ""
	if state.SelectedVersionID != "" && state.AssetID != "" {
		version, err := generation.GetNodeVersionRow(ctx, service.store, nodeID, state.SelectedVersionID)
		switch {
		case err == nil && version.ProjectID == current.ProjectID && version.OutputAssetID == state.AssetID:
			selectedVersionID = version.ID
		case errors.Is(err, generation.ErrVersionNotFound):
			// 目标版本已被显式删除时仅恢复对应素材指针，避免破坏撤销
		case err != nil:
			return sqlite.Statement{}, nodeContentRestoreState{}, err
		}
	}
	// 节点一旦存在生成版本或非空内容，不可解除 type_locked
	typeLocked := state.TypeLocked || state.AssetID != "" || current.VersionCount > 0
	desired := nodeContentRestoreState{assetID: state.AssetID, selectedVersionID: selectedVersionID, typeLocked: typeLocked}
	if state.RestoreName {
		return sqlite.Statement{
			SQL: `UPDATE nodes
				SET current_asset_id=NULLIF(?,''),
					selected_version_id=NULLIF(?,''),
					type_locked=?,
					name=?,
					name_is_auto=?
				WHERE id=?`,
			Args: []any{state.AssetID, selectedVersionID, typeLocked, state.Name, state.NameIsAuto, nodeID},
		}, desired, nil
	}
	return sqlite.Statement{
		SQL: `UPDATE nodes
			SET current_asset_id=NULLIF(?,''),
				selected_version_id=NULLIF(?,''),
				type_locked=?
			WHERE id=?`,
		Args: []any{state.AssetID, selectedVersionID, typeLocked, nodeID},
	}, desired, nil
}

func (service *Service) buildNodeContentRestoreStatement(ctx context.Context, nodeID string, current Node, state NodeContentRestore) (sqlite.Statement, error) {
	stmt, _, err := service.planNodeContentRestore(ctx, nodeID, current, state)
	return stmt, err
}

func (service *Service) RestoreNodeContent(ctx context.Context, nodeID string, state NodeContentRestore) (Node, error) {
	updated, _, err := service.RestoreNodeContentCaptured(ctx, nodeID, state)
	return updated, err
}

func (service *Service) RestoreNodeContentCaptured(ctx context.Context, nodeID string, state NodeContentRestore) (Node, NodeContentSnapshot, error) {
	var (
		updated Node
		before  NodeContentSnapshot
	)
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		stmt, err := service.buildNodeContentRestoreStatement(ctx, nodeID, current, state)
		if err != nil {
			return err
		}
		if _, err = service.store.Transaction(ctx, []sqlite.Statement{stmt, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli())}); err != nil {
			return err
		}
		loaded, err := service.getNode(context.WithoutCancel(ctx), nodeID)
		if err != nil {
			return err
		}
		updated = loaded
		return nil
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	return updated, before, nil
}

func (service *Service) RestoreTextNodeBody(ctx context.Context, nodeID string, state TextBodyRestore) (Node, error) {
	updated, _, _, err := service.RestoreTextNodeBodyCaptured(ctx, nodeID, state)
	return updated, err
}

func (service *Service) RestoreTextNodeBodyCaptured(ctx context.Context, nodeID string, state TextBodyRestore) (Node, NodeContentSnapshot, bool, error) {
	var (
		changes   []platform.Change
		updated   Node
		before    NodeContentSnapshot
		cowForked bool
	)
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		if current.Type != "text" {
			return platform.NewAppError("text_node_required", nil)
		}
		before = snapshotFromNode(current)
		if state.CheckExpectedCurrent &&
			(current.CurrentAssetID != state.ExpectedAssetID ||
				current.SelectedVersionID != state.ExpectedSelectedVersionID ||
				current.TextBody != state.ExpectedTextBody) {
			return platform.WrapAppError("undo_target_text_changed", nil, ErrUndoTargetChanged)
		}
		pointerSwitch := state.PrevAssetID == "" || state.PrevSelectedVersionID != "" || state.PrevAssetID != state.ExpectedAssetID
		if pointerSwitch {
			stmt, err := service.buildNodeContentRestoreStatement(ctx, nodeID, current, NodeContentRestore{
				AssetID:           state.PrevAssetID,
				SelectedVersionID: state.PrevSelectedVersionID,
				TypeLocked:        state.PrevTypeLocked,
			})
			if err != nil {
				return err
			}
			if state.PrevAssetID != "" {
				targetAsset, err := service.assets.GetAsset(ctx, state.PrevAssetID)
				if err != nil {
					return err
				}
				if targetAsset.TextBody != state.PrevTextBody {
					return platform.WrapAppError("undo_target_text_changed", nil, ErrUndoTargetChanged)
				}
			}
			if _, err := service.store.Transaction(ctx, []sqlite.Statement{stmt, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli())}); err != nil {
				return err
			}
			changes = []platform.Change{{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"}}
		} else {
			_, statements, textChanges, err := service.prepareTextBodyPlan(
				ctx, current.ProjectID, nodeID, current.CurrentAssetID, state.PrevTextBody,
			)
			if err != nil {
				return err
			}
			statements = append(statements, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli()))
			if _, err := service.store.Transaction(ctx, statements); err != nil {
				return err
			}
			changes = textChanges
		}
		loaded, err := service.getNode(context.WithoutCancel(ctx), nodeID)
		if err != nil {
			return err
		}
		updated = loaded
		if !pointerSwitch && state.PrevAssetID != "" && updated.CurrentAssetID != before.AssetID {
			cowForked = true
		}
		return nil
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, false, err
	}
	if service.changes != nil {
		for _, change := range changes {
			service.changes.Publish(change)
		}
	}
	return updated, before, cowForked, nil
}

func configMatchesAppliedVersion(current storedNodeConfig, expectedAfter NodeConfig) bool {
	return current.ProviderID == expectedAfter.ProviderID &&
		current.ModelID == expectedAfter.ModelID &&
		current.InputMode == expectedAfter.InputMode &&
		generation.PromptTokensEqual(current.Prompt, expectedAfter.Prompt) &&
		maps.Equal(current.Params, expectedAfter.Params) &&
		slices.EqualFunc(
			nonWireReferenceSlots(SanitizeReferenceSlots(current.References)),
			nonWireReferenceSlots(SanitizeReferenceSlots(expectedAfter.References)),
			ReferenceSlotEqual,
		)
}

// 在同一节点写锁与单次事务内原子校验并回退版本指针及匹配的联动配置，避免素材缺失时只提交一半，
// 同时按写入字段值比较支持连续版本切换的链式撤销
func (service *Service) RestoreNodeVersionAndConfig(
	ctx context.Context,
	nodeID string,
	req RestoreVersionAndConfigRequest,
) (RestoreVersionAndConfigResult, error) {
	var result RestoreVersionAndConfigResult
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		result.BeforeContent = snapshotFromNode(current)
		contentStmt, contentState, err := service.planNodeContentRestore(ctx, nodeID, current, req.Content)
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{contentStmt}
		if req.ExpectedAfterConfig != nil {
			config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
			if err != nil {
				return err
			}
			if !exists {
				config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, current.Type))
				revision = 0
			}
			if !configMatchesAppliedVersion(config, *req.ExpectedAfterConfig) {
				result.ConfigSkipped = true
			} else if req.InverseConfig != nil {
				target := configTarget{
					projectID:        current.ProjectID,
					nodeType:         current.Type,
					linkedReferences: current.NodeReferences,
				}
				configStatements, nextConfig, preparedRecord, _, didChange, err := service.planNodeConfigCommit(
					ctx, nodeID, target, config, revision, *req.InverseConfig, false,
				)
				if err != nil {
					return err
				}
				if didChange {
					statements = append(statements, configStatements...)
					result.ConfigRestored = true
					transition := NodeConfigTransition{
						ProjectID: current.ProjectID,
						NodeType:  current.Type,
						Before:    configSnapshotForUndo(config, current.NodeReferences, revision),
						After:     configSnapshotForUndo(nextConfig, preparedRecord.NodeReferences, revision+1),
					}
					result.ConfigTransition = &transition
				}
			}
		}
		contentChanged := current.CurrentAssetID != contentState.assetID ||
			current.SelectedVersionID != contentState.selectedVersionID ||
			current.TypeLocked != contentState.typeLocked
		if !contentChanged && !result.ConfigRestored {
			result.Node = current
			return nil
		}
		statements = append(statements, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli()))
		if _, err = service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		loaded, err := service.getNode(context.WithoutCancel(ctx), nodeID)
		if err != nil {
			return err
		}
		result.Node = loaded
		result.Applied = true
		return nil
	})
	if err != nil {
		return RestoreVersionAndConfigResult{}, err
	}
	if result.Applied && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	return result, nil
}

func (service *Service) RestoreNodeName(ctx context.Context, nodeID, name string, nameIsAuto bool) (Node, NodeContentSnapshot, error) {
	var (
		updated Node
		before  NodeContentSnapshot
	)
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.getNode(ctx, nodeID)
		if err != nil {
			return err
		}
		before = snapshotFromNode(current)
		if _, err := service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE nodes SET name=?,name_is_auto=? WHERE id=?",
			Args: []any{name, nameIsAuto, nodeID},
		}, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli())}); err != nil {
			return err
		}
		current.Name = name
		current.NameIsAuto = nameIsAuto
		updated = current
		return nil
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "renamed"})
	}
	return updated, before, nil
}

func (service *Service) RestoreNodeReference(ctx context.Context, ref DeletedReferenceSnapshot) error {
	_, _, err := service.RestoreNodeReferenceCaptured(ctx, ref)
	return err
}

func (service *Service) RestoreNodeReferenceCaptured(ctx context.Context, ref DeletedReferenceSnapshot) (restored DeletedReferenceSnapshot, applied bool, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx,
			"SELECT 1 FROM node_references WHERE source_node_id=? AND target_node_id=?",
			ref.SourceNodeID, ref.TargetNodeID)
		if err != nil {
			return err
		}
		if len(rows.Values) > 0 {
			return nil
		}
		source, err := service.getNode(ctx, ref.SourceNodeID)
		if err != nil {
			return err
		}
		target, err := service.getNode(ctx, ref.TargetNodeID)
		if err != nil {
			return err
		}
		if ref.SourceNodeID == ref.TargetNodeID || source.ProjectID != target.ProjectID {
			return platform.NewAppError("incompatible_node_reference", nil)
		}
		config, revision, exists, err := service.loadNodeConfig(ctx, ref.TargetNodeID)
		if err != nil {
			return err
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, target.Type))
			revision = 0
		}
		role := ref.Role
		if role == "" {
			role = "reference"
		}
		slotID := ref.SlotID
		found := false
		for index := range config.References {
			if config.References[index].Kind == "node_reference" && config.References[index].SourceNodeID == ref.SourceNodeID {
				config.References[index].Role = role
				preferred := slotID
				if preferred == "" {
					preferred = config.References[index].ID
				}
				config.References[index].ID = allocateUniqueReferenceSlotID(config.References, preferred, index)
				found = true
				break
			}
		}
		if !found {
			slotID = allocateUniqueReferenceSlotID(config.References, slotID, -1)
			slotIndex := ref.SlotIndex
			if slotIndex < 0 || slotIndex > len(config.References) {
				slotIndex = len(config.References)
			}
			config.References = append(config.References, ReferenceSlot{})
			copy(config.References[slotIndex+1:], config.References[slotIndex:])
			config.References[slotIndex] = ReferenceSlot{
				ID:           slotID,
				Kind:         "node_reference",
				SourceNodeID: ref.SourceNodeID,
				Role:         role,
			}
		}
		config.References = ensureReferenceSlotIDs(config.References)
		// 恢复源节点连线后纳入类型解析并按恢复后的槽位顺序重算专职有序图片角色（first_frame/last_frame）
		hasSource := false
		for _, existing := range target.NodeReferences {
			if existing.SourceNodeID == source.ID {
				hasSource = true
				break
			}
		}
		if !hasSource {
			target.NodeReferences = append(target.NodeReferences, NodeReference{
				SourceNodeID:   source.ID,
				SourceType:     source.Type,
				CurrentAssetID: source.CurrentAssetID,
			})
		}
		service.normalizeDedicatedImageRoleOrder(ctx, target, &config, nil)
		for index, slot := range config.References {
			if slot.Kind == "node_reference" && slot.SourceNodeID == ref.SourceNodeID {
				restored = DeletedReferenceSnapshot{
					SourceNodeID: ref.SourceNodeID,
					TargetNodeID: ref.TargetNodeID,
					Role:         slot.Role,
					SlotIndex:    index,
					SlotID:       slot.ID,
				}
				applied = true
				break
			}
		}
		if !applied {
			return fmt.Errorf("node: restored reference slot missing for %s", ref.SourceNodeID)
		}
		configStatements, err := nodeConfigStatements(ref.TargetNodeID, config, revision+1)
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?) ON CONFLICT DO NOTHING",
			Args: []any{ref.SourceNodeID, ref.TargetNodeID},
		}}
		statements = append(statements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(target.ProjectID, time.Now().UnixMilli()))
		if _, err = service.store.Transaction(ctx, statements); err != nil {
			applied = false
			return err
		}
		return nil
	})
	if err == nil && applied && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: ref.TargetNodeID, Kind: "updated"})
	}
	return restored, applied, err
}

func (service *Service) RestoreNodeReferences(ctx context.Context, refs []DeletedReferenceSnapshot) (projectID string, addedSourceIDs []string, err error) {
	addedSourceIDs = []string{}
	if len(refs) == 0 {
		return "", addedSourceIDs, nil
	}
	targetID := refs[0].TargetNodeID
	uniqueSourceIDs := make([]string, 0, len(refs))
	seen := make(map[string]struct{}, len(refs))
	for _, ref := range refs {
		if ref.TargetNodeID != targetID {
			return "", addedSourceIDs, platform.NewAppError("incompatible_node_reference", nil)
		}
		if _, ok := seen[ref.SourceNodeID]; ok {
			continue
		}
		seen[ref.SourceNodeID] = struct{}{}
		uniqueSourceIDs = append(uniqueSourceIDs, ref.SourceNodeID)
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		target, err := service.getNode(ctx, targetID)
		if err != nil {
			return err
		}
		sources := make(map[string]Node, len(uniqueSourceIDs))
		for _, sourceID := range uniqueSourceIDs {
			if sourceID == targetID {
				return platform.NewAppError("incompatible_node_reference", nil)
			}
			source, err := service.getNode(ctx, sourceID)
			if err != nil {
				return err
			}
			if source.ProjectID != target.ProjectID {
				return platform.NewAppError("incompatible_node_reference", nil)
			}
			sources[sourceID] = source
		}
		projectID = target.ProjectID
		links, err := service.queryNodeReferences(ctx, []string{targetID})
		if err != nil {
			return err
		}
		handled := make(map[string]struct{}, len(links)+len(uniqueSourceIDs))
		for _, link := range links {
			if link.targetNodeID == targetID {
				handled[link.sourceNodeID] = struct{}{}
			}
		}
		pending := append([]DeletedReferenceSnapshot(nil), refs...)
		sort.SliceStable(pending, func(left, right int) bool {
			leftIndex, rightIndex := pending[left].SlotIndex, pending[right].SlotIndex
			if leftIndex < 0 {
				return false
			}
			if rightIndex < 0 {
				return true
			}
			return leftIndex < rightIndex
		})
		config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
		if err != nil {
			return err
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, target.Type))
			revision = 0
		}
		added := make([]string, 0, len(pending))
		for _, reference := range pending {
			sourceID := reference.SourceNodeID
			if _, done := handled[sourceID]; done {
				continue
			}
			handled[sourceID] = struct{}{}
			source := sources[sourceID]
			role := reference.Role
			if role == "" {
				role = "reference"
			}
			found := false
			for index := range config.References {
				if config.References[index].Kind == "node_reference" && config.References[index].SourceNodeID == sourceID {
					config.References[index].Role = role
					preferred := reference.SlotID
					if preferred == "" {
						preferred = config.References[index].ID
					}
					config.References[index].ID = allocateUniqueReferenceSlotID(config.References, preferred, index)
					found = true
					break
				}
			}
			if !found {
				slotIndex := reference.SlotIndex
				if slotIndex < 0 || slotIndex > len(config.References) {
					slotIndex = len(config.References)
				}
				slotID := allocateUniqueReferenceSlotID(config.References, reference.SlotID, -1)
				config.References = append(config.References, ReferenceSlot{})
				copy(config.References[slotIndex+1:], config.References[slotIndex:])
				config.References[slotIndex] = ReferenceSlot{
					ID:           slotID,
					Kind:         "node_reference",
					SourceNodeID: sourceID,
					Role:         role,
				}
			}
			hasSource := false
			for _, existing := range target.NodeReferences {
				if existing.SourceNodeID == sourceID {
					hasSource = true
					break
				}
			}
			if !hasSource {
				target.NodeReferences = append(target.NodeReferences, NodeReference{
					SourceNodeID:   sourceID,
					SourceType:     source.Type,
					CurrentAssetID: source.CurrentAssetID,
				})
			}
			added = append(added, sourceID)
		}
		if len(added) == 0 {
			return nil
		}
		config.References = ensureReferenceSlotIDs(config.References)
		service.normalizeDedicatedImageRoleOrder(ctx, target, &config, nil)
		configStatements, err := nodeConfigStatements(targetID, config, revision+1)
		if err != nil {
			return err
		}
		statements := make([]sqlite.Statement, 0, len(added)+len(configStatements)+1)
		for _, sourceID := range added {
			statements = append(statements, sqlite.Statement{
				SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?) ON CONFLICT DO NOTHING",
				Args: []any{sourceID, targetID},
			})
		}
		statements = append(statements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(target.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		addedSourceIDs = added
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	if len(addedSourceIDs) > 0 && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return projectID, addedSourceIDs, nil
}

type RestoreNodeTypeRequest struct {
	Type         string
	Name         string
	NameIsAuto   bool
	Config       *NodeConfigPatch
	ExpectedType string
}

func (service *Service) RestoreNodeTypeChecked(ctx context.Context, nodeID string, req RestoreNodeTypeRequest) (Node, NodeContentSnapshot, *NodeConfigTransition, error) {
	var (
		updated           Node
		before            NodeContentSnapshot
		transition        *NodeConfigTransition
		committed         bool
		reclaimedAssetIDs []string
	)
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		if req.ExpectedType != "" && current.Type != req.ExpectedType {
			return platform.WrapAppError("undo_target_type_changed", nil, ErrUndoTargetChanged)
		}
		if current.TypeLocked {
			return platform.NewAppError("node_type_locked", nil)
		}
		if _, ok := rules[req.Type]; !ok {
			return platform.NewAppError("invalid_node_type", nil)
		}
		if req.Config != nil && req.Config.ExpectedNodeType != "" && req.Config.ExpectedNodeType != req.Type {
			return platform.WrapAppError("undo_target_type_changed", nil, ErrUndoTargetChanged)
		}
		statements := []sqlite.Statement{{
			SQL:  "UPDATE nodes SET type=?,name=?,name_is_auto=? WHERE id=?",
			Args: []any{req.Type, req.Name, req.NameIsAuto, nodeID},
		}}
		var removedAssetIDs []string
		if req.Config != nil {
			config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
			if err != nil {
				return err
			}
			if !exists {
				config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, req.Type))
				revision = 0
			}
			beforeSnapshot := configSnapshotForUndo(config, current.NodeReferences, revision)
			target := configTarget{projectID: current.ProjectID, nodeType: req.Type, linkedReferences: current.NodeReferences}
			restoredConfig, err := service.applyNodeConfigPatch(ctx, target, config, *req.Config, false)
			if err != nil {
				return err
			}
			nextRefs := current.NodeReferences
			if req.Config.ReferenceRestore != nil {
				currentMerged := SanitizeReferenceSlots(mergeLinkedReferencesIntoConfig(config.References, current.NodeReferences))
				restoredConfig.References = SanitizeReferenceSlots(ensureReferenceSlotIDs(mergeReferenceRestore(
					SanitizeReferenceSlots(req.Config.ReferenceRestore.Before),
					SanitizeReferenceSlots(req.Config.ReferenceRestore.After),
					currentMerged,
				)))
				refStatements, refs, _, err := service.prepareReferenceRestoreStatements(
					ctx, nodeID, current.ProjectID, current.NodeReferences, restoredConfig.References,
				)
				if err != nil {
					return err
				}
				statements = append(statements, refStatements...)
				nextRefs = refs
			}
			if req.Config.Prompt != nil && guardPromptSlotSources(restoredConfig.Prompt, restoredConfig.References, req.Config.ExpectedPromptSlotSources) {
				restoredConfig.Prompt = generation.ClonePromptTokens(config.Prompt)
			}
			configStatements, err := nodeConfigStatements(nodeID, restoredConfig, revision+1)
			if err != nil {
				return err
			}
			statements = append(statements, configStatements...)
			removedAssetIDs = removedIndependentAssetIDs(config.References, restoredConfig.References)
			cfgTransition := NodeConfigTransition{
				ProjectID: current.ProjectID,
				NodeType:  current.Type,
				Before:    beforeSnapshot,
				After:     configSnapshotForUndo(restoredConfig, nextRefs, revision+1),
			}
			transition = &cfgTransition
		}
		statements = append(statements, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		committed = true
		loaded, err := service.getNode(context.WithoutCancel(ctx), nodeID)
		if err != nil {
			return err
		}
		updated = loaded
		reclaimedAssetIDs, err = service.ReclaimUnreferencedInternalAssets(ctx, removedAssetIDs)
		return err
	})
	if committed && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
	}
	if err != nil {
		return Node{}, NodeContentSnapshot{}, nil, err
	}
	return updated, before, transition, nil
}
