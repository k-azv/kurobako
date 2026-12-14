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

func appMigrationVersions(migrations []platform.Migration) []int64 {
	versions := make([]int64, len(migrations))
	for i, m := range migrations {
		versions[i] = m.Version
	}
	sort.Slice(versions, func(i, j int) bool { return versions[i] < versions[j] })
	return versions
}
