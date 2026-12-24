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

type AssetDerivation struct {
	AssetID    string                 `json:"asset_id"`
	ProjectID  string                 `json:"project_id"`
	Operation  string                 `json:"operation"`
	ParamsJSON string                 `json:"params_json"`
	CreatedAt  int64                  `json:"created_at"`
	Inputs     []AssetDerivationInput `json:"inputs"`
}

type AssetDerivationInput struct {
	SlotIndex    int    `json:"slot_index"`
	Role         string `json:"role"`
	Kind         string `json:"kind"`
	Name         string `json:"name"`
	InputAssetID string `json:"input_asset_id"`
	InputBlobID  string `json:"input_blob_id"`
	Removed      bool   `json:"removed"`
}

func (service *Service) PreparedAssetDerivationStatements(ctx context.Context, output Asset, derivation AssetDerivation) ([]sqlite.Statement, error) {
	if derivation.AssetID == "" {
		derivation.AssetID = output.ID
	}
	if output.ID == "" || output.ID != derivation.AssetID {
		return nil, fmt.Errorf("asset: prepared output does not match derivation asset")
	}
	if derivation.ProjectID == "" {
		derivation.ProjectID = output.ProjectID
	}
	if derivation.ProjectID == "" || derivation.ProjectID != output.ProjectID {
		return nil, fmt.Errorf("asset: derivation project does not match output asset")
	}
	if derivation.Operation == "" {
		return nil, fmt.Errorf("asset: derivation operation is required")
	}
	if derivation.ParamsJSON == "" {
		derivation.ParamsJSON = "{}"
	}
	var paramsObject map[string]json.RawMessage
	if !json.Valid([]byte(derivation.ParamsJSON)) ||
		json.Unmarshal([]byte(derivation.ParamsJSON), &paramsObject) != nil ||
		paramsObject == nil {
		return nil, platform.NewAppError("invalid_params_json", nil)
	}
	if derivation.CreatedAt == 0 {
		derivation.CreatedAt = time.Now().UnixMilli()
	}
	statements := []sqlite.Statement{{
		SQL: `INSERT INTO asset_derivations(
			asset_id,project_id,operation,params_json,created_at
		) VALUES(?,?,?,?,?)`,
		Args: []any{
			derivation.AssetID, derivation.ProjectID, derivation.Operation,
			derivation.ParamsJSON, derivation.CreatedAt,
		},
	}}
	slots := make(map[int]bool, len(derivation.Inputs))
	for _, input := range derivation.Inputs {
		if slots[input.SlotIndex] {
			return nil, fmt.Errorf("asset: duplicate derivation input slot %d", input.SlotIndex)
		}
		slots[input.SlotIndex] = true
		if input.Role == "" {
			return nil, fmt.Errorf("asset: derivation input %d role is required", input.SlotIndex)
		}
		if input.InputAssetID == "" {
			return nil, fmt.Errorf("asset: derivation input %d has no asset id", input.SlotIndex)
		}
		rows, err := service.store.Query(ctx, `SELECT project_id,kind,COALESCE(blob_id,'')
			FROM project_assets WHERE id=?`, input.InputAssetID)
		if err != nil {
			return nil, err
		}
		if len(rows.Values) == 0 {
			return nil, fmt.Errorf("asset: derivation input asset not found: %s", input.InputAssetID)
		}
		if len(rows.Values[0]) != 3 {
			return nil, fmt.Errorf("asset: expected 3 derivation input columns")
		}
		inputProjectID, projectOK := rows.Values[0][0].(string)
		inputKind, kindOK := rows.Values[0][1].(string)
		inputBlobID, blobOK := rows.Values[0][2].(string)
		if !projectOK || !kindOK || !blobOK {
			return nil, fmt.Errorf("asset: stored derivation input has unexpected types")
		}
		if inputProjectID != derivation.ProjectID {
			return nil, fmt.Errorf("asset: derivation input belongs to another project")
		}
		if input.Kind == "" {
			input.Kind = inputKind
		}
		if input.Kind != inputKind {
			return nil, fmt.Errorf("asset: derivation input kind does not match asset")
		}
		switch input.Kind {
		case "text":
			if inputBlobID != "" || input.InputBlobID != "" {
				return nil, fmt.Errorf("asset: text derivation input cannot reference a blob")
			}
		case "image", "video", "audio":
			if inputBlobID == "" || input.InputBlobID != inputBlobID {
				return nil, fmt.Errorf("asset: derivation input blob does not match asset")
			}
		default:
			return nil, platform.NewAppError("invalid_media_kind", nil)
		}
		removed := 0
		if input.Removed {
			removed = 1
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO asset_derivation_inputs(
				id,output_asset_id,project_id,slot_index,role,kind,name,
				input_asset_id,input_blob_id,removed
			) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			Args: []any{
				rand.Text(), derivation.AssetID, derivation.ProjectID,
				input.SlotIndex, input.Role, input.Kind, input.Name,
				input.InputAssetID, nullIfEmpty(input.InputBlobID), removed,
			},
		})
	}
	return statements, nil
}

func (service *Service) GetAssetDerivation(ctx context.Context, assetID string) (*AssetDerivation, error) {
	rows, err := service.store.Query(ctx, "SELECT 1 FROM project_assets WHERE id=?", assetID)
	if err != nil {
		return nil, err
	}
	if len(rows.Values) == 0 {
		return nil, fmt.Errorf("%w: %s", ErrAssetNotFound, assetID)
	}
	rows, err = service.store.Query(ctx, `SELECT
		asset_id,project_id,operation,params_json,created_at
		FROM asset_derivations WHERE asset_id=?`, assetID)
	if err != nil {
		return nil, err
	}
	if len(rows.Values) == 0 {
		return nil, nil
	}
	row := rows.Values[0]
	if len(row) != 5 {
		return nil, fmt.Errorf("asset: expected 5 derivation columns")
	}
	derivation := &AssetDerivation{Inputs: []AssetDerivationInput{}}
	var ok bool
	derivation.AssetID, ok = row[0].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored derivation asset id has unexpected type")
	}
	derivation.ProjectID, ok = row[1].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored derivation project id has unexpected type")
	}
	derivation.Operation, ok = row[2].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored derivation operation has unexpected type")
	}
	derivation.ParamsJSON, ok = row[3].(string)
	if !ok {
		return nil, fmt.Errorf("asset: stored derivation params have unexpected type")
	}
	derivation.CreatedAt, ok = row[4].(int64)
	if !ok {
		return nil, fmt.Errorf("asset: stored derivation timestamp has unexpected type")
	}
	rows, err = service.store.Query(ctx, `SELECT
		slot_index,role,kind,name,COALESCE(input_asset_id,''),COALESCE(input_blob_id,''),removed
		FROM asset_derivation_inputs WHERE output_asset_id=? ORDER BY slot_index ASC`, assetID)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		if len(row) != 7 {
			return nil, fmt.Errorf("asset: expected 7 derivation input columns")
		}
		slotIndex, slotOK := row[0].(int64)
		role, roleOK := row[1].(string)
		kind, kindOK := row[2].(string)
		name, nameOK := row[3].(string)
		inputAssetID, assetOK := row[4].(string)
		inputBlobID, blobOK := row[5].(string)
		removed, removedOK := row[6].(int64)
		if !slotOK || !roleOK || !kindOK || !nameOK || !assetOK || !blobOK || !removedOK {
			return nil, fmt.Errorf("asset: stored derivation input has unexpected types")
		}
		derivation.Inputs = append(derivation.Inputs, AssetDerivationInput{
			SlotIndex: int(slotIndex), Role: role, Kind: kind, Name: name,
			InputAssetID: inputAssetID, InputBlobID: inputBlobID, Removed: removed != 0,
		})
	}
	return derivation, nil
}
