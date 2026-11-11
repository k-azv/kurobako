package platform

import (
	"context"
	"errors"
	"fmt"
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

func (s *Store) Query(ctx context.Context, sql string, args ...any) (sqlite.Rows, error) {
	return s.db.Query(ctx, sql, args...)
}

// Transaction serializes all writes under writeMu and rejects writes once
// StopWrites has been called.
func (s *Store) Transaction(ctx context.Context, statements []sqlite.Statement) ([]sqlite.Result, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if s.writesStopped {
		return nil, ErrWritesStopped
	}
	return s.db.Transaction(ctx, statements)
}

// Migrate applies each migration once, in the given order. Each version and
// its schema_migrations row commit in one transaction.
func (s *Store) Migrate(ctx context.Context, migrations ...Migration) error {
	_, err := s.Transaction(ctx, []sqlite.Statement{{
		SQL: "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)",
	}})
	if err != nil {
		return err
	}

	rows, err := s.Query(ctx, "SELECT version FROM schema_migrations")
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
		if _, err := s.Transaction(ctx, statements); err != nil {
			return fmt.Errorf("platform: migrate schema version %d: %w", migration.Version, err)
		}
	}
	return nil
}

// StopWrites makes later transactions fail with ErrWritesStopped and waits
// for an in-flight transaction to finish.
func (s *Store) StopWrites() {
	s.writeMu.Lock()
	s.writesStopped = true
	s.writeMu.Unlock()
}

// Close is idempotent and safe to call multiple times.
func (s *Store) Close() error {
	s.StopWrites()
	return s.closeDB()
}

func (s *Store) closeDB() error {
	return s.db.Close()
}
