package platform

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
)

type fakeSchemaDB struct {
	queryErr, closeErr error
	objects, versions  [][]any
}

func (db *fakeSchemaDB) Migrate(context.Context, ...Migration) error { return nil }
func (db *fakeSchemaDB) Close() error                                { return db.closeErr }
func (db *fakeSchemaDB) Query(_ context.Context, sql string, _ ...any) (sqlite.Rows, error) {
	if db.queryErr != nil {
		return sqlite.Rows{}, db.queryErr
	}
	if strings.Contains(sql, "FROM sqlite_schema") {
		return sqlite.Rows{Values: db.objects}, nil
	}
	return sqlite.Rows{Values: db.versions}, nil
}

func TestRebuildDatabaseOnSchemaMismatchPropagatesInspectionFailures(t *testing.T) {
	// serial: mutates package-level openSchemaDatabase hook; keep serial
	objects := [][]any{{"table", "schema_migrations", "schema_migrations", "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"}}
	versions := [][]any{{int64(1)}}
	cases := []struct {
		name   string
		second *fakeSchemaDB
	}{
		{"query", &fakeSchemaDB{queryErr: errors.New("inspect failed")}},
		{"close", &fakeSchemaDB{objects: objects, versions: versions, closeErr: errors.New("close failed")}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "keep.db")
			if err := os.WriteFile(dbPath, []byte("existing"), 0o600); err != nil {
				t.Fatal(err)
			}
			orig := openSchemaDatabase
			opened := 0
			openSchemaDatabase = func(context.Context, string) (schemaDatabase, error) {
				opened++
				if opened == 1 {
					return &fakeSchemaDB{objects: objects, versions: versions}, nil
				}
				return tc.second, nil
			}
			t.Cleanup(func() { openSchemaDatabase = orig })
			if err := RebuildDatabaseOnSchemaMismatch(context.Background(), dbPath, []Migration{{Version: 1}}); err == nil {
				t.Fatal("inspection failure was ignored")
			}
			if data, err := os.ReadFile(dbPath); err != nil || string(data) != "existing" {
				t.Fatalf("inspection failure modified db: %q, %v", data, err)
			}
		})
	}
}
