package node

import (
	"context"
	"slices"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type PreparedWiredNode struct {
	Node               Node
	ConnectedSourceIDs []string
	Statements         []sqlite.Statement
}

// PrepareNewNodeWithReferencesStatements 须在调用方 Store.WithWrite 内执行；
// 只读源节点身份与类型并构造新节点、兼容初始配置与入边语句，不检查源节点任务锁且不修改源节点
func (service *Service) PrepareNewNodeWithReferencesStatements(
	ctx context.Context,
	projectID, kind string,
	sourceNodeIDs []string,
) (PreparedWiredNode, error) {
	if _, ok := rules[kind]; !ok {
		return PreparedWiredNode{}, platform.NewAppError("invalid_node_type", nil)
	}
	uniqueSourceIDs := slices.DeleteFunc(uniqueNodeIDs(sourceNodeIDs), func(id string) bool {
		return id == ""
	})
	if len(uniqueSourceIDs) == 0 {
		return PreparedWiredNode{}, platform.NewAppError("source_node_not_found", nil)
	}
	sources, err := service.nodeReferenceSources(ctx, uniqueSourceIDs)
	if err != nil {
		return PreparedWiredNode{}, err
	}
	// 先校验全部已存在源节点的项目归属，防止跨项目源被存活过滤静默忽略
	for _, sourceID := range uniqueSourceIDs {
		source, ok := sources[sourceID]
		if !ok {
			continue
		}
		if source.projectID != projectID {
			return PreparedWiredNode{}, platform.NewAppError("incompatible_node_reference", nil)
		}
	}
	connectedSourceIDs := make([]string, 0, len(uniqueSourceIDs))
	survivingTypes := make([]string, 0, len(uniqueSourceIDs))
	nodeRefs := make([]NodeReference, 0, len(uniqueSourceIDs))
	for _, sourceID := range uniqueSourceIDs {
		source, ok := sources[sourceID]
		if !ok {
			continue
		}
		connectedSourceIDs = append(connectedSourceIDs, sourceID)
		survivingTypes = append(survivingTypes, source.sourceType)
		nodeRefs = append(nodeRefs, NodeReference{
			SourceNodeID:   sourceID,
			SourceType:     source.sourceType,
			CurrentAssetID: source.currentAssetID,
		})
	}
	if len(connectedSourceIDs) == 0 {
		return PreparedWiredNode{}, platform.NewAppError("source_node_not_found", nil)
	}

	name, err := service.allocateAutomaticNodeName(ctx, projectID, kind, "", "")
	if err != nil {
		return PreparedWiredNode{}, err
	}
	created := NewNode(projectID, kind)
	created.Name = name
	created.NameIsAuto = true
	created.NodeReferences = nodeRefs

	configView := service.buildInitialConfigWithReferences(ctx, kind, connectedSourceIDs, survivingTypes)
	created.Config = &configView

	nodeStatements, err := service.CreateNodeStatements(created)
	if err != nil {
		return PreparedWiredNode{}, err
	}
	statements := make([]sqlite.Statement, 0, len(nodeStatements)+len(connectedSourceIDs))
	statements = append(statements, nodeStatements...)
	for _, sourceID := range connectedSourceIDs {
		statements = append(statements, sqlite.Statement{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
			Args: []any{sourceID, created.ID},
		})
	}
	return PreparedWiredNode{
		Node:               created,
		ConnectedSourceIDs: connectedSourceIDs,
		Statements:         statements,
	}, nil
}

func (service *Service) buildInitialConfigWithReferences(
	ctx context.Context,
	kind string,
	sourceIDs []string,
	sourceTypes []string,
) NodeConfig {
	config := storedNodeConfig{
		Params:     map[string]string{},
		References: make([]ReferenceSlot, 0, len(sourceIDs)),
	}
	var (
		providerName    string
		selectedMode    generation.ModeSpec
		hasSelectedMode bool
	)
	if service.catalog != nil {
		if resolved, ok := service.catalog.DefaultModelForKind(ctx, kind); ok {
			config.ProviderID = resolved.ProviderID
			config.ModelID = resolved.ModelID
			providerName = resolved.ProviderName
			config.InputMode = selectCompatibleInputMode(resolved.Capabilities, sourceTypes)
			config.Params = generation.DefaultParamValues(resolved.Capabilities, config.InputMode)
			selectedMode, hasSelectedMode = schemaModeSpec(resolved.Capabilities, config.InputMode)
		}
	}
	for index, sourceID := range sourceIDs {
		role := service.referenceRole(ctx, kind, config, sourceTypes[index])
		config.References = append(config.References, ReferenceSlot{
			ID:           newReferenceSlotID(),
			Kind:         "node_reference",
			SourceNodeID: sourceID,
			Role:         role,
		})
	}
	if hasSelectedMode && len(dedicatedImageRoleOrder(selectedMode)) > 0 {
		config.References = applyDedicatedImageRoleOrder(config.References, sourceTypes, selectedMode)
	}
	configView := nodeConfigFromStored(config)
	configView.Revision = 1
	configView.ExpectedRevision = 1
	configView.ProviderName = providerName
	return configView
}
