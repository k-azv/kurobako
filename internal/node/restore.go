package node

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"sort"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type RestoreNodesResult struct {
	RestoredNodeIDs       []string `json:"restored_node_ids"`
	UpdatedNodeIDs        []string `json:"updated_node_ids"`
	SkippedAssetCount     int      `json:"skipped_asset_count"`
	SkippedVersionCount   int      `json:"skipped_version_count"`
	SkippedReferenceCount int      `json:"skipped_reference_count"`
	SkippedNodeCount      int      `json:"skipped_node_count"`
}

var ErrRestoreMediaDeleted = errors.New("素材已删除，无法撤销")

type restoreCandidate struct {
	snapshot             DeletedNodeSnapshot
	config               storedNodeConfig
	hasConfig            bool
	revision             int
	currentAssetID       string
	versions             []generation.VersionRow
	restorable           bool
	needsIncomingEdge    bool
	everHeldMedia        bool
	independentCount     int
	survivingIndependent int
}

type restoreAsset struct {
	projectID string
	kind      string
}

func versionRowFromNodeVersion(version NodeVersion, projectID, nodeID string) generation.VersionRow {
	return generation.VersionRow{
		ID:            version.ID,
		ProjectID:     projectID,
		NodeID:        nodeID,
		TaskID:        version.TaskID,
		VersionNumber: version.VersionNumber,
		OutputAssetID: version.OutputAssetID,
		CreatedAt:     version.CreatedAt,
	}
}

func (service *Service) RestoreNodesStatements(ctx context.Context, projectID string, snapshots []DeletedNodeSnapshot, references []DeletedReferenceSnapshot) (statements []sqlite.Statement, result RestoreNodesResult, err error) {
	result = RestoreNodesResult{
		RestoredNodeIDs: []string{},
		UpdatedNodeIDs:  []string{},
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if len(snapshots) == 0 && len(references) == 0 {
			return nil
		}
		seen := make(map[string]bool, len(snapshots))
		assetIDs := []string{}
		for _, snapshot := range snapshots {
			if snapshot.Node.ID == "" {
				return fmt.Errorf("node: restore node id is required")
			}
			if seen[snapshot.Node.ID] {
				return fmt.Errorf("node: duplicate restore node: %s", snapshot.Node.ID)
			}
			seen[snapshot.Node.ID] = true
			if snapshot.Node.ProjectID != projectID {
				return fmt.Errorf("node: restore node belongs to another project")
			}
			if _, ok := rules[snapshot.Node.Type]; !ok {
				return fmt.Errorf("node: invalid type")
			}
			rows, err := service.store.Query(ctx, "SELECT 1 FROM nodes WHERE id=?", snapshot.Node.ID)
			if err != nil {
				return err
			}
			if len(rows.Values) > 0 {
				return fmt.Errorf("node: node already exists: %s", snapshot.Node.ID)
			}
			assetIDs = append(assetIDs, snapshot.Node.CurrentAssetID)
			for _, version := range snapshot.Versions {
				if version.NodeID != "" && version.NodeID != snapshot.Node.ID {
					return fmt.Errorf("node: generation version belongs to another node")
				}
				if version.ProjectID != "" && version.ProjectID != projectID {
					return fmt.Errorf("node: generation version belongs to another project")
				}
				assetIDs = append(assetIDs, version.OutputAssetID)
			}
			if snapshot.Node.Config != nil {
				for _, slot := range snapshot.Node.Config.References {
					if slot.Kind == "independent_asset" {
						assetIDs = append(assetIDs, slot.AssetID)
					}
				}
			}
		}

		assets, err := service.restoreAssets(ctx, assetIDs)
		if err != nil {
			return err
		}
		existingNodes := map[string]string{}
		rows, err := service.store.Query(ctx, "SELECT id,type FROM nodes WHERE project_id=?", projectID)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			id, idOK := row[0].(string)
			kind, kindOK := row[1].(string)
			if !idOK || !kindOK {
				return fmt.Errorf("node: stored project node has unexpected column types")
			}
			existingNodes[id] = kind
		}

		candidates := make([]*restoreCandidate, 0, len(snapshots))
		for _, snapshot := range snapshots {
			candidate := &restoreCandidate{
				snapshot:   snapshot,
				restorable: false,
			}
			rule := rules[snapshot.Node.Type]
			if snapshot.Node.CurrentAssetID != "" {
				if state, ok := assets[snapshot.Node.CurrentAssetID]; ok &&
					state.projectID == projectID && state.kind == rule.ContentKind {
					candidate.currentAssetID = snapshot.Node.CurrentAssetID
				} else {
					result.SkippedAssetCount++
				}
			}
			for _, version := range snapshot.Versions {
				state, ok := assets[version.OutputAssetID]
				if !ok || state.projectID != projectID || state.kind != rule.ContentKind {
					result.SkippedVersionCount++
					continue
				}
				candidate.versions = append(candidate.versions,
					versionRowFromNodeVersion(version, projectID, snapshot.Node.ID))
			}
			if snapshot.Node.Config != nil {
				candidate.hasConfig = true
				candidate.config = storedConfigFromNodeConfig(*snapshot.Node.Config)
				candidate.revision = snapshot.Node.Config.Revision
				if candidate.revision < 1 {
					candidate.revision = 1
				}
				filtered := make([]ReferenceSlot, 0, len(candidate.config.References))
				for _, slot := range candidate.config.References {
					if slot.Kind != "independent_asset" {
						filtered = append(filtered, slot)
						continue
					}
					candidate.independentCount++
					state, ok := assets[slot.AssetID]
					if !ok || state.projectID != projectID || state.kind == "text" {
						result.SkippedAssetCount++
						continue
					}
					candidate.survivingIndependent++
					filtered = append(filtered, slot)
				}
				candidate.config.References = filtered
			}
			candidate.everHeldMedia = snapshot.Node.CurrentAssetID != "" ||
				len(snapshot.Versions) > 0 || candidate.independentCount > 0

			switch {
			case snapshot.Node.Type == "text":
				candidate.restorable = true
			case !candidate.everHeldMedia:
				candidate.restorable = true
			case candidate.currentAssetID != "" || len(candidate.versions) > 0 || candidate.survivingIndependent > 0:
				candidate.restorable = true
			case candidate.hasConfig && service.restorableConfig(ctx, candidate):
				candidate.restorable = true
			default:
				candidate.needsIncomingEdge = true
			}
			candidates = append(candidates, candidate)
		}

		restorable := map[string]bool{}
		for _, candidate := range candidates {
			if candidate.restorable {
				restorable[candidate.snapshot.Node.ID] = true
			}
		}
		changed := true
		for changed {
			changed = false
			for _, candidate := range candidates {
				if candidate.restorable || !candidate.needsIncomingEdge {
					continue
				}
				for _, reference := range references {
					if reference.TargetNodeID != candidate.snapshot.Node.ID {
						continue
					}
					if existingNodes[reference.SourceNodeID] != "" || restorable[reference.SourceNodeID] {
						candidate.restorable = true
						restorable[candidate.snapshot.Node.ID] = true
						changed = true
						break
					}
				}
			}
		}

		finalNodes := map[string]bool{}
		for id := range existingNodes {
			finalNodes[id] = true
		}
		for _, candidate := range candidates {
			if !candidate.restorable {
				result.SkippedNodeCount++
				continue
			}
			result.RestoredNodeIDs = append(result.RestoredNodeIDs, candidate.snapshot.Node.ID)
			finalNodes[candidate.snapshot.Node.ID] = true
		}
		if len(result.RestoredNodeIDs) == 0 && result.SkippedNodeCount > 0 {
			return ErrRestoreMediaDeleted
		}

		survivingReferences := make([]DeletedReferenceSnapshot, 0, len(references))
		seenReferences := map[string]bool{}
		for _, reference := range references {
			if reference.SourceNodeID == "" || reference.TargetNodeID == "" ||
				reference.SourceNodeID == reference.TargetNodeID ||
				!finalNodes[reference.SourceNodeID] || !finalNodes[reference.TargetNodeID] {
				result.SkippedReferenceCount++
				continue
			}
			key := reference.SourceNodeID + "\x00" + reference.TargetNodeID
			if seenReferences[key] {
				continue
			}
			seenReferences[key] = true
			survivingReferences = append(survivingReferences, reference)
		}
		edgesByTarget := map[string][]DeletedReferenceSnapshot{}
		for _, reference := range survivingReferences {
			edgesByTarget[reference.TargetNodeID] = append(edgesByTarget[reference.TargetNodeID], reference)
		}
		for _, candidate := range candidates {
			if !candidate.restorable || !candidate.hasConfig {
				continue
			}
			filtered := make([]ReferenceSlot, 0, len(candidate.config.References)+len(edgesByTarget[candidate.snapshot.Node.ID]))
			presentSources := map[string]bool{}
			for _, slot := range candidate.config.References {
				if slot.Kind != "node_reference" {
					filtered = append(filtered, slot)
					continue
				}
				restored := false
				for _, reference := range edgesByTarget[candidate.snapshot.Node.ID] {
					if reference.SourceNodeID == slot.SourceNodeID {
						restored = true
						break
					}
				}
				if !restored {
					continue
				}
				presentSources[slot.SourceNodeID] = true
				filtered = append(filtered, slot)
			}
			for _, reference := range edgesByTarget[candidate.snapshot.Node.ID] {
				if presentSources[reference.SourceNodeID] {
					continue
				}
				role := reference.Role
				if role == "" {
					role = "reference"
				}
				slotID := reference.SlotID
				if slotID == "" {
					slotID = newReferenceSlotID()
				}
				filtered = append(filtered, ReferenceSlot{
					ID: slotID, Kind: "node_reference", SourceNodeID: reference.SourceNodeID, Role: role,
				})
				presentSources[reference.SourceNodeID] = true
			}
			candidate.config.References = ensureReferenceSlotIDs(filtered)
		}

		nodeStatements := make([]sqlite.Statement, 0, len(candidates)*4)
		selectedUpdates := make([]sqlite.Statement, 0, len(candidates))
		versionRows := []generation.VersionRow{}
		for _, candidate := range candidates {
			if !candidate.restorable {
				continue
			}
			nodeRecord := candidate.snapshot.Node
			nodeStatements = append(nodeStatements, sqlite.Statement{
				SQL: `INSERT INTO nodes(
					id,project_id,type,name,name_is_auto,type_locked,
					current_asset_id,selected_version_id,next_version_number
				) VALUES(?,?,?,?,?,?,NULLIF(?,''),NULL,?)`,
				Args: []any{
					nodeRecord.ID, projectID, nodeRecord.Type, nodeRecord.Name,
					nodeRecord.NameIsAuto, nodeRecord.TypeLocked,
					candidate.currentAssetID, nodeRecord.NextVersionNumber,
				},
			})
			versionRows = append(versionRows, candidate.versions...)
			if nodeRecord.SelectedVersionID != "" && candidate.currentAssetID != "" {
				for _, version := range candidate.versions {
					if version.ID == nodeRecord.SelectedVersionID &&
						version.OutputAssetID == candidate.currentAssetID {
						selectedUpdates = append(selectedUpdates, sqlite.Statement{
							SQL:  "UPDATE nodes SET selected_version_id=? WHERE id=?",
							Args: []any{version.ID, nodeRecord.ID},
						})
						break
					}
				}
			}
		}
		versionStatements, err := generation.RestoreVersionStatements(ctx, service.store, versionRows)
		if err != nil {
			return err
		}
		configStatements := make([]sqlite.Statement, 0, len(candidates))
		for _, candidate := range candidates {
			if !candidate.restorable || !candidate.hasConfig {
				continue
			}
			encodedStatements, err := nodeConfigStatements(candidate.snapshot.Node.ID, candidate.config, candidate.revision)
			if err != nil {
				return err
			}
			configStatements = append(configStatements, encodedStatements...)
		}

		finalNodeKinds := make(map[string]string, len(existingNodes)+len(candidates))
		for id, kind := range existingNodes {
			finalNodeKinds[id] = kind
		}
		for _, candidate := range candidates {
			if candidate.restorable {
				finalNodeKinds[candidate.snapshot.Node.ID] = candidate.snapshot.Node.Type
			}
		}

		existingTargets := map[string][]DeletedReferenceSnapshot{}
		acceptedReferences := make([]DeletedReferenceSnapshot, 0, len(survivingReferences))
		for _, reference := range survivingReferences {
			if restorable[reference.TargetNodeID] {
				acceptedReferences = append(acceptedReferences, reference)
				continue
			}
			existingTargets[reference.TargetNodeID] = append(existingTargets[reference.TargetNodeID], reference)
		}
		targetIDs := make([]string, 0, len(existingTargets))
		for targetID := range existingTargets {
			targetIDs = append(targetIDs, targetID)
		}
		sort.Strings(targetIDs)
		updatedStatements := make([]sqlite.Statement, 0, len(targetIDs))
		for _, targetID := range targetIDs {
			targetKind, targetExists := existingNodes[targetID]
			if !targetExists {
				result.SkippedReferenceCount += len(existingTargets[targetID])
				continue
			}
			config, revision, exists, err := service.loadNodeConfig(ctx, targetID)
			if err != nil {
				return err
			}
			if !exists {
				config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, targetKind))
				revision = 0
			}
			currentRefs, err := service.listNodeReferences(ctx, targetID)
			if err != nil {
				return err
			}
			present := map[string]bool{}
			for _, existingRef := range currentRefs {
				present[existingRef.SourceNodeID] = true
			}
			for _, slot := range config.References {
				if slot.Kind == "node_reference" {
					present[slot.SourceNodeID] = true
				}
			}

			var (
				checkMode  bool
				activeMode generation.InputMode
				roleCounts map[string]int
				kindCounts map[string]int
			)
			model, resolved, err := service.resolveConfigModel(ctx, targetKind, config.ProviderID, config.ModelID)
			if err != nil {
				return err
			}
			if resolved {
				if mode, ok := referenceInputMode(model, config.InputMode); ok {
					checkMode = true
					activeMode = mode
					roleCounts, kindCounts = service.countConfigReferences(ctx, Node{
						ID:             targetID,
						ProjectID:      projectID,
						Type:           targetKind,
						NodeReferences: currentRefs,
					}, config)
				}
			}

			pending := append([]DeletedReferenceSnapshot(nil), existingTargets[targetID]...)
			sort.SliceStable(pending, func(left, right int) bool {
				if pending[left].SlotIndex == pending[right].SlotIndex {
					return pending[left].SourceNodeID < pending[right].SourceNodeID
				}
				return pending[left].SlotIndex < pending[right].SlotIndex
			})
			added := false
			for _, reference := range pending {
				if present[reference.SourceNodeID] {
					continue
				}
				role := reference.Role
				if role == "" {
					role = "reference"
				}
				sourceKind := finalNodeKinds[reference.SourceNodeID]
				// 恢复连线时按目标节点当前模型、输入模式与已占槽位校验容量与角色冲突，冲突项跳过不写入
				if checkMode && sourceKind != "" {
					if limit, hasLimit := activeMode.Limits[sourceKind]; hasLimit && kindCounts[sourceKind]+1 > limit {
						result.SkippedReferenceCount++
						continue
					}
					if activeMode.MaxTotalMedia > 0 && isReferenceMediaKind(sourceKind) &&
						kindCounts["image"]+kindCounts["video"]+kindCounts["audio"]+1 > activeMode.MaxTotalMedia {
						result.SkippedReferenceCount++
						continue
					}
					if !canAssignConfigRole(role, sourceKind, activeMode, roleCounts) {
						result.SkippedReferenceCount++
						continue
					}
					roleCounts[role]++
					kindCounts[sourceKind]++
				}
				slotIndex := reference.SlotIndex
				if slotIndex < 0 {
					slotIndex = 0
				}
				if slotIndex > len(config.References) {
					slotIndex = len(config.References)
				}
				slotID := allocateUniqueReferenceSlotID(config.References, reference.SlotID, -1)
				config.References = append(config.References, ReferenceSlot{})
				copy(config.References[slotIndex+1:], config.References[slotIndex:])
				config.References[slotIndex] = ReferenceSlot{
					ID: slotID, Kind: "node_reference", SourceNodeID: reference.SourceNodeID, Role: role,
				}
				config.References = ensureReferenceSlotIDs(config.References)
				present[reference.SourceNodeID] = true
				acceptedReferences = append(acceptedReferences, reference)
				added = true
			}
			if !added {
				continue
			}
			configStatements, err := nodeConfigStatements(targetID, config, revision+1)
			if err != nil {
				return err
			}
			updatedStatements = append(updatedStatements,
				configStatements...)
			result.UpdatedNodeIDs = append(result.UpdatedNodeIDs, targetID)
		}

		referenceStatements := make([]sqlite.Statement, 0, len(acceptedReferences))
		for _, reference := range acceptedReferences {
			referenceStatements = append(referenceStatements, sqlite.Statement{
				SQL: `INSERT INTO node_references(source_node_id,target_node_id)
					VALUES(?,?) ON CONFLICT DO NOTHING`,
				Args: []any{reference.SourceNodeID, reference.TargetNodeID},
			})
		}

		statements = append(statements, nodeStatements...)
		statements = append(statements, versionStatements...)
		statements = append(statements, selectedUpdates...)
		statements = append(statements, referenceStatements...)
		statements = append(statements, configStatements...)
		statements = append(statements, updatedStatements...)
		return nil
	})
	return statements, result, err
}

func (service *Service) restoreAssets(ctx context.Context, assetIDs []string) (map[string]restoreAsset, error) {
	assets := map[string]restoreAsset{}
	unique := uniqueStrings(assetIDs)
	if len(unique) == 0 {
		return assets, nil
	}
	summaries, err := service.assets.GetAssetSummaries(ctx, unique)
	if err != nil {
		return nil, err
	}
	for id, summary := range summaries {
		assets[id] = restoreAsset{projectID: summary.ProjectID, kind: summary.Kind}
	}
	return assets, nil
}

func (service *Service) restorableConfig(ctx context.Context, candidate *restoreCandidate) bool {
	config := candidate.config
	if len(config.Prompt) > 0 ||
		candidate.survivingIndependent > 0 ||
		len(config.ParamStash) > 0 {
		return true
	}
	if service.catalog == nil {
		return len(config.Params) > 0 && config.ProviderID != ""
	}
	model, err := service.catalog.ResolveProviderModel(ctx, config.ProviderID, config.ModelID, "")
	if err != nil {
		return len(config.Params) > 0 && config.ProviderID != ""
	}
	return !maps.Equal(config.Params, generation.DefaultParams(model, config.InputMode))
}

func uniqueStrings(values []string) []string {
	unique := make([]string, 0, len(values))
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		unique = append(unique, value)
	}
	return unique
}

func insertNodeStatement(nodeRecord Node) sqlite.Statement {
	nextVersion := nodeRecord.NextVersionNumber
	if nextVersion < 1 {
		nextVersion = 1
	}
	return sqlite.Statement{
		SQL: `INSERT INTO nodes(
			id,project_id,type,name,name_is_auto,type_locked,
			current_asset_id,selected_version_id,next_version_number
		) VALUES(?,?,?,?,?,?,NULLIF(?,''),
			CASE WHEN ?='' THEN NULL
				WHEN EXISTS(SELECT 1 FROM generation_versions WHERE id=? AND node_id=?)
				THEN ? ELSE NULL END,?)`,
		Args: []any{
			nodeRecord.ID, nodeRecord.ProjectID, nodeRecord.Type, nodeRecord.Name,
			nodeRecord.NameIsAuto, nodeRecord.TypeLocked,
			nodeRecord.CurrentAssetID, nodeRecord.SelectedVersionID,
			nodeRecord.SelectedVersionID, nodeRecord.SelectedVersionID,
			nodeRecord.SelectedVersionID, nextVersion,
		},
	}
}

func (service *Service) RestoreNode(ctx context.Context, nodeRecord Node) error {
	var result RestoreNodesResult
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		statements, restoreResult, err := service.RestoreNodesStatements(ctx, nodeRecord.ProjectID, []DeletedNodeSnapshot{{
			Node: nodeRecord,
		}}, nil)
		result = restoreResult
		if err != nil {
			return err
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err == nil && len(result.RestoredNodeIDs) > 0 {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeRecord.ID, Kind: "restored"})
	}
	return err
}
