package platform

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"slices"
	"sync"

	"github.com/egoist/mygo/plugins/sqlite"
)

var (
	ErrWritesStopped = errors.New("platform: writes stopped")
	ErrReadOnlyScope = errors.New("platform: read-only scope")
)

type Migration struct {
	Version    int64
	Statements []sqlite.Statement
}

type Store struct {
	db     *sqlite.DB
	reader *sqlite.DB

	writeMu       sync.Mutex
	writesStopped bool
}

// SQLite 负值 cache_size 单位为 KiB
var connectionPragmas = []string{
	"PRAGMA synchronous=NORMAL",
	"PRAGMA temp_store=MEMORY",
	"PRAGMA cache_size=-32000",
}

func applyPragmas(ctx context.Context, db *sqlite.DB, pragmas ...string) error {
	for _, pragma := range pragmas {
		if _, err := db.Query(ctx, pragma); err != nil {
			return fmt.Errorf("platform: %s: %w", pragma, err)
		}
	}
	return nil
}

func OpenStore(ctx context.Context, path string) (*Store, error) {
	db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{})
	if err != nil {
		return nil, err
	}
	memory := path == ":memory:"
	pragmas := connectionPragmas
	if !memory {
		pragmas = append([]string{"PRAGMA journal_mode=WAL"}, pragmas...)
	}
	if err := applyPragmas(ctx, db, pragmas...); err != nil {
		_ = db.Close()
		return nil, err
	}
	store := &Store{db: db}
	if memory {
		return store, nil
	}
	reader, err := sqlite.Open(ctx, path, sqlite.OpenOptions{ReadOnly: true})
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := applyPragmas(ctx, reader, connectionPragmas...); err != nil {
		_ = reader.Close()
		_ = db.Close()
		return nil, err
	}
	store.reader = reader
	return store, nil
}

type schemaObject struct {
	kind, name, table, definition string
}

type schemaSnapshot struct {
	objects  []schemaObject
	versions []int64
}

type schemaDatabase interface {
	Migrate(context.Context, ...Migration) error
	Query(context.Context, string, ...any) (sqlite.Rows, error)
	Close() error
}

// 启动期 schema 检查使用单连接以跳过 WAL 与读连接初始化
var openSchemaDatabase = func(ctx context.Context, path string) (schemaDatabase, error) {
	db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{})
	if err != nil {
		return nil, err
	}
	return &Store{db: db}, nil
}

func RebuildDatabaseOnSchemaMismatch(ctx context.Context, dbPath string, migrations []Migration) error {
	if _, err := os.Stat(dbPath); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("platform: inspect database: %w", err)
	}
	baselineDB, err := openSchemaDatabase(ctx, ":memory:")
	if err != nil {
		return fmt.Errorf("platform: open schema baseline: %w", err)
	}
	if err := baselineDB.Migrate(ctx, migrations...); err != nil {
		_ = baselineDB.Close()
		return fmt.Errorf("platform: build schema baseline: %w", err)
	}
	expected, err := readSchemaSnapshot(ctx, baselineDB)
	if err != nil {
		_ = baselineDB.Close()
		return fmt.Errorf("platform: read schema baseline: %w", err)
	}
	if err := baselineDB.Close(); err != nil {
		return fmt.Errorf("platform: close schema baseline: %w", err)
	}
	currentDB, err := openSchemaDatabase(ctx, dbPath)
	if err != nil {
		return fmt.Errorf("platform: open database for schema check: %w", err)
	}
	current, err := readSchemaSnapshot(ctx, currentDB)
	if err != nil {
		_ = currentDB.Close()
		return fmt.Errorf("platform: read current schema: %w", err)
	}
	if err := currentDB.Close(); err != nil {
		return fmt.Errorf("platform: close database after schema check: %w", err)
	}
	if slices.Equal(expected.objects, current.objects) &&
		slices.Equal(expected.versions, current.versions) {
		return nil
	}
	for _, path := range []string{dbPath, dbPath + "-wal", dbPath + "-shm", dbPath + "-journal"} {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("platform: remove mismatched database file %s: %w", path, err)
		}
	}
	rebuilt, err := openSchemaDatabase(ctx, dbPath)
	if err != nil {
		return fmt.Errorf("platform: recreate database: %w", err)
	}
	if err := rebuilt.Migrate(ctx, migrations...); err != nil {
		_ = rebuilt.Close()
		return fmt.Errorf("platform: rebuild database schema: %w", err)
	}
	if err := rebuilt.Close(); err != nil {
		return fmt.Errorf("platform: close rebuilt database: %w", err)
	}
	return nil
}

func readSchemaSnapshot(ctx context.Context, db schemaDatabase) (schemaSnapshot, error) {
	rows, err := db.Query(ctx, `SELECT type,name,tbl_name,COALESCE(sql,'')
		FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name`)
	if err != nil {
		return schemaSnapshot{}, err
	}
	snapshot := schemaSnapshot{objects: make([]schemaObject, 0, len(rows.Values))}
	hasMigrations := false
	for _, row := range rows.Values {
		if len(row) != 4 {
			return schemaSnapshot{}, fmt.Errorf("schema object row has %d columns", len(row))
		}
		values := [4]string{}
		for index := range values {
			value, ok := row[index].(string)
			if !ok {
				return schemaSnapshot{}, fmt.Errorf("schema object column %d has type %T", index, row[index])
			}
			values[index] = value
		}
		object := schemaObject{
			kind: values[0], name: values[1], table: values[2], definition: values[3],
		}
		snapshot.objects = append(snapshot.objects, object)
		if object.kind == "table" && object.name == "schema_migrations" {
			hasMigrations = true
		}
	}
	if !hasMigrations {
		return snapshot, nil
	}
	versionRows, err := db.Query(ctx, "SELECT version FROM schema_migrations ORDER BY version")
	if err != nil {
		return schemaSnapshot{}, err
	}
	snapshot.versions = make([]int64, 0, len(versionRows.Values))
	for _, row := range versionRows.Values {
		if len(row) != 1 {
			return schemaSnapshot{}, fmt.Errorf("schema version row has %d columns", len(row))
		}
		version, ok := row[0].(int64)
		if !ok {
			return schemaSnapshot{}, fmt.Errorf("schema version has type %T", row[0])
		}
		snapshot.versions = append(snapshot.versions, version)
	}
	return snapshot, nil
}

func (store *Store) Query(ctx context.Context, sql string, args ...any) (sqlite.Rows, error) {
	if store.reader != nil && ctx.Value(writeScopeKey{}) != store {
		return store.reader.Query(ctx, sql, args...)
	}
	return store.db.Query(ctx, sql, args...)
}

func (store *Store) Transaction(ctx context.Context, statements []sqlite.Statement) ([]sqlite.Result, error) {
	if ctx.Value(writeScopeKey{}) == store {
		return store.db.Transaction(ctx, statements)
	}
	if ctx.Value(readScopeKey{}) == store {
		return nil, ErrReadOnlyScope
	}
	store.writeMu.Lock()
	defer store.writeMu.Unlock()
	if store.writesStopped {
		return nil, ErrWritesStopped
	}
	return store.db.Transaction(ctx, statements)
}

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

func (store *Store) StopWrites() {
	store.writeMu.Lock()
	store.writesStopped = true
	store.writeMu.Unlock()
}

func (store *Store) Close() error {
	store.StopWrites()
	return store.closeDB()
}

func (store *Store) closeDB() error {
	var readerErr error
	if store.reader != nil {
		readerErr = store.reader.Close()
	}
	return errors.Join(readerErr, store.db.Close())
}

// 回调内的嵌套写操作必须传入收到的 scoped ctx
type writeScopeKey struct{}

func (store *Store) WithWrite(ctx context.Context, fn func(context.Context) error) error {
	if ctx.Value(writeScopeKey{}) == store {
		return fn(ctx)
	}
	if ctx.Value(readScopeKey{}) == store {
		return ErrReadOnlyScope
	}
	store.writeMu.Lock()
	defer store.writeMu.Unlock()
	if store.writesStopped {
		return ErrWritesStopped
	}
	return fn(context.WithValue(ctx, writeScopeKey{}, store))
}

// 不等待写锁，每条查询读取各自最新的已提交 WAL 快照；mygo/plugins/sqlite 禁止在 Query/Execute 中执行 BEGIN/ROLLBACK 且 Transaction 固定为 BEGIN IMMEDIATE（只读连接不可用），多表或多分支一致性读快照须用单条 WITH/JOIN SELECT
func (store *Store) WithRead(ctx context.Context, fn func(context.Context) error) error {
	if ctx.Value(writeScopeKey{}) == store || ctx.Value(readScopeKey{}) == store {
		return fn(ctx)
	}
	return fn(context.WithValue(ctx, readScopeKey{}, store))
}

type readScopeKey struct{}
