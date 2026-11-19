package platform_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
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

func TestResetLegacyDatabaseRemovesSliceOneSchema(test *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(test.TempDir(), "legacy.db")
	db, err := sqlite.Open(ctx, dbPath, sqlite.OpenOptions{})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := db.Transaction(ctx, []sqlite.Statement{
		{SQL: "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"},
		{SQL: "CREATE TABLE assets(id TEXT PRIMARY KEY)"},
	}); err != nil {
		test.Fatal(err)
	}
	if err := db.Close(); err != nil {
		test.Fatal(err)
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if err := os.WriteFile(dbPath+suffix, nil, 0o600); err != nil {
			test.Fatal(err)
		}
	}
	if err := platform.ResetLegacyDatabase(ctx, dbPath); err != nil {
		test.Fatal(err)
	}
	for _, path := range []string{dbPath, dbPath + "-wal", dbPath + "-shm", dbPath + "-journal"} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			test.Fatalf("legacy file remains: %s", path)
		}
	}
}

func TestResetLegacyDatabaseKeepsSliceTwoSchema(test *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(test.TempDir(), "current.db")
	db, err := sqlite.Open(ctx, dbPath, sqlite.OpenOptions{})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := db.Transaction(ctx, []sqlite.Statement{
		{SQL: "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)"},
		{SQL: "CREATE TABLE blobs(id TEXT PRIMARY KEY)"},
		{SQL: "INSERT INTO blobs(id) VALUES('blob')"},
	}); err != nil {
		test.Fatal(err)
	}
	if err := db.Close(); err != nil {
		test.Fatal(err)
	}
	if err := platform.ResetLegacyDatabase(ctx, dbPath); err != nil {
		test.Fatal(err)
	}
	db, err = sqlite.Open(ctx, dbPath, sqlite.OpenOptions{ReadOnly: true})
	if err != nil {
		test.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(ctx, "SELECT id FROM blobs")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != "blob" {
		test.Fatalf("current schema rows = %#v", rows.Values)
	}
}

func TestResetLegacyDatabaseRemovesMigrationTableWithoutBlobs(test *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(test.TempDir(), "partial.db")
	db, err := sqlite.Open(ctx, dbPath, sqlite.OpenOptions{})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := db.Transaction(ctx, []sqlite.Statement{{
		SQL: "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)",
	}}); err != nil {
		test.Fatal(err)
	}
	if err := db.Close(); err != nil {
		test.Fatal(err)
	}
	if err := platform.ResetLegacyDatabase(ctx, dbPath); err != nil {
		test.Fatal(err)
	}
	if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
		test.Fatalf("partial database remains: %v", err)
	}
}

func TestResetLegacyDatabaseIgnoresMissingFile(test *testing.T) {
	if err := platform.ResetLegacyDatabase(context.Background(), filepath.Join(test.TempDir(), "missing.db")); err != nil {
		test.Fatal(err)
	}
}
