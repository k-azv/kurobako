package asset

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

// AssetMetadata records the single-hop generation inputs of an asset.
type AssetMetadata struct {
	AssetID    string               `json:"asset_id"`
	ProjectID  string               `json:"project_id"`
	ProviderID string               `json:"provider_id"`
	ModelID    string               `json:"model_id"`
	InputMode  string               `json:"input_mode"`
	Prompt     string               `json:"prompt"`
	ParamsJSON string               `json:"params_json"`
	CreatedAt  int64                `json:"created_at"`
	Inputs     []AssetMetadataInput `json:"inputs"`
}

// AssetMetadataInput is one direct materialized input of a generated asset.
type AssetMetadataInput struct {
	SlotIndex    int    `json:"slot_index"`
	Role         string `json:"role"`
	Kind         string `json:"kind"`
	Name         string `json:"name"`
	InputAssetID string `json:"input_asset_id"`
	InputBlobID  string `json:"input_blob_id"`
	Removed      bool   `json:"removed"`
}

// RecordAssetMetadataStatements validates a metadata graph and returns its
// insert statements for a caller-owned transaction.
func (service *Service) RecordAssetMetadataStatements(ctx context.Context, metadata AssetMetadata) ([]sqlite.Statement, error) {
	return service.recordAssetMetadataStatements(ctx, metadata, nil)
}

// PreparedAssetMetadataStatements validates metadata for an asset whose blob
// and project-asset inserts are already part of the caller's transaction.
func (service *Service) PreparedAssetMetadataStatements(ctx context.Context, output Asset, metadata AssetMetadata) ([]sqlite.Statement, error) {
	return service.recordAssetMetadataStatements(ctx, metadata, &output)
}

func (service *Service) recordAssetMetadataStatements(ctx context.Context, metadata AssetMetadata, output *Asset) ([]sqlite.Statement, error) {
	if metadata.AssetID == "" {
		if output == nil {
			return nil, fmt.Errorf("asset: metadata asset id is required")
		}
		metadata.AssetID = output.ID
	}
	if output == nil {
		rows, err := service.store.Query(ctx, "SELECT project_id FROM project_assets WHERE id=?", metadata.AssetID)
		if err != nil {
			return nil, err
		}
		if len(rows.Values) == 0 {
			return nil, fmt.Errorf("asset: not found: %s", metadata.AssetID)
		}
		projectID, ok := rows.Values[0][0].(string)
		if !ok {
			return nil, fmt.Errorf("asset: stored project id has unexpected type")
		}
		if metadata.ProjectID == "" {
			metadata.ProjectID = projectID
		}
		if metadata.ProjectID != projectID {
			return nil, fmt.Errorf("asset: metadata project does not match output asset")
		}
	} else {
		if output.ID != metadata.AssetID {
			return nil, fmt.Errorf("asset: prepared output does not match metadata asset")
		}
		if metadata.ProjectID == "" {
			metadata.ProjectID = output.ProjectID
		}
		if metadata.ProjectID != output.ProjectID {
			return nil, fmt.Errorf("asset: metadata project does not match output asset")
		}
	}
	if metadata.ModelID == "" || metadata.InputMode == "" {
		return nil, fmt.Errorf("asset: model id and input mode are required")
	}
	if metadata.ParamsJSON == "" {
		metadata.ParamsJSON = "{}"
	}
	if !json.Valid([]byte(metadata.ParamsJSON)) {
		return nil, fmt.Errorf("asset: params_json is not valid JSON")
	}
	if metadata.CreatedAt == 0 {
		metadata.CreatedAt = time.Now().UnixMilli()
	}
	statements := []sqlite.Statement{{
		SQL: `INSERT INTO asset_metadata(
			asset_id,project_id,provider_id,model_id,input_mode,prompt,params_json,created_at
		) VALUES(?,?,?,?,?,?,?,?)`,
		Args: []any{
			metadata.AssetID, metadata.ProjectID, metadata.ProviderID,
			metadata.ModelID, metadata.InputMode, metadata.Prompt,
			metadata.ParamsJSON, metadata.CreatedAt,
		},
	}}
	slots := make(map[int]bool, len(metadata.Inputs))
	for _, input := range metadata.Inputs {
		if slots[input.SlotIndex] {
			return nil, fmt.Errorf("asset: duplicate metadata input slot %d", input.SlotIndex)
		}
		slots[input.SlotIndex] = true
		if input.InputAssetID == "" {
			return nil, fmt.Errorf("asset: metadata input %d has no asset id", input.SlotIndex)
		}
		rows, err := service.store.Query(ctx, `SELECT project_id,kind,COALESCE(blob_id,'')
			FROM project_assets WHERE id=?`, input.InputAssetID)
		if err != nil {
			return nil, err
		}
		if len(rows.Values) == 0 {
			return nil, fmt.Errorf("asset: metadata input asset not found: %s", input.InputAssetID)
		}
		if len(rows.Values[0]) != 3 {
			return nil, fmt.Errorf("asset: expected 3 metadata input columns")
		}
		inputProjectID, projectOK := rows.Values[0][0].(string)
		inputKind, kindOK := rows.Values[0][1].(string)
		inputBlobID, blobOK := rows.Values[0][2].(string)
		if !projectOK || !kindOK || !blobOK {
			return nil, fmt.Errorf("asset: stored metadata input has unexpected types")
		}
		if inputProjectID != metadata.ProjectID {
			return nil, fmt.Errorf("asset: metadata input belongs to another project")
		}
		if input.Kind == "" {
			input.Kind = inputKind
		}
		if input.Kind != inputKind {
			return nil, fmt.Errorf("asset: metadata input kind does not match asset")
		}
		switch input.Kind {
		case "text":
			if inputBlobID != "" || input.InputBlobID != "" {
				return nil, fmt.Errorf("asset: text metadata input cannot reference a blob")
			}
		case "image", "video", "audio":
			if inputBlobID == "" || input.InputBlobID != inputBlobID {
				return nil, fmt.Errorf("asset: metadata input blob does not match asset")
			}
		default:
			return nil, fmt.Errorf("asset: invalid metadata input kind %q", input.Kind)
		}
		removed := 0
		if input.Removed {
			removed = 1
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO asset_metadata_inputs(
				id,output_asset_id,project_id,slot_index,role,kind,name,
				input_asset_id,input_blob_id,removed
			) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			Args: []any{
				rand.Text(), metadata.AssetID, metadata.ProjectID,
				input.SlotIndex, input.Role, input.Kind, input.Name,
				input.InputAssetID, nullIfEmpty(input.InputBlobID), removed,
			},
		})
	}
	return statements, nil
}

func (service *Service) RecordAssetMetadata(ctx context.Context, metadata AssetMetadata) error {
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		statements, err := service.RecordAssetMetadataStatements(ctx, metadata)
		if err != nil {
			return err
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err == nil {
		service.changes.Publish(platform.Change{
			Resource: platform.AssetResource, ID: metadata.AssetID, Kind: "updated",
		})
	}
	return err
}

func (service *Service) GetAssetMetadata(ctx context.Context, assetID string) (*AssetMetadata, error) {
	rows, err := service.store.Query(ctx, "SELECT 1 FROM project_assets WHERE id=?", assetID)
	if err != nil {
		return nil, err
	}
	if len(rows.Values) == 0 {
		return nil, fmt.Errorf("asset: not found: %s", assetID)
	}
	rows, err = service.store.Query(ctx, `SELECT
		asset_id,project_id,provider_id,model_id,input_mode,prompt,params_json,created_at
		FROM asset_metadata WHERE asset_id=?`, assetID)
	if err != nil {
		return nil, err
	}
	if len(rows.Values) == 0 {
		return nil, nil
	}
	row := rows.Values[0]
	if len(row) != 8 {
		return nil, fmt.Errorf("asset: expected 8 metadata columns")
	}
	metadata := &AssetMetadata{Inputs: []AssetMetadataInput{}}
	var ok bool
	metadata.AssetID, ok = row[0].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored metadata asset id has unexpected type")
	}
	metadata.ProjectID, ok = row[1].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored metadata project id has unexpected type")
	}
	metadata.ProviderID, ok = row[2].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored provider id has unexpected type")
	}
	metadata.ModelID, ok = row[3].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored model id has unexpected type")
	}
	metadata.InputMode, ok = row[4].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored input mode has unexpected type")
	}
	metadata.Prompt, ok = row[5].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored prompt has unexpected type")
	}
	metadata.ParamsJSON, ok = row[6].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored params have unexpected type")
	}
	metadata.CreatedAt, ok = row[7].(int64)
	if !ok {
		return nil, fmt.Errorf("asset: stored metadata timestamp has unexpected type")
	}
	rows, err = service.store.Query(ctx, `SELECT
		slot_index,role,kind,name,COALESCE(input_asset_id,''),COALESCE(input_blob_id,''),removed
		FROM asset_metadata_inputs WHERE output_asset_id=? ORDER BY slot_index ASC`, assetID)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		if len(row) != 7 {
			return nil, fmt.Errorf("asset: expected 7 metadata input columns")
		}
		slotIndex, slotOK := row[0].(int64)
		role, roleOK := row[1].(string)
		kind, kindOK := row[2].(string)
		name, nameOK := row[3].(string)
		inputAssetID, assetOK := row[4].(string)
		inputBlobID, blobOK := row[5].(string)
		removed, removedOK := row[6].(int64)
		if !slotOK || !roleOK || !kindOK || !nameOK || !assetOK || !blobOK || !removedOK {
			return nil, fmt.Errorf("asset: stored metadata input has unexpected types")
		}
		metadata.Inputs = append(metadata.Inputs, AssetMetadataInput{
			SlotIndex: int(slotIndex), Role: role, Kind: kind, Name: name,
			InputAssetID: inputAssetID, InputBlobID: inputBlobID, Removed: removed != 0,
		})
	}
	return metadata, nil
}

func nullIfEmpty(value string) any {
	if value == "" {
		return nil
	}
	return value
}
