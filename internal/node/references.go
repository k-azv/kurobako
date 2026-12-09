package node

import (
	"context"
	"fmt"
	"slices"
	"sort"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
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
			return fmt.Errorf("node: incompatible reference")
		}
		config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
		if err != nil {
			return err
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, target.Type))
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
				Kind:         "node_reference",
				SourceNodeID: sourceID,
				Role:         role,
			})
		}
		service.normalizeDedicatedImageRoleOrder(ctx, target, &config, nil)
		draftStatements, err := nodeConfigStatements(targetID, config, revision+1)
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{
			{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{sourceID, targetID}},
		}
		if _, err = service.store.Transaction(ctx, append(statements, draftStatements...)); err != nil {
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

func (service *Service) referenceRole(ctx context.Context, targetType string, config nodeConfig, sourceType string) string {
	const fallback = "reference"
	if service.catalog == nil || config.ProviderID == "" || config.ModelID == "" {
		return fallback
	}
	model, err := service.catalog.ResolveProviderModel(ctx, config.ProviderID, config.ModelID, targetType)
	if err != nil {
		return fallback
	}
	mode, ok := referenceInputMode(model, config.InputMode)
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

func (service *Service) RemoveNodeReferenceCaptured(ctx context.Context, sourceID, targetID string) (projectID string, removedRef DeletedReferenceSnapshot, removed bool, err error) {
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
		config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
		if err != nil {
			return err
		}
		if exists {
			filtered := make([]ReferenceSlot, 0, len(config.References))
			for idx, slot := range config.References {
				if slot.Kind == "node_reference" && slot.SourceNodeID == sourceID {
					if slot.Role != "" {
						role = slot.Role
					}
					slotIndex = idx
					continue
				}
				filtered = append(filtered, slot)
			}
			config.References = filtered
			service.normalizeDedicatedImageRoleOrder(ctx, target, &config, nil)
			draftStatements, err := nodeConfigStatements(targetID, config, revision+1)
			if err != nil {
				return err
			}
			statements = append(statements, draftStatements...)
		}
		if _, err = service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		projectID = target.ProjectID
		removedRef = DeletedReferenceSnapshot{
			SourceNodeID: sourceID,
			TargetNodeID: targetID,
			Role:         role,
			SlotIndex:    slotIndex,
		}
		removed = true
		return nil
	})
	if err == nil && removed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return projectID, removedRef, removed, err
}

func (service *Service) normalizeDedicatedImageRoleOrder(ctx context.Context, record Node, config *nodeConfig, knownAssets map[string]asset.Asset) {
	if service.catalog == nil || config.ProviderID == "" || config.ModelID == "" {
		return
	}
	model, err := service.catalog.ResolveProviderModel(ctx, config.ProviderID, config.ModelID, record.Type)
	if err != nil {
		return
	}
	mode, ok := referenceInputMode(model, config.InputMode)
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
