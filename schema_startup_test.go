package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type namingStartupProjectChecker struct{}

func (namingStartupProjectChecker) ProjectExists(context.Context, string) (bool, error) {
	return true, nil
}

func TestStartupSchemaCheckUsesAssemblyMigrations(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	migrations := appMigrations()

	t.Run("exact schema survives restart", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		s := openAppServicesAt(t, dataDir, dbPath)
		created := must(s.projects.CreateProject(ctx, "保留项目"))(t)
		mustOK(t, closeAssembledServices(s))
		mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations))
		restarted := openAppServicesAt(t, dataDir, dbPath)
		if restored := must(restarted.projects.GetProject(ctx, created.ID))(t); restored.Name != "保留项目" {
			t.Fatalf("restored project = %#v", restored)
		}
	})

	t.Run("version mismatch rebuilds and restarts", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		s := openAppServicesAt(t, dataDir, dbPath)
		must(s.projects.CreateProject(ctx, "旧项目"))(t)
		mustOK(t, closeAssembledServices(s))
		versions := appMigrationVersions(migrations)
		extraVersion := int64(1)
		if len(versions) > 0 {
			extraVersion = versions[len(versions)-1] + 1
		}
		setupStore := testkit.OpenStoreAt(t, dbPath)
		mustExec(t, setupStore, sqlite.Statement{SQL: "INSERT INTO schema_migrations(version) VALUES(?)", Args: []any{extraVersion}})
		_ = setupStore.Close()

		mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations))
		restarted := openAppServicesAt(t, dataDir, dbPath)
		rows := must(restarted.store.Query(ctx, "SELECT version FROM schema_migrations ORDER BY version"))(t)
		got := make([]int64, len(rows.Values))
		for i, row := range rows.Values {
			got[i] = row[0].(int64)
		}
		if !slices.Equal(got, versions) {
			t.Fatalf("versions = %v, want %v", got, versions)
		}
		if projects := must(restarted.projects.ListProjects(ctx))(t); len(projects) != 0 {
			t.Fatalf("rebuilt projects = %#v", projects)
		}
	})

	t.Run("schema drift rebuilds renamed config asset index", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		versions := appMigrationVersions(appMigrations())
		setupStore := testkit.OpenStoreAt(t, dbPath, appMigrations()...)
		mustExec(t, setupStore, sqlite.Statement{SQL: "DROP INDEX node_config_assets_asset"})
		mustExec(t, setupStore, sqlite.Statement{SQL: "ALTER TABLE node_config_assets RENAME TO node_drafts"})
		mustExec(t, setupStore, sqlite.Statement{SQL: "CREATE INDEX node_drafts_asset ON node_drafts(asset_id)"})
		_ = setupStore.Close()

		mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()))
		restarted := openAppServicesAt(t, dataDir, dbPath)
		for _, name := range []string{"node_config_assets", "node_config_assets_asset"} {
			if testkit.RowCount(t, restarted.store, "SELECT COUNT(*) FROM sqlite_schema WHERE name=?", name) != 1 {
				t.Fatalf("rebuilt schema missing %s", name)
			}
		}
		for _, name := range []string{"node_drafts", "node_drafts_asset"} {
			if testkit.RowCount(t, restarted.store, "SELECT COUNT(*) FROM sqlite_schema WHERE name=?", name) != 0 {
				t.Fatalf("rebuilt schema retained %s", name)
			}
		}
		rows := must(restarted.store.Query(ctx, "SELECT version FROM schema_migrations ORDER BY version"))(t)
		got := make([]int64, len(rows.Values))
		for i, row := range rows.Values {
			got[i] = row[0].(int64)
		}
		if !slices.Equal(got, versions) {
			t.Fatalf("versions = %v, want %v", got, versions)
		}
		mustOK(t, closeAssembledServices(restarted))
	})
}

func TestStartupRestoresConfigAssetDeletionProtection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath)
	proj := must(s.projects.CreateProject(ctx, "草稿引用"))(t)
	target := must(s.nodes.CreateNode(ctx, proj.ID, "image"))(t)
	source := must(s.nodes.CreateNode(ctx, proj.ID, "text"))(t)
	first := mustImportPNG(t, s, proj.ID, "config-first.png", 4, 4, 10)
	second := mustImportPNG(t, s, proj.ID, "config-second.png", 4, 4, 20)
	deleted := mustImportPNG(t, s, proj.ID, "config-deleted.png", 4, 4, 30)
	for _, id := range []string{first.ID, second.ID, deleted.ID} {
		mustOK(t, s.nodes.SetConfigAsset(ctx, target.ID, "reference", id))
	}
	// 模拟索引漂移：保留有效引用并移除已删引用
	mustExec(t, s.store, sqlite.Statement{
		SQL: "DELETE FROM node_config_assets WHERE node_id=? AND asset_id IN (?,?)", Args: []any{target.ID, first.ID, deleted.ID},
	})
	if res := must(s.assets.DeleteProjectAsset(ctx, deleted.ID, nil, false))(t); !res.Deleted {
		t.Fatalf("seed deleted config asset = %+v", res)
	}
	mustOK(t, closeAssembledServices(s))

	restarted := openAppServicesAt(t, dataDir, dbPath)
	if res := must(restarted.assets.DeleteProjectAsset(ctx, first.ID, nil, false))(t); res.Deleted || res.BlockedTier != asset.UsageTierBlocking {
		t.Fatalf("config reference deletion after restart = %+v", res)
	}
	mustOK(t, restarted.nodes.AddNodeReference(ctx, source.ID, target.ID))
	config := must(restarted.nodes.GetNodeConfig(ctx, target.ID))(t)
	if config.Revision != 5 || len(config.References) != 3 || config.References[0].AssetID != first.ID ||
		config.References[1].AssetID != second.ID || config.References[2].SourceNodeID != source.ID {
		t.Fatalf("config after restart = %+v", config)
	}
}

func TestNodeNameV7StartupRebuildAndPreserve(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	mediaRoot := filepath.Join(dataDir, "media")

	var legacyMigrations []platform.Migration
	for _, m := range appMigrations() {
		if m.Version < 7 {
			legacyMigrations = append(legacyMigrations, m)
		}
	}
	legacyStore := testkit.OpenStoreAt(t, dbPath, legacyMigrations...)
	legacyMedia := must(platform.NewMediaServer(mediaRoot))(t)
	legacyAssets := asset.New(legacyStore, testkit.NewChanges(t), legacyMedia)
	legacyAssets.RegisterProjectChecker(namingStartupProjectChecker{})
	legacyAsset := must(legacyAssets.ImportImageFile(ctx, "legacy-project", testkit.WritePNG(t, dataDir, "legacy-managed.png", 5, 4)))(t)
	legacyPath := filepath.Join(mediaRoot, filepath.FromSlash(legacyAsset.RelativePath))
	if _, err := os.Stat(legacyPath); err != nil {
		t.Fatalf("legacy managed file: %v", err)
	}
	_ = legacyMedia.Close()
	_ = legacyStore.Close()

	mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()))
	s := openAppServicesAt(t, dataDir, dbPath, func(o *appServiceOptions) { o.MediaRoot = mediaRoot })
	if _, err := os.Stat(legacyPath); !os.IsNotExist(err) {
		t.Fatalf("legacy managed file survived v6->v7 startup: %v", err)
	}

	proj := must(s.projects.CreateProject(ctx, "v7 节点名称"))(t)
	created := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 12, 34))(t)
	if created.Node.Name == "" || !created.Node.NameIsAuto {
		t.Fatalf("v7 automatic name = %#v", created.Node)
	}
	if renamed := must(s.nodes.RenameNode(ctx, created.Node.ID, "重启保留镜头"))(t); renamed.Name != "重启保留镜头" || renamed.NameIsAuto {
		t.Fatalf("renamed node = %#v", renamed)
	}
	currentAsset := mustImportPNG(t, s, proj.ID, "v7-kept.png", 7, 6, 0)
	must(s.nodes.SetNodeContent(ctx, created.Node.ID, currentAsset.ID))(t)
	currentPath := filepath.Join(mediaRoot, filepath.FromSlash(currentAsset.RelativePath))
	mustOK(t, closeAssembledServices(s))

	mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()))
	restarted := openAppServicesAt(t, dataDir, dbPath, func(o *appServiceOptions) { o.MediaRoot = mediaRoot })
	canvas := must(restarted.projects.GetCanvas(ctx, proj.ID))(t)
	if len(canvas.Nodes) != 1 {
		t.Fatalf("restarted canvas = %#v", canvas.Nodes)
	}
	if n := canvas.Nodes[0].Node; n.Name != "重启保留镜头" || n.NameIsAuto || n.CurrentAssetID != currentAsset.ID {
		t.Fatalf("restarted node = %#v", n)
	}
	if _, err := os.Stat(currentPath); err != nil {
		t.Fatalf("v7 managed file after restart: %v", err)
	}
}

func TestGenerationTaskSchemaV9StartupRebuildAndPreserve(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("stale v9 schema rebuilds database", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		staleMigrations := staleGenerationV9Migrations()
		legacyStore := testkit.OpenStoreAt(t, dbPath, staleMigrations...)
		mustExec(t, legacyStore,
			sqlite.Statement{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('legacy-project','旧项目',0,0,1,1,1)"},
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,supports_cancel,created_at,updated_at) VALUES('legacy-task','legacy-project','node-1','image','local_queued','provider-1','image-01','text-to-image',1,1,1)`},
		)
		if testkit.RowCount(t, legacyStore, "SELECT COUNT(*) FROM generation_tasks WHERE id='legacy-task'") != 1 {
			t.Fatal("stale v9 database did not accept legacy task row")
		}
		_ = legacyStore.Close()

		mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()))
		restarted := openAppServicesAt(t, dataDir, dbPath)
		columns := map[string]bool{}
		for _, row := range must(restarted.store.Query(ctx, "PRAGMA table_info(generation_tasks)"))(t).Values {
			if len(row) > 1 {
				columns[row[1].(string)] = true
			}
		}
		for _, name := range []string{
			"execution_snapshot_json", "submit_evidence", "cancel_capability", "remote_meta_json",
			"next_poll_at", "poll_fail_count", "finish_reason",
		} {
			if !columns[name] {
				t.Fatalf("rebuilt schema missing %s: %#v", name, columns)
			}
		}
		if columns["supports_cancel"] {
			t.Fatalf("rebuilt schema retained supports_cancel: %#v", columns)
		}
		if testkit.RowCount(t, restarted.store, "SELECT COUNT(*) FROM sqlite_schema WHERE name='generation_tasks_control_poll_due'") != 1 {
			t.Fatal("rebuilt schema missing generation_tasks_control_poll_due")
		}
		if testkit.RowCount(t, restarted.store, "SELECT COUNT(*) FROM generation_tasks") != 0 ||
			testkit.RowCount(t, restarted.store, "SELECT COUNT(*) FROM projects") != 0 {
			t.Fatal("legacy rows survived schema rebuild")
		}
		rows := must(restarted.store.Query(ctx, "SELECT version FROM schema_migrations ORDER BY version"))(t)
		gotVersions := make([]int64, len(rows.Values))
		for i, row := range rows.Values {
			gotVersions[i] = row[0].(int64)
		}
		if want := appMigrationVersions(appMigrations()); !slices.Equal(gotVersions, want) {
			t.Fatalf("schema versions = %v, want %v", gotVersions, want)
		}
	})

	t.Run("current v9 restart preserves task fields", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		s := openAppServicesAt(t, dataDir, dbPath)
		proj := must(s.projects.CreateProject(ctx, "保留任务"))(t)
		mustExec(t, s.store, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,remote_meta_json,
				next_poll_at,poll_fail_count,progress,finish_reason,error_code,error_params,created_at,updated_at,finished_at
			) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			Args: []any{
				"restored-task", proj.ID, "node-1", "video", "queued", "provider-1", "MiniMax-H3", "text-to-video",
				"", "{}", `{"version":1,"binding":"model/minimax/MiniMax-H3","cancel_capability":"queued_only"}`,
				"accepted", "queued_only", "remote-1", `{"handle_meta":{"region":"cn"}}`,
				1234, 2, 0.4, "length", "", "{}", 100, 100, 0,
			},
		})
		mustOK(t, closeAssembledServices(s))
		providers := []byte(`{"schema_version":1,"providers":[{"id":"provider-1","name":"恢复账号","preset_id":"minimax","site_id":"cn","api_key":"seed-key-value","models":[{"model_id":"MiniMax-H3","node_kind":"video","source":"builtin","enabled":true}],"created_at":1,"updated_at":1}]}`)
		mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), providers, 0o600))

		mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()))
		restarted := openAppServicesAt(t, dataDir, dbPath)
		task := must(restarted.catalog.GetTask(ctx, "restored-task"))(t)
		if task.Status != generation.TaskStatusQueued || task.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			task.CancelCapability != generation.CancelCapabilityQueuedOnly ||
			!slices.Equal(task.AllowedActions, []generation.TaskAllowedAction{
				generation.TaskActionCancel, generation.TaskActionRefresh, generation.TaskActionAbandon,
			}) ||
			task.ProtectedMode || task.RemoteTaskID != "remote-1" || task.Progress != 0.4 ||
			task.FinishReason != "length" || task.ErrorCode != "" || len(task.ErrorParams) != 0 ||
			task.CreatedAt != 100 || task.UpdatedAt <= 100 || task.FinishedAt != 0 {
			t.Fatalf("restored task = %#v", task)
		}
		rows := must(restarted.store.Query(ctx,
			"SELECT execution_snapshot_json,remote_meta_json,next_poll_at,poll_fail_count FROM generation_tasks WHERE id='restored-task'"))(t)
		if len(rows.Values) != 1 || rows.Values[0][0] != `{"version":1,"binding":"model/minimax/MiniMax-H3","cancel_capability":"queued_only"}` ||
			rows.Values[0][1] != `{"handle_meta":{"region":"cn"}}` ||
			rows.Values[0][2] != task.UpdatedAt+2000 || rows.Values[0][3] != int64(2) {
			t.Fatalf("restored task payload = %#v", rows.Values)
		}
	})
}

func staleGenerationV9Migrations() []platform.Migration {
	migrations := make([]platform.Migration, 0, len(appMigrations()))
	for _, migration := range appMigrations() {
		if migration.Version == 9 {
			continue
		}
		migrations = append(migrations, migration)
	}
	return append(migrations, platform.Migration{
		Version: 9,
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
				error_code TEXT NOT NULL DEFAULT '',
				error_params TEXT NOT NULL DEFAULT '{}',
				output_asset_id TEXT REFERENCES project_assets(id) ON DELETE SET NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				finished_at INTEGER NOT NULL DEFAULT 0,
				UNIQUE(project_id,id)
			)`},
			{SQL: `CREATE INDEX generation_tasks_project_status ON generation_tasks(project_id,status)`},
			{SQL: `CREATE INDEX generation_tasks_project_created ON generation_tasks(project_id,created_at DESC,id DESC)`},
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
			{SQL: `CREATE INDEX generation_task_inputs_input_asset ON generation_task_inputs(input_asset_id)`},
			{SQL: `CREATE UNIQUE INDEX generation_tasks_node_nonterminal
				ON generation_tasks(node_id) WHERE status IN ('local_queued','submitting','queued','running','downloading_archiving','uncertain')`},
			{SQL: `CREATE UNIQUE INDEX generation_versions_task
				ON generation_versions(task_id) WHERE task_id IS NOT NULL`},
		},
	})
}

func appMigrationVersions(migrations []platform.Migration) []int64 {
	versions := make([]int64, len(migrations))
	for i, m := range migrations {
		versions[i] = m.Version
	}
	sort.Slice(versions, func(i, j int) bool { return versions[i] < versions[j] })
	return versions
}
