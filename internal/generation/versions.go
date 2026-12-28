package generation

import (
	"context"
	"fmt"
	"slices"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

var ErrVersionNotFound = platform.NewAppError("version_not_found", nil)

type VersionRow struct {
	ID            string
	ProjectID     string
	NodeID        string
	TaskID        string
	BatchID       string
	BatchIndex    int
	VersionNumber int
	OutputAssetID string
	CreatedAt     int64
}

func ListNodeVersionRows(ctx context.Context, store *platform.Store, nodeID string) ([]VersionRow, error) {
	if store == nil {
		return nil, fmt.Errorf("generation: store is unavailable")
	}
	rows, err := store.Query(ctx, `SELECT
		v.id,v.project_id,v.node_id,COALESCE(v.task_id,''),
		COALESCE(t.batch_id,''),COALESCE(t.batch_index,0),
		v.version_number,v.output_asset_id,v.created_at
		FROM generation_versions v
		LEFT JOIN generation_tasks t ON t.id = v.task_id
		WHERE v.node_id=?
		ORDER BY v.version_number ASC,v.created_at ASC`, nodeID)
	if err != nil {
		return nil, err
	}
	versions := make([]VersionRow, 0, len(rows.Values))
	for _, row := range rows.Values {
		version, err := versionRowFromValues(row)
		if err != nil {
			return nil, err
		}
		versions = append(versions, version)
	}
	return versions, nil
}

func ListProjectRecentVersionRows(ctx context.Context, store *platform.Store, projectID string, nodeIDs []string, limit int) (map[string][]VersionRow, error) {
	if store == nil {
		return nil, fmt.Errorf("generation: store is unavailable")
	}
	byNode := map[string][]VersionRow{}
	uniqueIDs := uniqueUsageIDs(nodeIDs)
	if limit <= 0 || len(uniqueIDs) == 0 {
		return byNode, nil
	}
	err := platform.EachIDBatch(uniqueIDs, func(batch []string) error {
		args := make([]any, 0, len(batch)+2)
		args = append(args, projectID)
		for _, nodeID := range batch {
			args = append(args, nodeID)
		}
		args = append(args, limit)
		rows, err := store.Query(ctx, `SELECT
			v.id,v.project_id,v.node_id,v.task_id,
			COALESCE(t.batch_id,''),COALESCE(t.batch_index,0),
			v.version_number,v.output_asset_id,v.created_at
			FROM (
				SELECT
					id,project_id,node_id,COALESCE(task_id,'') AS task_id,version_number,output_asset_id,created_at,
					ROW_NUMBER() OVER (PARTITION BY node_id ORDER BY version_number DESC,created_at DESC) AS rn
				FROM generation_versions
				WHERE project_id=? AND node_id IN (`+platform.SQLPlaceholders(len(batch))+`)
			) v
			LEFT JOIN generation_tasks t ON t.id = v.task_id
			WHERE v.rn <= ?
			ORDER BY v.node_id ASC,v.version_number ASC,v.created_at ASC`, args...)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			version, err := versionRowFromValues(row)
			if err != nil {
				return err
			}
			byNode[version.NodeID] = append(byNode[version.NodeID], version)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return byNode, nil
}

func ListNodeRecentVersionRows(ctx context.Context, store *platform.Store, nodeID string, limit int) ([]VersionRow, error) {
	if store == nil {
		return nil, fmt.Errorf("generation: store is unavailable")
	}
	if limit <= 0 {
		return []VersionRow{}, nil
	}
	rows, err := store.Query(ctx, `SELECT
		v.id,v.project_id,v.node_id,COALESCE(v.task_id,''),
		COALESCE(t.batch_id,''),COALESCE(t.batch_index,0),
		v.version_number,v.output_asset_id,v.created_at
		FROM generation_versions v
		LEFT JOIN generation_tasks t ON t.id = v.task_id
		WHERE v.node_id=?
		ORDER BY v.version_number DESC,v.created_at DESC
		LIMIT ?`, nodeID, limit)
	if err != nil {
		return nil, err
	}
	versions := make([]VersionRow, 0, len(rows.Values))
	for _, row := range rows.Values {
		version, err := versionRowFromValues(row)
		if err != nil {
			return nil, err
		}
		versions = append(versions, version)
	}
	slices.Reverse(versions)
	return versions, nil
}

func GetNodeVersionRow(ctx context.Context, store *platform.Store, nodeID, versionID string) (VersionRow, error) {
	if store == nil {
		return VersionRow{}, fmt.Errorf("generation: store is unavailable")
	}
	rows, err := store.Query(ctx, `SELECT
		v.id,v.project_id,v.node_id,COALESCE(v.task_id,''),
		COALESCE(t.batch_id,''),COALESCE(t.batch_index,0),
		v.version_number,v.output_asset_id,v.created_at
		FROM generation_versions v
		LEFT JOIN generation_tasks t ON t.id = v.task_id
		WHERE v.id=? AND v.node_id=?`, versionID, nodeID)
	if err != nil {
		return VersionRow{}, err
	}
	if len(rows.Values) == 0 {
		return VersionRow{}, fmt.Errorf("%w: node=%s version=%s", ErrVersionNotFound, nodeID, versionID)
	}
	return versionRowFromValues(rows.Values[0])
}

func CountProjectNodeVersions(ctx context.Context, store *platform.Store, projectID string) (map[string]int, error) {
	if store == nil {
		return nil, fmt.Errorf("generation: store is unavailable")
	}
	rows, err := store.Query(ctx, `SELECT node_id,COUNT(*)
		FROM generation_versions WHERE project_id=? GROUP BY node_id`, projectID)
	if err != nil {
		return nil, err
	}
	counts := make(map[string]int, len(rows.Values))
	for _, row := range rows.Values {
		nodeID, nodeOK := row[0].(string)
		count, countOK := row[1].(int64)
		if !nodeOK || !countOK {
			return nil, fmt.Errorf("generation: stored version count has unexpected types")
		}
		counts[nodeID] = int(count)
	}
	return counts, nil
}

func CountNodeVersions(ctx context.Context, store *platform.Store, nodeID string) (int, error) {
	if store == nil {
		return 0, fmt.Errorf("generation: store is unavailable")
	}
	rows, err := store.Query(ctx, `SELECT COUNT(*) FROM generation_versions WHERE node_id=?`, nodeID)
	if err != nil {
		return 0, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		return 0, fmt.Errorf("generation: stored version count has unexpected shape")
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		return 0, fmt.Errorf("generation: stored version count has unexpected type")
	}
	return int(count), nil
}

func HasNodeGenerationOutcomes(ctx context.Context, store *platform.Store, nodeID string) (bool, error) {
	if store == nil || nodeID == "" {
		return false, nil
	}
	count, err := CountNodeVersions(ctx, store, nodeID)
	if err != nil {
		return false, err
	}
	if count > 0 {
		return true, nil
	}
	return countTasks(ctx, store, `SELECT COUNT(*) FROM generation_tasks WHERE node_id=? AND target_kind='node' AND status='succeeded'`, nodeID)
}

func ListNodeSucceededTaskIDs(ctx context.Context, store *platform.Store, nodeID string) ([]string, error) {
	if store == nil {
		return nil, fmt.Errorf("generation: store is unavailable")
	}
	if nodeID == "" {
		return []string{}, nil
	}
	rows, err := store.Query(ctx, `SELECT id FROM generation_tasks
		WHERE node_id=? AND target_kind='node' AND status='succeeded'
		ORDER BY id ASC`, nodeID)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			return nil, fmt.Errorf("generation: expected 1 succeeded task column")
		}
		id, ok := row[0].(string)
		if !ok {
			return nil, fmt.Errorf("generation: stored task id has unexpected type %T", row[0])
		}
		ids = append(ids, id)
	}
	return ids, nil
}

func DeleteGenerationVersionStatement(nodeID, versionID string) sqlite.Statement {
	return sqlite.Statement{
		SQL:  "DELETE FROM generation_versions WHERE id=? AND node_id=?",
		Args: []any{versionID, nodeID},
	}
}

func insertGenerationVersionStatement(versionID string, taskID any, projectID, nodeID, outputAssetID string, versionNumber int, createdAt int64) sqlite.Statement {
	return sqlite.Statement{
		SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES(?,?,?,?,?,?,?)`,
		Args: []any{
			versionID, projectID, nodeID, taskID, versionNumber,
			outputAssetID, createdAt,
		},
	}
}

func RestoreVersionStatements(ctx context.Context, store *platform.Store, versions []VersionRow) ([]sqlite.Statement, error) {
	if store == nil {
		return nil, fmt.Errorf("generation: store is unavailable")
	}
	statements := make([]sqlite.Statement, 0, len(versions))
	err := store.WithWrite(ctx, func(ctx context.Context) error {
		usedTaskIDs := map[string]bool{}
		for _, version := range versions {
			var taskID any
			if version.TaskID != "" && !usedTaskIDs[version.TaskID] {
				rows, err := store.Query(ctx, `SELECT 1 FROM generation_tasks task
					WHERE task.id=? AND task.project_id=? AND task.node_id=? AND task.target_kind='node'
					AND NOT EXISTS(
						SELECT 1 FROM generation_versions occupied
						WHERE occupied.task_id=task.id
					)`, version.TaskID, version.ProjectID, version.NodeID)
				if err != nil {
					return err
				}
				if len(rows.Values) > 0 {
					taskID = version.TaskID
					usedTaskIDs[version.TaskID] = true
				}
			}
			statements = append(statements, insertGenerationVersionStatement(
				version.ID, taskID, version.ProjectID, version.NodeID,
				version.OutputAssetID, version.VersionNumber, version.CreatedAt,
			))
		}
		return nil
	})
	return statements, err
}

func versionRowFromValues(row []any) (VersionRow, error) {
	if len(row) != 9 {
		return VersionRow{}, fmt.Errorf("generation: expected 9 version columns, got %d", len(row))
	}
	id, idOK := row[0].(string)
	projectID, projectOK := row[1].(string)
	nodeID, nodeOK := row[2].(string)
	taskID, taskOK := row[3].(string)
	batchID, batchOK := row[4].(string)
	batchIndex, indexOK := row[5].(int64)
	versionNumber, numberOK := row[6].(int64)
	outputAssetID, outputOK := row[7].(string)
	createdAt, createdOK := row[8].(int64)
	if !idOK || !projectOK || !nodeOK || !taskOK || !batchOK || !indexOK || !numberOK || !outputOK || !createdOK {
		return VersionRow{}, fmt.Errorf("generation: stored version has unexpected column types")
	}
	return VersionRow{
		ID:            id,
		ProjectID:     projectID,
		NodeID:        nodeID,
		TaskID:        taskID,
		BatchID:       batchID,
		BatchIndex:    int(batchIndex),
		VersionNumber: int(versionNumber),
		OutputAssetID: outputAssetID,
		CreatedAt:     createdAt,
	}, nil
}
