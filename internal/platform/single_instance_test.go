package platform_test

import (
	"context"
	"os"
	"path/filepath"
	"slices"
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
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestSingleInstanceActivatesAndIsolatesAndFailsClosed(t *testing.T) {
	t.Parallel()
	t.Run("activates_and_releases", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		var activations atomic.Int32
		first, ok, err := platform.AcquireSingleInstance(dataDir, func() { activations.Add(1) })
		if err != nil || !ok || first == nil {
			t.Fatalf("first = %v, %v", ok, err)
		}
		if second, ok, err := platform.AcquireSingleInstance(dataDir, nil); err != nil || ok || second != nil {
			t.Fatalf("second = %v, %v", ok, err)
		}
		testkit.Eventually(t, 2*time.Second, "activation", func() bool { return activations.Load() == 1 })
		_ = first.Close()
		third, ok, err := platform.AcquireSingleInstance(dataDir, nil)
		if err != nil || !ok || third == nil {
			t.Fatalf("third = %v, %v", ok, err)
		}
		_ = third.Close()
		if _, err := os.Stat(filepath.Join(dataDir, "kurobako.lock")); err != nil {
			t.Fatalf("lock file missing: %v", err)
		}
	})

	t.Run("isolates_and_fails_closed", func(t *testing.T) {
		t.Parallel()
		for range 2 {
			inst, ok, err := platform.AcquireSingleInstance(t.TempDir(), nil)
			if err != nil || !ok || inst == nil {
				t.Fatalf("AcquireSingleInstance = %v, %v", ok, err)
			}
			t.Cleanup(func() { _ = inst.Close() })
		}
		filePath := filepath.Join(t.TempDir(), "not-a-dir")
		_ = os.WriteFile(filePath, []byte("file"), 0o600)
		if _, _, err := platform.AcquireSingleInstance(filePath, nil); err == nil {
			t.Fatal("acquired lock through regular file")
		}
		roDir := t.TempDir()
		_ = os.WriteFile(filepath.Join(roDir, "kurobako.lock"), []byte("locked"), 0o400)
		if _, _, err := platform.AcquireSingleInstance(roDir, nil); err == nil {
			t.Fatal("acquired unwritable lock file")
		}
	})
}

func testAppMigrations() []platform.Migration {
	m := append(project.Migrations(), asset.Migrations()...)
	m = append(m, generation.Migrations()...)
	m = append(m, node.Migrations()...)
	m = append(m, library.Migrations()...)
	return append(m, project.CanvasMigrations()...)
}

func execRawSQL(t *testing.T, path string, stmts ...sqlite.Statement) {
	t.Helper()
	db, err := sqlite.Open(context.Background(), path, sqlite.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Transaction(context.Background(), stmts); err != nil {
		t.Fatal(err)
	}
}

func readSchemaMeta(t *testing.T, path string) (versions []int64, tables, indexes map[string]bool) {
	t.Helper()
	db, err := sqlite.Open(context.Background(), path, sqlite.OpenOptions{ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	vRows, _ := db.Query(ctx, "SELECT version FROM schema_migrations ORDER BY version")
	for _, r := range vRows.Values {
		versions = append(versions, r[0].(int64))
	}
	sRows, _ := db.Query(ctx, "SELECT type, name FROM sqlite_schema")
	tables, indexes = map[string]bool{}, map[string]bool{}
	for _, r := range sRows.Values {
		if r[0] == "table" {
			tables[r[1].(string)] = true
		} else if r[0] == "index" {
			indexes[r[1].(string)] = true
		}
	}
	return versions, tables, indexes
}

func TestRebuildDatabaseOnSchemaMismatch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	migrations := testAppMigrations()
	wantVersions := make([]int64, 0, len(migrations))
	var maxVer int64
	for _, m := range migrations {
		wantVersions = append(wantVersions, m.Version)
		maxVer = max(maxVer, m.Version)
	}
	sort.Slice(wantVersions, func(i, j int) bool { return wantVersions[i] < wantVersions[j] })

	migrateAt := func(t *testing.T, path string, extra ...sqlite.Statement) {
		t.Helper()
		store := testkit.OpenStoreAt(t, path, migrations...)
		if len(extra) > 0 {
			if _, err := store.Transaction(ctx, extra); err != nil {
				t.Fatal(err)
			}
		}
		_ = store.Close()
	}
	oldProj := sqlite.Statement{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('old','旧',0,0,1,1,1)"}

	t.Run("keeps_exact_current_schema", func(t *testing.T) {
		t.Parallel()
		dbPath := filepath.Join(t.TempDir(), "current.db")
		migrateAt(t, dbPath, sqlite.Statement{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('keep','保留',0,0,1,1,1)"})
		if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations); err != nil {
			t.Fatal(err)
		}
		rows, err := testkit.OpenStoreAt(t, dbPath).Query(ctx, "SELECT name FROM projects WHERE id='keep'")
		if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "保留" {
			t.Fatalf("kept row = %#v, err = %v", rows.Values, err)
		}
	})

	for _, tc := range []struct {
		name  string
		setup func(*testing.T, string)
		check func(*testing.T, string)
	}{
		{"version_mismatch", func(t *testing.T, p string) {
			migrateAt(t, p, sqlite.Statement{SQL: "INSERT INTO schema_migrations(version) VALUES(?)", Args: []any{maxVer + 1}}, oldProj)
		}, nil},
		{"slice_one_assets", func(t *testing.T, p string) {
			execRawSQL(t, p, sqlite.Statement{SQL: "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"}, sqlite.Statement{SQL: "CREATE TABLE assets(id TEXT PRIMARY KEY)"})
		}, func(t *testing.T, p string) {
			if _, tables, _ := readSchemaMeta(t, p); tables["assets"] {
				t.Fatal("legacy assets table survived")
			}
		}},
		{"missing_blobs", func(t *testing.T, p string) {
			execRawSQL(t, p, sqlite.Statement{SQL: "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"}, sqlite.Statement{SQL: "INSERT INTO schema_migrations(version) VALUES(2)"})
		}, func(t *testing.T, p string) {
			if _, tables, _ := readSchemaMeta(t, p); !tables["blobs"] {
				t.Fatal("blobs table not rebuilt")
			}
		}},
		{"frozen_input_column", func(t *testing.T, p string) {
			execRawSQL(t, p, sqlite.Statement{SQL: "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"}, sqlite.Statement{SQL: "CREATE TABLE blobs(id TEXT PRIMARY KEY)"}, sqlite.Statement{SQL: "CREATE TABLE generation_tasks(id TEXT PRIMARY KEY,frozen_inputs_json TEXT NOT NULL DEFAULT '[]')"})
		}, func(t *testing.T, p string) {
			db, _ := sqlite.Open(ctx, p, sqlite.OpenOptions{ReadOnly: true})
			defer db.Close()
			rows, _ := db.Query(ctx, "SELECT name FROM pragma_table_info('generation_tasks')")
			for _, r := range rows.Values {
				if r[0] == "frozen_inputs_json" {
					t.Fatal("frozen_inputs_json survived")
				}
			}
		}},
		{"missing_index", func(t *testing.T, p string) {
			migrateAt(t, p)
			execRawSQL(t, p, sqlite.Statement{SQL: "DROP INDEX generation_tasks_node_status"}, oldProj)
		}, func(t *testing.T, p string) {
			if _, _, idx := readSchemaMeta(t, p); !idx["generation_tasks_node_status"] {
				t.Fatal("index not rebuilt")
			}
		}},
		{"extra_object", func(t *testing.T, p string) {
			migrateAt(t, p)
			execRawSQL(t, p, sqlite.Statement{SQL: "CREATE TABLE sqliteXextra(id TEXT PRIMARY KEY)"}, oldProj)
		}, func(t *testing.T, p string) {
			if _, tables, _ := readSchemaMeta(t, p); tables["sqliteXextra"] {
				t.Fatal("extra object survived")
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dbPath := filepath.Join(t.TempDir(), "mismatch.db")
			tc.setup(t, dbPath)
			for _, s := range []string{"-wal", "-shm", "-journal"} {
				_ = os.WriteFile(dbPath+s, []byte("sidecar"), 0o600)
			}
			if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations); err != nil {
				t.Fatal(err)
			}
			if versions, _, _ := readSchemaMeta(t, dbPath); !slices.Equal(versions, wantVersions) {
				t.Fatalf("versions = %v, want %v", versions, wantVersions)
			}
			if got := testkit.RowCount(t, testkit.OpenStoreAt(t, dbPath), "SELECT COUNT(*) FROM projects WHERE id='old'"); got != 0 {
				t.Fatalf("old row survived: %d", got)
			}
			if tc.check != nil {
				tc.check(t, dbPath)
			}
		})
	}

	t.Run("missing_and_invalid_baseline", func(t *testing.T) {
		t.Parallel()
		if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, filepath.Join(t.TempDir(), "missing.db"), migrations); err != nil {
			t.Fatal(err)
		}
		badPath := filepath.Join(t.TempDir(), "failed.db")
		_ = os.WriteFile(badPath, []byte("existing"), 0o600)
		if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, badPath, []platform.Migration{{Version: 1, Statements: []sqlite.Statement{{SQL: "CREATE TABLE broken("}}}}); err == nil {
			t.Fatal("invalid baseline succeeded")
		}
		if data, err := os.ReadFile(badPath); err != nil || string(data) != "existing" {
			t.Fatalf("baseline failure changed file: %q, %v", data, err)
		}
	})
}
