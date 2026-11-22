package node

import (
	"context"
	"fmt"
	"slices"
	"sort"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) listNodeReferences(ctx context.Context, targetID string) ([]NodeReference, error) {
	rows, err := service.store.Query(ctx, `SELECT
		nodes.id,nodes.type,COALESCE(nodes.current_asset_id,'')
		FROM node_references
		JOIN nodes ON nodes.id=source_node_id
		WHERE target_node_id=? ORDER BY source_node_id`, targetID)
	if err != nil {
		return nil, err
	}
	references := []NodeReference{}
	for _, row := range rows.Values {
		references = append(references, NodeReference{
			SourceNodeID:   row[0].(string),
			SourceType:     row[1].(string),
			CurrentAssetID: row[2].(string),
		})
	}
	return references, nil
}

// AddNodeReference inserts one canvas wire and records the matching reference
// slot on the target draft inside the same transaction.
func (service *Service) AddNodeReference(ctx context.Context, sourceID, targetID string) error {
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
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
		config, revision, exists, err := service.loadDraftConfig(ctx, targetID)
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
		service.normalizeDedicatedImageRoleOrder(ctx, target, &config)
		encoded, err := encodeDraftConfig(config)
		if err != nil {
			return err
		}
		_, err = service.store.Transaction(ctx, []sqlite.Statement{
			{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{sourceID, targetID}},
			draftConfigStatement(targetID, encoded, revision+1),
		})
		return err
	})
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return err
}

func (service *Service) referenceRole(ctx context.Context, targetType string, config draftConfig, sourceType string) string {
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

func referenceInputMode(model generation.ModelCapabilities, modeID string) (generation.InputMode, bool) {
	for _, mode := range model.Modes {
		if mode.ID == modeID {
			return mode, true
		}
	}
	return generation.InputMode{}, false
}

func referenceRoleExclusive(role string, counts map[string]int, rules map[string]generation.RoleRule) bool {
	for occupied, count := range counts {
		if count == 0 || occupied == role {
			continue
		}
		if slices.Contains(rules[role].ExclusiveWith, occupied) ||
			slices.Contains(rules[occupied].ExclusiveWith, role) {
			return true
		}
	}
	return false
}

// RemoveNodeReference deletes one canvas wire and the matching target draft
// slot. Removing an absent wire is a successful no-op.
func (service *Service) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	removed := false
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, "SELECT 1 FROM node_references WHERE source_node_id=? AND target_node_id=?", sourceID, targetID)
		if err != nil {
			return err
		}
		if len(rows.Values) == 0 {
			return nil
		}
		removed = true
		statements := []sqlite.Statement{{
			SQL:  "DELETE FROM node_references WHERE source_node_id=? AND target_node_id=?",
			Args: []any{sourceID, targetID},
		}}
		config, revision, exists, err := service.loadDraftConfig(ctx, targetID)
		if err != nil {
			return err
		}
		if exists {
			filtered := make([]ReferenceSlot, 0, len(config.References))
			for _, slot := range config.References {
				if slot.Kind == "node_reference" && slot.SourceNodeID == sourceID {
					continue
				}
				filtered = append(filtered, slot)
			}
			config.References = filtered
			target, err := service.GetNode(ctx, targetID)
			if err != nil {
				return err
			}
			service.normalizeDedicatedImageRoleOrder(ctx, target, &config)
			encoded, err := encodeDraftConfig(config)
			if err != nil {
				return err
			}
			statements = append(statements, draftConfigStatement(targetID, encoded, revision+1))
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err == nil && removed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return err
}

func (service *Service) normalizeDedicatedImageRoleOrder(ctx context.Context, record Node, config *draftConfig) {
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
	roles := dedicatedImageRoleOrder(mode)
	if len(roles) == 0 {
		return
	}
	capacity := len(roles)
	if limit, hasLimit := mode.Limits["image"]; hasLimit && limit < capacity {
		capacity = limit
	}
	sourceKinds := make(map[string]string, len(record.NodeReferences))
	for _, reference := range record.NodeReferences {
		sourceKinds[reference.SourceNodeID] = reference.SourceType
	}
	imageIndex := 0
	for index := range config.References {
		slot := &config.References[index]
		kind := ""
		switch slot.Kind {
		case "node_reference":
			kind = sourceKinds[slot.SourceNodeID]
		case "independent_asset":
			assetRecord, lookupErr := service.assets.GetAsset(ctx, slot.AssetID)
			if lookupErr != nil {
				continue
			}
			kind = assetRecord.Kind
		}
		if kind != "image" {
			continue
		}
		slot.Role = "reference"
		if imageIndex < capacity {
			slot.Role = roles[imageIndex]
		}
		imageIndex++
	}
}

func dedicatedImageRoleOrder(mode generation.InputMode) []string {
	if slices.Contains(mode.Roles["reference"], "image") {
		return nil
	}
	roles := make([]string, 0, len(mode.Roles))
	for role, kinds := range mode.Roles {
		if role != "reference" && slices.Contains(kinds, "image") {
			roles = append(roles, role)
		}
	}
	preferred := []string{"first_frame", "last_frame"}
	ordered := make([]string, 0, len(roles))
	for _, role := range preferred {
		if slices.Contains(roles, role) {
			ordered = append(ordered, role)
		}
	}
	extras := make([]string, 0, len(roles))
	for _, role := range roles {
		if !slices.Contains(preferred, role) {
			extras = append(extras, role)
		}
	}
	sort.Strings(extras)
	return append(ordered, extras...)
}
