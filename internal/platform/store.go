package platform

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"sync"

	"github.com/egoist/mygo/plugins/sqlite"
)

// ErrWritesStopped is returned for writes after application shutdown begins.
var ErrWritesStopped = errors.New("platform: writes stopped")

// Migration groups the statements of one schema version.
type Migration struct {
	Version    int64
	Statements []sqlite.Statement
}

// Store owns the application's SQLite connection. Transactions serialize on
// one write lock, while reads use SQLite's own connection serialization.
type Store struct {
	db *sqlite.DB

	writeMu       sync.Mutex
	writesStopped bool
}

// OpenStore requires the parent directory of path to exist.
func OpenStore(ctx context.Context, path string) (*Store, error) {
	db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{})
	if err != nil {
		return nil, err
	}
	return &Store{db: db}, nil
}

// ResetLegacyDatabase removes a Slice 1 database before the Slice 2 schema is
// opened. It recognizes the old assets table and a migration table without
// blobs, then removes the database and its SQLite sidecar files.
func ResetLegacyDatabase(ctx context.Context, dbPath string) error {
	if _, err := os.Stat(dbPath); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("platform: inspect database: %w", err)
	}
	db, err := sqlite.Open(ctx, dbPath, sqlite.OpenOptions{})
	if err != nil {
		return fmt.Errorf("platform: open database for legacy check: %w", err)
	}
	rows, queryErr := db.Query(ctx, `SELECT name FROM sqlite_master
		WHERE type='table' AND name IN ('assets','schema_migrations','blobs')`)
	closeErr := db.Close()
	if queryErr != nil {
		return fmt.Errorf("platform: inspect legacy tables: %w", queryErr)
	}
	if closeErr != nil {
		return fmt.Errorf("platform: close database after legacy check: %w", closeErr)
	}
	tables := make(map[string]bool, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			return fmt.Errorf("platform: legacy table row has %d columns", len(row))
		}
		name, ok := row[0].(string)
		if !ok {
			return fmt.Errorf("platform: legacy table name has type %T", row[0])
		}
		tables[name] = true
	}
	legacy := tables["assets"] || (tables["schema_migrations"] && !tables["blobs"])
	if !legacy {
		return nil
	}
	for _, path := range []string{dbPath, dbPath + "-wal", dbPath + "-shm", dbPath + "-journal"} {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("platform: remove legacy database file %s: %w", path, err)
		}
	}
	return nil
}

func (store *Store) Query(ctx context.Context, sql string, args ...any) (sqlite.Rows, error) {
	return store.db.Query(ctx, sql, args...)
}

// Transaction serializes all writes under writeMu and rejects writes once
// StopWrites has been called.
func (store *Store) Transaction(ctx context.Context, statements []sqlite.Statement) ([]sqlite.Result, error) {
	if ctx.Value(writeScopeKey{}) == store {
		return store.db.Transaction(ctx, statements)
	}
	store.writeMu.Lock()
	defer store.writeMu.Unlock()
	if store.writesStopped {
		return nil, ErrWritesStopped
	}
	return store.db.Transaction(ctx, statements)
}

// Migrate applies each migration once, in the given order. Each version and
// its schema_migrations row commit in one transaction.
func (store *Store) Migrate(ctx context.Context, migrations ...Migration) error {
	_, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)",
	}})
	if err != nil {
		return err
	}

	rows, err := store.Query(ctx, "SELECT version FROM schema_migrations")
	if err != nil {
		return err
	}
	applied := make(map[int64]bool, len(rows.Values))
	for _, row := range rows.Values {
		version, ok := row[0].(int64)
		if !ok {
			return fmt.Errorf("platform: schema migration version has type %T", row[0])
		}
		applied[version] = true
	}

	for _, migration := range migrations {
		if applied[migration.Version] {
			continue
		}
		statements := append([]sqlite.Statement(nil), migration.Statements...)
		statements = append(statements, sqlite.Statement{
			SQL:  "INSERT INTO schema_migrations(version) VALUES (?)",
			Args: []any{migration.Version},
		})
		if _, err := store.Transaction(ctx, statements); err != nil {
			return fmt.Errorf("platform: migrate schema version %d: %w", migration.Version, err)
		}
	}
	return nil
}

// StopWrites makes later transactions fail with ErrWritesStopped and waits
// for an in-flight transaction to finish.
func (store *Store) StopWrites() {
	store.writeMu.Lock()
	store.writesStopped = true
	store.writeMu.Unlock()
}

// Close is idempotent and safe to call multiple times.
func (store *Store) Close() error {
	store.StopWrites()
	return store.closeDB()
}

func (store *Store) closeDB() error {
	return store.db.Close()
}

// WithWrite serializes a complete read/check/write operation across modules.
// The callback must pass its scoped context to nested writes.
type writeScopeKey struct{}

func (store *Store) WithWrite(ctx context.Context, fn func(context.Context) error) error {
	if ctx.Value(writeScopeKey{}) == store {
		return fn(ctx)
	}
	store.writeMu.Lock()
	defer store.writeMu.Unlock()
	if store.writesStopped {
		return ErrWritesStopped
	}
	return fn(context.WithValue(ctx, writeScopeKey{}, store))
}
