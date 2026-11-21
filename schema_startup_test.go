package main

import (
	"context"
	"errors"
	"path/filepath"
	"sort"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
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
