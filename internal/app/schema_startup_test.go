package app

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

func TestStartupSchemaCheckUsesAssemblyMigrations(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	migrations := Migrations()

	t.Run("exact schema restart preserves projects node names media and task fields", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		mediaRoot := filepath.Join(dataDir, "media")
		s := openAppServicesAt(t, dataDir, dbPath, func(o *Options) { o.MediaRoot = mediaRoot })
		proj := must(s.Projects.CreateProject(ctx, "保留项目"))(t)
		created := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 12, 34))(t)
		if created.Node.Name == "" || !created.Node.NameIsAuto {
			t.Fatalf("automatic node name = %#v", created.Node)
		}
		if renamed := must(s.Nodes.RenameNode(ctx, created.Node.ID, "重启保留镜头"))(t); renamed.Name != "重启保留镜头" || renamed.NameIsAuto {
			t.Fatalf("renamed node = %#v", renamed)
		}
		currentAsset := mustImportPNG(t, s, proj.ID, "kept.png", 7, 6, 0)
		must(s.Nodes.SetNodeContent(ctx, created.Node.ID, currentAsset.ID))(t)
		currentPath := filepath.Join(mediaRoot, filepath.FromSlash(currentAsset.RelativePath))
		mustExec(t, s.Store, sqlite.Statement{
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
		}, sqlite.Statement{
			SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,remote_meta_json,
				next_poll_at,poll_fail_count,progress,error_code,error_params,created_at,updated_at,finished_at
			) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			Args: []any{
				"restored-task-c0", "restored-task", 0, "queued", "accepted", "remote-1",
				`{"handle_meta":{"region":"cn"}}`, 1234, 2, 0.4, "", "{}", 100, 100, 0,
			},
		})
		mustOK(t, s.Close())
		providers := []byte(`{"schema_version":1,"providers":[{"id":"provider-1","name":"恢复账号","preset_id":"minimax","site_id":"cn","api_key":"seed-key-value","models":[{"model_id":"MiniMax-H3","node_kind":"video","source":"builtin","enabled":true}],"created_at":1,"updated_at":1}]}`)
		mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), providers, 0o600))

		mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations))
		restarted := openAppServicesAt(t, dataDir, dbPath, func(o *Options) { o.MediaRoot = mediaRoot })
		if restored := must(restarted.Projects.GetProject(ctx, proj.ID))(t); restored.Name != "保留项目" {
			t.Fatalf("restored project = %#v", restored)
		}
		canvas := must(restarted.Projects.GetCanvas(ctx, proj.ID))(t)
		if len(canvas.Nodes) != 1 {
			t.Fatalf("restarted canvas = %#v", canvas.Nodes)
		}
		if n := canvas.Nodes[0].Node; n.Name != "重启保留镜头" || n.NameIsAuto || n.CurrentAssetID != currentAsset.ID {
			t.Fatalf("restarted node = %#v", n)
		}
		if _, err := os.Stat(currentPath); err != nil {
			t.Fatalf("managed media missing after restart: %v", err)
		}
		task := must(restarted.Catalog.GetTask(ctx, "restored-task"))(t)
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
		rows := must(restarted.Store.Query(ctx,
			"SELECT execution_snapshot_json,remote_meta_json,next_poll_at,poll_fail_count FROM generation_tasks WHERE id='restored-task'"))(t)
		if len(rows.Values) != 1 || rows.Values[0][0] != `{"version":1,"binding":"model/minimax/MiniMax-H3","cancel_capability":"queued_only"}` ||
			rows.Values[0][1] != `{"handle_meta":{"region":"cn"}}` ||
			rows.Values[0][2] != task.UpdatedAt+2000 || rows.Values[0][3] != int64(2) {
			t.Fatalf("restored task payload = %#v", rows.Values)
		}
	})

	t.Run("version mismatch rebuilds database and cleans stale media", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		mediaRoot := filepath.Join(dataDir, "media")
		s := openAppServicesAt(t, dataDir, dbPath, func(o *Options) { o.MediaRoot = mediaRoot })
		proj := must(s.Projects.CreateProject(ctx, "旧项目"))(t)
		staleAsset := mustImportPNG(t, s, proj.ID, "stale-managed.png", 5, 4, 3)
		stalePath := filepath.Join(mediaRoot, filepath.FromSlash(staleAsset.RelativePath))
		if _, err := os.Stat(stalePath); err != nil {
			t.Fatalf("stale managed file missing before rebuild: %v", err)
		}
		mustOK(t, s.Close())
		versions := appMigrationVersions(migrations)
		extraVersion := int64(1)
		if len(versions) > 0 {
			extraVersion = versions[len(versions)-1] + 1
		}
		setupStore := testkit.OpenStoreAt(t, dbPath)
		mustExec(t, setupStore, sqlite.Statement{SQL: "INSERT INTO schema_migrations(version) VALUES(?)", Args: []any{extraVersion}})
		_ = setupStore.Close()

		mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations))
		restarted := openAppServicesAt(t, dataDir, dbPath, func(o *Options) { o.MediaRoot = mediaRoot })
		rows := must(restarted.Store.Query(ctx, "SELECT version FROM schema_migrations ORDER BY version"))(t)
		got := make([]int64, len(rows.Values))
		for i, row := range rows.Values {
			got[i] = row[0].(int64)
		}
		if !slices.Equal(got, versions) {
			t.Fatalf("versions = %v, want %v", got, versions)
		}
		if projects := must(restarted.Projects.ListProjects(ctx))(t); len(projects) != 0 {
			t.Fatalf("rebuilt projects = %#v", projects)
		}
		if _, err := os.Stat(stalePath); !os.IsNotExist(err) {
			t.Fatalf("stale managed file survived schema rebuild: %v", err)
		}
	})

	t.Run("schema drift rebuilds renamed config asset index", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		versions := appMigrationVersions(migrations)
		setupStore := testkit.OpenStoreAt(t, dbPath, migrations...)
		mustExec(t, setupStore, sqlite.Statement{SQL: "DROP INDEX node_config_assets_asset"})
		mustExec(t, setupStore, sqlite.Statement{SQL: "ALTER TABLE node_config_assets RENAME TO node_drafts"})
		mustExec(t, setupStore, sqlite.Statement{SQL: "CREATE INDEX node_drafts_asset ON node_drafts(asset_id)"})
		_ = setupStore.Close()

		mustOK(t, platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations))
		restarted := openAppServicesAt(t, dataDir, dbPath)
		for _, name := range []string{"node_config_assets", "node_config_assets_asset"} {
			if testkit.RowCount(t, restarted.Store, "SELECT COUNT(*) FROM sqlite_schema WHERE name=?", name) != 1 {
				t.Fatalf("rebuilt schema missing %s", name)
			}
		}
		for _, name := range []string{"node_drafts", "node_drafts_asset"} {
			if testkit.RowCount(t, restarted.Store, "SELECT COUNT(*) FROM sqlite_schema WHERE name=?", name) != 0 {
				t.Fatalf("rebuilt schema retained %s", name)
			}
		}
		rows := must(restarted.Store.Query(ctx, "SELECT version FROM schema_migrations ORDER BY version"))(t)
		got := make([]int64, len(rows.Values))
		for i, row := range rows.Values {
			got[i] = row[0].(int64)
		}
		if !slices.Equal(got, versions) {
			t.Fatalf("versions = %v, want %v", got, versions)
		}
	})
}

func TestStartupRestoresConfigAssetDeletionProtection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openAppServicesAt(t, dataDir, dbPath)
	proj := must(s.Projects.CreateProject(ctx, "草稿引用"))(t)
	target := must(s.Nodes.CreateNode(ctx, proj.ID, "image"))(t)
	source := must(s.Nodes.CreateNode(ctx, proj.ID, "text"))(t)
	first := mustImportPNG(t, s, proj.ID, "config-first.png", 4, 4, 10)
	second := mustImportPNG(t, s, proj.ID, "config-second.png", 4, 4, 20)
	deleted := mustImportPNG(t, s, proj.ID, "config-deleted.png", 4, 4, 30)
	for _, id := range []string{first.ID, second.ID, deleted.ID} {
		mustOK(t, s.Nodes.SetConfigAsset(ctx, target.ID, "reference", id))
	}
	// 模拟索引漂移：保留有效引用并移除已删引用
	mustExec(t, s.Store, sqlite.Statement{
		SQL: "DELETE FROM node_config_assets WHERE node_id=? AND asset_id IN (?,?)", Args: []any{target.ID, first.ID, deleted.ID},
	})
	if res := must(s.Assets.DeleteProjectAsset(ctx, deleted.ID, nil, false))(t); !res.Deleted {
		t.Fatalf("seed deleted config asset = %+v", res)
	}
	mustOK(t, s.Close())

	restarted := openAppServicesAt(t, dataDir, dbPath)
	if res := must(restarted.Assets.DeleteProjectAsset(ctx, first.ID, nil, false))(t); res.Deleted || res.BlockedTier != asset.UsageTierBlocking {
		t.Fatalf("config reference deletion after restart = %+v", res)
	}
	mustOK(t, restarted.Nodes.AddNodeReference(ctx, source.ID, target.ID))
	config := must(restarted.Nodes.GetNodeConfig(ctx, target.ID))(t)
	if config.Revision != 5 || len(config.References) != 3 || config.References[0].AssetID != first.ID ||
		config.References[1].AssetID != second.ID || config.References[2].SourceNodeID != source.ID {
		t.Fatalf("config after restart = %+v", config)
	}
}

func appMigrationVersions(migrations []platform.Migration) []int64 {
	versions := make([]int64, len(migrations))
	for i, m := range migrations {
		versions[i] = m.Version
	}
	sort.Slice(versions, func(i, j int) bool { return versions[i] < versions[j] })
	return versions
}
