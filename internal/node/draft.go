package node

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

// ErrDraftRevisionConflict rejects a save based on a stale revision.
var ErrDraftRevisionConflict = errors.New("node: draft revision conflict")

type ReferenceSlot struct {
	Kind         string              `json:"kind"`
	SourceNodeID string              `json:"source_node_id"`
	AssetID      string              `json:"asset_id"`
	Role         string              `json:"role"`
	Media        *asset.MediaPreview `json:"media,omitempty"`
}

// NodeDraft is the editable generation configuration of one node. Only the
// configuration facts are persisted; revision and availability fields are
// read views.
type NodeDraft struct {
	Revision          int                          `json:"revision"`
	ExpectedRevision  int                          `json:"expected_revision"`
	ProviderID        string                       `json:"provider_id"`
	ProviderName      string                       `json:"provider_name"`
	ProviderAvailable bool                         `json:"provider_available"`
	ModelID           string                       `json:"model_id"`
	ModelAvailable    bool                         `json:"model_available"`
	InputMode         string                       `json:"input_mode"`
	Prompt            string                       `json:"prompt"`
	Params            map[string]string            `json:"params"`
	ParamStash        map[string]map[string]string `json:"param_stash"`
	References        []ReferenceSlot              `json:"references"`
	Errors            []string                     `json:"errors"`
	Warnings          []string                     `json:"warnings"`
}

// ParamStashKey isolates stashed parameters by provider and model identity.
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

func encodeDraftConfig(config draftConfig) (string, error) {
	encoded, err := json.Marshal(config)
	if err != nil {
		return "", err
	}
	return string(encoded), nil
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

// draftConfigStatement writes draft configuration and its next revision in
// one statement, shared by every draft-mutating operation.
func draftConfigStatement(nodeID, encoded string, revision int) sqlite.Statement {
	return sqlite.Statement{
		SQL: `INSERT INTO node_config(node_id,config,revision) VALUES(?,?,?)
			ON CONFLICT(node_id) DO UPDATE SET config=excluded.config,revision=excluded.revision`,
		Args: []any{nodeID, encoded, revision},
	}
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

// defaultDraft picks the first available provider and model for a node type.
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

func (service *Service) GetNodeDraft(ctx context.Context, id string) (NodeDraft, error) {
	var draft NodeDraft
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		record, err := service.GetNode(ctx, id)
		if err != nil {
			return err
		}
		config, revision, exists, err := service.loadDraftConfig(ctx, id)
		if err != nil {
			return err
		}
		draft, err = service.completeDraftView(ctx, record, config, revision, exists)
		return err
	})
	if err != nil {
		return NodeDraft{}, err
	}
	return draft, nil
}

func (service *Service) completeDraftView(ctx context.Context, record Node, config draftConfig, revision int, exists bool) (NodeDraft, error) {
	return service.completeDraftViewWithAssets(ctx, record, config, revision, exists, nil)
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

	if service.catalog != nil && draft.ProviderID != "" {
		summary, err := service.catalog.GetProviderSummary(ctx, draft.ProviderID)
		switch {
		case err == nil:
			draft.ProviderAvailable = true
			draft.ProviderName = summary.Name
			if draft.ModelID != "" {
				if _, resolveErr := service.catalog.ResolveProviderModel(ctx, draft.ProviderID, draft.ModelID, ""); resolveErr == nil {
					draft.ModelAvailable = true
				}
			}
		case errors.Is(err, generation.ErrProviderNotFound):
			draft.ProviderAvailable = false
			draft.ModelAvailable = false
		default:
			return draft, err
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
				var err error
				assetRecord, err = service.assets.GetAsset(ctx, slot.AssetID)
				if err != nil {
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

	inputs := []generation.Input{}
	for _, slot := range slots {
		kind := ""
		empty := false
		if slot.Kind == "independent_asset" {
			if assetRecord, ok := assetsByID[slot.AssetID]; ok {
				kind = assetRecord.Kind
			}
		} else {
			empty = slot.AssetID == ""
			for _, reference := range record.NodeReferences {
				if reference.SourceNodeID == slot.SourceNodeID {
					kind = reference.SourceType
					break
				}
			}
		}
		inputs = append(inputs, generation.Input{Kind: kind, Role: slot.Role, Empty: empty})
	}
	if service.catalog != nil {
		result, err := service.catalog.ValidateDraft(ctx, generation.ValidationRequest{
			ProviderID: draft.ProviderID,
			ModelID:    draft.ModelID,
			NodeKind:   record.Type,
			InputMode:  draft.InputMode,
			Prompt:     draft.Prompt,
			Params:     draft.Params,
			Inputs:     inputs,
			ForSubmit:  false,
		})
		if err != nil {
			return draft, err
		}
		for _, issue := range result.Errors {
			draft.Errors = append(draft.Errors, issue.Message)
		}
		for _, issue := range result.Warnings {
			draft.Warnings = append(draft.Warnings, issue.Message)
		}
	}
	return draft, nil
}

func (service *Service) SaveNodeDraft(ctx context.Context, id string, draft NodeDraft) (NodeDraft, error) {
	var saved NodeDraft
	committed := false
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		record, err := service.GetNode(ctx, id)
		if err != nil {
			return err
		}
		_, currentRevision, _, err := service.loadDraftConfig(ctx, id)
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
				if model.NodeKind != record.Type {
					return fmt.Errorf("node: 模型与节点类型不兼容")
				}
			case errors.Is(resolveErr, generation.ErrProviderNotFound), errors.Is(resolveErr, generation.ErrModelNotFound):
				// A stale provider or removed model keeps the draft saveable.
			default:
				return resolveErr
			}
		}
		config := configFromDraft(draft)
		config.References = make([]ReferenceSlot, 0, len(draft.References))
		preparedRecord := record
		preparedRecord.DraftAssets = []DraftAsset{}
		preparedRecord.NodeReferences = []NodeReference{}
		statements := []sqlite.Statement{
			{SQL: "DELETE FROM node_drafts WHERE node_id=?", Args: []any{id}},
			{SQL: "DELETE FROM node_references WHERE target_node_id=?", Args: []any{id}},
		}
		for index, slot := range draft.References {
			slot.Media = nil
			switch slot.Kind {
			case "independent_asset":
				if slot.SourceNodeID != "" {
					return fmt.Errorf("node: independent assets only reference an asset id")
				}
				assetRecord, lookupErr := service.assets.GetAsset(ctx, slot.AssetID)
				if lookupErr != nil {
					return lookupErr
				}
				if assetRecord.Kind == "text" || assetRecord.ProjectID != record.ProjectID {
					return fmt.Errorf("node: 请选择本项目媒体素材")
				}
				preparedRecord.DraftAssets = append(preparedRecord.DraftAssets, DraftAsset{
					Slot:    fmt.Sprintf("reference:%d:%s", index, slot.Role),
					AssetID: slot.AssetID,
				})
				statements = append(statements, sqlite.Statement{
					SQL:  "INSERT INTO node_drafts(node_id,slot,asset_id) VALUES(?,?,?)",
					Args: []any{id, fmt.Sprintf("reference:%d:%s", index, slot.Role), slot.AssetID},
				})
			case "node_reference":
				source, lookupErr := service.GetNode(ctx, slot.SourceNodeID)
				if lookupErr != nil {
					return lookupErr
				}
				if source.ID == id || source.ProjectID != record.ProjectID {
					return fmt.Errorf("node: 节点引用不兼容")
				}
				slot.AssetID = ""
				preparedRecord.NodeReferences = append(preparedRecord.NodeReferences, NodeReference{
					SourceNodeID:   source.ID,
					SourceType:     source.Type,
					CurrentAssetID: source.CurrentAssetID,
					SourceMedia:    source.Media,
				})
				statements = append(statements, sqlite.Statement{
					SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
					Args: []any{source.ID, id},
				})
			default:
				return fmt.Errorf("node: 未知参考素材类型")
			}
			config.References = append(config.References, slot)
		}
		encoded, err := encodeDraftConfig(config)
		if err != nil {
			return err
		}
		statements = append(statements, draftConfigStatement(id, encoded, currentRevision+1))
		prepared, err := service.completeDraftView(ctx, preparedRecord, config, currentRevision+1, true)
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

// AddDraftBlobReference materializes a shared blob in the node's project and
// appends it to the draft in one write scope.
func (service *Service) AddDraftBlobReference(ctx context.Context, nodeID string, expectedRevision int, blobID, name, role string) (saved NodeDraft, err error) {
	createdAssetID := ""
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		record, err := service.GetNode(ctx, nodeID)
		if err != nil {
			return err
		}
		config, revision, exists, err := service.loadDraftConfig(ctx, nodeID)
		if err != nil {
			return err
		}
		if expectedRevision != revision {
			return ErrDraftRevisionConflict
		}
		if !exists {
			config = configFromDraft(service.defaultDraft(ctx, record.Type))
		}
		if role == "" {
			role = "reference"
		}
		assetRecord, reuseStatements, created, err := service.assets.ReuseBlobInProjectStatements(ctx, record.ProjectID, blobID, name)
		if err != nil {
			return err
		}
		if assetRecord.Kind == "text" {
			return fmt.Errorf("node: 文本素材不能作为草稿参考")
		}
		config.References = append(config.References, ReferenceSlot{
			Kind: "independent_asset", AssetID: assetRecord.ID, Role: role,
		})
		encoded, err := encodeDraftConfig(config)
		if err != nil {
			return err
		}
		preparedRecord := record
		preparedRecord.DraftAssets = draftAssetsFromConfig(config.References)
		pendingAssets := map[string]asset.Asset{}
		if created {
			pendingAssets[assetRecord.ID] = assetRecord
		}
		prepared, err := service.completeDraftViewWithAssets(ctx, preparedRecord, config, revision+1, true, pendingAssets)
		if err != nil {
			return err
		}
		statements := append([]sqlite.Statement{}, reuseStatements...)
		statements = append(statements, sqlite.Statement{
			SQL: "DELETE FROM node_drafts WHERE node_id=?", Args: []any{nodeID},
		})
		statements = append(statements, draftAssetStatements(nodeID, config.References)...)
		statements = append(statements, draftConfigStatement(nodeID, encoded, revision+1))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		saved = prepared
		if created {
			createdAssetID = assetRecord.ID
		}
		return nil
	})
	if err != nil {
		return NodeDraft{}, err
	}
	if createdAssetID != "" {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: createdAssetID, Kind: "created"})
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeID, Kind: "updated"})
	return saved, nil
}

func draftAssetsFromConfig(references []ReferenceSlot) []DraftAsset {
	assets := []DraftAsset{}
	for index, slot := range references {
		if slot.Kind != "independent_asset" {
			continue
		}
		assets = append(assets, DraftAsset{
			Slot:    fmt.Sprintf("reference:%d:%s", index, slot.Role),
			AssetID: slot.AssetID,
		})
	}
	return assets
}

func draftAssetStatements(nodeID string, references []ReferenceSlot) []sqlite.Statement {
	assets := draftAssetsFromConfig(references)
	statements := make([]sqlite.Statement, 0, len(assets))
	for _, assetRecord := range assets {
		statements = append(statements, sqlite.Statement{
			SQL:  "INSERT INTO node_drafts(node_id,slot,asset_id) VALUES(?,?,?)",
			Args: []any{nodeID, assetRecord.Slot, assetRecord.AssetID},
		})
	}
	return statements
}
