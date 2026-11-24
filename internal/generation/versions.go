package generation

import (
	"context"
	"errors"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

// ErrVersionNotFound reports a generation version that does not belong to the
// requested node.
var ErrVersionNotFound = errors.New("generation: version not found")

// VersionRow is the persisted identity and output of one generation version.
type VersionRow struct {
	ID            string
	ProjectID     string
	NodeID        string
	TaskID        string
	VersionNumber int
	OutputAssetID string
	CreatedAt     int64
}

// ListNodeVersionRows returns a node's versions in ascending version order.
func ListNodeVersionRows(ctx context.Context, store *platform.Store, nodeID string) ([]VersionRow, error) {
	if store == nil {
		return nil, fmt.Errorf("generation: store is unavailable")
	}
	rows, err := store.Query(ctx, `SELECT
		id,project_id,node_id,COALESCE(task_id,''),version_number,output_asset_id,created_at
		FROM generation_versions WHERE node_id=?
		ORDER BY version_number ASC,created_at ASC`, nodeID)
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

// GetNodeVersionRow returns one version only when it belongs to nodeID.
func GetNodeVersionRow(ctx context.Context, store *platform.Store, nodeID, versionID string) (VersionRow, error) {
	if store == nil {
		return VersionRow{}, fmt.Errorf("generation: store is unavailable")
	}
	rows, err := store.Query(ctx, `SELECT
		id,project_id,node_id,COALESCE(task_id,''),version_number,output_asset_id,created_at
		FROM generation_versions WHERE id=? AND node_id=?`, versionID, nodeID)
	if err != nil {
		return VersionRow{}, err
	}
	if len(rows.Values) == 0 {
		return VersionRow{}, fmt.Errorf("%w: node=%s version=%s", ErrVersionNotFound, nodeID, versionID)
	}
	return versionRowFromValues(rows.Values[0])
}

// CountProjectNodeVersions counts versions grouped by node for one project.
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

// CountNodeVersions counts one node's persisted generation versions.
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

// DeleteGenerationVersionStatement removes only the version row itself.
func DeleteGenerationVersionStatement(nodeID, versionID string) sqlite.Statement {
	return sqlite.Statement{
		SQL:  "DELETE FROM generation_versions WHERE id=? AND node_id=?",
		Args: []any{versionID, nodeID},
	}
}

// insertGenerationVersionStatement builds the version row for one successful
// media archive.
func insertGenerationVersionStatement(versionID, taskID, projectID, nodeID, outputAssetID string, versionNumber int, createdAt int64) sqlite.Statement {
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

// RestoreVersionStatements rebuilds version rows while keeping a task
// association only when the task belongs to the same project and node and no
// other restored or persisted version owns it.
func RestoreVersionStatements(ctx context.Context, store *platform.Store, versions []VersionRow) ([]sqlite.Statement, error) {
	if store == nil {
		return nil, fmt.Errorf("generation: store is unavailable")
	}
	statements := make([]sqlite.Statement, 0, len(versions))
	err := store.WithWrite(ctx, func(ctx context.Context) error {
		usedTasks := map[string]bool{}
		for _, version := range versions {
			var taskID any
			if version.TaskID != "" && !usedTasks[version.TaskID] {
				rows, err := store.Query(ctx, `SELECT 1 FROM generation_tasks task
					WHERE task.id=? AND task.project_id=? AND task.node_id=?
					AND NOT EXISTS(
						SELECT 1 FROM generation_versions occupied WHERE occupied.task_id=task.id
					)`, version.TaskID, version.ProjectID, version.NodeID)
				if err != nil {
					return err
				}
				if len(rows.Values) > 0 {
					taskID = version.TaskID
					usedTasks[version.TaskID] = true
				}
			}
			statements = append(statements, sqlite.Statement{
				SQL: `INSERT INTO generation_versions(
					id,project_id,node_id,task_id,version_number,output_asset_id,created_at
				) VALUES(?,?,?,?,?,?,?)`,
				Args: []any{
					version.ID, version.ProjectID, version.NodeID, taskID,
					version.VersionNumber, version.OutputAssetID, version.CreatedAt,
				},
			})
		}
		return nil
	})
	return statements, err
}

func versionRowFromValues(row []any) (VersionRow, error) {
	if len(row) != 7 {
		return VersionRow{}, fmt.Errorf("generation: expected 7 version columns, got %d", len(row))
	}
	id, idOK := row[0].(string)
	projectID, projectOK := row[1].(string)
	nodeID, nodeOK := row[2].(string)
	taskID, taskOK := row[3].(string)
	versionNumber, numberOK := row[4].(int64)
	outputAssetID, outputOK := row[5].(string)
	createdAt, createdOK := row[6].(int64)
	if !idOK || !projectOK || !nodeOK || !taskOK || !numberOK || !outputOK || !createdOK {
		return VersionRow{}, fmt.Errorf("generation: stored version has unexpected column types")
	}
	return VersionRow{
		ID:            id,
		ProjectID:     projectID,
		NodeID:        nodeID,
		TaskID:        taskID,
		VersionNumber: int(versionNumber),
		OutputAssetID: outputAssetID,
		CreatedAt:     createdAt,
	}, nil
}
