package platform_test

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func TestSingleInstanceActivatesAndReleasesLock(test *testing.T) {
	dataDir := test.TempDir()
	var activations atomic.Int32
	first, acquired, err := platform.AcquireSingleInstance(dataDir, func() {
		activations.Add(1)
	})
	if err != nil {
		test.Fatal(err)
	}
	if !acquired || first == nil {
		test.Fatal("first instance did not acquire the lock")
	}

	second, acquired, err := platform.AcquireSingleInstance(dataDir, nil)
	if err != nil {
		test.Fatal(err)
	}
	if acquired || second != nil {
		test.Fatal("second instance acquired an already held lock")
	}
	deadline := time.Now().Add(2 * time.Second)
	for activations.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if activations.Load() != 1 {
		test.Fatalf("activation count = %d, want 1", activations.Load())
	}

	if err := first.Close(); err != nil {
		test.Fatal(err)
	}
	third, acquired, err := platform.AcquireSingleInstance(dataDir, nil)
	if err != nil {
		test.Fatal(err)
	}
	if !acquired || third == nil {
		test.Fatal("released lock was not acquired again")
	}
	if err := third.Close(); err != nil {
		test.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "kurobako.lock")); err != nil {
		test.Fatalf("lock file should remain after close: %v", err)
	}
}

func TestSingleInstanceFailsClosed(test *testing.T) {
	test.Run("data directory is a file", func(test *testing.T) {
		path := filepath.Join(test.TempDir(), "not-a-directory")
		if err := os.WriteFile(path, []byte("file"), 0o600); err != nil {
			test.Fatal(err)
		}
		if _, _, err := platform.AcquireSingleInstance(path, nil); err == nil {
			test.Fatal("acquired a lock through a regular file")
		}
	})

	test.Run("lock file is not writable", func(test *testing.T) {
		dataDir := test.TempDir()
		lockPath := filepath.Join(dataDir, "kurobako.lock")
		if err := os.WriteFile(lockPath, []byte("locked"), 0o400); err != nil {
			test.Fatal(err)
		}
		if _, _, err := platform.AcquireSingleInstance(dataDir, nil); err == nil {
			test.Fatal("acquired an unwritable lock file")
		}
	})
}

func TestSingleInstanceIsolatesDataDirectories(test *testing.T) {
	first, acquired, err := platform.AcquireSingleInstance(test.TempDir(), nil)
	if err != nil {
		test.Fatal(err)
	}
	if !acquired {
		test.Fatal("first data directory was not acquired")
	}
	defer first.Close()
	second, acquired, err := platform.AcquireSingleInstance(test.TempDir(), nil)
	if err != nil {
		test.Fatal(err)
	}
	if !acquired || second == nil {
		test.Fatal("second data directory was blocked")
	}
	defer second.Close()
}

func testAppMigrations() []platform.Migration {
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, library.Migrations()...)
	return append(migrations, project.CanvasMigrations()...)
}

func expectedVersions(migrations []platform.Migration) []int64 {
	versions := make([]int64, 0, len(migrations))
	for _, migration := range migrations {
		versions = append(versions, migration.Version)
	}
	sort.Slice(versions, func(left, right int) bool { return versions[left] < versions[right] })
	return versions
}

func nextMigrationVersion(migrations []platform.Migration) int64 {
	var maximum int64
	for _, migration := range migrations {
		if migration.Version > maximum {
			maximum = migration.Version
		}
	}
	return maximum + 1
}

func migrateDatabase(test *testing.T, path string) {
	test.Helper()
	store, err := platform.OpenStore(context.Background(), path)
	if err != nil {
		test.Fatal(err)
	}
	defer func() {
		if err := store.Close(); err != nil {
			test.Errorf("close migrated database: %v", err)
		}
	}()
	if err := store.Migrate(context.Background(), testAppMigrations()...); err != nil {
		test.Fatal(err)
	}
}

func readVersions(test *testing.T, path string) []int64 {
	test.Helper()
	db, err := sqlite.Open(context.Background(), path, sqlite.OpenOptions{ReadOnly: true})
	if err != nil {
		test.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(context.Background(), "SELECT version FROM schema_migrations ORDER BY version")
	if err != nil {
		test.Fatal(err)
	}
	versions := make([]int64, 0, len(rows.Values))
	for _, row := range rows.Values {
		versions = append(versions, row[0].(int64))
	}
	return versions
}

func hasSchemaObject(test *testing.T, path, kind, name string) bool {
	test.Helper()
	db, err := sqlite.Open(context.Background(), path, sqlite.OpenOptions{ReadOnly: true})
	if err != nil {
		test.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(context.Background(),
		"SELECT COUNT(*) FROM sqlite_schema WHERE type=? AND name=?", kind, name)
	if err != nil {
		test.Fatal(err)
	}
	return len(rows.Values) == 1 && rows.Values[0][0].(int64) == 1
}

func assertVersions(test *testing.T, path string, migrations []platform.Migration) {
	test.Helper()
	assertVersionList(test, path, expectedVersions(migrations))
}

func assertVersionList(test *testing.T, path string, want []int64) {
	test.Helper()
	got := readVersions(test, path)
	if len(got) != len(want) {
		test.Fatalf("versions = %v, want %v", got, want)
	}
	for index := range want {
		if got[index] != want[index] {
			test.Fatalf("versions = %v, want %v", got, want)
		}
	}
}

func TestRebuildDatabaseOnSchemaMismatchKeepsExactCurrentSchema(test *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(test.TempDir(), "current.db")
	migrateDatabase(test, dbPath)
	setup := func(test *testing.T) {
		test.Helper()
		store, err := platform.OpenStore(ctx, dbPath)
		if err != nil {
			test.Fatal(err)
		}
		defer func() {
			if err := store.Close(); err != nil {
				test.Errorf("close current schema setup store: %v", err)
			}
		}()
		if _, err := store.Transaction(ctx, []sqlite.Statement{{
			SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('keep','保留',0,0,1,1,1)",
		}}); err != nil {
			test.Fatal(err)
		}
	}
	setup(test)
	if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, testAppMigrations()); err != nil {
		test.Fatal(err)
	}
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	rows, err := store.Query(ctx, "SELECT name FROM projects WHERE id='keep'")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != "保留" {
		test.Fatalf("current business row = %#v", rows.Values)
	}
}

func TestRebuildDatabaseOnSchemaMismatchRebuildsVersionSet(test *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(test.TempDir(), "version-mismatch.db")
	migrations := testAppMigrations()
	migrateDatabase(test, dbPath)
	extraVersion := nextMigrationVersion(migrations)
	setup := func(test *testing.T) {
		test.Helper()
		store, err := platform.OpenStore(ctx, dbPath)
		if err != nil {
			test.Fatal(err)
		}
		defer func() {
			if err := store.Close(); err != nil {
				test.Errorf("close version mismatch setup store: %v", err)
			}
		}()
		if _, err := store.Transaction(ctx, []sqlite.Statement{
			{SQL: "INSERT INTO schema_migrations(version) VALUES(?)", Args: []any{extraVersion}},
			{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('old','旧记录',0,0,1,1,1)"},
		}); err != nil {
			test.Fatal(err)
		}
	}
	setup(test)
	mismatchedVersions := append(expectedVersions(migrations), extraVersion)
	assertVersionList(test, dbPath, mismatchedVersions)
	if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations); err != nil {
		test.Fatal(err)
	}
	assertVersions(test, dbPath, migrations)
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM projects WHERE id='old'")
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("mismatched version row survived: %#v, %v", rows.Values, err)
	}
}

func TestRebuildDatabaseOnSchemaMismatchRebuildsStructuralMismatches(test *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name  string
		setup func(*testing.T, string)
		check func(*testing.T, string)
	}{
		{
			name: "slice one assets table",
			setup: func(test *testing.T, path string) {
				db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{})
				if err != nil {
					test.Fatal(err)
				}
				defer func() {
					if err := db.Close(); err != nil {
						test.Errorf("close legacy schema setup: %v", err)
					}
				}()
				if _, err := db.Transaction(ctx, []sqlite.Statement{
					{SQL: "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"},
					{SQL: "CREATE TABLE assets(id TEXT PRIMARY KEY)"},
					{SQL: "INSERT INTO assets(id) VALUES('old')"},
				}); err != nil {
					test.Fatal(err)
				}
			},
			check: func(test *testing.T, path string) {
				if hasSchemaObject(test, path, "table", "assets") {
					test.Fatal("legacy assets table survived")
				}
			},
		},
		{
			name: "missing blobs table",
			setup: func(test *testing.T, path string) {
				db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{})
				if err != nil {
					test.Fatal(err)
				}
				defer func() {
					if err := db.Close(); err != nil {
						test.Errorf("close missing table setup: %v", err)
					}
				}()
				if _, err := db.Transaction(ctx, []sqlite.Statement{
					{SQL: "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"},
					{SQL: "INSERT INTO schema_migrations(version) VALUES(2)"},
				}); err != nil {
					test.Fatal(err)
				}
			},
			check: func(test *testing.T, path string) {
				if !hasSchemaObject(test, path, "table", "blobs") {
					test.Fatal("blobs table was not rebuilt")
				}
			},
		},
		{
			name: "frozen input column",
			setup: func(test *testing.T, path string) {
				db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{})
				if err != nil {
					test.Fatal(err)
				}
				defer func() {
					if err := db.Close(); err != nil {
						test.Errorf("close frozen column setup: %v", err)
					}
				}()
				if _, err := db.Transaction(ctx, []sqlite.Statement{
					{SQL: "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"},
					{SQL: "CREATE TABLE blobs(id TEXT PRIMARY KEY)"},
					{SQL: "CREATE TABLE generation_tasks(id TEXT PRIMARY KEY,frozen_inputs_json TEXT NOT NULL DEFAULT '[]')"},
					{SQL: "INSERT INTO generation_tasks(id) VALUES('old-task')"},
				}); err != nil {
					test.Fatal(err)
				}
			},
			check: func(test *testing.T, path string) {
				db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{ReadOnly: true})
				if err != nil {
					test.Fatal(err)
				}
				defer db.Close()
				rows, err := db.Query(ctx, "SELECT name FROM pragma_table_info('generation_tasks')")
				if err != nil {
					test.Fatal(err)
				}
				for _, row := range rows.Values {
					if row[0] == "frozen_inputs_json" {
						test.Fatal("frozen input column survived")
					}
				}
			},
		},
		{
			name: "missing required index",
			setup: func(test *testing.T, path string) {
				migrateDatabase(test, path)
				db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{})
				if err != nil {
					test.Fatal(err)
				}
				defer func() {
					if err := db.Close(); err != nil {
						test.Errorf("close missing index setup: %v", err)
					}
				}()
				if _, err := db.Transaction(ctx, []sqlite.Statement{
					{SQL: "DROP INDEX generation_tasks_node_status"},
					{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('old','旧记录',0,0,1,1,1)"},
				}); err != nil {
					test.Fatal(err)
				}
			},
			check: func(test *testing.T, path string) {
				if !hasSchemaObject(test, path, "index", "generation_tasks_node_status") {
					test.Fatal("required index was not rebuilt")
				}
				store, err := platform.OpenStore(ctx, path)
				if err != nil {
					test.Fatal(err)
				}
				defer store.Close()
				rows, err := store.Query(ctx, "SELECT COUNT(*) FROM projects WHERE id='old'")
				if err != nil || len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
					test.Fatalf("old business row survived: %#v, %v", rows.Values, err)
				}
			},
		},
		{
			name: "extra application object",
			setup: func(test *testing.T, path string) {
				migrateDatabase(test, path)
				db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{})
				if err != nil {
					test.Fatal(err)
				}
				defer func() {
					if err := db.Close(); err != nil {
						test.Errorf("close extra object setup: %v", err)
					}
				}()
				if _, err := db.Transaction(ctx, []sqlite.Statement{
					{SQL: "CREATE TABLE sqliteXextra(id TEXT PRIMARY KEY)"},
					{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('old','旧记录',0,0,1,1,1)"},
				}); err != nil {
					test.Fatal(err)
				}
			},
			check: func(test *testing.T, path string) {
				if hasSchemaObject(test, path, "table", "sqliteXextra") {
					test.Fatal("extra application object survived")
				}
				store, err := platform.OpenStore(ctx, path)
				if err != nil {
					test.Fatal(err)
				}
				defer store.Close()
				rows, err := store.Query(ctx, "SELECT COUNT(*) FROM projects WHERE id='old'")
				if err != nil || len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
					test.Fatalf("old business row survived: %#v, %v", rows.Values, err)
				}
			},
		},
	}
	for _, scenario := range cases {
		test.Run(scenario.name, func(test *testing.T) {
			dbPath := filepath.Join(test.TempDir(), "mismatch.db")
			scenario.setup(test, dbPath)
			for _, suffix := range []string{"-wal", "-shm", "-journal"} {
				if err := os.WriteFile(dbPath+suffix, []byte("sidecar"), 0o600); err != nil {
					test.Fatal(err)
				}
			}
			migrations := testAppMigrations()
			if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations); err != nil {
				test.Fatal(err)
			}
			scenario.check(test, dbPath)
			assertVersions(test, dbPath, migrations)
		})
	}
}

func TestRebuildDatabaseOnSchemaMismatchIgnoresMissingFile(test *testing.T) {
	if err := platform.RebuildDatabaseOnSchemaMismatch(context.Background(),
		filepath.Join(test.TempDir(), "missing.db"), testAppMigrations()); err != nil {
		test.Fatal(err)
	}
}

func TestRebuildDatabaseOnSchemaMismatchLeavesFileOnBaselineFailure(test *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(test.TempDir(), "failed-baseline.db")
	if err := os.WriteFile(dbPath, []byte("existing"), 0o600); err != nil {
		test.Fatal(err)
	}
	if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, []platform.Migration{{
		Version: 1,
		Statements: []sqlite.Statement{{
			SQL: "CREATE TABLE broken(",
		}},
	}}); err == nil {
		test.Fatal("invalid baseline migration succeeded")
	}
	data, err := os.ReadFile(dbPath)
	if err != nil || string(data) != "existing" {
		test.Fatalf("baseline failure changed the database: %q, %v", data, err)
	}
}
