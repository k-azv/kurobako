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

var ErrDraftRevisionConflict = errors.New("node: draft revision conflict")

type ReferenceSlot struct {
	Kind         string              `json:"kind"`
	SourceNodeID string              `json:"source_node_id"`
	AssetID      string              `json:"asset_id"`
	Role         string              `json:"role"`
	Media        *asset.MediaPreview `json:"media,omitempty"`
}

type DraftReferenceKindAdmission struct {
	Accepted      bool   `json:"accepted"`
	Used          int    `json:"used"`
	HasLimit      bool   `json:"has_limit"`
	Limit         int    `json:"limit"`
	RoleAvailable bool   `json:"role_available"`
	DefaultRole   string `json:"default_role,omitempty"`
}

type DraftReferenceAdmission struct {
	Ready bool                                   `json:"ready"`
	Kinds map[string]DraftReferenceKindAdmission `json:"kinds"`
}

type NodeDraft struct {
	Revision           int                          `json:"revision"`
	ExpectedRevision   int                          `json:"expected_revision"`
	ProviderID         string                       `json:"provider_id"`
	ProviderName       string                       `json:"provider_name"`
	ProviderAvailable  bool                         `json:"provider_available"`
	ModelID            string                       `json:"model_id"`
	ModelAvailable     bool                         `json:"model_available"`
	OrderedImageMode   bool                         `json:"ordered_image_mode,omitempty"`
	ReferenceAdmission *DraftReferenceAdmission     `json:"reference_admission,omitempty"`
	InputMode          string                       `json:"input_mode"`
	Prompt             string                       `json:"prompt"`
	Params             map[string]string            `json:"params"`
	ParamStash         map[string]map[string]string `json:"param_stash"`
	References         []ReferenceSlot              `json:"references"`
	Errors             []string                     `json:"errors"`
	Warnings           []string                     `json:"warnings"`
	SubmitErrors       []generation.ValidationIssue `json:"submit_errors,omitempty"`
}

func ParamStashKey(providerID, modelID string) string {
	return providerID + "|" + modelID
}

type draftConfig struct {
	ProviderID string                       `json:"provider_id"`
	ModelID    string                       `json:"model_id"`
	InputMode  string                       `json:"input_mode"`
	Prompt     string                       `json:"prompt"`
	Params     map[string]string            `json:"params"`
	ParamStash map[string]map[string]string `json:"param_stash"`
	References []ReferenceSlot              `json:"references"`
}

func configFromDraft(draft NodeDraft) draftConfig {
	references := make([]ReferenceSlot, 0, len(draft.References))
	for _, slot := range draft.References {
		slot.Media = nil
		references = append(references, slot)
	}
	return draftConfig{
		ProviderID: draft.ProviderID,
		ModelID:    draft.ModelID,
		InputMode:  draft.InputMode,
		Prompt:     draft.Prompt,
		Params:     cloneStringMap(draft.Params),
		ParamStash: cloneStash(draft.ParamStash),
		References: references,
	}
}

func draftFromConfig(config draftConfig) NodeDraft {
	return NodeDraft{
		ProviderID: config.ProviderID,
		ModelID:    config.ModelID,
		InputMode:  config.InputMode,
		Prompt:     config.Prompt,
		Params:     cloneStringMap(config.Params),
		ParamStash: cloneStash(config.ParamStash),
		References: append([]ReferenceSlot(nil), config.References...),
	}
}

func decodeDraftConfig(raw string) (draftConfig, error) {
	config := draftConfig{}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return draftConfig{}, err
	}
	config.Params = cloneStringMap(config.Params)
	config.ParamStash = cloneStash(config.ParamStash)
	config.References = append([]ReferenceSlot{}, config.References...)
	return config, nil
}

func cloneStringMap(values map[string]string) map[string]string {
	clone := make(map[string]string, len(values))
	for key, value := range values {
		clone[key] = value
	}
	return clone
}

func cloneStash(values map[string]map[string]string) map[string]map[string]string {
	clone := make(map[string]map[string]string, len(values))
	for key, entry := range values {
		clone[key] = cloneStringMap(entry)
	}
	return clone
}

func cloneReferenceSlot(slot ReferenceSlot) ReferenceSlot {
	if slot.Media != nil {
		media := *slot.Media
		slot.Media = &media
	}
	return slot
}

func cloneReferenceSlots(references []ReferenceSlot) []ReferenceSlot {
	clone := make([]ReferenceSlot, len(references))
	for index, slot := range references {
		clone[index] = cloneReferenceSlot(slot)
	}
	return clone
}

func cloneNodeDraft(draft NodeDraft) NodeDraft {
	clone := draft
	if draft.ReferenceAdmission != nil {
		admission := *draft.ReferenceAdmission
		if draft.ReferenceAdmission.Kinds != nil {
			admission.Kinds = make(map[string]DraftReferenceKindAdmission, len(draft.ReferenceAdmission.Kinds))
			for kind, kindAdmission := range draft.ReferenceAdmission.Kinds {
				admission.Kinds[kind] = kindAdmission
			}
		}
		clone.ReferenceAdmission = &admission
	}
	clone.Params = cloneStringMap(draft.Params)
	clone.ParamStash = cloneStash(draft.ParamStash)
	clone.References = cloneReferenceSlots(draft.References)
	clone.Errors = append([]string(nil), draft.Errors...)
	clone.Warnings = append([]string(nil), draft.Warnings...)
	clone.SubmitErrors = append([]generation.ValidationIssue(nil), draft.SubmitErrors...)
	normalizeDraft(&clone)
	return clone
}

func normalizeDraft(draft *NodeDraft) {
	if draft.Params == nil {
		draft.Params = map[string]string{}
	}
	if draft.ParamStash == nil {
		draft.ParamStash = map[string]map[string]string{}
	}
	if draft.References == nil {
		draft.References = []ReferenceSlot{}
	}
	if draft.Errors == nil {
		draft.Errors = []string{}
	}
	if draft.Warnings == nil {
		draft.Warnings = []string{}
	}
}

func (service *Service) populateDraftDiagnostics(ctx context.Context, nodeType string, draft *NodeDraft, inputs []generation.Input) error {
	draft.OrderedImageMode = false
	draft.ReferenceAdmission = nil
	draft.SubmitErrors = nil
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

const draftAssetRows = `SELECT config.node_id,
	printf('reference:%d:%s',ref.key,json_extract(ref.value,'$.role')) AS slot,
	json_extract(ref.value,'$.asset_id') AS asset_id
	FROM node_config AS config JOIN json_each(config.config,'$.references') AS ref
	WHERE json_extract(ref.value,'$.kind')='independent_asset'`

func draftConfigStatements(nodeID string, config draftConfig, revision int) ([]sqlite.Statement, error) {
	encoded, err := json.Marshal(config)
	if err != nil {
		return nil, err
	}
	statements := []sqlite.Statement{{
		SQL: `INSERT INTO node_config(node_id,config,revision) VALUES(?,?,?)
			ON CONFLICT(node_id) DO UPDATE SET config=excluded.config,revision=excluded.revision`,
		Args: []any{nodeID, string(encoded), revision},
	}}
	return append(statements, draftAssetIndexStatements(nodeID)...), nil
}

func draftAssetIndexStatements(nodeID string) []sqlite.Statement {
	return []sqlite.Statement{
		{SQL: "DELETE FROM node_drafts WHERE node_id=?", Args: []any{nodeID}},
		{
			SQL:  "INSERT INTO node_drafts(node_id,slot,asset_id) " + draftAssetRows + " AND config.node_id=?",
			Args: []any{nodeID},
		},
	}
}

func (service *Service) ReconcileDraftAssetIndex(ctx context.Context) error {
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, `WITH expected AS (`+draftAssetRows+`),
			missing AS (SELECT * FROM expected EXCEPT SELECT node_id,slot,asset_id FROM node_drafts),
			extra AS (SELECT node_id,slot,asset_id FROM node_drafts EXCEPT SELECT * FROM expected)
			SELECT node_id FROM missing UNION SELECT node_id FROM extra ORDER BY node_id`)
		if err != nil {
			return err
		}
		var statements []sqlite.Statement
		for _, row := range rows.Values {
			nodeID := row[0].(string)
			config, revision, exists, err := service.loadDraftConfig(ctx, nodeID)
			if err != nil {
				return err
			}
			if !exists {
				statements = append(statements, draftAssetIndexStatements(nodeID)...)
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
				statements = append(statements, draftAssetIndexStatements(nodeID)...)
				continue
			}
			update, err := draftConfigStatements(nodeID, config, revision+1)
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

func (service *Service) loadDraftConfig(ctx context.Context, nodeID string) (draftConfig, int, bool, error) {
	rows, err := service.store.Query(ctx, "SELECT config,revision FROM node_config WHERE node_id=?", nodeID)
	if err != nil {
		return draftConfig{}, 0, false, err
	}
	if len(rows.Values) == 0 {
		return draftConfig{}, 0, false, nil
	}
	raw, ok := rows.Values[0][0].(string)
	if !ok {
		return draftConfig{}, 0, false, fmt.Errorf("node: stored config has type %T", rows.Values[0][0])
	}
	revision, ok := rows.Values[0][1].(int64)
	if !ok {
		return draftConfig{}, 0, false, fmt.Errorf("node: stored config revision has unexpected type")
	}
	config, err := decodeDraftConfig(raw)
	if err != nil {
		return draftConfig{}, 0, false, err
	}
	return config, int(revision), true, nil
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

// 单条 SELECT 读取节点、草稿与连线，避免 WAL 读视图在 node_config 与 node_references 间出现撕裂读
func (service *Service) loadDraftSnapshot(ctx context.Context, id string) (Node, draftConfig, int, bool, error) {
	rows, err := service.store.Query(ctx, `SELECT n.type, c.config, c.revision, s.id, s.type, s.current_asset_id
		FROM nodes n
		LEFT JOIN node_config c ON c.node_id = n.id
		LEFT JOIN node_references r ON r.target_node_id = n.id
		LEFT JOIN nodes s ON s.id = r.source_node_id
		WHERE n.id = ?
		ORDER BY r.source_node_id`, id)
	if err != nil {
		return Node{}, draftConfig{}, 0, false, err
	}
	if len(rows.Values) == 0 {
		return Node{}, draftConfig{}, 0, false, fmt.Errorf("node: not found: %s", id)
	}
	nodeType, ok := rows.Values[0][0].(string)
	if !ok {
		return Node{}, draftConfig{}, 0, false, fmt.Errorf("node: stored type has unexpected type %T", rows.Values[0][0])
	}
	var config draftConfig
	var revision int
	var exists bool
	if rows.Values[0][1] != nil {
		raw, ok := rows.Values[0][1].(string)
		if !ok {
			return Node{}, draftConfig{}, 0, false, fmt.Errorf("node: stored config has type %T", rows.Values[0][1])
		}
		rev, ok := rows.Values[0][2].(int64)
		if !ok {
			return Node{}, draftConfig{}, 0, false, fmt.Errorf("node: stored config revision has unexpected type")
		}
		decoded, err := decodeDraftConfig(raw)
		if err != nil {
			return Node{}, draftConfig{}, 0, false, err
		}
		config = decoded
		revision = int(rev)
		exists = true
	}
	references := []NodeReference{}
	for _, row := range rows.Values {
		if row[3] == nil {
			continue
		}
		sourceID, sourceIDOK := row[3].(string)
		sourceType, sourceTypeOK := row[4].(string)
		if !sourceIDOK || !sourceTypeOK {
			return Node{}, draftConfig{}, 0, false, fmt.Errorf("node: stored reference source has unexpected column types")
		}
		assetID := ""
		if row[5] != nil {
			value, assetOK := row[5].(string)
			if !assetOK {
				return Node{}, draftConfig{}, 0, false, fmt.Errorf("node: stored reference asset has unexpected type %T", row[5])
			}
			assetID = value
		}
		references = append(references, NodeReference{
			SourceNodeID:   sourceID,
			SourceType:     sourceType,
			CurrentAssetID: assetID,
		})
	}
	return Node{Type: nodeType, NodeReferences: references}, config, revision, exists, nil
}

func (service *Service) GetNodeDraft(ctx context.Context, id string) (NodeDraft, error) {
	var draft NodeDraft
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		record, config, revision, exists, err := service.loadDraftSnapshot(ctx, id)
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

func (service *Service) completeDraftViewWithAssets(ctx context.Context, record Node, config draftConfig, revision int, exists bool, pendingAssets map[string]asset.Asset) (NodeDraft, error) {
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
		inputs = append(inputs, generation.Input{Kind: kind, Role: slot.Role, Empty: empty})
	}
	if err := service.populateDraftDiagnostics(ctx, record.Type, &draft, inputs); err != nil {
		return draft, err
	}
	return draft, nil
}

func (service *Service) loadDraftRevision(ctx context.Context, nodeID string) (int, error) {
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

func (service *Service) SaveNodeDraft(ctx context.Context, id string, draft NodeDraft) (NodeDraft, error) {
	var saved NodeDraft
	committed := false
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, "SELECT project_id,type FROM nodes WHERE id=?", id)
		if err != nil {
			return err
		}
		if len(rows.Values) == 0 {
			return fmt.Errorf("node: not found: %s", id)
		}
		projectID, projectOK := rows.Values[0][0].(string)
		nodeType, typeOK := rows.Values[0][1].(string)
		if !projectOK || !typeOK {
			return fmt.Errorf("node: stored node metadata has unexpected column types")
		}
		if err := generation.EnsureNodeWritable(ctx, service.store, id); err != nil {
			return err
		}
		currentRevision, err := service.loadDraftRevision(ctx, id)
		if err != nil {
			return err
		}
		if draft.ExpectedRevision != currentRevision {
			return ErrDraftRevisionConflict
		}
		if service.catalog != nil && draft.ProviderID != "" && draft.ModelID != "" {
			model, resolveErr := service.catalog.ResolveProviderModel(ctx, draft.ProviderID, draft.ModelID, "")
			switch {
			case resolveErr == nil:
				if model.NodeKind != nodeType {
					return fmt.Errorf("node: 模型与节点类型不兼容")
				}
			case errors.Is(resolveErr, generation.ErrProviderNotFound), errors.Is(resolveErr, generation.ErrModelNotFound):
				// 失效的服务商或已移除模型仍允许保存草稿
			default:
				return resolveErr
			}
		}

		independentAssetIDs := make([]string, 0, len(draft.References))
		sourceNodeIDs := make([]string, 0, len(draft.References))
		for _, slot := range draft.References {
			switch slot.Kind {
			case "independent_asset":
				if slot.AssetID != "" {
					independentAssetIDs = append(independentAssetIDs, slot.AssetID)
				}
			case "node_reference":
				if slot.SourceNodeID != "" {
					sourceNodeIDs = append(sourceNodeIDs, slot.SourceNodeID)
				}
			}
		}
		assetsByID, err := service.assets.GetAssets(ctx, independentAssetIDs)
		if err != nil {
			return err
		}
		sourcesByID, err := service.nodeReferenceSources(ctx, sourceNodeIDs)
		if err != nil {
			return err
		}
		sourceAssetIDs := make([]string, 0, len(sourcesByID))
		for _, source := range sourcesByID {
			if source.sourceType != "text" && source.currentAssetID != "" {
				sourceAssetIDs = append(sourceAssetIDs, source.currentAssetID)
			}
		}
		sourcePreviews, err := service.assets.GetMediaPreviews(ctx, sourceAssetIDs)
		if err != nil {
			return err
		}

		config := configFromDraft(draft)
		config.References = make([]ReferenceSlot, 0, len(draft.References))
		preparedRecord := Node{
			ID:             id,
			ProjectID:      projectID,
			Type:           nodeType,
			NodeReferences: []NodeReference{},
		}
		statements := []sqlite.Statement{
			{SQL: "DELETE FROM node_references WHERE target_node_id=?", Args: []any{id}},
		}
		for _, slot := range draft.References {
			slot.Media = nil
			switch slot.Kind {
			case "independent_asset":
				if slot.SourceNodeID != "" {
					return fmt.Errorf("node: independent assets only reference an asset id")
				}
				assetRecord, ok := assetsByID[slot.AssetID]
				if !ok {
					return fmt.Errorf("%w: %s", asset.ErrAssetNotFound, slot.AssetID)
				}
				if !assetReady(assetRecord) || assetRecord.Kind == "text" || assetRecord.ProjectID != projectID {
					return fmt.Errorf("node: 请选择本项目媒体素材")
				}
			case "node_reference":
				source, ok := sourcesByID[slot.SourceNodeID]
				if !ok {
					return fmt.Errorf("node: not found: %s", slot.SourceNodeID)
				}
				if slot.SourceNodeID == id || source.projectID != projectID {
					return fmt.Errorf("node: 节点引用不兼容")
				}
				slot.AssetID = ""
				var sourceMedia *asset.MediaPreview
				if source.sourceType != "text" && source.currentAssetID != "" {
					if preview, exists := sourcePreviews[source.currentAssetID]; exists {
						copyPreview := preview
						sourceMedia = &copyPreview
					}
				}
				preparedRecord.NodeReferences = append(preparedRecord.NodeReferences, NodeReference{
					SourceNodeID:   slot.SourceNodeID,
					SourceType:     source.sourceType,
					CurrentAssetID: source.currentAssetID,
					SourceMedia:    sourceMedia,
				})
				statements = append(statements, sqlite.Statement{
					SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
					Args: []any{slot.SourceNodeID, id},
				})
			default:
				return fmt.Errorf("node: 未知参考素材类型")
			}
			config.References = append(config.References, slot)
		}
		service.normalizeDedicatedImageRoleOrder(ctx, preparedRecord, &config, assetsByID)
		draftStatements, err := draftConfigStatements(id, config, currentRevision+1)
		if err != nil {
			return err
		}
		statements = append(statements, draftStatements...)
		prepared, err := service.completeDraftViewWithAssets(ctx, preparedRecord, config, currentRevision+1, true, assetsByID)
		if err != nil {
			return err
		}
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		committed = true
		saved = prepared
		return nil
	})
	if committed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
	}
	if err != nil {
		return NodeDraft{}, err
	}
	return saved, nil
}

func (service *Service) SetDraftAsset(ctx context.Context, id, slot, aid string) (err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
		}
	}()
	return service.withWritableNode(ctx, id, func(ctx context.Context, nodeRecord Node) error {
		assetRecord, operationErr := service.assets.GetAsset(ctx, aid)
		if operationErr != nil {
			return operationErr
		}
		if !assetReady(assetRecord) || assetRecord.ProjectID != nodeRecord.ProjectID {
			return fmt.Errorf("node: incompatible project")
		}
		config, revision, exists, operationErr := service.loadDraftConfig(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, nodeRecord.Type))
			revision = 0
		}
		references := make([]ReferenceSlot, 0, len(config.References)+1)
		for _, existing := range config.References {
			if existing.Kind == "independent_asset" && existing.AssetID == aid {
				continue
			}
			references = append(references, existing)
		}
		references = append(references, ReferenceSlot{Kind: "independent_asset", AssetID: aid, Role: slotRole(slot)})
		config.References = references
		statements, operationErr := draftConfigStatements(id, config, revision+1)
		if operationErr != nil {
			return operationErr
		}
		_, operationErr = service.store.Transaction(ctx, statements)
		return operationErr
	})
}

func slotRole(slot string) string {
	if index := strings.LastIndex(slot, ":"); index >= 0 && index+1 < len(slot) {
		return slot[index+1:]
	}
	if slot == "" {
		return "reference"
	}
	return slot
}
