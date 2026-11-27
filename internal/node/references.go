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

func exceedsDraftRoleMax(role string, roleCounts map[string]int, rules map[string]generation.RoleRule) bool {
	rule, ok := rules[role]
	return ok && rule.Max > 0 && roleCounts[role]+1 > rule.Max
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
			if assetRecord, lookupErr := service.assets.GetAsset(ctx, slot.AssetID); lookupErr == nil {
				kind = assetRecord.Kind
			}
		}
		kinds[index] = kind
	}
	config.References = applyDedicatedImageRoleOrder(config.References, kinds, mode)
}

func applyDedicatedImageRoleOrder(references []ReferenceSlot, kinds []string, mode generation.InputMode) []ReferenceSlot {
	remapped := cloneReferenceSlots(references)
	roles := dedicatedImageRoleOrder(mode)
	if len(roles) == 0 {
		return remapped
	}
	capacity := len(roles)
	if limit, hasLimit := mode.Limits["image"]; hasLimit && limit < capacity {
		capacity = limit
	}
	imageIndex := 0
	for index := range remapped {
		kind := ""
		if index < len(kinds) {
			kind = kinds[index]
		}
		if kind != "image" {
			continue
		}
		remapped[index].Role = "reference"
		if imageIndex < capacity {
			remapped[index].Role = roles[imageIndex]
		}
		imageIndex++
	}
	return remapped
}

func remapReferencesForMode(references []ReferenceSlot, kinds []string, mode generation.InputMode) []ReferenceSlot {
	if len(dedicatedImageRoleOrder(mode)) > 0 {
		return applyDedicatedImageRoleOrder(references, kinds, mode)
	}
	assigned := make([]bool, len(references))
	assignedRoles := make([]string, len(references))
	roleCounts := map[string]int{}
	roles := make([]string, 0, len(mode.Roles))
	for role := range mode.Roles {
		roles = append(roles, role)
	}
	slices.Sort(roles)
	for index, slot := range references {
		if index >= len(kinds) {
			continue
		}
		kind := kinds[index]
		if kind == "" || slot.Role == "" || !canAssignDraftRole(slot.Role, kind, mode, roleCounts) {
			continue
		}
		assigned[index] = true
		assignedRoles[index] = slot.Role
		roleCounts[slot.Role]++
	}
	for pass := 0; pass < 2; pass++ {
		requiredPass := pass == 0
		for index := range references {
			if index >= len(kinds) || kinds[index] == "" || assigned[index] {
				continue
			}
			for _, candidate := range roles {
				rule := mode.RoleRules[candidate]
				if requiredPass {
					if roleCounts[candidate] >= rule.Min {
						continue
					}
				} else if rule.Min > 0 && roleCounts[candidate] < rule.Min {
					continue
				}
				if !canAssignDraftRole(candidate, kinds[index], mode, roleCounts) {
					continue
				}
				assigned[index] = true
				assignedRoles[index] = candidate
				roleCounts[candidate]++
				break
			}
		}
	}
	remapped := cloneReferenceSlots(references)
	for index := range remapped {
		if assigned[index] {
			remapped[index].Role = assignedRoles[index]
		}
	}
	return remapped
}

func canAssignDraftRole(role, kind string, mode generation.InputMode, roleCounts map[string]int) bool {
	roleKnown, kindCompatible := draftRoleCompatible(role, kind, mode, true)
	if !roleKnown || !kindCompatible {
		return false
	}
	if exceedsDraftRoleMax(role, roleCounts, mode.RoleRules) {
		return false
	}
	return !referenceRoleExclusive(role, roleCounts, mode.RoleRules)
}

func draftRoleCompatible(role, kind string, mode generation.InputMode, enforceRuleKinds bool) (roleKnown, kindCompatible bool) {
	kinds, ok := mode.Roles[role]
	if !ok {
		return false, false
	}
	if !slices.Contains(kinds, kind) {
		return true, false
	}
	if enforceRuleKinds {
		if rule, ok := mode.RoleRules[role]; ok && !slices.Contains(rule.Kinds, kind) {
			return true, false
		}
	}
	return true, true
}

func countInputsByRoleAndKind(inputs []generation.Input, defaultEmptyRole string) (map[string]int, map[string]int) {
	roleCounts := map[string]int{}
	kindCounts := map[string]int{}
	for _, input := range inputs {
		role := input.Role
		if role == "" {
			role = defaultEmptyRole
		}
		if role != "" {
			roleCounts[role]++
		}
		if input.Kind != "" {
			kindCounts[input.Kind]++
		}
	}
	return roleCounts, kindCounts
}

// buildDraftReferenceAdmission summarizes the base admission facts for the
// media kinds shared by every generation input mode.
func buildDraftReferenceAdmission(mode generation.InputMode, inputs []generation.Input) DraftReferenceAdmission {
	acceptedSet := map[string]bool{}
	for _, kinds := range mode.Roles {
		for _, kind := range kinds {
			acceptedSet[kind] = true
		}
	}
	roleCounts, kindCounts := countInputsByRoleAndKind(inputs, "")
	roles := make([]string, 0, len(mode.Roles))
	for role := range mode.Roles {
		roles = append(roles, role)
	}
	slices.Sort(roles)
	kinds := map[string]DraftReferenceKindAdmission{}
	for _, kind := range []string{"image", "video", "audio"} {
		kindAdmission := DraftReferenceKindAdmission{
			Accepted: acceptedSet[kind],
			Used:     kindCounts[kind],
		}
		if limit, hasLimit := mode.Limits[kind]; hasLimit {
			kindAdmission.HasLimit = true
			kindAdmission.Limit = limit
		}
		if kindAdmission.Accepted {
			for _, candidate := range roles {
				if canAssignDraftRole(candidate, kind, mode, roleCounts) {
					kindAdmission.DefaultRole = candidate
					break
				}
			}
			kindAdmission.RoleAvailable = kindAdmission.DefaultRole != ""
		}
		kinds[kind] = kindAdmission
	}
	return DraftReferenceAdmission{Ready: true, Kinds: kinds}
}

// evaluateReferenceAdmission applies the shared rejection order used by every
// reference admission path.
func evaluateReferenceAdmission(admission DraftReferenceAdmission, kind string, reservedCount int) DraftReferenceAdmissionResult {
	if !admission.Ready {
		return DraftReferenceAdmissionResult{Allowed: false, Reason: "节点草稿尚未加载"}
	}
	kindAdmission, ok := admission.Kinds[kind]
	if !ok || !kindAdmission.Accepted {
		return DraftReferenceAdmissionResult{Allowed: false, Reason: "当前输入模式不接受该媒体类型"}
	}
	if reservedCount < 0 {
		reservedCount = 0
	}
	if kindAdmission.HasLimit && kindAdmission.Used+reservedCount+1 > kindAdmission.Limit {
		return DraftReferenceAdmissionResult{
			Allowed: false,
			Reason:  fmt.Sprintf("该输入模式最多支持 %d 个%s参考", kindAdmission.Limit, referenceKindLabel(kind)),
		}
	}
	if !kindAdmission.RoleAvailable || kindAdmission.DefaultRole == "" {
		return DraftReferenceAdmissionResult{Allowed: false, Reason: "没有可用的参考角色"}
	}
	return DraftReferenceAdmissionResult{Allowed: true, Role: kindAdmission.DefaultRole}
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
