package platform_test

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
	"time"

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

func TestStoreWithReadDoesNotWaitForWrites(test *testing.T) {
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
			{SQL: "INSERT INTO notes(title) VALUES ('committed')"},
		},
	}); err != nil {
		test.Fatal(err)
	}

	writeStarted := make(chan struct{})
	releaseWrite := make(chan struct{})
	writeDone := make(chan error, 1)
	go func() {
		writeDone <- store.WithWrite(ctx, func(ctx context.Context) error {
			close(writeStarted)
			<-releaseWrite
			return nil
		})
	}()
	<-writeStarted

	readDone := make(chan int64, 1)
	go func() {
		var count int64
		_ = store.WithRead(ctx, func(ctx context.Context) error {
			rows, err := store.Query(ctx, "SELECT COUNT(*) FROM notes")
			if err == nil {
				count, _ = rows.Values[0][0].(int64)
			}
			return err
		})
		readDone <- count
	}()
	select {
	case count := <-readDone:
		if count != 1 {
			test.Fatalf("read during write scope saw %d rows, want 1", count)
		}
	case <-time.After(2 * time.Second):
		test.Fatal("read blocked while a write scope was active")
	}
	close(releaseWrite)
	if err := <-writeDone; err != nil {
		test.Fatal(err)
	}
}

func TestStoreFileDatabaseUsesWAL(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "app.db"))
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	rows, err := store.Query(ctx, "PRAGMA journal_mode")
	if err != nil {
		test.Fatal(err)
	}
	if mode, _ := rows.Values[0][0].(string); mode != "wal" {
		test.Fatalf("journal_mode = %q, want wal", mode)
	}
}

func TestStoreWithReadSurvivesStopWritesAndRejectsWrites(test *testing.T) {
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

	store.StopWrites()
	err = store.WithRead(ctx, func(ctx context.Context) error {
		if _, err := store.Query(ctx, "SELECT COUNT(*) FROM notes"); err != nil {
			return err
		}
		if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "DELETE FROM notes"}}); err == nil || !errors.Is(err, platform.ErrReadOnlyScope) {
			return fmt.Errorf("transaction in read scope = %v", err)
		}
		if err := store.WithWrite(ctx, func(context.Context) error { return nil }); err == nil || !errors.Is(err, platform.ErrReadOnlyScope) {
			return fmt.Errorf("write scope in read scope = %v", err)
		}
		return nil
	})
	if err != nil {
		test.Fatal(err)
	}
}

func TestStoreWithReadReentersWriteScope(test *testing.T) {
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

	err = store.WithWrite(ctx, func(writeCtx context.Context) error {
		if _, err := store.Transaction(writeCtx, []sqlite.Statement{{
			SQL: "INSERT INTO notes(title) VALUES ('before read')",
		}}); err != nil {
			return err
		}
		return store.WithRead(writeCtx, func(readCtx context.Context) error {
			if _, err := store.Query(readCtx, "SELECT COUNT(*) FROM notes"); err != nil {
				return err
			}
			_, err := store.Transaction(readCtx, []sqlite.Statement{{
				SQL: "INSERT INTO notes(title) VALUES ('inside read')",
			}})
			return err
		})
	})
	if err != nil {
		test.Fatal(err)
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM notes")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != int64(2) {
		test.Fatalf("notes count = %#v, want 2", rows.Values)
	}
}

func TestIDBatchPreservesOrderAndBound(test *testing.T) {
	ids := make([]string, platform.IDBatchSize*2+7)
	for index := range ids {
		ids[index] = strconv.Itoa(index)
	}
	batches := make([][]string, 0, 3)
	if err := platform.EachIDBatch(ids, func(batch []string) error {
		batches = append(batches, append([]string(nil), batch...))
		return nil
	}); err != nil {
		test.Fatal(err)
	}
	if len(batches) != 3 {
		test.Fatalf("batch count = %d, want 3", len(batches))
	}
	if len(batches[0]) != platform.IDBatchSize || len(batches[1]) != platform.IDBatchSize || len(batches[2]) != 7 {
		test.Fatalf("batch sizes = %v", []int{len(batches[0]), len(batches[1]), len(batches[2])})
	}
	var flattened []string
	for _, batch := range batches {
		flattened = append(flattened, batch...)
	}
	if !slices.Equal(flattened, ids) {
		test.Fatal("batch traversal changed ID order")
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
