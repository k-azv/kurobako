package generation

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

// Migrations creates the generation task, version, and frozen-input tables.
func Migrations() []platform.Migration {
	return []platform.Migration{{
		Version: 3,
		Statements: []sqlite.Statement{
			{SQL: `CREATE TABLE generation_tasks(
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				node_id TEXT NOT NULL,
				node_kind TEXT NOT NULL CHECK(node_kind IN ('text','image','video','audio')),
				status TEXT NOT NULL CHECK(status IN ('local_queued','submitting','queued','running','downloading_archiving','uncertain','succeeded','failed','cancelled','abandoned')),
				provider_id TEXT NOT NULL,
				model_id TEXT NOT NULL,
				input_mode TEXT NOT NULL,
				prompt TEXT NOT NULL DEFAULT '',
				params_json TEXT NOT NULL DEFAULT '{}',
				remote_task_id TEXT NOT NULL DEFAULT '',
				supports_cancel INTEGER NOT NULL DEFAULT 0 CHECK(supports_cancel IN (0,1)),
				progress REAL NOT NULL DEFAULT 0,
				error_message TEXT NOT NULL DEFAULT '',
				output_asset_id TEXT REFERENCES project_assets(id) ON DELETE SET NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				finished_at INTEGER NOT NULL DEFAULT 0,
				UNIQUE(project_id,id)
			)`},
			{SQL: `CREATE INDEX generation_tasks_project_status ON generation_tasks(project_id,status)`},
			{SQL: `CREATE INDEX generation_tasks_node_status ON generation_tasks(node_id,status)`},
			{SQL: `CREATE INDEX generation_tasks_provider_status ON generation_tasks(provider_id,status)`},
			{SQL: `CREATE TABLE generation_versions(
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				node_id TEXT NOT NULL,
				task_id TEXT REFERENCES generation_tasks(id) ON DELETE SET NULL,
				version_number INTEGER NOT NULL CHECK(version_number >= 1),
				output_asset_id TEXT NOT NULL REFERENCES project_assets(id),
				created_at INTEGER NOT NULL,
				UNIQUE(node_id,version_number),
				UNIQUE(project_id,id)
			)`},
			{SQL: `CREATE INDEX generation_versions_node_number ON generation_versions(node_id,version_number ASC)`},
			{SQL: `CREATE INDEX generation_versions_output_asset ON generation_versions(output_asset_id)`},
			{SQL: `CREATE INDEX generation_versions_project ON generation_versions(project_id)`},
			{SQL: `CREATE TABLE generation_task_inputs(
				task_id TEXT NOT NULL REFERENCES generation_tasks(id) ON DELETE CASCADE,
				slot_index INTEGER NOT NULL CHECK(slot_index >= 0),
				role TEXT NOT NULL CHECK(length(trim(role)) > 0),
				kind TEXT NOT NULL CHECK(kind IN ('text','image','video','audio')),
				name TEXT NOT NULL DEFAULT '',
				input_asset_id TEXT NOT NULL REFERENCES project_assets(id) ON DELETE RESTRICT,
				input_blob_id TEXT REFERENCES blobs(id) ON DELETE RESTRICT,
				PRIMARY KEY(task_id,slot_index),
				CHECK((kind='text' AND input_blob_id IS NULL) OR (kind<>'text' AND input_blob_id IS NOT NULL))
			)`},
			{SQL: `CREATE INDEX generation_task_inputs_input_asset
				ON generation_task_inputs(input_asset_id)`},
			{SQL: `CREATE UNIQUE INDEX generation_tasks_node_nonterminal
				ON generation_tasks(node_id) WHERE status IN (` + nonTerminalStatusList() + `)`},
			{SQL: `CREATE UNIQUE INDEX generation_versions_task
				ON generation_versions(task_id) WHERE task_id IS NOT NULL`},
		},
	}}
}

// NonTerminalTaskStatuses lists the task states that still hold provider
// resources or need reconciliation. Provider deletion and connection edits
// are forbidden while any of them exists.
var NonTerminalTaskStatuses = []string{
	"local_queued",
	"submitting",
	"queued",
	"running",
	"downloading_archiving",
	"uncertain",
}

func nonTerminalStatusList() string {
	quoted := make([]string, len(NonTerminalTaskStatuses))
	for index, status := range NonTerminalTaskStatuses {
		quoted[index] = "'" + status + "'"
	}
	return strings.Join(quoted, ",")
}

func countTasks(ctx context.Context, store *platform.Store, query string, args ...any) (bool, error) {
	rows, err := store.Query(ctx, query, args...)
	if err != nil {
		return false, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		return false, fmt.Errorf("generation: expected one task count row")
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		return false, fmt.Errorf("generation: task count has type %T", rows.Values[0][0])
	}
	return count > 0, nil
}

// HasNonTerminalProjectTasks reports whether the project has a task that is
// still running or waiting for reconciliation.
func HasNonTerminalProjectTasks(ctx context.Context, store *platform.Store, projectID string) (bool, error) {
	if store == nil {
		return false, nil
	}
	return countTasks(ctx, store, `SELECT COUNT(*) FROM generation_tasks
		WHERE project_id=? AND status IN (`+nonTerminalStatusList()+`)`, projectID)
}

// HasNonTerminalProviderTasks reports whether the provider has a task that is
// still running or waiting for reconciliation.
func HasNonTerminalProviderTasks(ctx context.Context, store *platform.Store, providerID string) (bool, error) {
	if store == nil {
		return false, nil
	}
	return countTasks(ctx, store, `SELECT COUNT(*) FROM generation_tasks
		WHERE provider_id=? AND status IN (`+nonTerminalStatusList()+`)`, providerID)
}

// ProjectTaskChecker adapts generation task state to project deletion.
type ProjectTaskChecker struct {
	store *platform.Store
}

func NewProjectTaskChecker(store *platform.Store) *ProjectTaskChecker {
	return &ProjectTaskChecker{store: store}
}

func (checker *ProjectTaskChecker) HasNonTerminalProjectTasks(ctx context.Context, projectID string) (bool, error) {
	return HasNonTerminalProjectTasks(ctx, checker.store, projectID)
}

// DeleteProjectStatements deletes project generation versions before tasks.
func DeleteProjectStatements(projectID string) []sqlite.Statement {
	return []sqlite.Statement{
		{SQL: "DELETE FROM generation_versions WHERE project_id=?", Args: []any{projectID}},
		{SQL: "DELETE FROM generation_tasks WHERE project_id=?", Args: []any{projectID}},
	}
}

// DeleteNodeVersionStatements removes versions owned by deleted nodes while
// retaining their output assets and metadata.
func DeleteNodeVersionStatements(ctx context.Context, nodeIDs []string) ([]sqlite.Statement, error) {
	unique := make([]string, 0, len(nodeIDs))
	seen := make(map[string]bool, len(nodeIDs))
	for _, nodeID := range nodeIDs {
		if nodeID == "" || seen[nodeID] {
			continue
		}
		seen[nodeID] = true
		unique = append(unique, nodeID)
	}
	if len(unique) == 0 {
		return nil, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(unique)), ",")
	args := make([]any, len(unique))
	for index, nodeID := range unique {
		args[index] = nodeID
	}
	return []sqlite.Statement{{
		SQL:  "DELETE FROM generation_versions WHERE node_id IN (" + placeholders + ")",
		Args: args,
	}}, nil
}

// GenerationVersionStatements builds one version row for a node-owned archive.
func GenerationVersionStatements(versionID, taskID, projectID, nodeID, outputAssetID string, versionNumber int, createdAt int64) []sqlite.Statement {
	return []sqlite.Statement{{
		SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES(?,?,?,?,?,?,?)`,
		Args: []any{
			versionID, projectID, nodeID, taskID, versionNumber,
			outputAssetID, createdAt,
		},
	}}
}
