package asset

import (
	"context"
	"crypto/rand"
	"fmt"
	"sort"

	"github.com/egoist/mygo/plugins/sqlite"
)

// CloneProjectStatements 生成源项目就绪素材、单跳 AI 生成元数据与本地衍生来源的克隆语句；新旧素材 ID 按同序配对以保持相对 ID 排序（封面兜底选取与存储遍历顺序一致）
func (service *Service) CloneProjectStatements(ctx context.Context, srcProjectID, dstProjectID string) ([]sqlite.Statement, map[string]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	rows, err := service.store.Query(ctx, `SELECT id,kind,visibility,COALESCE(blob_id,''),text_body,name,created_at
		FROM project_assets WHERE project_id=? AND status=? ORDER BY id ASC`, srcProjectID, StatusReady)
	if err != nil {
		return nil, nil, err
	}
	newIDs := make([]string, len(rows.Values))
	for index := range newIDs {
		newIDs[index] = rand.Text()
	}
	sort.Strings(newIDs)
	assetIDMap := make(map[string]string, len(rows.Values))
	statements := make([]sqlite.Statement, 0, len(rows.Values))
	for index, row := range rows.Values {
		if len(row) != 7 {
			return nil, nil, fmt.Errorf("asset: expected 7 clone columns, got %d", len(row))
		}
		id, idOK := row[0].(string)
		kind, kindOK := row[1].(string)
		visibility, visOK := row[2].(string)
		blobID, blobOK := row[3].(string)
		textBody, textOK := row[4].(string)
		name, nameOK := row[5].(string)
		createdAt, createdOK := row[6].(int64)
		if !idOK || !kindOK || !visOK || !blobOK || !textOK || !nameOK || !createdOK {
			return nil, nil, fmt.Errorf("asset: stored clone row has unexpected column types")
		}
		newID := newIDs[index]
		assetIDMap[id] = newID
		var blob any
		if kind != "text" {
			if blobID == "" {
				return nil, nil, fmt.Errorf("asset: ready media asset %s has no blob", id)
			}
			blob = blobID
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO project_assets(
				id,project_id,kind,status,visibility,blob_id,text_body,name,created_at
			) VALUES(?,?,?,'ready',?,?,?,?,?)`,
			Args: []any{newID, dstProjectID, kind, visibility, blob, textBody, name, createdAt},
		})
	}
	metadataStatements, err := service.cloneProjectMetadataStatements(ctx, srcProjectID, dstProjectID, assetIDMap)
	if err != nil {
		return nil, nil, err
	}
	statements = append(statements, metadataStatements...)
	derivationStatements, err := service.cloneProjectDerivationStatements(ctx, srcProjectID, dstProjectID, assetIDMap)
	if err != nil {
		return nil, nil, err
	}
	statements = append(statements, derivationStatements...)
	return statements, assetIDMap, nil
}

func (service *Service) cloneProjectMetadataStatements(ctx context.Context, srcProjectID, dstProjectID string, assetIDMap map[string]string) ([]sqlite.Statement, error) {
	rows, err := service.store.Query(ctx, `SELECT asset_id,provider_id,model_id,input_mode,prompt,params_json,created_at
		FROM asset_metadata WHERE project_id=? ORDER BY asset_id ASC`, srcProjectID)
	if err != nil {
		return nil, err
	}
	clonedOutputAssetIDMap := make(map[string]string, len(rows.Values))
	statements := make([]sqlite.Statement, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 7 {
			return nil, fmt.Errorf("asset: expected 7 metadata clone columns, got %d", len(row))
		}
		assetID, assetOK := row[0].(string)
		providerID, providerOK := row[1].(string)
		modelID, modelOK := row[2].(string)
		inputMode, modeOK := row[3].(string)
		prompt, promptOK := row[4].(string)
		paramsJSON, paramsOK := row[5].(string)
		createdAt, createdOK := row[6].(int64)
		if !assetOK || !providerOK || !modelOK || !modeOK || !promptOK || !paramsOK || !createdOK {
			return nil, fmt.Errorf("asset: stored metadata clone row has unexpected column types")
		}
		newAssetID, cloned := assetIDMap[assetID]
		if !cloned {
			continue
		}
		clonedOutputAssetIDMap[assetID] = newAssetID
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO asset_metadata(
				asset_id,project_id,provider_id,model_id,input_mode,prompt,params_json,created_at
			) VALUES(?,?,?,?,?,?,?,?)`,
			Args: []any{newAssetID, dstProjectID, providerID, modelID, inputMode, prompt, paramsJSON, createdAt},
		})
	}
	if len(clonedOutputAssetIDMap) == 0 {
		return statements, nil
	}
	inputStatements, err := service.cloneProvenanceInputsStatements(
		ctx, srcProjectID, dstProjectID, "asset_metadata_inputs", "metadata", assetIDMap, clonedOutputAssetIDMap,
	)
	if err != nil {
		return nil, err
	}
	return append(statements, inputStatements...), nil
}

func (service *Service) cloneProjectDerivationStatements(ctx context.Context, srcProjectID, dstProjectID string, assetIDMap map[string]string) ([]sqlite.Statement, error) {
	rows, err := service.store.Query(ctx, `SELECT asset_id,operation,params_json,created_at
		FROM asset_derivations WHERE project_id=? ORDER BY asset_id ASC`, srcProjectID)
	if err != nil {
		return nil, err
	}
	clonedOutputAssetIDMap := make(map[string]string, len(rows.Values))
	statements := make([]sqlite.Statement, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 4 {
			return nil, fmt.Errorf("asset: expected 4 derivation clone columns, got %d", len(row))
		}
		assetID, assetOK := row[0].(string)
		operation, opOK := row[1].(string)
		paramsJSON, paramsOK := row[2].(string)
		createdAt, createdOK := row[3].(int64)
		if !assetOK || !opOK || !paramsOK || !createdOK {
			return nil, fmt.Errorf("asset: stored derivation clone row has unexpected column types")
		}
		newAssetID, cloned := assetIDMap[assetID]
		if !cloned {
			continue
		}
		clonedOutputAssetIDMap[assetID] = newAssetID
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO asset_derivations(
				asset_id,project_id,operation,params_json,created_at
			) VALUES(?,?,?,?,?)`,
			Args: []any{newAssetID, dstProjectID, operation, paramsJSON, createdAt},
		})
	}
	if len(clonedOutputAssetIDMap) == 0 {
		return statements, nil
	}
	inputStatements, err := service.cloneProvenanceInputsStatements(
		ctx, srcProjectID, dstProjectID, "asset_derivation_inputs", "derivation", assetIDMap, clonedOutputAssetIDMap,
	)
	if err != nil {
		return nil, err
	}
	return append(statements, inputStatements...), nil
}

func (service *Service) cloneProvenanceInputsStatements(
	ctx context.Context,
	srcProjectID, dstProjectID, inputTable, label string,
	assetIDMap, clonedOutputAssetIDMap map[string]string,
) ([]sqlite.Statement, error) {
	inputRows, err := service.store.Query(ctx, `SELECT output_asset_id,slot_index,role,kind,name,COALESCE(input_asset_id,''),COALESCE(input_blob_id,''),removed
		FROM `+inputTable+` WHERE project_id=? ORDER BY output_asset_id,slot_index ASC`, srcProjectID)
	if err != nil {
		return nil, err
	}
	statements := make([]sqlite.Statement, 0, len(inputRows.Values))
	for _, row := range inputRows.Values {
		if len(row) != 8 {
			return nil, fmt.Errorf("asset: expected 8 %s input clone columns, got %d", label, len(row))
		}
		outputAssetID, outputOK := row[0].(string)
		slotIndex, slotOK := row[1].(int64)
		role, roleOK := row[2].(string)
		kind, kindOK := row[3].(string)
		name, nameOK := row[4].(string)
		inputAssetID, inputAssetOK := row[5].(string)
		inputBlobID, inputBlobOK := row[6].(string)
		removed, removedOK := row[7].(int64)
		if !outputOK || !slotOK || !roleOK || !kindOK || !nameOK || !inputAssetOK || !inputBlobOK || !removedOK {
			return nil, fmt.Errorf("asset: stored %s input clone row has unexpected column types", label)
		}
		newOutputAssetID, cloned := clonedOutputAssetIDMap[outputAssetID]
		if !cloned {
			continue
		}
		var newInputAssetID any
		var newInputBlobID any = nullIfEmpty(inputBlobID)
		newRemoved := int64(0)
		if removed != 0 {
			newRemoved = 1
		} else if inputAssetID != "" {
			mappedInputID, ok := assetIDMap[inputAssetID]
			if !ok || mappedInputID == "" {
				return nil, fmt.Errorf("asset: %s input references uncloned asset %s", label, inputAssetID)
			}
			newInputAssetID = mappedInputID
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO ` + inputTable + `(
				id,output_asset_id,project_id,slot_index,role,kind,name,input_asset_id,input_blob_id,removed
			) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			Args: []any{
				rand.Text(), newOutputAssetID, dstProjectID, int(slotIndex), role, kind, name,
				newInputAssetID, newInputBlobID, newRemoved,
			},
		})
	}
	return statements, nil
}
