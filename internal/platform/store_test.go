package platform_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestStoreMigratesAndCommitsAtomically(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "app.db"))
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })

	err = store.Migrate(ctx, platform.Migration{
		Version: 1,
		Statements: []sqlite.Statement{
			{SQL: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)"},
		},
	})
	if err != nil {
		test.Fatal(err)
	}

	_, err = store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"first"}},
		{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"second"}},
	})
	if err != nil {
		test.Fatal(err)
	}

	_, err = store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"rolled back"}},
		{SQL: "INSERT INTO missing_table(title) VALUES (?)", Args: []any{"fails"}},
	})
	if err == nil {
		test.Fatal("transaction with an invalid statement succeeded")
	}

	rows, err := store.Query(ctx, "SELECT title FROM notes ORDER BY id")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 2 || rows.Values[0][0] != "first" || rows.Values[1][0] != "second" {
		test.Fatalf("notes = %#v, want the two committed rows", rows.Values)
	}

	store.StopWrites()
	_, err = store.Transaction(ctx, []sqlite.Statement{{SQL: "DELETE FROM notes"}})
	if !errors.Is(err, platform.ErrWritesStopped) {
		test.Fatalf("write after StopWrites = %v, want ErrWritesStopped", err)
	}
}

func TestChangesPublishesToSubscribers(test *testing.T) {
	changes := platform.NewChanges()
	test.Cleanup(changes.Close)

	var got []platform.Change
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		got = append(got, change)
	})
	changes.Publish(platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "created"})
	unsubscribe()
	changes.Publish(platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "renamed"})

	want := platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "created"}
	if len(got) != 1 || got[0] != want {
		test.Fatalf("changes = %#v, want %#v", got, []platform.Change{want})
	}
}

func TestQuitCoordinatorSavesThenStopsWritesAndWatch(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "app.db"))
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx, platform.Migration{
		Version: 1,
		Statements: []sqlite.Statement{
			{SQL: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)"},
		},
	}); err != nil {
		test.Fatal(err)
	}

	changes := platform.NewChanges()
	notifications := 0
	changes.Subscribe(func(platform.Change) { notifications++ })
	failFirst := true
	coordinator := platform.NewQuitCoordinator(store, changes, func(ctx context.Context) error {
		if failFirst {
			failFirst = false
			return errors.New("disk busy")
		}
		_, err := store.Transaction(ctx, []sqlite.Statement{
			{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"saved during quit"}},
		})
		return err
	})

	if err := coordinator.Shutdown(ctx); !errors.Is(err, platform.ErrQuitSaveFailed) {
		test.Fatalf("shutdown error = %v, want ErrQuitSaveFailed", err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"still writable after failed quit"}},
	}); err != nil {
		test.Fatalf("write after failed shutdown = %v, want nil", err)
	}

	if err := coordinator.Shutdown(ctx); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"too late"}},
	}); !errors.Is(err, platform.ErrWritesStopped) {
		test.Fatalf("write after shutdown = %v, want ErrWritesStopped", err)
	}
	changes.Publish(platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "updated"})
	if notifications != 0 {
		test.Fatalf("notifications after close = %d, want 0", notifications)
	}
}
