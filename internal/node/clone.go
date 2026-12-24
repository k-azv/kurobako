package node

import (
	"context"
	"crypto/rand"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
)

type sourceNodeClone struct {
	id                string
	kind              string
	name              string
	nameIsAuto        bool
	typeLocked        bool
	currentAssetID    string
	selectedVersionID string
	nextVersionNumber int
}

type sourceConfigClone struct {
	raw      string
	revision int
}

// PrepareProjectClone 按画布顺序（余下节点按 rowid）克隆节点、配置与连线，并在节点前输出版本语句以满足选中版本外键
func (service *Service) PrepareProjectClone(ctx context.Context, srcProjectID, dstProjectID string, nodeOrder []string, assetIDMap, designSheetIDMap map[string]string) ([]sqlite.Statement, map[string]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	rows, err := service.store.Query(ctx, `SELECT id,type,name,name_is_auto,type_locked,
		COALESCE(current_asset_id,''),COALESCE(selected_version_id,''),next_version_number
		FROM nodes WHERE project_id=? ORDER BY rowid ASC`, srcProjectID)
	if err != nil {
		return nil, nil, err
	}
	byID := make(map[string]sourceNodeClone, len(rows.Values))
	rowOrder := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 8 {
			return nil, nil, fmt.Errorf("node: expected 8 clone columns, got %d", len(row))
		}
		id, idOK := row[0].(string)
		kind, kindOK := row[1].(string)
		name, nameOK := row[2].(string)
		nameIsAuto, nameAutoOK := row[3].(int64)
		typeLocked, lockedOK := row[4].(int64)
		currentAssetID, assetOK := row[5].(string)
		selectedVersionID, versionOK := row[6].(string)
		nextVersionNumber, nextOK := row[7].(int64)
		if !idOK || !kindOK || !nameOK || !nameAutoOK || !lockedOK || !assetOK || !versionOK || !nextOK {
			return nil, nil, fmt.Errorf("node: stored clone node has unexpected column types")
		}
		byID[id] = sourceNodeClone{
			id: id, kind: kind, name: name,
			nameIsAuto: nameIsAuto != 0, typeLocked: typeLocked != 0,
			currentAssetID: currentAssetID, selectedVersionID: selectedVersionID,
			nextVersionNumber: int(nextVersionNumber),
		}
		rowOrder = append(rowOrder, id)
	}
	ordered := make([]sourceNodeClone, 0, len(rowOrder))
	seen := make(map[string]bool, len(rowOrder))
	for _, id := range nodeOrder {
		if seen[id] {
			continue
		}
		nodeRow, ok := byID[id]
		if !ok {
			continue
		}
		seen[id] = true
		ordered = append(ordered, nodeRow)
	}
	for _, id := range rowOrder {
		if seen[id] {
			continue
		}
		seen[id] = true
		ordered = append(ordered, byID[id])
	}
	nodeIDMap := make(map[string]string, len(ordered))
	for _, row := range ordered {
		nodeIDMap[row.id] = rand.Text()
	}

	versionStatements, versionIDMap, err := generation.CloneProjectVersionStatements(
		ctx, service.store, srcProjectID, dstProjectID, nodeIDMap, assetIDMap,
	)
	if err != nil {
		return nil, nil, err
	}
	statements := make([]sqlite.Statement, 0, len(versionStatements)+len(ordered))
	statements = append(statements, versionStatements...)
	for _, row := range ordered {
		var currentAssetID any
		if row.currentAssetID != "" {
			mapped, ok := assetIDMap[row.currentAssetID]
			if !ok || mapped == "" {
				return nil, nil, fmt.Errorf("node: cloned node %s references uncloned asset %s", row.id, row.currentAssetID)
			}
			currentAssetID = mapped
		}
		var selectedVersionID any
		if row.selectedVersionID != "" {
			mapped, ok := versionIDMap[row.selectedVersionID]
			if !ok || mapped == "" {
				return nil, nil, fmt.Errorf("node: cloned node %s references uncloned version %s", row.id, row.selectedVersionID)
			}
			selectedVersionID = mapped
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO nodes(
				id,project_id,type,name,name_is_auto,type_locked,
				current_asset_id,selected_version_id,next_version_number
			) VALUES(?,?,?,?,?,?,?,?,?)`,
			Args: []any{
				nodeIDMap[row.id], dstProjectID, row.kind, row.name, row.nameIsAuto, row.typeLocked,
				currentAssetID, selectedVersionID, row.nextVersionNumber,
			},
		})
	}

	configRows, err := service.store.Query(ctx, `SELECT c.node_id,c.config,c.revision
		FROM node_config c JOIN nodes n ON n.id=c.node_id
		WHERE n.project_id=? ORDER BY c.node_id ASC`, srcProjectID)
	if err != nil {
		return nil, nil, err
	}
	configs := make(map[string]sourceConfigClone, len(configRows.Values))
	for _, row := range configRows.Values {
		if len(row) != 3 {
			return nil, nil, fmt.Errorf("node: expected 3 clone config columns, got %d", len(row))
		}
		nodeID, nodeOK := row[0].(string)
		raw, rawOK := row[1].(string)
		revision, revisionOK := row[2].(int64)
		if !nodeOK || !rawOK || !revisionOK {
			return nil, nil, fmt.Errorf("node: stored clone config has unexpected column types")
		}
		configs[nodeID] = sourceConfigClone{raw: raw, revision: int(revision)}
	}
	for _, row := range ordered {
		configRow, ok := configs[row.id]
		if !ok {
			continue
		}
		config, err := decodeNodeConfig(configRow.raw)
		if err != nil {
			return nil, nil, fmt.Errorf("node: clone config for %s: %w", row.id, err)
		}
		for index := range config.References {
			slot := &config.References[index]
			if slot.SourceNodeID != "" {
				mapped, ok := nodeIDMap[slot.SourceNodeID]
				if !ok || mapped == "" {
					return nil, nil, fmt.Errorf("node: cloned config for %s references uncloned node %s", row.id, slot.SourceNodeID)
				}
				slot.SourceNodeID = mapped
			}
			if slot.Kind == "independent_asset" {
				if slot.AssetID == "" {
					return nil, nil, fmt.Errorf("node: cloned config for %s has empty independent asset", row.id)
				}
				mapped, ok := assetIDMap[slot.AssetID]
				if !ok || mapped == "" {
					return nil, nil, fmt.Errorf("node: cloned config for %s references uncloned asset %s", row.id, slot.AssetID)
				}
				slot.AssetID = mapped
			}
			if slot.Kind == "design_sheet" {
				if mapped, ok := designSheetIDMap[slot.DesignSheetID]; ok && mapped != "" {
					slot.DesignSheetID = mapped
				}
				slot.SourceNodeID = ""
				slot.AssetID = ""
				slot.Role = "reference"
			}
			slot.Media = nil
			slot.DesignSheet = nil
		}
		configStatements, err := nodeConfigStatements(nodeIDMap[row.id], config, configRow.revision)
		if err != nil {
			return nil, nil, err
		}
		statements = append(statements, configStatements...)
	}

	edgeRows, err := service.store.Query(ctx, `SELECT r.source_node_id,r.target_node_id
		FROM node_references r JOIN nodes n ON n.id=r.source_node_id
		WHERE n.project_id=? ORDER BY r.source_node_id,r.target_node_id`, srcProjectID)
	if err != nil {
		return nil, nil, err
	}
	for _, row := range edgeRows.Values {
		if len(row) != 2 {
			return nil, nil, fmt.Errorf("node: expected 2 clone reference columns, got %d", len(row))
		}
		sourceID, sourceOK := row[0].(string)
		targetID, targetOK := row[1].(string)
		if !sourceOK || !targetOK {
			return nil, nil, fmt.Errorf("node: stored clone reference has unexpected column types")
		}
		newSourceID, mapped := nodeIDMap[sourceID]
		if !mapped || newSourceID == "" {
			return nil, nil, fmt.Errorf("node: cloned reference source %s is uncloned", sourceID)
		}
		newTargetID, mapped := nodeIDMap[targetID]
		if !mapped || newTargetID == "" {
			return nil, nil, fmt.Errorf("node: cloned reference target %s is uncloned", targetID)
		}
		statements = append(statements, sqlite.Statement{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
			Args: []any{newSourceID, newTargetID},
		})
	}
	return statements, nodeIDMap, nil
}
