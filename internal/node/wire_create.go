package node

import (
	"context"
	"maps"
	"slices"
	"sort"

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

	config := storedNodeConfig{
		Params:     map[string]string{},
		References: make([]ReferenceSlot, 0, len(connectedSourceIDs)),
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
			config.InputMode = selectCompatibleInputMode(resolved.Capabilities, survivingTypes)
			config.Params = generation.DefaultParamValues(resolved.Capabilities, config.InputMode)
			selectedMode, hasSelectedMode = schemaModeSpec(resolved.Capabilities, config.InputMode)
		}
	}
	for index, sourceID := range connectedSourceIDs {
		role := service.referenceRole(ctx, kind, config, survivingTypes[index])
		config.References = append(config.References, ReferenceSlot{
			ID:           newReferenceSlotID(),
			Kind:         "node_reference",
			SourceNodeID: sourceID,
			Role:         role,
		})
	}
	if hasSelectedMode && len(dedicatedImageRoleOrder(selectedMode)) > 0 {
		config.References = applyDedicatedImageRoleOrder(config.References, survivingTypes, selectedMode)
	}

	configView := nodeConfigFromStored(config)
	configView.Revision = 1
	configView.ExpectedRevision = 1
	configView.ProviderName = providerName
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

func selectCompatibleInputMode(caps generation.Capabilities, sourceTypes []string) string {
	if len(caps.Modes) == 0 {
		return ""
	}
	kindCounts := map[string]int{}
	for _, kind := range sourceTypes {
		if kind == "" {
			continue
		}
		kindCounts[kind]++
	}
	presentKinds := make([]string, 0, len(kindCounts))
	presentMediaKinds := make([]string, 0, len(kindCounts))
	totalMedia := 0
	for kind, count := range kindCounts {
		presentKinds = append(presentKinds, kind)
		if isReferenceMediaKind(kind) {
			presentMediaKinds = append(presentMediaKinds, kind)
			totalMedia += count
		}
	}
	sort.Strings(presentKinds)
	sort.Strings(presentMediaKinds)

	// 第 1 级：按 Modes 声明顺序选首个同时满足类型覆盖、单项/总媒体上限与必填角色联合分配的模式
	for _, mode := range caps.Modes {
		if modeCoversAllKinds(mode, presentKinds) &&
			modeWithinLimits(mode, kindCounts, totalMedia) &&
			canSatisfyRequiredRoles(mode, kindCounts, presentKinds) {
			return mode.ID
		}
	}
	// 第 2a 级：忽略上限与必填下限，选首个覆盖全部源类型的模式
	for _, mode := range caps.Modes {
		if modeCoversAllKinds(mode, presentKinds) {
			return mode.ID
		}
	}
	// 第 2b 级：退而选首个接受任一出现媒体源类型的模式
	if len(presentMediaKinds) > 0 {
		for _, mode := range caps.Modes {
			for _, kind := range presentMediaKinds {
				if modeAcceptsKind(mode, kind) {
					return mode.ID
				}
			}
		}
	}
	// 第 3 级：兜底首个声明模式
	return caps.Modes[0].ID
}

func modeAcceptsKind(mode generation.ModeSpec, kind string) bool {
	for role := range mode.Roles {
		if _, compatible := configRoleCompatible(role, kind, mode, true); compatible {
			return true
		}
	}
	return false
}

func modeCoversAllKinds(mode generation.ModeSpec, kinds []string) bool {
	for _, kind := range kinds {
		if !modeAcceptsKind(mode, kind) {
			return false
		}
	}
	return true
}

func modeWithinLimits(mode generation.ModeSpec, kindCounts map[string]int, totalMedia int) bool {
	for kind, count := range kindCounts {
		if limit, hasLimit := mode.Limits[kind]; hasLimit && count > limit {
			return false
		}
	}
	return mode.MaxTotalMedia <= 0 || totalMedia <= mode.MaxTotalMedia
}

func canSatisfyRequiredRoles(mode generation.ModeSpec, kindCounts map[string]int, presentKinds []string) bool {
	requiredRoles := make([]string, 0, len(mode.RoleRules))
	for role, rule := range mode.RoleRules {
		if rule.Min <= 0 {
			continue
		}
		if _, exists := mode.Roles[role]; !exists {
			return false
		}
		if rule.Max > 0 && rule.Min > rule.Max {
			return false
		}
		requiredRoles = append(requiredRoles, role)
	}
	sort.Strings(requiredRoles)
	for i, left := range requiredRoles {
		for _, right := range requiredRoles[i+1:] {
			if slices.Contains(mode.RoleRules[left].ExclusiveWith, right) ||
				slices.Contains(mode.RoleRules[right].ExclusiveWith, left) {
				return false
			}
		}
	}
	demands := make([]string, 0, len(requiredRoles))
	for _, role := range requiredRoles {
		for range mode.RoleRules[role].Min {
			demands = append(demands, role)
		}
	}
	remaining := maps.Clone(kindCounts)
	var assign func(index int) bool
	assign = func(index int) bool {
		if index == len(demands) {
			return true
		}
		role := demands[index]
		for _, kind := range presentKinds {
			if remaining[kind] <= 0 {
				continue
			}
			if _, compatible := configRoleCompatible(role, kind, mode, true); !compatible {
				continue
			}
			remaining[kind]--
			if assign(index + 1) {
				return true
			}
			remaining[kind]++
		}
		return false
	}
	return assign(0)
}
