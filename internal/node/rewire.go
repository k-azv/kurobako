package node

import (
	"context"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	RewireSkipSelfTarget       = "self_target"
	RewireSkipAlreadyConnected = "already_connected"
	RewireSkipIncompatibleSlot = "incompatible_slot"
)

var rewireSourceKinds = []string{"text", "image", "video", "audio"}

type RewirePreview struct {
	FromSourceID              string              `json:"from_source_id"`
	FromSourceType            string              `json:"from_source_type"`
	OutgoingTargetIDs         []string            `json:"outgoing_target_ids"`
	CompatibleTargetIDsByKind map[string][]string `json:"compatible_target_ids_by_kind"`
}

type RewireSkippedTarget struct {
	TargetNodeID string `json:"target_node_id"`
	Reason       string `json:"reason"`
}

type RewireNodeReferencesResult struct {
	FromSourceID     string                `json:"from_source_id"`
	ToSourceID       string                `json:"to_source_id"`
	RewiredTargetIDs []string              `json:"rewired_target_ids"`
	SkippedTargets   []RewireSkippedTarget `json:"skipped_targets"`
}

type RewiredReferenceRecord struct {
	TargetNodeID    string
	SlotID          string
	BeforeRole      string
	AfterRole       string
	BeforeSlotIndex int
	CreatedSlot     bool
}

type RestoreRewiredNodeReferencesRequest struct {
	CurrentSourceID string
	RestoreSourceID string
	Records         []RewiredReferenceRecord
}

type RestoreRewiredNodeReferencesResult struct {
	AppliedRecords    []RewiredReferenceRecord
	SkippedCount      int
	SourceUnavailable bool
	AllTargetsGone    bool
}

type rewireTargetSnapshot struct {
	nodeID       string
	projectID    string
	nodeType     string
	config       storedNodeConfig
	revision     int
	configExists bool
	references   []NodeReference
}

type rewireSnapshot struct {
	fromSourceID   string
	fromSourceType string
	targets        []rewireTargetSnapshot
}

// 单条 JOIN SELECT 在同一 WAL 读视图下读取源节点、出边目标、目标配置及全部入边类型，避免多查询撕裂
func (service *Service) loadRewireSnapshot(ctx context.Context, fromSourceID string) (rewireSnapshot, error) {
	rows, err := service.store.Query(ctx, `SELECT
		f.id, f.type,
		t.id, t.project_id, t.type,
		c.config, c.revision,
		ins.id, ins.type
		FROM nodes f
		LEFT JOIN node_references out_r ON out_r.source_node_id = f.id
		LEFT JOIN nodes t ON t.id = out_r.target_node_id
		LEFT JOIN node_config c ON c.node_id = t.id
		LEFT JOIN node_references in_r ON in_r.target_node_id = t.id
		LEFT JOIN nodes ins ON ins.id = in_r.source_node_id
		WHERE f.id = ?
		ORDER BY t.id, ins.id`, fromSourceID)
	if err != nil {
		return rewireSnapshot{}, err
	}
	if len(rows.Values) == 0 {
		return rewireSnapshot{}, platform.NewAppError("node_not_found", nil)
	}
	sourceID, idOK := rows.Values[0][0].(string)
	sourceType, typeOK := rows.Values[0][1].(string)
	if !idOK || !typeOK {
		return rewireSnapshot{}, fmt.Errorf("node: rewire source has unexpected column types")
	}
	snapshot := rewireSnapshot{
		fromSourceID:   sourceID,
		fromSourceType: sourceType,
	}
	for _, row := range rows.Values {
		if row[2] == nil {
			continue
		}
		targetID, tIDOK := row[2].(string)
		projectID, pIDOK := row[3].(string)
		targetType, tTypeOK := row[4].(string)
		if !tIDOK || !pIDOK || !tTypeOK {
			return rewireSnapshot{}, fmt.Errorf("node: rewire target has unexpected column types")
		}
		if len(snapshot.targets) == 0 || snapshot.targets[len(snapshot.targets)-1].nodeID != targetID {
			target := rewireTargetSnapshot{
				nodeID:    targetID,
				projectID: projectID,
				nodeType:  targetType,
			}
			if row[5] != nil {
				raw, rawOK := row[5].(string)
				rev, revOK := row[6].(int64)
				if !rawOK || !revOK {
					return rewireSnapshot{}, fmt.Errorf("node: rewire target config has unexpected column types")
				}
				decoded, err := decodeNodeConfig(raw)
				if err != nil {
					return rewireSnapshot{}, err
				}
				target.config = decoded
				target.revision = int(rev)
				target.configExists = true
			}
			snapshot.targets = append(snapshot.targets, target)
		}
		if row[7] != nil {
			inID, inIDOK := row[7].(string)
			inType, inTypeOK := row[8].(string)
			if !inIDOK || !inTypeOK {
				return rewireSnapshot{}, fmt.Errorf("node: rewire incoming source has unexpected column types")
			}
			last := &snapshot.targets[len(snapshot.targets)-1]
			last.references = append(last.references, NodeReference{
				SourceNodeID: inID,
				SourceType:   inType,
			})
		}
	}
	return snapshot, nil
}

// independent asset 的 kind 创建后不可变，在主快照后按需批量补查不会引入配置与边之间的版本撕裂
func (service *Service) loadRewireAssetKinds(ctx context.Context, targets []rewireTargetSnapshot) (map[string]string, error) {
	assetIDs := []string{}
	seen := map[string]struct{}{}
	for _, target := range targets {
		for _, slot := range target.config.References {
			if slot.Kind != "independent_asset" || slot.AssetID == "" {
				continue
			}
			if _, ok := seen[slot.AssetID]; ok {
				continue
			}
			seen[slot.AssetID] = struct{}{}
			assetIDs = append(assetIDs, slot.AssetID)
		}
	}
	kinds := make(map[string]string, len(assetIDs))
	// service.assets == nil 仅在未注入 asset service 的孤立构造中触发；移除会导致解析独立素材槽位时 nil 指针 panic；退出条件：node.New 强制非空 assets 依赖后移除
	if len(assetIDs) == 0 || service.assets == nil {
		return kinds, nil
	}
	summaries, err := service.assets.GetAssetSummaries(ctx, assetIDs)
	if err != nil {
		return nil, err
	}
	for id, summary := range summaries {
		kinds[id] = summary.Kind
	}
	return kinds, nil
}

func (service *Service) loadRewireDesignSheets(ctx context.Context, targets []rewireTargetSnapshot) (map[string]DesignSheetData, error) {
	if len(targets) == 0 || service.designSheets == nil {
		return map[string]DesignSheetData{}, nil
	}
	slots := []ReferenceSlot{}
	for _, target := range targets {
		for _, slot := range target.config.References {
			if slot.Kind == "design_sheet" && slot.DesignSheetID != "" {
				slots = append(slots, slot)
			}
		}
	}
	if len(slots) == 0 {
		return map[string]DesignSheetData{}, nil
	}
	return service.loadDesignSheetsForSlots(ctx, targets[0].projectID, slots)
}

func (service *Service) effectiveTargetConfig(ctx context.Context, target rewireTargetSnapshot) storedNodeConfig {
	if target.configExists {
		return target.config
	}
	return storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, target.nodeType))
}

func findNodeReferenceSlotIndex(references []ReferenceSlot, sourceID string) int {
	for index, slot := range references {
		if slot.Kind == "node_reference" && slot.SourceNodeID == sourceID {
			return index
		}
	}
	return -1
}

func (service *Service) evaluateRewireCompatibility(
	ctx context.Context,
	target rewireTargetSnapshot,
	config storedNodeConfig,
	fromSourceID string,
	fromSourceType string,
	toSourceType string,
	assetKinds map[string]string,
	designSheets map[string]DesignSheetData,
) (compatible bool, nextRole string) {
	originalRole := ""
	if idx := findNodeReferenceSlotIndex(config.References, fromSourceID); idx >= 0 {
		originalRole = config.References[idx].Role
	}
	if toSourceType == fromSourceType {
		if originalRole == "" {
			originalRole = "reference"
		}
		return true, originalRole
	}
	resolved, ok, err := service.resolveConfigModel(ctx, target.nodeType, config.ProviderID, config.ModelID)
	// 下游未配置模型、供应商保护态、模型停用/不可用或解析失败时触发；移除后自由连线下游无法跨类型换源，守卫测试见 internal/node/rewire_test.go
	if err != nil || !ok {
		return true, "reference"
	}
	mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
	if !ok {
		return true, "reference"
	}
	remaining := remainingRewireInputs(target.references, config.References, fromSourceID, assetKinds, designSheets, mode)
	admission := buildConfigReferenceAdmission(mode, remaining)
	result, _ := evaluateReferenceAdmissionResult(admission, toSourceType, nil)
	if !result.Allowed {
		return false, ""
	}
	roleCounts, _ := countInputsByRoleAndKind(remaining, "")
	if originalRole != "" && canAssignConfigRole(originalRole, toSourceType, mode, roleCounts) {
		return true, originalRole
	}
	return true, result.Role
}

func remainingRewireInputs(
	references []NodeReference,
	slots []ReferenceSlot,
	excludedSourceID string,
	assetKinds map[string]string,
	designSheets map[string]DesignSheetData,
	mode generation.ModeSpec,
) []generation.Input {
	linked := make(map[string]NodeReference, len(references))
	for _, ref := range references {
		if ref.SourceNodeID == excludedSourceID {
			continue
		}
		linked[ref.SourceNodeID] = ref
	}
	inputs := make([]generation.Input, 0, len(slots)+len(linked))
	extras := evaluationDesignSheetExtras{}
	for _, slot := range slots {
		switch slot.Kind {
		case "node_reference":
			if slot.SourceNodeID == excludedSourceID {
				continue
			}
			ref, ok := linked[slot.SourceNodeID]
			if !ok {
				continue
			}
			delete(linked, slot.SourceNodeID)
			inputs = append(inputs, generation.Input{Kind: ref.SourceType, Role: slot.Role})
		case "independent_asset":
			kind, ok := assetKinds[slot.AssetID]
			if !ok {
				continue
			}
			inputs = append(inputs, generation.Input{Kind: kind, Role: slot.Role})
		case "design_sheet":
			proj := projectDesignSheetSlot(slot, designSheetPtr(designSheets, slot.DesignSheetID), mode, true)
			appendDesignSheetEvalContribution(slot.ID, proj, &inputs, &extras)
		}
	}
	for _, ref := range references {
		if ref.SourceNodeID == excludedSourceID {
			continue
		}
		if _, ok := linked[ref.SourceNodeID]; !ok {
			continue
		}
		inputs = append(inputs, generation.Input{Kind: ref.SourceType, Role: "reference"})
	}
	return inputs
}

func (service *Service) PreviewRewireNodeReferences(ctx context.Context, fromSourceID string) (RewirePreview, error) {
	preview := RewirePreview{
		OutgoingTargetIDs:         []string{},
		CompatibleTargetIDsByKind: make(map[string][]string, len(rewireSourceKinds)),
	}
	for _, kind := range rewireSourceKinds {
		preview.CompatibleTargetIDsByKind[kind] = []string{}
	}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		snapshot, err := service.loadRewireSnapshot(ctx, fromSourceID)
		if err != nil {
			return err
		}
		preview.FromSourceID = snapshot.fromSourceID
		preview.FromSourceType = snapshot.fromSourceType
		assetKinds, err := service.loadRewireAssetKinds(ctx, snapshot.targets)
		if err != nil {
			return err
		}
		designSheets, err := service.loadRewireDesignSheets(ctx, snapshot.targets)
		if err != nil {
			return err
		}
		for _, target := range snapshot.targets {
			preview.OutgoingTargetIDs = append(preview.OutgoingTargetIDs, target.nodeID)
			effective := service.effectiveTargetConfig(ctx, target)
			for _, kind := range rewireSourceKinds {
				compatible, _ := service.evaluateRewireCompatibility(
					ctx, target, effective, snapshot.fromSourceID, snapshot.fromSourceType, kind, assetKinds, designSheets,
				)
				if compatible {
					preview.CompatibleTargetIDsByKind[kind] = append(preview.CompatibleTargetIDsByKind[kind], target.nodeID)
				}
			}
		}
		return nil
	})
	if err != nil {
		return RewirePreview{}, err
	}
	return preview, nil
}

func emptyRewireResult(fromSourceID, toSourceID string) RewireNodeReferencesResult {
	return RewireNodeReferencesResult{
		FromSourceID:     fromSourceID,
		ToSourceID:       toSourceID,
		RewiredTargetIDs: []string{},
		SkippedTargets:   []RewireSkippedTarget{},
	}
}

func (service *Service) queryOutgoingTargetSet(ctx context.Context, sourceID string) (map[string]struct{}, error) {
	rows, err := service.store.Query(ctx, "SELECT target_node_id FROM node_references WHERE source_node_id=?", sourceID)
	if err != nil {
		return nil, err
	}
	targets := make(map[string]struct{}, len(rows.Values))
	for _, row := range rows.Values {
		targetID, ok := row[0].(string)
		if !ok {
			return nil, fmt.Errorf("node: outgoing target_node_id has unexpected type %T", row[0])
		}
		targets[targetID] = struct{}{}
	}
	return targets, nil
}

func replaceNodeReferenceSource(references []NodeReference, oldSourceID, newSourceID, newSourceType string) []NodeReference {
	updated := make([]NodeReference, len(references))
	for index, ref := range references {
		if ref.SourceNodeID == oldSourceID {
			updated[index] = NodeReference{SourceNodeID: newSourceID, SourceType: newSourceType}
			continue
		}
		updated[index] = ref
	}
	return updated
}

func (service *Service) RewireNodeReferences(ctx context.Context, fromSourceID, toSourceID string) (RewireNodeReferencesResult, error) {
	_, result, _, err := service.RewireNodeReferencesCaptured(ctx, fromSourceID, toSourceID)
	return result, err
}

func (service *Service) RewireNodeReferencesCaptured(
	ctx context.Context, fromSourceID, toSourceID string,
) (projectID string, result RewireNodeReferencesResult, records []RewiredReferenceRecord, err error) {
	result = emptyRewireResult(fromSourceID, toSourceID)
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		sources, err := service.nodeReferenceSources(ctx, []string{fromSourceID, toSourceID})
		if err != nil {
			return err
		}
		fromSource, fromOK := sources[fromSourceID]
		toSource, toOK := sources[toSourceID]
		if !fromOK || !toOK {
			return platform.NewAppError("node_not_found", nil)
		}
		if fromSource.projectID != toSource.projectID {
			return platform.NewAppError("incompatible_node_reference", nil)
		}
		projectID = fromSource.projectID
		if fromSourceID == toSourceID {
			return nil
		}
		snapshot, err := service.loadRewireSnapshot(ctx, fromSourceID)
		if err != nil {
			return err
		}
		existingTargets, err := service.queryOutgoingTargetSet(ctx, toSourceID)
		if err != nil {
			return err
		}
		assetKinds, err := service.loadRewireAssetKinds(ctx, snapshot.targets)
		if err != nil {
			return err
		}
		designSheets, err := service.loadRewireDesignSheets(ctx, snapshot.targets)
		if err != nil {
			return err
		}
		crossKind := toSource.sourceType != fromSource.sourceType
		statements := []sqlite.Statement{}
		for _, target := range snapshot.targets {
			if target.nodeID == toSourceID {
				result.SkippedTargets = append(result.SkippedTargets, RewireSkippedTarget{
					TargetNodeID: target.nodeID, Reason: RewireSkipSelfTarget,
				})
				continue
			}
			if _, exists := existingTargets[target.nodeID]; exists {
				result.SkippedTargets = append(result.SkippedTargets, RewireSkippedTarget{
					TargetNodeID: target.nodeID, Reason: RewireSkipAlreadyConnected,
				})
				continue
			}
			effective := service.effectiveTargetConfig(ctx, target)
			compatible, nextRole := service.evaluateRewireCompatibility(
				ctx, target, effective, fromSourceID, fromSource.sourceType, toSource.sourceType, assetKinds, designSheets,
			)
			if !compatible {
				result.SkippedTargets = append(result.SkippedTargets, RewireSkippedTarget{
					TargetNodeID: target.nodeID, Reason: RewireSkipIncompatibleSlot,
				})
				continue
			}
			config := effective
			config.References = cloneReferenceSlots(effective.References)
			slotIndex := findNodeReferenceSlotIndex(config.References, fromSourceID)
			var (
				beforeSlotIndex int
				beforeRole      string
				slotID          string
				createdSlot     bool
			)
			if slotIndex >= 0 {
				beforeSlotIndex = slotIndex
				beforeRole = config.References[slotIndex].Role
				if beforeRole == "" {
					beforeRole = "reference"
				}
				slotID = allocateUniqueReferenceSlotID(config.References, config.References[slotIndex].ID, slotIndex)
				config.References[slotIndex].ID = slotID
				config.References[slotIndex].SourceNodeID = toSourceID
				config.References[slotIndex].AssetID = ""
				config.References[slotIndex].Role = nextRole
			} else {
				beforeSlotIndex = -1
				beforeRole = "reference"
				slotID = allocateUniqueReferenceSlotID(config.References, "", -1)
				createdSlot = true
				config.References = append(config.References, ReferenceSlot{
					ID:           slotID,
					Kind:         "node_reference",
					SourceNodeID: toSourceID,
					Role:         nextRole,
				})
				slotIndex = len(config.References) - 1
			}
			if crossKind {
				record := Node{
					ID:             target.nodeID,
					ProjectID:      target.projectID,
					Type:           target.nodeType,
					NodeReferences: replaceNodeReferenceSource(target.references, fromSourceID, toSourceID, toSource.sourceType),
				}
				service.normalizeDedicatedImageRoleOrder(ctx, record, &config, nil)
			}
			afterRole := config.References[slotIndex].Role
			if afterRole == "" {
				afterRole = "reference"
			}
			configStatements, err := nodeConfigStatements(target.nodeID, config, target.revision+1)
			if err != nil {
				return err
			}
			statements = append(statements,
				sqlite.Statement{
					SQL:  "DELETE FROM node_references WHERE source_node_id=? AND target_node_id=?",
					Args: []any{fromSourceID, target.nodeID},
				},
				sqlite.Statement{
					SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
					Args: []any{toSourceID, target.nodeID},
				},
			)
			statements = append(statements, configStatements...)
			result.RewiredTargetIDs = append(result.RewiredTargetIDs, target.nodeID)
			records = append(records, RewiredReferenceRecord{
				TargetNodeID:    target.nodeID,
				SlotID:          slotID,
				BeforeRole:      beforeRole,
				AfterRole:       afterRole,
				BeforeSlotIndex: beforeSlotIndex,
				CreatedSlot:     createdSlot,
			})
		}
		if len(result.RewiredTargetIDs) == 0 {
			return nil
		}
		statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return "", emptyRewireResult(fromSourceID, toSourceID), nil, err
	}
	if len(result.RewiredTargetIDs) > 0 && service.changes != nil {
		for _, targetID := range result.RewiredTargetIDs {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
		}
	}
	return projectID, result, records, nil
}

func (service *Service) loadRewireTargets(ctx context.Context, targetIDs []string) (map[string]rewireTargetSnapshot, error) {
	unique := uniqueNodeIDs(targetIDs)
	targets := make(map[string]rewireTargetSnapshot, len(unique))
	err := platform.EachIDBatch(unique, func(batch []string) error {
		args := make([]any, len(batch))
		for index, id := range batch {
			args[index] = id
		}
		rows, err := service.store.Query(ctx, `SELECT
			t.id, t.project_id, t.type,
			c.config, c.revision,
			ins.id, ins.type
			FROM nodes t
			LEFT JOIN node_config c ON c.node_id = t.id
			LEFT JOIN node_references in_r ON in_r.target_node_id = t.id
			LEFT JOIN nodes ins ON ins.id = in_r.source_node_id
			WHERE t.id IN (`+platform.SQLPlaceholders(len(batch))+`)
			ORDER BY t.id, ins.id`, args...)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			targetID, tIDOK := row[0].(string)
			projectID, pIDOK := row[1].(string)
			targetType, tTypeOK := row[2].(string)
			if !tIDOK || !pIDOK || !tTypeOK {
				return fmt.Errorf("node: rewire restore target has unexpected column types")
			}
			target, exists := targets[targetID]
			if !exists {
				target = rewireTargetSnapshot{
					nodeID:    targetID,
					projectID: projectID,
					nodeType:  targetType,
				}
				if row[3] != nil {
					raw, rawOK := row[3].(string)
					rev, revOK := row[4].(int64)
					if !rawOK || !revOK {
						return fmt.Errorf("node: rewire restore config has unexpected column types")
					}
					decoded, err := decodeNodeConfig(raw)
					if err != nil {
						return err
					}
					target.config = decoded
					target.revision = int(rev)
					target.configExists = true
				}
			}
			if row[5] != nil {
				inID, inIDOK := row[5].(string)
				inType, inTypeOK := row[6].(string)
				if !inIDOK || !inTypeOK {
					return fmt.Errorf("node: rewire restore incoming source has unexpected column types")
				}
				target.references = append(target.references, NodeReference{
					SourceNodeID: inID,
					SourceType:   inType,
				})
			}
			targets[targetID] = target
		}
		return nil
	})
	return targets, err
}

func hasIncomingSource(references []NodeReference, sourceID string) bool {
	for _, ref := range references {
		if ref.SourceNodeID == sourceID {
			return true
		}
	}
	return false
}

func (service *Service) RestoreRewiredNodeReferences(
	ctx context.Context, req RestoreRewiredNodeReferencesRequest,
) (RestoreRewiredNodeReferencesResult, error) {
	result := RestoreRewiredNodeReferencesResult{}
	if len(req.Records) == 0 {
		return result, nil
	}
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		sources, err := service.nodeReferenceSources(ctx, []string{req.CurrentSourceID, req.RestoreSourceID})
		if err != nil {
			return err
		}
		restoreSource, restoreOK := sources[req.RestoreSourceID]
		if !restoreOK {
			result.SourceUnavailable = true
			result.SkippedCount = len(req.Records)
			return nil
		}
		currentSource, hasCurrent := sources[req.CurrentSourceID]
		targetIDs := make([]string, len(req.Records))
		for index, rec := range req.Records {
			targetIDs[index] = rec.TargetNodeID
		}
		targets, err := service.loadRewireTargets(ctx, targetIDs)
		if err != nil {
			return err
		}
		crossKind := hasCurrent && currentSource.sourceType != restoreSource.sourceType
		statements := []sqlite.Statement{}
		liveTargets := 0
		for _, rec := range req.Records {
			target, ok := targets[rec.TargetNodeID]
			if !ok {
				result.SkippedCount++
				continue
			}
			liveTargets++
			if target.projectID != restoreSource.projectID || (hasCurrent && currentSource.projectID != target.projectID) {
				return platform.NewAppError("incompatible_node_reference", nil)
			}
			if !target.configExists ||
				!hasIncomingSource(target.references, req.CurrentSourceID) ||
				hasIncomingSource(target.references, req.RestoreSourceID) {
				result.SkippedCount++
				continue
			}
			slotIndex := findNodeReferenceSlotIndex(target.config.References, req.CurrentSourceID)
			if slotIndex < 0 || (rec.SlotID != "" && target.config.References[slotIndex].ID != rec.SlotID) {
				result.SkippedCount++
				continue
			}
			config := target.config
			config.References = cloneReferenceSlots(target.config.References)
			beforeRole := config.References[slotIndex].Role
			if beforeRole == "" {
				beforeRole = "reference"
			}
			desiredRole := rec.BeforeRole
			if desiredRole == "" {
				desiredRole = "reference"
			}
			config.References[slotIndex].SourceNodeID = req.RestoreSourceID
			config.References[slotIndex].AssetID = ""
			config.References[slotIndex].Role = desiredRole
			if crossKind {
				record := Node{
					ID:             target.nodeID,
					ProjectID:      target.projectID,
					Type:           target.nodeType,
					NodeReferences: replaceNodeReferenceSource(target.references, req.CurrentSourceID, req.RestoreSourceID, restoreSource.sourceType),
				}
				service.normalizeDedicatedImageRoleOrder(ctx, record, &config, nil)
			}
			afterRole := config.References[slotIndex].Role
			if afterRole == "" {
				afterRole = "reference"
			}
			configStatements, err := nodeConfigStatements(target.nodeID, config, target.revision+1)
			if err != nil {
				return err
			}
			statements = append(statements,
				sqlite.Statement{
					SQL:  "DELETE FROM node_references WHERE source_node_id=? AND target_node_id=?",
					Args: []any{req.CurrentSourceID, target.nodeID},
				},
				sqlite.Statement{
					SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
					Args: []any{req.RestoreSourceID, target.nodeID},
				},
			)
			statements = append(statements, configStatements...)
			result.AppliedRecords = append(result.AppliedRecords, RewiredReferenceRecord{
				TargetNodeID:    target.nodeID,
				SlotID:          config.References[slotIndex].ID,
				BeforeRole:      beforeRole,
				AfterRole:       afterRole,
				BeforeSlotIndex: slotIndex,
				CreatedSlot:     rec.CreatedSlot,
			})
		}
		if liveTargets == 0 {
			result.AllTargetsGone = true
			return nil
		}
		if len(result.AppliedRecords) == 0 {
			return nil
		}
		statements = append(statements, platform.TouchProjectStatement(restoreSource.projectID, time.Now().UnixMilli()))
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return RestoreRewiredNodeReferencesResult{}, err
	}
	if len(result.AppliedRecords) > 0 && service.changes != nil {
		for _, rec := range result.AppliedRecords {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: rec.TargetNodeID, Kind: "updated"})
		}
	}
	return result, nil
}
