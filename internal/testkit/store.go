package testkit

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
)

// OpenStore opens an isolated SQLite Store under t.TempDir, applies any
// migrations, and registers t.Cleanup to close it.
func OpenStore(t *testing.T, migrations ...platform.Migration) *platform.Store {
	t.Helper()
	return OpenStoreAt(t, filepath.Join(t.TempDir(), "test.db"), migrations...)
}

// OpenStoreAt opens a SQLite Store at dbPath, applies any migrations, and
// registers t.Cleanup to close it.
func OpenStoreAt(t *testing.T, dbPath string, migrations ...platform.Migration) *platform.Store {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o750); err != nil {
		t.Fatalf("create store dir: %v", err)
	}
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		t.Fatalf("open store %s: %v", dbPath, err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if len(migrations) > 0 {
		if err := store.Migrate(ctx, migrations...); err != nil {
			t.Fatalf("migrate store %s: %v", dbPath, err)
		}
	}
	return store
}

// NewMediaServer creates a platform.MediaServer rooted at t.TempDir and
// registers t.Cleanup to close it.
func NewMediaServer(t *testing.T) *platform.MediaServer {
	t.Helper()
	media, err := platform.NewMediaServer(t.TempDir())
	if err != nil {
		t.Fatalf("new media server: %v", err)
	}
	t.Cleanup(func() { _ = media.Close() })
	return media
}

// NewChanges creates a platform.Changes hub and registers t.Cleanup to close it.
func NewChanges(t *testing.T) *platform.Changes {
	t.Helper()
	changes := platform.NewChanges()
	t.Cleanup(changes.Close)
	return changes
}

// RowCount executes a scalar integer query (such as SELECT COUNT(*) FROM ...)
// and returns the resulting int64 count.
func RowCount(t *testing.T, store *platform.Store, query string, args ...any) int64 {
	t.Helper()
	rows, err := store.Query(context.Background(), query, args...)
	if err != nil {
		t.Fatalf("row count query %q: %v", query, err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		t.Fatalf("row count query %q returned %d rows, want 1x1 scalar", query, len(rows.Values))
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		t.Fatalf("row count query %q returned %T, want int64", query, rows.Values[0][0])
	}
	return count
}

// AssertForeignKeys verifies that PRAGMA foreign_key_check reports no
// referential integrity violations on store.
func AssertForeignKeys(t *testing.T, store *platform.Store) {
	t.Helper()
	rows, err := store.Query(context.Background(), "PRAGMA foreign_key_check")
	if err != nil {
		t.Fatalf("foreign_key_check: %v", err)
	}
	if len(rows.Values) > 0 {
		t.Fatalf("foreign key violations: %v", rows.Values)
	}
}
