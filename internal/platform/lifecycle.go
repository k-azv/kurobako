package platform

import (
	"context"
	"fmt"
	"sync"
)

// QuitCoordinator flushes pending state first; only after save succeeds does
// it stop new writes, release resource subscriptions, and close the database.
type QuitCoordinator struct {
	store   *Store
	changes *Changes
	save    func(context.Context) error

	mu   sync.Mutex
	done bool
	err  error
}

func NewQuitCoordinator(store *Store, changes *Changes, save func(context.Context) error) *QuitCoordinator {
	return &QuitCoordinator{store: store, changes: changes, save: save}
}

// Shutdown aborts and leaves the store open if save fails so the caller can
// keep the application running and retry.
func (q *QuitCoordinator) Shutdown(ctx context.Context) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.done {
		return q.err
	}
	if q.save != nil {
		if err := q.save(ctx); err != nil {
			return fmt.Errorf("platform: save before quit: %w", err)
		}
	}
	q.done = true
	q.store.StopWrites()
	q.changes.Close()
	if err := q.store.closeDB(); err != nil {
		q.err = fmt.Errorf("platform: close database: %w", err)
	}
	return q.err
}
