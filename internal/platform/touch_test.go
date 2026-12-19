package platform_test

import (
	"context"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestTouchProjectStatementUpdatesOnlyTargetProject(t *testing.T) {
	t.Parallel()
	store := testkit.OpenStore(t, platform.Migration{
		Version: 1,
		Statements: []sqlite.Statement{{
			SQL: `CREATE TABLE projects(
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				viewport_x REAL NOT NULL,
				viewport_y REAL NOT NULL,
				viewport_zoom REAL NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`,
		}},
	})
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{
		{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('a','A',0,0,1,1,1),('b','B',0,0,1,1,1)"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{
		platform.TouchProjectStatement("a", 1234),
	}); err != nil {
		t.Fatal(err)
	}
	rows, err := store.Query(context.Background(), "SELECT id,updated_at FROM projects ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 2 || rows.Values[0][0] != "a" || rows.Values[0][1] != int64(1234) ||
		rows.Values[1][0] != "b" || rows.Values[1][1] != int64(1) {
		t.Fatalf("projects after touch = %#v", rows.Values)
	}
}
