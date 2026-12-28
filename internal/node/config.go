package node

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const configAssetRows = `SELECT config.node_id,
	printf('reference:%d:%s',ref.key,json_extract(ref.value,'$.role')) AS slot,
	json_extract(ref.value,'$.asset_id') AS asset_id
	FROM node_config AS config JOIN json_each(config.config,'$.references') AS ref
	WHERE json_extract(ref.value,'$.kind')='independent_asset'`

func nodeConfigStatements(nodeID string, config storedNodeConfig, revision int) ([]sqlite.Statement, error) {
	encoded, err := json.Marshal(config)
	if err != nil {
		return nil, err
	}
	statements := []sqlite.Statement{{
		SQL: `INSERT INTO node_config(node_id,config,revision) VALUES(?,?,?)
			ON CONFLICT(node_id) DO UPDATE SET config=excluded.config,revision=excluded.revision`,
		Args: []any{nodeID, string(encoded), revision},
	}}
	return append(statements, configAssetIndexStatements(nodeID)...), nil
}

func configAssetIndexStatements(nodeID string) []sqlite.Statement {
	return []sqlite.Statement{
		{SQL: "DELETE FROM node_config_assets WHERE node_id=?", Args: []any{nodeID}},
		{
			SQL:  "INSERT INTO node_config_assets(node_id,slot,asset_id) " + configAssetRows + " AND config.node_id=?",
			Args: []any{nodeID},
		},
	}
}

func (service *Service) ReconcileConfigAssetIndex(ctx context.Context) error {
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, `WITH expected AS (`+configAssetRows+`),
			missing AS (SELECT * FROM expected EXCEPT SELECT node_id,slot,asset_id FROM node_config_assets),
			extra AS (SELECT node_id,slot,asset_id FROM node_config_assets EXCEPT SELECT * FROM expected)
			SELECT node_id FROM missing UNION SELECT node_id FROM extra ORDER BY node_id`)
		if err != nil {
			return err
		}
		var statements []sqlite.Statement
		for _, row := range rows.Values {
			nodeID := row[0].(string)
			config, revision, exists, err := service.loadNodeConfig(ctx, nodeID)
			if err != nil {
				return err
			}
			if !exists {
				statements = append(statements, configAssetIndexStatements(nodeID)...)
				continue
			}
			var assetIDs []string
			for _, slot := range config.References {
				if slot.Kind == "independent_asset" {
					assetIDs = append(assetIDs, slot.AssetID)
				}
			}
			summaries, err := service.assets.GetAssetSummaries(ctx, assetIDs)
			if err != nil {
				return err
			}
			previousCount := len(config.References)
			config.References = slices.DeleteFunc(config.References, func(slot ReferenceSlot) bool {
				_, exists := summaries[slot.AssetID]
				return slot.Kind == "independent_asset" && !exists
			})
			if len(config.References) == previousCount {
				statements = append(statements, configAssetIndexStatements(nodeID)...)
				continue
			}
			update, err := nodeConfigStatements(nodeID, config, revision+1)
			if err != nil {
				return err
			}
			statements = append(statements, update...)
		}
		if len(statements) == 0 {
			return nil
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
}

func (service *Service) loadNodeConfig(ctx context.Context, nodeID string) (storedNodeConfig, int, bool, error) {
	rows, err := service.store.Query(ctx, "SELECT config,revision FROM node_config WHERE node_id=?", nodeID)
	if err != nil {
		return storedNodeConfig{}, 0, false, err
	}
	if len(rows.Values) == 0 {
		return storedNodeConfig{}, 0, false, nil
	}
	raw, ok := rows.Values[0][0].(string)
	if !ok {
		return storedNodeConfig{}, 0, false, fmt.Errorf("node: stored config has type %T", rows.Values[0][0])
	}
	revision, ok := rows.Values[0][1].(int64)
	if !ok {
		return storedNodeConfig{}, 0, false, fmt.Errorf("node: stored config revision has unexpected type")
	}
	config, err := decodeNodeConfig(raw)
	if err != nil {
		return storedNodeConfig{}, 0, false, err
	}
	return config, int(revision), true, nil
}

func (service *Service) loadNodeConfigRevision(ctx context.Context, nodeID string) (int, error) {
	rows, err := service.store.Query(ctx, "SELECT revision FROM node_config WHERE node_id=?", nodeID)
	if err != nil {
		return 0, err
	}
	if len(rows.Values) == 0 {
		return 0, nil
	}
	revision, ok := rows.Values[0][0].(int64)
	if !ok {
		return 0, fmt.Errorf("node: stored config revision has unexpected type")
	}
	return int(revision), nil
}

// 单条 SELECT 读取节点、节点生成配置与连线，避免 WAL 读视图在 node_config 与 node_references 间出现撕裂读
func (service *Service) loadNodeConfigSnapshot(ctx context.Context, id string) (Node, storedNodeConfig, int, bool, error) {
	rows, err := service.store.Query(ctx, `SELECT n.project_id, n.type, c.config, c.revision, s.id, s.type, s.current_asset_id
		FROM nodes n
		LEFT JOIN node_config c ON c.node_id = n.id
		LEFT JOIN node_references r ON r.target_node_id = n.id
		LEFT JOIN nodes s ON s.id = r.source_node_id
		WHERE n.id = ?
		ORDER BY r.source_node_id`, id)
	if err != nil {
		return Node{}, storedNodeConfig{}, 0, false, err
	}
	if len(rows.Values) == 0 {
		return Node{}, storedNodeConfig{}, 0, false, platform.NewAppError("node_not_found", nil)
	}
	projectID, ok := rows.Values[0][0].(string)
	if !ok {
		return Node{}, storedNodeConfig{}, 0, false, fmt.Errorf("node: stored project_id has unexpected type %T", rows.Values[0][0])
	}
	nodeType, ok := rows.Values[0][1].(string)
	if !ok {
		return Node{}, storedNodeConfig{}, 0, false, fmt.Errorf("node: stored type has unexpected type %T", rows.Values[0][1])
	}
	var config storedNodeConfig
	var revision int
	var exists bool
	if rows.Values[0][2] != nil {
		raw, ok := rows.Values[0][2].(string)
		if !ok {
			return Node{}, storedNodeConfig{}, 0, false, fmt.Errorf("node: stored config has type %T", rows.Values[0][2])
		}
		rev, ok := rows.Values[0][3].(int64)
		if !ok {
			return Node{}, storedNodeConfig{}, 0, false, fmt.Errorf("node: stored config revision has unexpected type")
		}
		decoded, err := decodeNodeConfig(raw)
		if err != nil {
			return Node{}, storedNodeConfig{}, 0, false, err
		}
		config = decoded
		revision = int(rev)
		exists = true
	}
	references := []NodeReference{}
	for _, row := range rows.Values {
		if row[4] == nil {
			continue
		}
		sourceID, sourceIDOK := row[4].(string)
		sourceType, sourceTypeOK := row[5].(string)
		if !sourceIDOK || !sourceTypeOK {
			return Node{}, storedNodeConfig{}, 0, false, fmt.Errorf("node: stored reference source has unexpected column types")
		}
		assetID := ""
		if row[6] != nil {
			value, assetOK := row[6].(string)
			if !assetOK {
				return Node{}, storedNodeConfig{}, 0, false, fmt.Errorf("node: stored reference asset has unexpected type %T", row[6])
			}
			assetID = value
		}
		references = append(references, NodeReference{
			SourceNodeID:   sourceID,
			SourceType:     sourceType,
			CurrentAssetID: assetID,
		})
	}
	return Node{ID: id, ProjectID: projectID, Type: nodeType, NodeReferences: references}, config, revision, exists, nil
}

func (service *Service) defaultNodeConfig(ctx context.Context, kind string) NodeConfig {
	view := NodeConfig{
		CandidateCount: 1,
		Params:         map[string]string{},
		References:     []ReferenceSlot{},
		Evaluated:      emptyEvaluatedNodeConfig(),
	}
	if service.catalog == nil {
		return view
	}
	resolved, ok := service.catalog.DefaultModelForKind(ctx, kind)
	if !ok {
		return view
	}
	view.ProviderID = resolved.ProviderID
	view.ProviderName = resolved.ProviderName
	view.ModelID = resolved.ModelID
	if len(resolved.Capabilities.Modes) > 0 {
		view.InputMode = resolved.Capabilities.Modes[0].ID
	}
	view.Params = generation.DefaultParamValues(resolved.Capabilities, view.InputMode)
	return view
}

func (service *Service) completeConfigViewWithAssets(ctx context.Context, record Node, config storedNodeConfig, revision int, exists bool, pendingAssets map[string]asset.Asset) (NodeConfig, error) {
	var view NodeConfig
	if exists {
		view = nodeConfigFromStored(config)
	} else {
		view = service.defaultNodeConfig(ctx, record.Type)
	}
	view.Revision = revision
	view.ExpectedRevision = revision
	view.CandidateCount = normalizeCandidateCount(record.Type, view.CandidateCount)
	normalizeNodeConfig(&view)

	missingAssetIDs := []string{}
	for _, slot := range view.References {
		if slot.Kind == "independent_asset" && slot.AssetID != "" {
			if _, ok := pendingAssets[slot.AssetID]; !ok {
				missingAssetIDs = append(missingAssetIDs, slot.AssetID)
			}
		}
	}
	loadedAssets := map[string]asset.Asset{}
	if len(missingAssetIDs) > 0 {
		var err error
		loadedAssets, err = service.assets.GetAssets(ctx, missingAssetIDs)
		if err != nil {
			return NodeConfig{}, err
		}
	}

	linked := map[string]NodeReference{}
	for _, reference := range record.NodeReferences {
		linked[reference.SourceNodeID] = reference
	}
	designSheets, err := service.loadDesignSheetsForSlots(ctx, record.ProjectID, view.References)
	if err != nil {
		return NodeConfig{}, err
	}
	var (
		activeMode generation.ModeSpec
		modeFound  bool
	)
	if resolved, ok, resolveErr := service.resolveConfigModel(ctx, record.Type, view.ProviderID, view.ModelID); resolveErr != nil {
		return NodeConfig{}, resolveErr
	} else if ok {
		activeMode, modeFound = schemaModeSpec(resolved.Capabilities, view.InputMode)
	}
	slots := []ReferenceSlot{}
	assetsByID := map[string]asset.Asset{}
	sheetProjections := map[string]designSheetProjection{}
	for _, slot := range view.References {
		switch slot.Kind {
		case "node_reference":
			reference, ok := linked[slot.SourceNodeID]
			if !ok {
				continue
			}
			slot.AssetID = reference.CurrentAssetID
			slot.Media = reference.SourceMedia
			if slot.Role == "" {
				slot.Role = "reference"
			}
			delete(linked, slot.SourceNodeID)
			slots = append(slots, slot)
		case "independent_asset":
			assetRecord, ok := pendingAssets[slot.AssetID]
			if !ok {
				assetRecord, ok = loadedAssets[slot.AssetID]
				if !ok {
					continue
				}
			}
			assetsByID[slot.AssetID] = assetRecord
			slot.Media = service.assets.Preview(assetRecord)
			slots = append(slots, slot)
		case "design_sheet":
			proj := projectDesignSheetSlot(slot, designSheetPtr(designSheets, slot.DesignSheetID), activeMode, modeFound)
			preview := proj.preview
			slot.SourceNodeID = ""
			slot.AssetID = ""
			slot.Role = "reference"
			slot.Media = nil
			slot.DesignSheet = &preview
			sheetProjections[slot.ID] = proj
			slots = append(slots, slot)
		}
	}
	for _, reference := range record.NodeReferences {
		if _, ok := linked[reference.SourceNodeID]; !ok {
			continue
		}
		slots = append(slots, ReferenceSlot{
			ID:           newReferenceSlotID(),
			Kind:         "node_reference",
			SourceNodeID: reference.SourceNodeID,
			AssetID:      reference.CurrentAssetID,
			Role:         "reference",
			Media:        reference.SourceMedia,
		})
	}
	view.References = slots

	textAssetIDs := []string{}
	for _, slot := range slots {
		if slot.Kind != "node_reference" {
			continue
		}
		for _, reference := range record.NodeReferences {
			if reference.SourceNodeID == slot.SourceNodeID && reference.SourceType == generation.NodeKindText && reference.CurrentAssetID != "" {
				textAssetIDs = append(textAssetIDs, reference.CurrentAssetID)
			}
		}
	}
	textAssets := map[string]asset.Asset{}
	if len(textAssetIDs) > 0 {
		var err error
		textAssets, err = service.assets.GetAssets(ctx, textAssetIDs)
		if err != nil {
			return NodeConfig{}, err
		}
	}
	inputs := []generation.Input{}
	extras := evaluationDesignSheetExtras{}
	for _, slot := range slots {
		if slot.Kind == "design_sheet" {
			appendDesignSheetEvalContribution(slot.ID, sheetProjections[slot.ID], &inputs, &extras)
			continue
		}
		kind := ""
		empty := slot.AssetID == ""
		if slot.Kind == "independent_asset" {
			empty = false
			if assetRecord, ok := assetsByID[slot.AssetID]; ok {
				kind = assetRecord.Kind
			}
		} else {
			for _, reference := range record.NodeReferences {
				if reference.SourceNodeID != slot.SourceNodeID {
					continue
				}
				kind = reference.SourceType
				if kind == generation.NodeKindText {
					textAsset, ok := textAssets[reference.CurrentAssetID]
					empty = reference.CurrentAssetID == "" || !ok ||
						(textAsset.Kind == generation.NodeKindText && strings.TrimSpace(textAsset.TextBody) == "")
				} else {
					empty = reference.CurrentAssetID == ""
				}
				break
			}
		}
		inputs = append(inputs, generation.Input{Kind: kind, Role: slot.Role, SlotID: slot.ID, Empty: empty})
	}
	if service.catalog == nil {
		view.Evaluated = emptyEvaluatedNodeConfig()
		view.OrderedImageMode = false
		view.ReferenceAdmission = nil
		view.PromptSlotIssues = nil
		return view, nil
	}
	result, err := service.evaluateConfig(ctx, record.Type, storedConfigFromNodeConfig(view), inputs, extras)
	if err != nil {
		return view, err
	}
	admission := result.Admission
	view.ProviderName = result.ProviderName
	view.OrderedImageMode = result.OrderedImageMode
	view.ReferenceAdmission = &admission
	view.PromptSlotIssues = result.PromptSlotIssues
	view.Evaluated = result.Evaluated
	return view, nil
}

func (service *Service) GetNodeConfig(ctx context.Context, id string) (NodeConfig, error) {
	var view NodeConfig
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		record, config, revision, exists, err := service.loadNodeConfigSnapshot(ctx, id)
		if err != nil {
			return err
		}
		if err := service.attachMediaPreviews(ctx, []*Node{&record}); err != nil {
			return err
		}
		view, err = service.completeConfigViewWithAssets(ctx, record, config, revision, exists, nil)
		return err
	})
	if err != nil {
		return NodeConfig{}, err
	}
	return view, nil
}

func configSnapshotForUndo(config storedNodeConfig, linked []NodeReference, revision int) NodeConfig {
	view := nodeConfigFromStored(config)
	view.Revision = revision
	view.ExpectedRevision = revision
	view.References = SanitizeReferenceSlots(mergeLinkedReferencesIntoConfig(config.References, linked))
	normalizeNodeConfig(&view)
	return view
}

func (service *Service) SaveNodeConfig(ctx context.Context, id string, config NodeConfig) (NodeConfig, error) {
	saved, _, err := service.SaveNodeConfigWithTransition(ctx, id, config)
	return saved, err
}

func (service *Service) SaveNodeConfigWithTransition(ctx context.Context, id string, config NodeConfig) (NodeConfig, NodeConfigTransition, error) {
	var (
		saved      NodeConfig
		transition NodeConfigTransition
	)
	committed := false
	var reclaimedAssetIDs []string
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		target, err := service.loadConfigTarget(ctx, id)
		if err != nil {
			return err
		}
		projectID, nodeType := target.projectID, target.nodeType
		if err := generation.EnsureNodeWritable(ctx, service.store, id); err != nil {
			return err
		}
		beforeConfig, currentRevision, exists, err := service.loadNodeConfig(ctx, id)
		if err != nil {
			return err
		}
		if config.ExpectedRevision != currentRevision {
			return ErrConfigRevisionConflict
		}
		if !exists {
			beforeConfig = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, nodeType))
		}
		beforeSnapshot := configSnapshotForUndo(beforeConfig, target.linkedReferences, currentRevision)

		if service.catalog != nil && config.ProviderID != "" && config.ModelID != "" {
			resolved := service.catalog.ResolveModelForNode(ctx, config.ProviderID, config.ModelID, nodeType)
			if !resolved.ProtectedMode && resolved.NodeKindMismatch {
				return platform.NewAppError("model_node_kind_mismatch", nil)
			}
		}

		refStatements, nodeRefs, assetsByID, err := service.prepareConfigReferences(ctx, id, projectID, config.References)
		if err != nil {
			return err
		}
		stored := storedConfigFromNodeConfig(config)
		stored.CandidateCount = normalizeCandidateCount(nodeType, stored.CandidateCount)
		stored.References = SanitizeReferenceSlots(ensureReferenceSlotIDs(stored.References))
		preparedRecord := Node{
			ID:             id,
			ProjectID:      projectID,
			Type:           nodeType,
			NodeReferences: nodeRefs,
		}
		service.normalizeDedicatedImageRoleOrder(ctx, preparedRecord, &stored, assetsByID)
		configStatements, err := nodeConfigStatements(id, stored, currentRevision+1)
		if err != nil {
			return err
		}
		statements := append(refStatements, configStatements...)
		prepared, err := service.completeConfigViewWithAssets(ctx, preparedRecord, stored, currentRevision+1, true, assetsByID)
		if err != nil {
			return err
		}
		statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		committed = true
		saved = prepared
		transition = NodeConfigTransition{
			ProjectID: projectID,
			NodeType:  nodeType,
			Before:    beforeSnapshot,
			After:     configSnapshotForUndo(stored, nodeRefs, currentRevision+1),
		}
		var reclaimErr error
		reclaimedAssetIDs, reclaimErr = service.ReclaimUnreferencedInternalAssets(ctx, removedIndependentAssetIDs(beforeConfig.References, stored.References))
		return reclaimErr
	})
	if committed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
	}
	if err != nil {
		return NodeConfig{}, NodeConfigTransition{}, err
	}
	return saved, transition, nil
}

func (service *Service) SetConfigAsset(ctx context.Context, id, slot, aid string) error {
	_, err := service.SetConfigAssetWithTransition(ctx, id, slot, aid)
	return err
}

func (service *Service) SetConfigAssetWithTransition(ctx context.Context, id, slot, aid string) (transition NodeConfigTransition, err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
		}
	}()
	err = service.withWritableNode(ctx, id, func(ctx context.Context, nodeRecord Node) error {
		assetRecord, operationErr := service.assets.GetAsset(ctx, aid)
		if operationErr != nil {
			return operationErr
		}
		if !assetReady(assetRecord) || assetRecord.ProjectID != nodeRecord.ProjectID {
			return platform.NewAppError("project_media_asset_required", nil)
		}
		config, revision, exists, operationErr := service.loadNodeConfig(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if !exists {
			config = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, nodeRecord.Type))
			revision = 0
		}
		beforeSnapshot := configSnapshotForUndo(config, nodeRecord.NodeReferences, revision)
		references := make([]ReferenceSlot, 0, len(config.References)+1)
		for _, existing := range config.References {
			if existing.Kind == "independent_asset" && existing.AssetID == aid {
				continue
			}
			references = append(references, existing)
		}
		references = append(references, ReferenceSlot{
			ID: newReferenceSlotID(), Kind: "independent_asset", AssetID: aid, Role: slotRole(slot),
		})
		config.References = references
		statements, operationErr := nodeConfigStatements(id, config, revision+1)
		if operationErr != nil {
			return operationErr
		}
		statements = append(statements, platform.TouchProjectStatement(nodeRecord.ProjectID, time.Now().UnixMilli()))
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		transition = NodeConfigTransition{
			ProjectID: nodeRecord.ProjectID,
			NodeType:  nodeRecord.Type,
			Before:    beforeSnapshot,
			After:     configSnapshotForUndo(config, nodeRecord.NodeReferences, revision+1),
		}
		return nil
	})
	return transition, err
}
