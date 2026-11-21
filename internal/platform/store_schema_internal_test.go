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

type fakeSchemaDatabase struct {
	queryErr error
	closeErr error
	objects  [][]any
	versions [][]any
}

func (database *fakeSchemaDatabase) Migrate(context.Context, ...Migration) error {
	return nil
}

func (database *fakeSchemaDatabase) Query(_ context.Context, sql string, _ ...any) (sqlite.Rows, error) {
	if database.queryErr != nil {
		return sqlite.Rows{}, database.queryErr
	}
	if strings.Contains(sql, "FROM sqlite_schema") {
		return sqlite.Rows{Values: database.objects}, nil
	}
	return sqlite.Rows{Values: database.versions}, nil
}

func (database *fakeSchemaDatabase) Close() error {
	return database.closeErr
}

func TestRebuildDatabaseOnSchemaMismatchPropagatesInspectionFailuresBeforeDelete(t *testing.T) {
	objects := [][]any{
		{"table", "schema_migrations", "schema_migrations", "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"},
	}
	versions := [][]any{{int64(1)}}
	cases := []struct {
		name   string
		second *fakeSchemaDatabase
	}{
		{
			name: "query",
			second: &fakeSchemaDatabase{
				queryErr: errors.New("inspect failed"),
			},
		},
		{
			name: "close",
			second: &fakeSchemaDatabase{
				objects:  objects,
				versions: versions,
				closeErr: errors.New("close failed"),
			},
		},
	}
	for _, scenario := range cases {
		t.Run(scenario.name, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "keep.db")
			if err := os.WriteFile(dbPath, []byte("existing"), 0o600); err != nil {
				t.Fatal(err)
			}
			original := openSchemaDatabase
			opened := 0
			openSchemaDatabase = func(context.Context, string) (schemaDatabase, error) {
				opened++
				if opened == 1 {
					return &fakeSchemaDatabase{objects: objects, versions: versions}, nil
				}
				return scenario.second, nil
			}
			t.Cleanup(func() { openSchemaDatabase = original })
			err := RebuildDatabaseOnSchemaMismatch(context.Background(), dbPath, []Migration{{Version: 1}})
			if err == nil {
				t.Fatal("inspection failure was ignored")
			}
			data, readErr := os.ReadFile(dbPath)
			if readErr != nil || string(data) != "existing" {
				t.Fatalf("inspection failure changed the database: %q, %v", data, readErr)
			}
		})
	}
}
