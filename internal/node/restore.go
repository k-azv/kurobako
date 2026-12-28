package node

import (
	"context"
	"fmt"
	"maps"
	"sort"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type RestoredNodeOutcomeBaseline struct {
	NodeID            string
	VersionIDs        []string
	SucceededTaskIDs  []string
	CurrentAssetID    string
	SelectedVersionID string
	TextBody          string
}

type RestoreNodesResult struct {
	RestoredNodeIDs       []string                      `json:"restored_node_ids"`
	UpdatedNodeIDs        []string                      `json:"updated_node_ids"`
	SkippedAssetCount     int                           `json:"skipped_asset_count"`
	SkippedVersionCount   int                           `json:"skipped_version_count"`
	SkippedReferenceCount int                           `json:"skipped_reference_count"`
	SkippedNodeCount      int                           `json:"skipped_node_count"`
	RestoredReferences    []DeletedReferenceSnapshot    `json:"-"`
	RestoredBaselines     []RestoredNodeOutcomeBaseline `json:"-"`
}

type RestoreNodesOptions struct {
	RequirePrimaryAsset bool
}

// EnsureNodesWritable 供 project 在撤销重做删除前先校验生成任务锁，避免在锁定期间误判成果漂移
func (service *Service) EnsureNodesWritable(ctx context.Context, nodeIDs []string) error {
	return generation.EnsureNodesWritable(ctx, service.store, nodeIDs)
}

// NodeOutcomeBaseline 在调用方写作用域内读取节点当前的版本、成功任务、内容与文本正文基线
func (service *Service) NodeOutcomeBaseline(ctx context.Context, nodeID string) (RestoredNodeOutcomeBaseline, error) {
	current, err := service.GetNode(ctx, nodeID)
	if err != nil {
		return RestoredNodeOutcomeBaseline{}, err
	}
	versionRows, err := generation.ListNodeVersionRows(ctx, service.store, nodeID)
	if err != nil {
		return RestoredNodeOutcomeBaseline{}, err
	}
	versionIDs := make([]string, 0, len(versionRows))
	for _, version := range versionRows {
		versionIDs = append(versionIDs, version.ID)
	}
	succeededTaskIDs, err := generation.ListNodeSucceededTaskIDs(ctx, service.store, nodeID)
	if err != nil {
		return RestoredNodeOutcomeBaseline{}, err
	}
	return RestoredNodeOutcomeBaseline{
		NodeID:            current.ID,
		VersionIDs:        versionIDs,
		SucceededTaskIDs:  succeededTaskIDs,
		CurrentAssetID:    current.CurrentAssetID,
		SelectedVersionID: current.SelectedVersionID,
		TextBody:          current.TextBody,
	}, nil
}

var ErrRestoreMediaDeleted = platform.NewAppError("restore_media_deleted", nil)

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
	designSheetCount     int
	survivingDesignSheet int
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
		BatchID:       version.BatchID,
		BatchIndex:    version.BatchIndex,
		VersionNumber: version.VersionNumber,
		OutputAssetID: version.OutputAssetID,
		CreatedAt:     version.CreatedAt,
	}
}

func (service *Service) RestoreNodesStatements(ctx context.Context, projectID string, snapshots []DeletedNodeSnapshot, references []DeletedReferenceSnapshot, options RestoreNodesOptions) (statements []sqlite.Statement, result RestoreNodesResult, err error) {
	result = RestoreNodesResult{
		RestoredNodeIDs:    []string{},
		UpdatedNodeIDs:     []string{},
		RestoredReferences: []DeletedReferenceSnapshot{},
		RestoredBaselines:  []RestoredNodeOutcomeBaseline{},
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if len(snapshots) == 0 && len(references) == 0 {
			return nil
		}
		seen := make(map[string]bool, len(snapshots))
		assetIDs := []string{}
		designSheetSlots := []ReferenceSlot{}
		for _, snapshot := range snapshots {
			if snapshot.Node.ID == "" {
				return platform.NewAppError("node_id_required", nil)
			}
			if seen[snapshot.Node.ID] {
				return platform.NewAppError("node_already_exists", nil)
			}
			seen[snapshot.Node.ID] = true
			if snapshot.Node.ProjectID != projectID {
				return platform.NewAppError("node_wrong_project", nil)
			}
			if _, ok := rules[snapshot.Node.Type]; !ok {
				return platform.NewAppError("invalid_node_type", nil)
			}
			rows, err := service.store.Query(ctx, "SELECT 1 FROM nodes WHERE id=?", snapshot.Node.ID)
			if err != nil {
				return err
			}
			if len(rows.Values) > 0 {
				return platform.NewAppError("node_already_exists", nil)
			}
			assetIDs = append(assetIDs, snapshot.Node.CurrentAssetID)
			for _, version := range snapshot.Versions {
				if version.NodeID != "" && version.NodeID != snapshot.Node.ID {
					return platform.NewAppError("version_not_found", nil)
				}
				if version.ProjectID != "" && version.ProjectID != projectID {
					return platform.NewAppError("version_metadata_wrong_project", nil)
				}
				assetIDs = append(assetIDs, version.OutputAssetID)
			}
			if snapshot.Node.Config != nil {
				for _, slot := range snapshot.Node.Config.References {
					if slot.Kind == "independent_asset" {
						assetIDs = append(assetIDs, slot.AssetID)
					} else if slot.Kind == "design_sheet" && slot.DesignSheetID != "" {
						designSheetSlots = append(designSheetSlots, slot)
					}
				}
			}
		}

		assets, err := service.restoreAssets(ctx, assetIDs)
		if err != nil {
			return err
		}
		designSheets, err := service.loadDesignSheetsForSlots(ctx, projectID, designSheetSlots)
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
				} else if options.RequirePrimaryAsset {
					// 主素材缺失的候选节点已确定跳过并计入 SkippedNodeCount，不再将其主素材或未恢复配置中的独立素材、版本重复计入跳过计数
					candidates = append(candidates, candidate)
					continue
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
					switch slot.Kind {
					case "independent_asset":
						candidate.independentCount++
						state, ok := assets[slot.AssetID]
						if !ok || state.projectID != projectID || state.kind == "text" {
							result.SkippedAssetCount++
							continue
						}
						candidate.survivingIndependent++
						filtered = append(filtered, slot)
					case "design_sheet":
						candidate.designSheetCount++
						if _, alive := designSheets[slot.DesignSheetID]; !alive || slot.DesignSheetID == "" {
							result.SkippedAssetCount++
							continue
						}
						candidate.survivingDesignSheet++
						filtered = append(filtered, slot)
					default:
						filtered = append(filtered, slot)
					}
				}
				candidate.config.References = filtered
			}
			candidate.everHeldMedia = snapshot.Node.CurrentAssetID != "" ||
				len(snapshot.Versions) > 0 || candidate.independentCount > 0 || candidate.designSheetCount > 0

			if options.RequirePrimaryAsset {
				candidate.restorable = snapshot.Node.CurrentAssetID == "" || candidate.currentAssetID != ""
			} else {
				switch {
				case snapshot.Node.Type == "text":
					candidate.restorable = true
				case !candidate.everHeldMedia:
					candidate.restorable = true
				case candidate.currentAssetID != "" || len(candidate.versions) > 0 ||
					candidate.survivingIndependent > 0 || candidate.survivingDesignSheet > 0:
					candidate.restorable = true
				case candidate.hasConfig && service.restorableConfig(ctx, candidate):
					candidate.restorable = true
				default:
					candidate.needsIncomingEdge = true
				}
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
			for index, slot := range candidate.config.References {
				if slot.Kind != "node_reference" {
					continue
				}
				result.RestoredReferences = append(result.RestoredReferences, DeletedReferenceSnapshot{
					SourceNodeID: slot.SourceNodeID,
					TargetNodeID: candidate.snapshot.Node.ID,
					Role:         slot.Role,
					SlotIndex:    index,
					SlotID:       slot.ID,
				})
			}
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
			selectedVersionID := ""
			if nodeRecord.SelectedVersionID != "" && candidate.currentAssetID != "" {
				for _, version := range candidate.versions {
					if version.ID == nodeRecord.SelectedVersionID &&
						version.OutputAssetID == candidate.currentAssetID {
						selectedVersionID = version.ID
						selectedUpdates = append(selectedUpdates, sqlite.Statement{
							SQL:  "UPDATE nodes SET selected_version_id=? WHERE id=?",
							Args: []any{version.ID, nodeRecord.ID},
						})
						break
					}
				}
			}
			succeededTaskIDs, err := generation.ListNodeSucceededTaskIDs(ctx, service.store, nodeRecord.ID)
			if err != nil {
				return err
			}
			versionIDs := make([]string, 0, len(candidate.versions))
			for _, version := range candidate.versions {
				versionIDs = append(versionIDs, version.ID)
			}
			textBody := ""
			if nodeRecord.Type == "text" && candidate.currentAssetID != "" {
				assetRecord, err := service.assets.GetAsset(ctx, candidate.currentAssetID)
				if err != nil {
					return err
				}
				textBody = assetRecord.TextBody
			}
			result.RestoredBaselines = append(result.RestoredBaselines, RestoredNodeOutcomeBaseline{
				NodeID:            nodeRecord.ID,
				VersionIDs:        versionIDs,
				SucceededTaskIDs:  succeededTaskIDs,
				CurrentAssetID:    candidate.currentAssetID,
				SelectedVersionID: selectedVersionID,
				TextBody:          textBody,
			})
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
				activeMode generation.ModeSpec
				roleCounts map[string]int
				kindCounts map[string]int
			)
			resolved, ok, err := service.resolveConfigModel(ctx, targetKind, config.ProviderID, config.ModelID)
			if err != nil {
				return err
			}
			if ok {
				if mode, ok := schemaModeSpec(resolved.Capabilities, config.InputMode); ok {
					checkMode = true
					activeMode = mode
					roleCounts, kindCounts = service.countConfigReferences(ctx, Node{
						ID:             targetID,
						ProjectID:      projectID,
						Type:           targetKind,
						NodeReferences: currentRefs,
					}, config, mode, true)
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
			acceptedSources := map[string]bool{}
			for _, reference := range pending {
				if present[reference.SourceNodeID] {
					result.SkippedReferenceCount++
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
				acceptedSources[reference.SourceNodeID] = true
				added = true
			}
			if !added {
				continue
			}
			for index, slot := range config.References {
				if slot.Kind != "node_reference" || !acceptedSources[slot.SourceNodeID] {
					continue
				}
				result.RestoredReferences = append(result.RestoredReferences, DeletedReferenceSnapshot{
					SourceNodeID: slot.SourceNodeID,
					TargetNodeID: targetID,
					Role:         slot.Role,
					SlotIndex:    index,
					SlotID:       slot.ID,
				})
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
		candidate.survivingDesignSheet > 0 {
		return true
	}
	if service.catalog == nil {
		return len(config.Params) > 0 && config.ProviderID != ""
	}
	resolved := service.catalog.ResolveModelForNode(ctx, config.ProviderID, config.ModelID, "")
	if resolved.ProtectedMode || resolved.Status == generation.ResolvedModelStatusUnavailable {
		return len(config.Params) > 0 && config.ProviderID != ""
	}
	return !maps.Equal(config.Params, generation.DefaultParamValues(resolved.Capabilities, config.InputMode))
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

func (service *Service) RestoreNode(ctx context.Context, nodeRecord Node) error {
	var result RestoreNodesResult
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		statements, restoreResult, err := service.RestoreNodesStatements(ctx, nodeRecord.ProjectID, []DeletedNodeSnapshot{{
			Node: nodeRecord,
		}}, nil, RestoreNodesOptions{})
		result = restoreResult
		if err != nil {
			return err
		}
		if len(statements) > 0 {
			statements = append(statements, platform.TouchProjectStatement(nodeRecord.ProjectID, time.Now().UnixMilli()))
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err == nil && len(result.RestoredNodeIDs) > 0 {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeRecord.ID, Kind: "restored"})
	}
	return err
}
