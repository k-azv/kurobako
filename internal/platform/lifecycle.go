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
func (coordinator *QuitCoordinator) Shutdown(ctx context.Context) error {
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	if coordinator.done {
		return coordinator.err
	}
	if coordinator.save != nil {
		if err := coordinator.save(ctx); err != nil {
			return fmt.Errorf("platform: save before quit: %w", err)
		}
	}
	coordinator.done = true
	coordinator.store.StopWrites()
	coordinator.changes.Close()
	if err := coordinator.store.closeDB(); err != nil {
		coordinator.err = fmt.Errorf("platform: close database: %w", err)
	}
	return coordinator.err
}
