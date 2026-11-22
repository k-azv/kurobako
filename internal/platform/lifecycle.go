package platform

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
)

// ErrQuitSaveFailed identifies a quit aborted during the save phase. The
// application remains running and may retry Shutdown.
var ErrQuitSaveFailed = errors.New("platform: save before quit")

// QuitCoordinator flushes pending state first; only after save succeeds does
// it stop new writes, release resource subscriptions, and close the database.
type QuitCoordinator struct {
	store   *Store
	changes *Changes
	save    func(context.Context) error
	closers []io.Closer

	mu   sync.Mutex
	done bool
	err  error
}

func NewQuitCoordinator(store *Store, changes *Changes, save func(context.Context) error, closers ...io.Closer) *QuitCoordinator {
	return &QuitCoordinator{store: store, changes: changes, save: save, closers: closers}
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
			return fmt.Errorf("%w: %w", ErrQuitSaveFailed, err)
		}
	}
	coordinator.done = true
	coordinator.store.StopWrites()
	coordinator.changes.Close()
	var closeErrs []error
	for _, closer := range coordinator.closers {
		if closer == nil {
			continue
		}
		if err := closer.Close(); err != nil {
			closeErrs = append(closeErrs, err)
		}
	}
	if err := coordinator.store.closeDB(); err != nil {
		closeErrs = append(closeErrs, fmt.Errorf("platform: close database: %w", err))
	}
	if err := errors.Join(closeErrs...); err != nil {
		coordinator.err = fmt.Errorf("platform: release resources: %w", err)
	}
	return coordinator.err
}
