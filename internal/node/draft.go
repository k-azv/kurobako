package node

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type ReferenceSlot struct {
	Kind         string              `json:"kind"`
	SourceNodeID string              `json:"source_node_id"`
	AssetID      string              `json:"asset_id"`
	Role         string              `json:"role"`
	Media        *asset.MediaPreview `json:"media,omitempty"`
}
type NodeDraft struct {
	Revision   int               `json:"revision"`
	ModelID    string            `json:"model_id"`
	InputMode  string            `json:"input_mode"`
	Prompt     string            `json:"prompt"`
	Params     map[string]string `json:"params"`
	References []ReferenceSlot   `json:"references"`
	Warnings   []string          `json:"warnings"`
}

func (service *Service) GetNodeDraft(ctx context.Context, id string) (NodeDraft, error) {
	record, err := service.GetNode(ctx, id)
	if err != nil {
		return NodeDraft{}, err
	}
	draft := NodeDraft{Params: map[string]string{}, References: []ReferenceSlot{}, Warnings: []string{}}
	if record.Draft != nil {
		draft = *record.Draft
	} else {
		models, _ := service.catalog.ListModels(ctx, record.Type)
		if len(models) > 0 {
			draft.ModelID = models[0].ID
			draft.InputMode = models[0].Modes[0].ID
			for _, parameter := range models[0].Parameters {
				draft.Params[parameter.Key] = parameter.Default
			}
		}
	}
	linked := map[string]NodeReference{}
	for _, reference := range record.NodeReferences {
		linked[reference.SourceNodeID] = reference
	}
	slots := []ReferenceSlot{}
	for _, slot := range draft.References {
		if slot.Kind == "node_reference" {
			reference, ok := linked[slot.SourceNodeID]
			if !ok {
				continue
			}
			slot.AssetID = reference.CurrentAssetID
			slot.Media = reference.SourceMedia
			delete(linked, slot.SourceNodeID)
		} else {
			media, err := service.assets.GetAsset(ctx, slot.AssetID)
			if err != nil {
				return draft, err
			}
			slot.Media = service.assets.Preview(media)
		}
		slots = append(slots, slot)
	}
	for _, reference := range record.NodeReferences {
		if _, ok := linked[reference.SourceNodeID]; ok {
			slots = append(slots, ReferenceSlot{Kind: "node_reference", SourceNodeID: reference.SourceNodeID, AssetID: reference.CurrentAssetID, Role: "reference", Media: reference.SourceMedia})
		}
	}
	draft.References = slots
	inputs := []generation.Input{}
	for _, slot := range slots {
		kind := ""
		if slot.Media != nil {
			media, err := service.assets.GetAsset(ctx, slot.AssetID)
			if err != nil {
				return draft, err
			}
			kind = media.Kind
		} else if slot.Kind == "node_reference" {
			for _, reference := range record.NodeReferences {
				if reference.SourceNodeID == slot.SourceNodeID {
					kind = reference.SourceType
				}
			}
		}
		inputs = append(inputs, generation.Input{Kind: kind, Role: slot.Role})
	}
	if draft.ModelID != "" {
		draft.Warnings, err = service.catalog.CheckCompatibility(ctx, draft.ModelID, draft.InputMode, inputs, draft.Params)
	}
	return draft, err
}
func (service *Service) SaveNodeDraft(ctx context.Context, id string, draft NodeDraft) (NodeDraft, error) {
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		record, err := service.GetNode(ctx, id)
		if err != nil {
			return err
		}
		model, err := service.catalog.GetModelCapabilities(ctx, draft.ModelID)
		if err != nil {
			return err
		}
		if model.NodeKind != record.Type {
			return fmt.Errorf("模型与节点类型不兼容")
		}
		statements := []sqlite.Statement{{SQL: "DELETE FROM node_drafts WHERE node_id=?", Args: []any{id}}, {SQL: "DELETE FROM node_references WHERE target_node_id=?", Args: []any{id}}}
		for index := range draft.References {
			slot := &draft.References[index]
			slot.Media = nil
			switch slot.Kind {
			case "independent_asset":
				if slot.SourceNodeID != "" {
					return fmt.Errorf("独立素材只能关联素材标识")
				}
				media, err := service.assets.GetAsset(ctx, slot.AssetID)
				if err != nil {
					return err
				}
				if media.Kind == "text" || media.ProjectID != record.ProjectID {
					return fmt.Errorf("请选择本项目媒体素材")
				}
				statements = append(statements, sqlite.Statement{
					SQL:  "INSERT INTO node_drafts(node_id,slot,asset_id) VALUES(?,?,?)",
					Args: []any{id, fmt.Sprintf("reference:%d:%s", index, slot.Role), slot.AssetID},
				})
			case "node_reference":
				source, err := service.GetNode(ctx, slot.SourceNodeID)
				if err != nil {
					return err
				}
				if source.ID == id || source.ProjectID != record.ProjectID {
					return fmt.Errorf("节点引用不兼容")
				}
				slot.AssetID = ""
				statements = append(statements, sqlite.Statement{
					SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
					Args: []any{source.ID, id},
				})
			default:
				return fmt.Errorf("未知参考素材类型")
			}
		}
		draft.Warnings = nil
		encoded, err := json.Marshal(draft)
		if err != nil {
			return err
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO node_config(node_id,config,revision) VALUES(?,?,1)
				ON CONFLICT(node_id) DO UPDATE SET
					config=excluded.config,
					revision=node_config.revision+1`,
			Args: []any{id, string(encoded)},
		})
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return NodeDraft{}, err
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
	return service.GetNodeDraft(ctx, id)
}
