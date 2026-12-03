package main

import (
	"context"
	"errors"
	"path/filepath"
	"sort"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

func closeAssembledServices(services *appServices) error {
	if services == nil {
		return nil
	}
	services.changes.Close()
	return errors.Join(
		services.catalog.Close(),
		services.store.Close(),
		services.media.Close(),
	)
}

func TestStartupSchemaCheckUsesAssemblyMigrations(t *testing.T) {
	ctx := context.Background()
	t.Run("exact schema survives restart", func(t *testing.T) {
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		services, err := assembleAppServices(ctx, appServiceOptions{DataDir: dataDir, DBPath: dbPath})
		if err != nil {
			t.Fatal(err)
		}
		created, err := services.projects.CreateProject(ctx, "保留项目")
		if err != nil {
			t.Fatal(err)
		}
		if err := closeAssembledServices(services); err != nil {
			t.Fatal(err)
		}
		if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()); err != nil {
			t.Fatal(err)
		}
		services, err = assembleAppServices(ctx, appServiceOptions{DataDir: dataDir, DBPath: dbPath})
		if err != nil {
			t.Fatal(err)
		}
		defer closeAssembledServices(services)
		restored, err := services.projects.GetProject(ctx, created.ID)
		if err != nil || restored.Name != "保留项目" {
			t.Fatalf("restored project = %#v, %v", restored, err)
		}
	})

	t.Run("version mismatch rebuilds and restarts", func(t *testing.T) {
		dataDir := t.TempDir()
		dbPath := filepath.Join(dataDir, "kurobako.db")
		migrations := appMigrations()
		services, err := assembleAppServices(ctx, appServiceOptions{DataDir: dataDir, DBPath: dbPath})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := services.projects.CreateProject(ctx, "旧项目"); err != nil {
			t.Fatal(err)
		}
		if err := closeAssembledServices(services); err != nil {
			t.Fatal(err)
		}
		extraVersion := nextAppMigrationVersion(migrations)
		setup := func(t *testing.T) {
			t.Helper()
			store, err := platform.OpenStore(ctx, dbPath)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := store.Close(); err != nil {
					t.Errorf("close schema setup store: %v", err)
				}
			}()
			if _, err := store.Transaction(ctx, []sqlite.Statement{{
				SQL:  "INSERT INTO schema_migrations(version) VALUES(?)",
				Args: []any{extraVersion},
			}}); err != nil {
				t.Fatal(err)
			}
		}
		setup(t)
		if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations); err != nil {
			t.Fatal(err)
		}
		services, err = assembleAppServices(ctx, appServiceOptions{DataDir: dataDir, DBPath: dbPath})
		if err != nil {
			t.Fatal(err)
		}
		defer closeAssembledServices(services)
		rows, err := services.store.Query(ctx, "SELECT version FROM schema_migrations ORDER BY version")
		if err != nil {
			t.Fatal(err)
		}
		got := make([]int64, 0, len(rows.Values))
		for _, row := range rows.Values {
			version, ok := row[0].(int64)
			if !ok {
				t.Fatalf("stored migration version has type %T", row[0])
			}
			got = append(got, version)
		}
		want := appMigrationVersions(migrations)
		if len(got) != len(want) {
			t.Fatalf("versions = %v, want %v", got, want)
		}
		for index := range want {
			if got[index] != want[index] {
				t.Fatalf("versions = %v, want %v", got, want)
			}
		}
		projects, err := services.projects.ListProjects(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(projects) != 0 {
			t.Fatalf("rebuilt database retained projects: %#v", projects)
		}
	})
}

func TestStartupRestoresDraftAssetDeletionProtection(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	options := appServiceOptions{DataDir: dataDir, DBPath: filepath.Join(dataDir, "kurobako.db")}
	services, err := assembleAppServices(ctx, options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = closeAssembledServices(services) })
	project, err := services.projects.CreateProject(ctx, "草稿引用")
	if err != nil {
		t.Fatal(err)
	}
	target, err := services.nodes.CreateNode(ctx, project.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	source, err := services.nodes.CreateNode(ctx, project.ID, "text")
	if err != nil {
		t.Fatal(err)
	}
	importAsset := func(name string) string {
		t.Helper()
		record, err := services.assets.ImportImageFile(ctx, project.ID,
			writeProjectCleanupPNG(t, dataDir, name, 4, 4))
		if err != nil {
			t.Fatal(err)
		}
		return record.ID
	}
	first := importAsset("draft-first.png")
	second := importAsset("draft-second.png")
	deleted := importAsset("draft-deleted.png")
	for _, id := range []string{first, second, deleted} {
		if err := services.nodes.SetDraftAsset(ctx, target.ID, "reference", id); err != nil {
			t.Fatal(err)
		}
	}
	// Reproduce a drifted index with a live reference and an already-deleted one.
	if _, err := services.store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "DELETE FROM node_drafts WHERE node_id=? AND asset_id IN (?,?)",
		Args: []any{target.ID, first, deleted},
	}}); err != nil {
		t.Fatal(err)
	}
	if deletion, err := services.assets.DeleteProjectAsset(ctx, deleted, nil, false); err != nil || !deletion.Deleted {
		t.Fatalf("seed deleted draft asset: %+v, %v", deletion, err)
	}
	if err := closeAssembledServices(services); err != nil {
		t.Fatal(err)
	}
	restarted, err := assembleAppServices(ctx, options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = closeAssembledServices(restarted) })

	deletion, err := restarted.assets.DeleteProjectAsset(ctx, first, nil, false)
	if err != nil || deletion.Deleted || deletion.BlockedTier != asset.UsageTierBlocking {
		t.Fatalf("draft reference deletion after restart = %+v, %v", deletion, err)
	}
	if err := restarted.nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	draft, err := restarted.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || draft.Revision != 5 || len(draft.References) != 3 || draft.References[0].AssetID != first ||
		draft.References[1].AssetID != second || draft.References[2].SourceNodeID != source.ID {
		t.Fatalf("draft after restart and link editing = %+v, %v", draft, err)
	}
}

func appMigrationVersions(migrations []platform.Migration) []int64 {
	versions := make([]int64, 0, len(migrations))
	for _, migration := range migrations {
		versions = append(versions, migration.Version)
	}
	sort.Slice(versions, func(left, right int) bool {
		return versions[left] < versions[right]
	})
	return versions
}

func nextAppMigrationVersion(migrations []platform.Migration) int64 {
	versions := appMigrationVersions(migrations)
	if len(versions) == 0 {
		return 1
	}
	return versions[len(versions)-1] + 1
}
