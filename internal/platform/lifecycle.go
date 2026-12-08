package platform

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
)

var ErrQuitSaveFailed = errors.New("platform: save before quit")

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
