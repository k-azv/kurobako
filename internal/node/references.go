package node

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type nodeReferenceLink struct {
	targetNodeID string
	sourceNodeID string
}

type nodeReferenceSource struct {
	projectID      string
	sourceType     string
	currentAssetID string
}

func (service *Service) listNodeReferences(ctx context.Context, targetID string) ([]NodeReference, error) {
	references := []NodeReference{}
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		links, err := service.queryNodeReferences(ctx, []string{targetID})
		if err != nil {
			return err
		}
		sourceIDs := make([]string, 0, len(links))
		for _, link := range links {
			sourceIDs = append(sourceIDs, link.sourceNodeID)
		}
		sources, err := service.nodeReferenceSources(ctx, sourceIDs)
		if err != nil {
			return err
		}
		for _, link := range links {
			source, ok := sources[link.sourceNodeID]
			if !ok {
				continue
			}
			references = append(references, NodeReference{
				SourceNodeID:   link.sourceNodeID,
				SourceType:     source.sourceType,
				CurrentAssetID: source.currentAssetID,
			})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return references, nil
}

func (service *Service) queryNodeReferences(ctx context.Context, targetIDs []string) ([]nodeReferenceLink, error) {
	links := []nodeReferenceLink{}
	err := platform.EachIDBatch(targetIDs, func(batch []string) error {
		args := make([]any, len(batch))
		for index, targetID := range batch {
			args[index] = targetID
		}
		rows, err := service.store.Query(ctx, `SELECT target_node_id,source_node_id
			FROM node_references
			WHERE target_node_id IN (`+platform.SQLPlaceholders(len(batch))+`)
			ORDER BY target_node_id,source_node_id`, args...)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			if len(row) != 2 {
				return fmt.Errorf("node: expected 2 reference columns")
			}
			targetNodeID, targetOK := row[0].(string)
			sourceNodeID, sourceOK := row[1].(string)
			if !targetOK || !sourceOK {
				return fmt.Errorf("node: stored reference has unexpected column types")
			}
			links = append(links, nodeReferenceLink{
				targetNodeID: targetNodeID,
				sourceNodeID: sourceNodeID,
			})
		}
		return nil
	})
	return links, err
}

func (service *Service) nodeReferenceSources(ctx context.Context, sourceIDs []string) (map[string]nodeReferenceSource, error) {
	sources := make(map[string]nodeReferenceSource, len(sourceIDs))
	unique := make([]string, 0, len(sourceIDs))
	seen := make(map[string]struct{}, len(sourceIDs))
	for _, sourceID := range sourceIDs {
		if sourceID == "" {
			continue
		}
		if _, ok := seen[sourceID]; ok {
			continue
		}
		seen[sourceID] = struct{}{}
		unique = append(unique, sourceID)
	}
	err := platform.EachIDBatch(unique, func(batch []string) error {
		args := make([]any, len(batch))
		for index, sourceID := range batch {
			args[index] = sourceID
		}
		rows, err := service.store.Query(ctx, `SELECT id,project_id,type,COALESCE(current_asset_id,'')
			FROM nodes WHERE id IN (`+platform.SQLPlaceholders(len(batch))+`)`, args...)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			if len(row) != 4 {
				return fmt.Errorf("node: expected 4 reference source columns")
			}
			id, idOK := row[0].(string)
			projectID, projectOK := row[1].(string)
			sourceType, typeOK := row[2].(string)
			currentAssetID, assetOK := row[3].(string)
			if !idOK || !projectOK || !typeOK || !assetOK {
				return fmt.Errorf("node: stored reference source has unexpected column types")
			}
			sources[id] = nodeReferenceSource{
				projectID: projectID, sourceType: sourceType, currentAssetID: currentAssetID,
			}
		}
		return nil
	})
	return sources, err
}

func (service *Service) AddNodeReference(ctx context.Context, sourceID, targetID string) error {
	_, _, err := service.AddNodeReferenceCaptured(ctx, sourceID, targetID)
	return err
}

func (service *Service) AddPickerNodeReference(ctx context.Context, sourceID, targetID string) (AddPickerNodeReferenceResult, error) {
	_, result, _, err := service.AddPickerNodeReferenceCaptured(ctx, sourceID, targetID)
	return result, err
}

func (service *Service) AddPickerNodeReferenceCaptured(ctx context.Context, sourceID, targetID string) (projectID string, result AddPickerNodeReferenceResult, added bool, err error) {
	err = service.withWritableNode(ctx, targetID, func(ctx context.Context, target Node) error {
		if sourceID == targetID {
			return platform.NewAppError("cannot_reference_self", nil)
		}
		source, err := service.GetNode(ctx, sourceID)
		if err != nil {
			if appErr, ok := platform.AsAppError(err); ok && appErr.Code == "node_not_found" {
				return platform.NewAppError("source_node_not_found", nil)
			}
			return err
		}
		if source.ProjectID != target.ProjectID {
			return platform.NewAppError("cannot_reference_cross_project", nil)
		}
		if err := service.validatePickerSourceContent(ctx, source); err != nil {
			return err
		}
		for _, existing := range target.NodeReferences {
			if existing.SourceNodeID == sourceID {
				return platform.NewAppError("node_already_referenced", nil)
			}
		}
		config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
		if err != nil {
			return err
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, target.Type))
			revision = 0
		}
		for _, slot := range config.References {
			if slot.Kind == "node_reference" && slot.SourceNodeID == sourceID {
				return platform.NewAppError("node_already_referenced", nil)
			}
		}
		role, err := service.resolvePickerReferenceRole(ctx, target, config, source.Type)
		if err != nil {
			return err
		}
		slotID := newReferenceSlotID()
		config.References = append(config.References, ReferenceSlot{
			ID:           slotID,
			Kind:         "node_reference",
			SourceNodeID: sourceID,
			Role:         role,
		})
		target.NodeReferences = append(target.NodeReferences, NodeReference{
			SourceNodeID:   sourceID,
			SourceType:     source.Type,
			CurrentAssetID: source.CurrentAssetID,
		})
		service.normalizeDedicatedImageRoleOrder(ctx, target, &config, nil)
		configStatements, err := nodeConfigStatements(targetID, config, revision+1)
		if err != nil {
			return err
		}
		if err := service.attachMediaPreviews(ctx, []*Node{&target}); err != nil {
			return err
		}
		prepared, err := service.completeConfigViewWithAssets(ctx, target, config, revision+1, true, nil)
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{
			{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{sourceID, targetID}},
		}
		statements = append(statements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(target.ProjectID, time.Now().UnixMilli()))
		if _, err = service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		projectID = target.ProjectID
		result = AddPickerNodeReferenceResult{
			Config: prepared,
			SlotID: slotID,
		}
		added = true
		return nil
	})
	if err == nil && added && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return projectID, result, added, err
}

func (service *Service) validatePickerSourceContent(ctx context.Context, source Node) error {
	if source.Type == generation.NodeKindText {
		if strings.TrimSpace(source.TextBody) == "" {
			return platform.NewAppError("source_text_empty", nil)
		}
		return nil
	}
	if source.CurrentAssetID == "" {
		return platform.NewAppError("source_node_empty", nil)
	}
	if service.assets != nil {
		assetRecord, err := service.assets.GetAsset(ctx, source.CurrentAssetID)
		if err != nil {
			return platform.NewAppError("source_node_asset_unavailable", nil)
		}
		if assetRecord.Status != "" && assetRecord.Status != asset.StatusReady {
			return ErrAssetNotReady
		}
	}
	return nil
}

func (service *Service) resolvePickerReferenceRole(ctx context.Context, target Node, config storedNodeConfig, sourceType string) (string, error) {
	if service.catalog == nil {
		return "reference", nil
	}
	if config.ProviderID == "" || config.ModelID == "" {
		return "", platform.NewAppError("node_config_not_loaded", nil)
	}
	resolved, err := service.resolveSelectableModel(ctx, target.Type, config.ProviderID, config.ModelID)
	if err != nil {
		return "", err
	}
	mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
	if !ok {
		return "", platform.NewAppError("input_mode_unsupported", nil)
	}
	inputs, err := service.configReferenceInputs(ctx, target, config, mode, true)
	if err != nil {
		return "", err
	}
	admission := buildConfigReferenceAdmission(mode, inputs)
	result, rejection := evaluateReferenceAdmissionResult(admission, sourceType, nil)
	if !result.Allowed {
		if rejection == nil {
			rejection = platform.NewAppError("no_available_reference_role", nil)
		}
		return "", rejection
	}
	return result.Role, nil
}

func (service *Service) AddNodeReferenceCaptured(ctx context.Context, sourceID, targetID string) (projectID string, added bool, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		source, err := service.GetNode(ctx, sourceID)
		if err != nil {
			return err
		}
		target, err := service.GetNode(ctx, targetID)
		if err != nil {
			return err
		}
		if sourceID == targetID || source.ProjectID != target.ProjectID {
			return platform.NewAppError("incompatible_node_reference", nil)
		}
		config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
		if err != nil {
			return err
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, target.Type))
			revision = 0
		}
		found := false
		for _, slot := range config.References {
			if slot.Kind == "node_reference" && slot.SourceNodeID == sourceID {
				found = true
				break
			}
		}
		if !found {
			role := service.referenceRole(ctx, target.Type, config, source.Type)
			config.References = append(config.References, ReferenceSlot{
				ID:           newReferenceSlotID(),
				Kind:         "node_reference",
				SourceNodeID: sourceID,
				Role:         role,
			})
		}
		service.normalizeDedicatedImageRoleOrder(ctx, target, &config, nil)
		configStatements, err := nodeConfigStatements(targetID, config, revision+1)
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{
			{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{sourceID, targetID}},
		}
		statements = append(statements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(target.ProjectID, time.Now().UnixMilli()))
		if _, err = service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		projectID = target.ProjectID
		added = true
		return nil
	})
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return projectID, added, err
}

func (service *Service) referenceRole(ctx context.Context, targetType string, config storedNodeConfig, sourceType string) string {
	const fallback = "reference"
	if service.catalog == nil || config.ProviderID == "" || config.ModelID == "" {
		return fallback
	}
	resolved, ok, err := service.resolveConfigModel(ctx, targetType, config.ProviderID, config.ModelID)
	if err != nil || !ok {
		return fallback
	}
	mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
	if !ok {
		return fallback
	}
	counts := map[string]int{}
	for _, slot := range config.References {
		counts[slot.Role]++
	}
	roles := make([]string, 0, len(mode.Roles))
	for role := range mode.Roles {
		if role != fallback {
			roles = append(roles, role)
		}
	}
	sort.Strings(roles)
	if slices.Contains(mode.Roles[fallback], sourceType) {
		roles = append([]string{fallback}, roles...)
	}
	for _, role := range roles {
		if !slices.Contains(mode.Roles[role], sourceType) {
			continue
		}
		rule := mode.RoleRules[role]
		if rule.Max > 0 && counts[role] >= rule.Max {
			continue
		}
		if referenceRoleExclusive(role, counts, mode.RoleRules) {
			continue
		}
		return role
	}
	return fallback
}

func (service *Service) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	_, _, _, err := service.RemoveNodeReferenceCaptured(ctx, sourceID, targetID)
	return err
}

func uniqueNodeIDs(ids []string) []string {
	unique := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	return unique
}

func (service *Service) AddNodeReferences(ctx context.Context, sourceIDs []string, targetID string) error {
	_, _, err := service.AddNodeReferencesCaptured(ctx, sourceIDs, targetID)
	return err
}

func (service *Service) AddNodeReferencesCaptured(ctx context.Context, sourceIDs []string, targetID string) (projectID string, addedSourceIDs []string, err error) {
	addedSourceIDs = []string{}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		uniqueSourceIDs := uniqueNodeIDs(sourceIDs)
		sources, err := service.nodeReferenceSources(ctx, append(uniqueSourceIDs, targetID))
		if err != nil {
			return err
		}
		target, ok := sources[targetID]
		if !ok {
			return platform.NewAppError("node_not_found", nil)
		}
		for _, sourceID := range uniqueSourceIDs {
			if sourceID == targetID {
				continue
			}
			source, ok := sources[sourceID]
			if !ok {
				return platform.NewAppError("node_not_found", nil)
			}
			if source.projectID != target.projectID {
				return platform.NewAppError("incompatible_node_reference", nil)
			}
		}

		links, err := service.queryNodeReferences(ctx, []string{targetID})
		if err != nil {
			return err
		}
		edgeSourceIDs := make([]string, 0, len(links))
		edgeSources := make(map[string]struct{}, len(links))
		for _, link := range links {
			if link.targetNodeID != targetID {
				continue
			}
			edgeSourceIDs = append(edgeSourceIDs, link.sourceNodeID)
			edgeSources[link.sourceNodeID] = struct{}{}
		}
		newSourceIDs := make([]string, 0, len(uniqueSourceIDs))
		for _, sourceID := range uniqueSourceIDs {
			if sourceID == targetID {
				continue
			}
			if _, exists := edgeSources[sourceID]; exists {
				continue
			}
			newSourceIDs = append(newSourceIDs, sourceID)
		}
		projectID = target.projectID
		if len(newSourceIDs) == 0 {
			return nil
		}

		// 角色分配基于写入后的完整引用集合，已有实时边即使缺少配置槽位也先补入，且须补查未在本批入参中的边源类型
		missingEdgeSourceIDs := make([]string, 0, len(edgeSourceIDs))
		for _, sourceID := range edgeSourceIDs {
			if _, ok := sources[sourceID]; !ok {
				missingEdgeSourceIDs = append(missingEdgeSourceIDs, sourceID)
			}
		}
		if len(missingEdgeSourceIDs) > 0 {
			extraSources, err := service.nodeReferenceSources(ctx, missingEdgeSourceIDs)
			if err != nil {
				return err
			}
			for id, source := range extraSources {
				sources[id] = source
			}
		}
		sourceTypes := make(map[string]string, len(edgeSourceIDs)+len(newSourceIDs))
		for _, sourceID := range edgeSourceIDs {
			sourceTypes[sourceID] = sources[sourceID].sourceType
		}
		for _, sourceID := range newSourceIDs {
			sourceTypes[sourceID] = sources[sourceID].sourceType
		}
		config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
		if err != nil {
			return err
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, target.sourceType))
			revision = 0
		}
		merged := make([]ReferenceSlot, 0, len(config.References)+len(edgeSourceIDs)+len(newSourceIDs))
		slotted := make(map[string]struct{}, len(config.References))
		for _, slot := range config.References {
			if slot.Kind == "node_reference" {
				if _, duplicate := slotted[slot.SourceNodeID]; duplicate {
					continue
				}
				slotted[slot.SourceNodeID] = struct{}{}
			}
			merged = append(merged, slot)
		}
		appendWire := func(sourceID string) {
			config.References = merged
			merged = append(merged, ReferenceSlot{
				ID:           newReferenceSlotID(),
				Kind:         "node_reference",
				SourceNodeID: sourceID,
				Role:         service.referenceRole(ctx, target.sourceType, config, sourceTypes[sourceID]),
			})
		}
		for _, sourceID := range edgeSourceIDs {
			if _, ok := slotted[sourceID]; ok {
				continue
			}
			slotted[sourceID] = struct{}{}
			appendWire(sourceID)
		}
		for _, sourceID := range newSourceIDs {
			appendWire(sourceID)
		}
		config.References = merged

		record := Node{ID: targetID, ProjectID: target.projectID, Type: target.sourceType}
		for _, slot := range merged {
			if slot.Kind != "node_reference" {
				continue
			}
			record.NodeReferences = append(record.NodeReferences, NodeReference{
				SourceNodeID: slot.SourceNodeID,
				SourceType:   sourceTypes[slot.SourceNodeID],
			})
		}
		service.normalizeDedicatedImageRoleOrder(ctx, record, &config, nil)
		configStatements, err := nodeConfigStatements(targetID, config, revision+1)
		if err != nil {
			return err
		}
		statements := make([]sqlite.Statement, 0, len(newSourceIDs)+len(configStatements))
		for _, sourceID := range newSourceIDs {
			statements = append(statements, sqlite.Statement{
				SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
				Args: []any{sourceID, targetID},
			})
		}
		statements = append(statements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(target.projectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		addedSourceIDs = newSourceIDs
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	if len(addedSourceIDs) > 0 {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return projectID, addedSourceIDs, nil
}

func (service *Service) RemoveNodeReferences(ctx context.Context, sourceIDs []string, targetID string) error {
	_, _, err := service.RemoveNodeReferencesCaptured(ctx, sourceIDs, targetID)
	return err
}

func (service *Service) RemoveNodeReferencesCaptured(ctx context.Context, sourceIDs []string, targetID string) (projectID string, removedRefs []DeletedReferenceSnapshot, err error) {
	removedRefs = []DeletedReferenceSnapshot{}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		uniqueSourceIDs := uniqueNodeIDs(sourceIDs)
		if len(uniqueSourceIDs) == 0 {
			return nil
		}
		links, err := service.queryNodeReferences(ctx, []string{targetID})
		if err != nil {
			return err
		}
		existing := make(map[string]struct{}, len(links))
		for _, link := range links {
			if link.targetNodeID == targetID {
				existing[link.sourceNodeID] = struct{}{}
			}
		}
		deleteIDs := make([]string, 0, len(uniqueSourceIDs))
		deleteSet := make(map[string]struct{}, len(uniqueSourceIDs))
		for _, sourceID := range uniqueSourceIDs {
			if _, ok := existing[sourceID]; ok {
				deleteIDs = append(deleteIDs, sourceID)
				deleteSet[sourceID] = struct{}{}
			}
		}
		if len(deleteIDs) == 0 {
			return nil
		}
		target, err := service.GetNode(ctx, targetID)
		if err != nil {
			return err
		}
		projectID = target.ProjectID
		args := make([]any, 0, len(deleteIDs)+1)
		args = append(args, targetID)
		for _, sourceID := range deleteIDs {
			args = append(args, sourceID)
		}
		statements := []sqlite.Statement{{
			SQL:  "DELETE FROM node_references WHERE target_node_id=? AND source_node_id IN (" + platform.SQLPlaceholders(len(deleteIDs)) + ")",
			Args: args,
		}}
		config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
		if err != nil {
			return err
		}
		captured := make(map[string]struct{}, len(deleteIDs))
		capturedRefs := make([]DeletedReferenceSnapshot, 0, len(deleteIDs))
		if exists {
			kept := make([]ReferenceSlot, 0, len(config.References))
			for slotIndex, slot := range config.References {
				if slot.Kind == "node_reference" {
					if _, remove := deleteSet[slot.SourceNodeID]; remove {
						role := slot.Role
						if role == "" {
							role = "reference"
						}
						capturedRefs = append(capturedRefs, DeletedReferenceSnapshot{
							SourceNodeID: slot.SourceNodeID,
							TargetNodeID: targetID,
							Role:         role,
							SlotIndex:    slotIndex,
							SlotID:       slot.ID,
						})
						captured[slot.SourceNodeID] = struct{}{}
						continue
					}
				}
				kept = append(kept, slot)
			}
			config.References = kept
			service.normalizeDedicatedImageRoleOrder(ctx, target, &config, nil)
			configStatements, err := nodeConfigStatements(targetID, config, revision+1)
			if err != nil {
				return err
			}
			statements = append(statements, configStatements...)
		}
		for _, sourceID := range deleteIDs {
			if _, ok := captured[sourceID]; ok {
				continue
			}
			capturedRefs = append(capturedRefs, DeletedReferenceSnapshot{
				SourceNodeID: sourceID,
				TargetNodeID: targetID,
				Role:         "reference",
				SlotIndex:    -1,
			})
		}
		statements = append(statements, platform.TouchProjectStatement(target.ProjectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		removedRefs = capturedRefs
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	if len(removedRefs) > 0 && service.changes != nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return projectID, removedRefs, nil
}

func (service *Service) RemoveNodeReferenceCaptured(ctx context.Context, sourceID, targetID string) (projectID string, removedRef DeletedReferenceSnapshot, removed bool, err error) {
	return service.removeNodeReferenceCaptured(ctx, sourceID, targetID, "")
}

// 外部重建同向连线会分配新槽位身份，撤销重做按期望 SlotID 校验避免误删后续新连线
func (service *Service) RemoveNodeReferenceCapturedIfSlotMatches(
	ctx context.Context, sourceID, targetID, expectedSlotID string,
) (projectID string, removedRef DeletedReferenceSnapshot, removed bool, err error) {
	return service.removeNodeReferenceCaptured(ctx, sourceID, targetID, expectedSlotID)
}

func (service *Service) removeNodeReferenceCaptured(
	ctx context.Context, sourceID, targetID, expectedSlotID string,
) (projectID string, removedRef DeletedReferenceSnapshot, removed bool, err error) {
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, "SELECT 1 FROM node_references WHERE source_node_id=? AND target_node_id=?", sourceID, targetID)
		if err != nil {
			return err
		}
		if len(rows.Values) == 0 {
			return nil
		}
		target, err := service.GetNode(ctx, targetID)
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{{
			SQL:  "DELETE FROM node_references WHERE source_node_id=? AND target_node_id=?",
			Args: []any{sourceID, targetID},
		}}
		role := "reference"
		slotIndex := -1
		slotID := ""
		config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
		if err != nil {
			return err
		}
		if exists {
			filtered := make([]ReferenceSlot, 0, len(config.References))
			for idx, slot := range config.References {
				if slot.Kind == "node_reference" && slot.SourceNodeID == sourceID {
					if expectedSlotID != "" && slot.ID != expectedSlotID {
						return nil
					}
					if slot.Role != "" {
						role = slot.Role
					}
					slotIndex = idx
					slotID = slot.ID
					continue
				}
				filtered = append(filtered, slot)
			}
			config.References = filtered
			service.normalizeDedicatedImageRoleOrder(ctx, target, &config, nil)
			configStatements, err := nodeConfigStatements(targetID, config, revision+1)
			if err != nil {
				return err
			}
			statements = append(statements, configStatements...)
		}
		statements = append(statements, platform.TouchProjectStatement(target.ProjectID, time.Now().UnixMilli()))
		if _, err = service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		projectID = target.ProjectID
		removedRef = DeletedReferenceSnapshot{
			SourceNodeID: sourceID,
			TargetNodeID: targetID,
			Role:         role,
			SlotIndex:    slotIndex,
			SlotID:       slotID,
		}
		removed = true
		return nil
	})
	if err == nil && removed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return projectID, removedRef, removed, err
}

func (service *Service) normalizeDedicatedImageRoleOrder(ctx context.Context, record Node, config *storedNodeConfig, knownAssets map[string]asset.Asset) {
	if service.catalog == nil || config.ProviderID == "" || config.ModelID == "" {
		return
	}
	resolved, ok, err := service.resolveConfigModel(ctx, record.Type, config.ProviderID, config.ModelID)
	if err != nil || !ok {
		return
	}
	mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode)
	if !ok {
		return
	}
	if len(dedicatedImageRoleOrder(mode)) == 0 {
		return
	}
	sourceKinds := make(map[string]string, len(record.NodeReferences))
	for _, reference := range record.NodeReferences {
		sourceKinds[reference.SourceNodeID] = reference.SourceType
	}
	kinds := make([]string, len(config.References))
	for index, slot := range config.References {
		kind := ""
		switch slot.Kind {
		case "node_reference":
			kind = sourceKinds[slot.SourceNodeID]
		case "independent_asset":
			assetRecord, known := knownAssets[slot.AssetID]
			if !known {
				var lookupErr error
				if assetRecord, lookupErr = service.assets.GetAsset(ctx, slot.AssetID); lookupErr != nil {
					break
				}
			}
			kind = assetRecord.Kind
		}
		kinds[index] = kind
	}
	config.References = applyDedicatedImageRoleOrder(config.References, kinds, mode)
}
