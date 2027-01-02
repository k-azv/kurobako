package platform_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

var notesMigration = platform.Migration{
	Version:    1,
	Statements: []sqlite.Statement{{SQL: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)"}},
}

func TestStoreMigratesWALAndTransactions(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, notesMigration)

	modeRows, err := store.Query(ctx, "PRAGMA journal_mode")
	if err != nil {
		t.Fatal(err)
	}
	if mode, _ := modeRows.Values[0][0].(string); mode != "wal" {
		t.Fatalf("journal_mode = %q, want wal", mode)
	}

	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"first"}},
		{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"second"}},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"rolled back"}},
		{SQL: "INSERT INTO missing_table(title) VALUES (?)", Args: []any{"fails"}},
	}); err == nil {
		t.Fatal("invalid transaction succeeded")
	}

	rows, err := store.Query(ctx, "SELECT title FROM notes ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 2 || rows.Values[0][0] != "first" || rows.Values[1][0] != "second" {
		t.Fatalf("notes = %#v", rows.Values)
	}

	store.StopWrites()
	if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "DELETE FROM notes"}}); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("write after StopWrites = %v, want ErrWritesStopped", err)
	}
}

func TestStoreReadAndWriteScopes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, notesMigration, platform.Migration{
		Version:    2,
		Statements: []sqlite.Statement{{SQL: "INSERT INTO notes(title) VALUES ('committed')"}},
	})

	// WithRead does not wait for an active WithWrite scope.
	writeStarted, releaseWrite := make(chan struct{}), make(chan struct{})
	writeDone := make(chan error, 1)
	go func() {
		writeDone <- store.WithWrite(ctx, func(context.Context) error {
			close(writeStarted)
			<-releaseWrite
			return nil
		})
	}()
	<-writeStarted

	readDone := make(chan int64, 1)
	go func() {
		var count int64
		_ = store.WithRead(ctx, func(context.Context) error {
			count = testkit.RowCount(t, store, "SELECT COUNT(*) FROM notes")
			return nil
		})
		readDone <- count
	}()
	select {
	case count := <-readDone:
		if count != 1 {
			t.Fatalf("read during write saw %d rows, want 1", count)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("read blocked while write scope was active")
	}
	close(releaseWrite)
	if err := <-writeDone; err != nil {
		t.Fatal(err)
	}

	// WithRead reenters an existing WithWrite scope.
	if err := store.WithWrite(ctx, func(wCtx context.Context) error {
		if _, err := store.Transaction(wCtx, []sqlite.Statement{{SQL: "INSERT INTO notes(title) VALUES ('before')"}}); err != nil {
			return err
		}
		return store.WithRead(wCtx, func(rCtx context.Context) error {
			if _, err := store.Query(rCtx, "SELECT COUNT(*) FROM notes"); err != nil {
				return err
			}
			_, err := store.Transaction(rCtx, []sqlite.Statement{{SQL: "INSERT INTO notes(title) VALUES ('inside')"}})
			return err
		})
	}); err != nil {
		t.Fatal(err)
	}
	if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM notes"); got != 3 {
		t.Fatalf("notes count = %d, want 3", got)
	}

	// WithRead survives StopWrites and rejects writes outside a write scope.
	store.StopWrites()
	if err := store.WithRead(ctx, func(rCtx context.Context) error {
		if _, err := store.Query(rCtx, "SELECT COUNT(*) FROM notes"); err != nil {
			return err
		}
		if _, err := store.Transaction(rCtx, []sqlite.Statement{{SQL: "DELETE FROM notes"}}); !errors.Is(err, platform.ErrReadOnlyScope) {
			return fmt.Errorf("tx in read scope = %v", err)
		}
		if err := store.WithWrite(rCtx, func(context.Context) error { return nil }); !errors.Is(err, platform.ErrReadOnlyScope) {
			return fmt.Errorf("write in read scope = %v", err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestIDBatchAndChangesAndQuitCoordinator(t *testing.T) {
	t.Parallel()
	ids := make([]string, platform.IDBatchSize*2+7)
	for i := range ids {
		ids[i] = strconv.Itoa(i)
	}
	var batches [][]string
	if err := platform.EachIDBatch(ids, func(b []string) error {
		batches = append(batches, append([]string(nil), b...))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(batches) != 3 || len(batches[0]) != platform.IDBatchSize || len(batches[2]) != 7 {
		t.Fatalf("unexpected batches: %d", len(batches))
	}
	var flat []string
	for _, b := range batches {
		flat = append(flat, b...)
	}
	if !slices.Equal(flat, ids) {
		t.Fatal("EachIDBatch altered ID order")
	}

	changes := testkit.NewChanges(t)
	var got []platform.Change
	unsub := changes.Subscribe(func(c platform.Change) { got = append(got, c) })
	changes.Publish(platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "created"})
	unsub()
	changes.Publish(platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "renamed"})
	want := platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "created", Revision: 1}
	if len(got) != 1 || got[0] != want {
		t.Fatalf("changes = %#v, want %#v", got, []platform.Change{want})
	}

	ctx := context.Background()
	store := testkit.OpenStore(t, notesMigration)
	quitChanges := platform.NewChanges()
	notifications := 0
	quitChanges.Subscribe(func(platform.Change) { notifications++ })
	failFirst := true
	preStopCalled := 0
	var preStopSawWritable bool
	var preStopSawChangesOpen bool
	qc := platform.NewQuitCoordinator(store, quitChanges, func(c context.Context) error {
		if failFirst {
			failFirst = false
			return errors.New("disk busy")
		}
		_, err := store.Transaction(c, []sqlite.Statement{{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"saved"}}})
		return err
	})
	qc.SetPreStop(func(c context.Context) error {
		preStopCalled++
		_, err := store.Transaction(c, []sqlite.Statement{{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"prestop"}}})
		preStopSawWritable = err == nil
		quitChanges.Publish(platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "prestop"})
		preStopSawChangesOpen = notifications == 1
		return nil
	})
	if err := qc.Shutdown(ctx); !errors.Is(err, platform.ErrQuitSaveFailed) {
		t.Fatalf("shutdown = %v, want ErrQuitSaveFailed", err)
	}
	if preStopCalled != 0 {
		t.Fatalf("preStop ran after failed save: %d", preStopCalled)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"writable"}}}); err != nil {
		t.Fatalf("write after failed shutdown = %v", err)
	}
	if err := qc.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	if preStopCalled != 1 || !preStopSawWritable || !preStopSawChangesOpen {
		t.Fatalf("preStop order invalid: called=%d writable=%v changesOpen=%v", preStopCalled, preStopSawWritable, preStopSawChangesOpen)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "INSERT INTO notes(title) VALUES (?)", Args: []any{"late"}}}); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("write after shutdown = %v, want ErrWritesStopped", err)
	}
	quitChanges.Publish(platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "updated"})
	if notifications != 1 {
		t.Fatalf("notifications after close = %d, want 1 (only preStop)", notifications)
	}
}
