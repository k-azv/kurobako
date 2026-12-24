package generation

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

func Migrations() []platform.Migration {
	return []platform.Migration{{
		Version: 9,
		Statements: []sqlite.Statement{
			{SQL: `CREATE TABLE generation_tasks (
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				node_id TEXT NOT NULL,
				node_kind TEXT NOT NULL CHECK (node_kind IN ('text', 'image', 'video', 'audio')),
				status TEXT NOT NULL CHECK (status IN (` + taskStatusSQL() + `)),
				provider_id TEXT NOT NULL,
				model_id TEXT NOT NULL,
				input_mode TEXT NOT NULL,
				prompt TEXT NOT NULL DEFAULT '',
				params_json TEXT NOT NULL DEFAULT '{}',
				execution_snapshot_json TEXT NOT NULL DEFAULT '{}',
				submit_evidence TEXT NOT NULL DEFAULT 'not_sent' CHECK (submit_evidence IN (
					'not_sent', 'rejected', 'accepted', 'ambiguous'
				)),
				cancel_capability TEXT NOT NULL DEFAULT 'none' CHECK (cancel_capability IN (
					'none', 'queued_only', 'active'
				)),
				requested_count INTEGER NOT NULL DEFAULT 1 CHECK (requested_count >= 1),
				execution_mode TEXT NOT NULL DEFAULT 'single' CHECK (execution_mode IN (
					'single', 'native_batch', 'fanout'
				)),
				succeeded_count INTEGER NOT NULL DEFAULT 0,
				failed_count INTEGER NOT NULL DEFAULT 0,
				cancelled_count INTEGER NOT NULL DEFAULT 0,
				uncertain_count INTEGER NOT NULL DEFAULT 0,
				adopted_version_id TEXT NOT NULL DEFAULT '',
				remote_task_id TEXT NOT NULL DEFAULT '',
				remote_meta_json TEXT NOT NULL DEFAULT '{}',
				next_poll_at INTEGER NOT NULL DEFAULT 0,
				poll_fail_count INTEGER NOT NULL DEFAULT 0,
				progress REAL NOT NULL DEFAULT 0,
				finish_reason TEXT NOT NULL DEFAULT '',
				error_code TEXT NOT NULL DEFAULT '',
				error_params TEXT NOT NULL DEFAULT '{}',
				output_asset_id TEXT REFERENCES project_assets(id) ON DELETE SET NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				finished_at INTEGER NOT NULL DEFAULT 0,
				UNIQUE(project_id, id)
			)`},
			{SQL: `CREATE INDEX generation_tasks_project_status ON generation_tasks (project_id, status)`},
			{SQL: `CREATE INDEX generation_tasks_project_created ON generation_tasks (project_id, created_at DESC, id DESC)`},
			{SQL: `CREATE INDEX generation_tasks_node_status ON generation_tasks (node_id, status)`},
			{SQL: `CREATE INDEX generation_tasks_provider_status ON generation_tasks (provider_id, status)`},
			{SQL: `CREATE UNIQUE INDEX generation_tasks_node_nonterminal
				ON generation_tasks (node_id) WHERE status IN (` + nonTerminalStatusList() + `)`},
			{SQL: `CREATE INDEX generation_tasks_control_poll_due
				ON generation_tasks (next_poll_at ASC, id ASC)
				WHERE status IN ('queued', 'running') AND remote_task_id != '' AND next_poll_at > 0`},
			{SQL: `CREATE TABLE generation_task_candidates (
				id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL REFERENCES generation_tasks(id) ON DELETE CASCADE,
				candidate_index INTEGER NOT NULL CHECK (candidate_index >= 0),
				status TEXT NOT NULL CHECK (status IN (` + candidateStatusList() + `)),
				submit_evidence TEXT NOT NULL DEFAULT 'not_sent' CHECK (submit_evidence IN (
					'not_sent', 'rejected', 'accepted', 'ambiguous'
				)),
				remote_task_id TEXT NOT NULL DEFAULT '',
				remote_meta_json TEXT NOT NULL DEFAULT '{}',
				next_poll_at INTEGER NOT NULL DEFAULT 0,
				poll_fail_count INTEGER NOT NULL DEFAULT 0,
				progress REAL NOT NULL DEFAULT 0,
				error_code TEXT NOT NULL DEFAULT '',
				error_params TEXT NOT NULL DEFAULT '{}',
				output_asset_id TEXT REFERENCES project_assets(id) ON DELETE SET NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				finished_at INTEGER NOT NULL DEFAULT 0,
				UNIQUE(task_id, candidate_index)
			)`},
			{SQL: `CREATE INDEX generation_task_candidates_poll_due
				ON generation_task_candidates (next_poll_at ASC, task_id ASC, candidate_index ASC)
				WHERE status IN ('queued', 'running') AND remote_task_id != '' AND next_poll_at > 0`},
			{SQL: `CREATE INDEX generation_task_candidates_output_asset
				ON generation_task_candidates (output_asset_id)`},
			{SQL: `CREATE TABLE generation_versions (
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				node_id TEXT NOT NULL,
				task_id TEXT REFERENCES generation_tasks(id) ON DELETE SET NULL,
				candidate_index INTEGER NOT NULL DEFAULT 0 CHECK (candidate_index >= 0),
				version_number INTEGER NOT NULL CHECK (version_number >= 1),
				output_asset_id TEXT NOT NULL REFERENCES project_assets(id),
				created_at INTEGER NOT NULL,
				UNIQUE(node_id, version_number),
				UNIQUE(project_id, id)
			)`},
			{SQL: `CREATE INDEX generation_versions_node_number ON generation_versions (node_id, version_number ASC)`},
			{SQL: `CREATE INDEX generation_versions_output_asset ON generation_versions (output_asset_id)`},
			{SQL: `CREATE INDEX generation_versions_project ON generation_versions (project_id)`},
			{SQL: `CREATE UNIQUE INDEX generation_versions_task_candidate
				ON generation_versions (task_id, candidate_index) WHERE task_id IS NOT NULL`},
			{SQL: `CREATE TABLE generation_task_inputs (
				task_id TEXT NOT NULL REFERENCES generation_tasks(id) ON DELETE CASCADE,
				slot_index INTEGER NOT NULL CHECK (slot_index >= 0),
				role TEXT NOT NULL CHECK (length(trim(role)) > 0),
				kind TEXT NOT NULL CHECK (kind IN ('text', 'image', 'video', 'audio')),
				name TEXT NOT NULL DEFAULT '',
				input_asset_id TEXT NOT NULL REFERENCES project_assets(id) ON DELETE RESTRICT,
				input_blob_id TEXT REFERENCES blobs(id) ON DELETE RESTRICT,
				PRIMARY KEY (task_id, slot_index),
				CHECK ((kind = 'text' AND input_blob_id IS NULL) OR (kind <> 'text' AND input_blob_id IS NOT NULL))
			)`},
			{SQL: `CREATE INDEX generation_task_inputs_input_asset
				ON generation_task_inputs (input_asset_id)`},
		},
	}}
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

func HasNonTerminalProjectTasks(ctx context.Context, store *platform.Store, projectID string) (bool, error) {
	if store == nil {
		return false, nil
	}
	return countTasks(ctx, store, `SELECT COUNT(*) FROM generation_tasks
		WHERE project_id=? AND status IN (`+nonTerminalStatusList()+`)`, projectID)
}

func DeleteProjectStatements(projectID string) []sqlite.Statement {
	return []sqlite.Statement{
		{SQL: "DELETE FROM generation_versions WHERE project_id=?", Args: []any{projectID}},
		{SQL: "DELETE FROM generation_tasks WHERE project_id=?", Args: []any{projectID}},
	}
}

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
