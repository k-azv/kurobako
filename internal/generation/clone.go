package generation

import (
	"context"
	"crypto/rand"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

// CloneProjectVersionStatements 克隆项目生成版本并显式置空 task_id，避免关联生成任务被带入或受源项目在途任务阻断
func CloneProjectVersionStatements(ctx context.Context, store *platform.Store, srcProjectID, dstProjectID string, nodeIDMap, assetIDMap map[string]string) ([]sqlite.Statement, map[string]string, error) {
	if store == nil {
		return nil, nil, fmt.Errorf("generation: store is unavailable")
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	rows, err := store.Query(ctx, `SELECT id,node_id,output_asset_id,version_number,created_at
		FROM generation_versions WHERE project_id=? ORDER BY node_id,version_number ASC,id ASC`, srcProjectID)
	if err != nil {
		return nil, nil, err
	}
	statements := make([]sqlite.Statement, 0, len(rows.Values))
	versionIDMap := make(map[string]string, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 5 {
			return nil, nil, fmt.Errorf("generation: expected 5 version clone columns, got %d", len(row))
		}
		id, idOK := row[0].(string)
		nodeID, nodeOK := row[1].(string)
		outputAssetID, outputOK := row[2].(string)
		versionNumber, versionOK := row[3].(int64)
		createdAt, createdOK := row[4].(int64)
		if !idOK || !nodeOK || !outputOK || !versionOK || !createdOK {
			return nil, nil, fmt.Errorf("generation: stored version clone row has unexpected column types")
		}
		newNodeID, mapped := nodeIDMap[nodeID]
		if !mapped || newNodeID == "" {
			return nil, nil, fmt.Errorf("generation: cloned version %s references uncloned node %s", id, nodeID)
		}
		newOutputAssetID, mapped := assetIDMap[outputAssetID]
		if !mapped || newOutputAssetID == "" {
			return nil, nil, fmt.Errorf("generation: cloned version %s references uncloned output asset %s", id, outputAssetID)
		}
		newID := rand.Text()
		versionIDMap[id] = newID
		statements = append(statements, insertGenerationVersionStatement(
			newID, nil, 0, dstProjectID, newNodeID, newOutputAssetID, int(versionNumber), createdAt,
		))
	}
	return statements, versionIDMap, nil
}
