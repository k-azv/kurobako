package node

import (
	"context"
	"errors"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type NodeContentRestore struct {
	AssetID           string
	SelectedVersionID string
	TypeLocked        bool
	RestoreName       bool
	Name              string
	NameIsAuto        bool
}

func (service *Service) RestoreNodeContent(ctx context.Context, nodeID string, state NodeContentRestore) (Node, error) {
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		if state.AssetID != "" {
			assetRecord, err := service.assets.GetAsset(ctx, state.AssetID)
			if err != nil {
				return err
			}
			if !assetReady(assetRecord) || rules[current.Type].ContentKind != assetRecord.Kind || current.ProjectID != assetRecord.ProjectID {
				return fmt.Errorf("node: incompatible content")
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
				return err
			}
		}
		// 节点一旦存在生成版本或非空内容，不可解除 type_locked
		typeLocked := state.TypeLocked || state.AssetID != "" || current.VersionCount > 0
		var stmt sqlite.Statement
		if state.RestoreName {
			stmt = sqlite.Statement{
				SQL: `UPDATE nodes
					SET current_asset_id=NULLIF(?,''),
						selected_version_id=NULLIF(?,''),
						type_locked=?,
						name=?,
						name_is_auto=?
					WHERE id=?`,
				Args: []any{state.AssetID, selectedVersionID, typeLocked, state.Name, state.NameIsAuto, nodeID},
			}
		} else {
			stmt = sqlite.Statement{
				SQL: `UPDATE nodes
					SET current_asset_id=NULLIF(?,''),
						selected_version_id=NULLIF(?,''),
						type_locked=?
					WHERE id=?`,
				Args: []any{state.AssetID, selectedVersionID, typeLocked, nodeID},
			}
		}
		_, err := service.store.Transaction(ctx, []sqlite.Statement{stmt})
		return err
	})
	if err != nil {
		return Node{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	return service.GetNode(ctx, nodeID)
}

func (service *Service) RestoreNodeName(ctx context.Context, nodeID, name string, nameIsAuto bool) (Node, error) {
	var updated Node
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.getNode(ctx, nodeID)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE nodes SET name=?,name_is_auto=? WHERE id=?",
			Args: []any{name, nameIsAuto, nodeID},
		}}); err != nil {
			return err
		}
		current.Name = name
		current.NameIsAuto = nameIsAuto
		updated = current
		return nil
	})
	if err != nil {
		return Node{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "renamed"})
	}
	return updated, nil
}

func (service *Service) RestoreNodeReference(ctx context.Context, ref DeletedReferenceSnapshot) error {
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		source, err := service.getNode(ctx, ref.SourceNodeID)
		if err != nil {
			return err
		}
		target, err := service.getNode(ctx, ref.TargetNodeID)
		if err != nil {
			return err
		}
		if ref.SourceNodeID == ref.TargetNodeID || source.ProjectID != target.ProjectID {
			return fmt.Errorf("node: incompatible reference")
		}
		if err := generation.EnsureNodeWritable(ctx, service.store, ref.TargetNodeID); err != nil {
			return err
		}
		config, revision, exists, err := service.loadNodeConfig(ctx, ref.TargetNodeID)
		if err != nil {
			return err
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, target.Type))
			revision = 0
		}
		role := ref.Role
		if role == "" {
			role = "reference"
		}
		found := false
		for index := range config.References {
			if config.References[index].Kind == "node_reference" && config.References[index].SourceNodeID == ref.SourceNodeID {
				config.References[index].Role = role
				found = true
				break
			}
		}
		if !found {
			slotIndex := ref.SlotIndex
			if slotIndex < 0 || slotIndex > len(config.References) {
				slotIndex = len(config.References)
			}
			config.References = append(config.References, ReferenceSlot{})
			copy(config.References[slotIndex+1:], config.References[slotIndex:])
			config.References[slotIndex] = ReferenceSlot{
				Kind:         "node_reference",
				SourceNodeID: ref.SourceNodeID,
				Role:         role,
			}
		}
		configStatements, err := nodeConfigStatements(ref.TargetNodeID, config, revision+1)
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?) ON CONFLICT DO NOTHING",
			Args: []any{ref.SourceNodeID, ref.TargetNodeID},
		}}
		_, err = service.store.Transaction(ctx, append(statements, configStatements...))
		return err
	})
	if err == nil && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: ref.TargetNodeID, Kind: "updated"})
	}
	return err
}

func (service *Service) RestoreNodeType(ctx context.Context, nodeID, prevType, prevName string, prevNameIsAuto bool, prevConfig *NodeConfigPatch) (Node, error) {
	err := service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		if current.TypeLocked {
			return fmt.Errorf("node: type locked")
		}
		if _, ok := rules[prevType]; !ok {
			return fmt.Errorf("node: invalid type")
		}
		statements := []sqlite.Statement{{
			SQL:  "UPDATE nodes SET type=?,name=?,name_is_auto=? WHERE id=?",
			Args: []any{prevType, prevName, prevNameIsAuto, nodeID},
		}}
		if prevConfig != nil {
			config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
			if err != nil {
				return err
			}
			if !exists {
				config = configFromDraft(service.defaultDraft(ctx, prevType))
				revision = 0
			}
			target := draftTarget{projectID: current.ProjectID, nodeType: prevType, linkedReferences: current.NodeReferences}
			restoredConfig, err := service.applyNodeConfigPatch(ctx, target, config, *prevConfig, false)
			if err != nil {
				return err
			}
			configStatements, err := nodeConfigStatements(nodeID, restoredConfig, revision+1)
			if err != nil {
				return err
			}
			statements = append(statements, configStatements...)
		}
		_, err := service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return Node{}, err
	}
	if service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	}
	return service.GetNode(ctx, nodeID)
}
