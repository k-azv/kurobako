package node

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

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

func nodeConfigStatements(nodeID string, config nodeConfig, revision int) ([]sqlite.Statement, error) {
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
		{SQL: "DELETE FROM node_drafts WHERE node_id=?", Args: []any{nodeID}},
		{
			SQL:  "INSERT INTO node_drafts(node_id,slot,asset_id) " + configAssetRows + " AND config.node_id=?",
			Args: []any{nodeID},
		},
	}
}

func (service *Service) ReconcileDraftAssetIndex(ctx context.Context) error {
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, `WITH expected AS (`+configAssetRows+`),
			missing AS (SELECT * FROM expected EXCEPT SELECT node_id,slot,asset_id FROM node_drafts),
			extra AS (SELECT node_id,slot,asset_id FROM node_drafts EXCEPT SELECT * FROM expected)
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

func (service *Service) loadNodeConfig(ctx context.Context, nodeID string) (nodeConfig, int, bool, error) {
	rows, err := service.store.Query(ctx, "SELECT config,revision FROM node_config WHERE node_id=?", nodeID)
	if err != nil {
		return nodeConfig{}, 0, false, err
	}
	if len(rows.Values) == 0 {
		return nodeConfig{}, 0, false, nil
	}
	raw, ok := rows.Values[0][0].(string)
	if !ok {
		return nodeConfig{}, 0, false, fmt.Errorf("node: stored config has type %T", rows.Values[0][0])
	}
	revision, ok := rows.Values[0][1].(int64)
	if !ok {
		return nodeConfig{}, 0, false, fmt.Errorf("node: stored config revision has unexpected type")
	}
	config, err := decodeNodeConfig(raw)
	if err != nil {
		return nodeConfig{}, 0, false, err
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
func (service *Service) loadNodeConfigSnapshot(ctx context.Context, id string) (Node, nodeConfig, int, bool, error) {
	rows, err := service.store.Query(ctx, `SELECT n.project_id, n.type, c.config, c.revision, s.id, s.type, s.current_asset_id
		FROM nodes n
		LEFT JOIN node_config c ON c.node_id = n.id
		LEFT JOIN node_references r ON r.target_node_id = n.id
		LEFT JOIN nodes s ON s.id = r.source_node_id
		WHERE n.id = ?
		ORDER BY r.source_node_id`, id)
	if err != nil {
		return Node{}, nodeConfig{}, 0, false, err
	}
	if len(rows.Values) == 0 {
		return Node{}, nodeConfig{}, 0, false, fmt.Errorf("node: not found: %s", id)
	}
	projectID, ok := rows.Values[0][0].(string)
	if !ok {
		return Node{}, nodeConfig{}, 0, false, fmt.Errorf("node: stored project_id has unexpected type %T", rows.Values[0][0])
	}
	nodeType, ok := rows.Values[0][1].(string)
	if !ok {
		return Node{}, nodeConfig{}, 0, false, fmt.Errorf("node: stored type has unexpected type %T", rows.Values[0][1])
	}
	var config nodeConfig
	var revision int
	var exists bool
	if rows.Values[0][2] != nil {
		raw, ok := rows.Values[0][2].(string)
		if !ok {
			return Node{}, nodeConfig{}, 0, false, fmt.Errorf("node: stored config has type %T", rows.Values[0][2])
		}
		rev, ok := rows.Values[0][3].(int64)
		if !ok {
			return Node{}, nodeConfig{}, 0, false, fmt.Errorf("node: stored config revision has unexpected type")
		}
		decoded, err := decodeNodeConfig(raw)
		if err != nil {
			return Node{}, nodeConfig{}, 0, false, err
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
			return Node{}, nodeConfig{}, 0, false, fmt.Errorf("node: stored reference source has unexpected column types")
		}
		assetID := ""
		if row[6] != nil {
			value, assetOK := row[6].(string)
			if !assetOK {
				return Node{}, nodeConfig{}, 0, false, fmt.Errorf("node: stored reference asset has unexpected type %T", row[6])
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

func (service *Service) defaultDraft(ctx context.Context, kind string) NodeDraft {
	draft := NodeDraft{
		Params:     map[string]string{},
		ParamStash: map[string]map[string]string{},
		References: []ReferenceSlot{},
		Errors:     []string{},
		Warnings:   []string{},
	}
	if service.catalog == nil {
		return draft
	}
	models, err := service.catalog.ListModels(ctx, kind)
	if err != nil || len(models) == 0 {
		return draft
	}
	model := models[0]
	draft.ProviderID = model.ProviderID
	draft.ProviderName = model.ProviderName
	draft.ProviderAvailable = true
	draft.ModelID = model.ID
	draft.ModelAvailable = true
	if len(model.Modes) > 0 {
		draft.InputMode = model.Modes[0].ID
	}
	draft.Params = generation.DefaultParams(model, draft.InputMode)
	return draft
}

func (service *Service) populateDraftDiagnostics(ctx context.Context, nodeType string, draft *NodeDraft, inputs []generation.Input) error {
	draft.OrderedImageMode = false
	draft.ReferenceAdmission = nil
	draft.SubmitErrors = nil
	draft.PromptSlotIssues = nil
	if service.catalog == nil {
		return nil
	}
	draft.ProviderAvailable = false
	draft.ProviderName = ""
	draft.ModelAvailable = false
	admission := DraftReferenceAdmission{
		Ready: false,
		Kinds: map[string]DraftReferenceKindAdmission{},
	}
	if draft.ProviderID != "" {
		summary, err := service.catalog.GetProviderSummary(ctx, draft.ProviderID)
		switch {
		case err == nil:
			draft.ProviderAvailable = true
			draft.ProviderName = summary.Name
			if draft.ModelID != "" {
				if model, resolveErr := service.catalog.ResolveProviderModel(ctx, draft.ProviderID, draft.ModelID, ""); resolveErr == nil {
					draft.ModelAvailable = true
					if model.NodeKind == nodeType {
						if mode, ok := referenceInputMode(model, draft.InputMode); ok {
							draft.OrderedImageMode = len(dedicatedImageRoleOrder(mode)) > 0
							admission = buildDraftReferenceAdmission(mode, inputs)
							draft.PromptSlotIssues = generation.PromptRefSlotIssues(inputs, mode)
						}
					}
				}
			}
		case errors.Is(err, generation.ErrProviderNotFound):
		default:
			return err
		}
	}
	draft.ReferenceAdmission = &admission
	result, err := service.catalog.ValidateDraft(ctx, generation.ValidationRequest{
		ProviderID: draft.ProviderID,
		ModelID:    draft.ModelID,
		NodeKind:   nodeType,
		InputMode:  draft.InputMode,
		Prompt:     draft.Prompt,
		Params:     draft.Params,
		Inputs:     inputs,
		ForSubmit:  false,
	})
	if err != nil {
		return err
	}
	for _, issue := range result.Errors {
		draft.Errors = append(draft.Errors, issue.Message)
	}
	for _, issue := range result.Warnings {
		draft.Warnings = append(draft.Warnings, issue.Message)
	}
	submitResult, err := service.catalog.ValidateDraft(ctx, generation.ValidationRequest{
		ProviderID: draft.ProviderID,
		ModelID:    draft.ModelID,
		NodeKind:   nodeType,
		InputMode:  draft.InputMode,
		Prompt:     draft.Prompt,
		Params:     draft.Params,
		Inputs:     inputs,
		ForSubmit:  true,
	})
	if err != nil {
		return err
	}
	for _, issue := range submitResult.Errors {
		draft.SubmitErrors = append(draft.SubmitErrors, issue)
	}
	return nil
}

func (service *Service) completeDraftViewWithAssets(ctx context.Context, record Node, config nodeConfig, revision int, exists bool, pendingAssets map[string]asset.Asset) (NodeDraft, error) {
	var draft NodeDraft
	if exists {
		draft = draftFromConfig(config)
	} else {
		draft = service.defaultDraft(ctx, record.Type)
	}
	draft.Revision = revision
	draft.ExpectedRevision = revision
	normalizeDraft(&draft)

	missingAssetIDs := []string{}
	for _, slot := range draft.References {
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
			return NodeDraft{}, err
		}
	}

	linked := map[string]NodeReference{}
	for _, reference := range record.NodeReferences {
		linked[reference.SourceNodeID] = reference
	}
	slots := []ReferenceSlot{}
	assetsByID := map[string]asset.Asset{}
	for _, slot := range draft.References {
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
	draft.References = slots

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
			return NodeDraft{}, err
		}
	}
	inputs := []generation.Input{}
	for _, slot := range slots {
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
	if err := service.populateDraftDiagnostics(ctx, record.Type, &draft, inputs); err != nil {
		return draft, err
	}
	return draft, nil
}

func (service *Service) GetNodeDraft(ctx context.Context, id string) (NodeDraft, error) {
	var draft NodeDraft
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		record, config, revision, exists, err := service.loadNodeConfigSnapshot(ctx, id)
		if err != nil {
			return err
		}
		if err := service.attachMediaPreviews(ctx, []*Node{&record}); err != nil {
			return err
		}
		draft, err = service.completeDraftViewWithAssets(ctx, record, config, revision, exists, nil)
		return err
	})
	if err != nil {
		return NodeDraft{}, err
	}
	return draft, nil
}

func draftSnapshotForUndo(config nodeConfig, linked []NodeReference, revision int) NodeDraft {
	draft := draftFromConfig(config)
	draft.Revision = revision
	draft.ExpectedRevision = revision
	draft.References = sanitizeReferenceSlots(mergeLinkedReferencesIntoConfig(config.References, linked))
	normalizeDraft(&draft)
	return draft
}

func (service *Service) SaveNodeDraft(ctx context.Context, id string, draft NodeDraft) (NodeDraft, error) {
	saved, _, err := service.SaveNodeDraftWithTransition(ctx, id, draft)
	return saved, err
}

func (service *Service) SaveNodeDraftWithTransition(ctx context.Context, id string, draft NodeDraft) (NodeDraft, NodeConfigTransition, error) {
	var (
		saved      NodeDraft
		transition NodeConfigTransition
	)
	committed := false
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		target, err := service.loadDraftTarget(ctx, id)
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
		if draft.ExpectedRevision != currentRevision {
			return ErrDraftRevisionConflict
		}
		if !exists {
			beforeConfig = configFromDraft(service.defaultDraft(ctx, nodeType))
		}
		beforeSnapshot := draftSnapshotForUndo(beforeConfig, target.linkedReferences, currentRevision)

		if service.catalog != nil && draft.ProviderID != "" && draft.ModelID != "" {
			model, resolveErr := service.catalog.ResolveProviderModel(ctx, draft.ProviderID, draft.ModelID, "")
			switch {
			case resolveErr == nil:
				if model.NodeKind != nodeType {
					return fmt.Errorf("node: 模型与节点类型不兼容")
				}
			case errors.Is(resolveErr, generation.ErrProviderNotFound), errors.Is(resolveErr, generation.ErrModelNotFound):
				// 失效的服务商或已移除模型仍允许保存节点生成配置
			default:
				return resolveErr
			}
		}

		refStatements, nodeRefs, assetsByID, err := service.prepareConfigReferences(ctx, id, projectID, draft.References)
		if err != nil {
			return err
		}
		config := configFromDraft(draft)
		config.References = sanitizeReferenceSlots(ensureReferenceSlotIDs(config.References))
		preparedRecord := Node{
			ID:             id,
			ProjectID:      projectID,
			Type:           nodeType,
			NodeReferences: nodeRefs,
		}
		service.normalizeDedicatedImageRoleOrder(ctx, preparedRecord, &config, assetsByID)
		configStatements, err := nodeConfigStatements(id, config, currentRevision+1)
		if err != nil {
			return err
		}
		statements := append(refStatements, configStatements...)
		prepared, err := service.completeDraftViewWithAssets(ctx, preparedRecord, config, currentRevision+1, true, assetsByID)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		committed = true
		saved = prepared
		transition = NodeConfigTransition{
			ProjectID: projectID,
			NodeType:  nodeType,
			Before:    beforeSnapshot,
			After:     draftSnapshotForUndo(config, nodeRefs, currentRevision+1),
		}
		return nil
	})
	if committed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
	}
	if err != nil {
		return NodeDraft{}, NodeConfigTransition{}, err
	}
	return saved, transition, nil
}

func (service *Service) SetDraftAsset(ctx context.Context, id, slot, aid string) error {
	_, err := service.SetDraftAssetWithTransition(ctx, id, slot, aid)
	return err
}

func (service *Service) SetDraftAssetWithTransition(ctx context.Context, id, slot, aid string) (transition NodeConfigTransition, err error) {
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
			return fmt.Errorf("node: incompatible project")
		}
		config, revision, exists, operationErr := service.loadNodeConfig(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, nodeRecord.Type))
			revision = 0
		}
		beforeSnapshot := draftSnapshotForUndo(config, nodeRecord.NodeReferences, revision)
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
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		transition = NodeConfigTransition{
			ProjectID: nodeRecord.ProjectID,
			NodeType:  nodeRecord.Type,
			Before:    beforeSnapshot,
			After:     draftSnapshotForUndo(config, nodeRecord.NodeReferences, revision+1),
		}
		return nil
	})
	return transition, err
}
