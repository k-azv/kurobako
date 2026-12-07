package testkit

import (
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

const defaultWaitTimeout = 3 * time.Second

// Eventually polls cond at 5 ms intervals until it returns true or timeout
// expires, failing t with desc on timeout.
func Eventually(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	if cond() {
		return
	}
	if timeout <= 0 {
		timeout = defaultWaitTimeout
	}
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case <-ticker.C:
			if cond() {
				return
			}
		case <-timer.C:
			if cond() {
				return
			}
			t.Fatalf("timed out after %s waiting for %s", timeout, desc)
		}
	}
}

// ChangeRecorder safely records platform.Change events across goroutines and
// notifies waiters immediately when matching changes arrive.
type ChangeRecorder struct {
	mu     sync.Mutex
	events []platform.Change
	signal chan struct{}
}

// NewChangeRecorder subscribes to changes (if non-nil) and registers t.Cleanup
// to unsubscribe automatically.
func NewChangeRecorder(t *testing.T, changes *platform.Changes) *ChangeRecorder {
	t.Helper()
	rec := &ChangeRecorder{}
	if changes != nil {
		unsub := changes.Subscribe(rec.Record)
		t.Cleanup(unsub)
	}
	return rec
}

// Record appends change and wakes any concurrent WaitFor callers.
func (r *ChangeRecorder) Record(change platform.Change) {
	r.mu.Lock()
	r.events = append(r.events, change)
	if r.signal != nil {
		close(r.signal)
		r.signal = nil
	}
	r.mu.Unlock()
}

// Snapshot returns a copy of all recorded changes in arrival order.
func (r *ChangeRecorder) Snapshot() []platform.Change {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]platform.Change(nil), r.events...)
}

// Reset clears all recorded changes.
func (r *ChangeRecorder) Reset() {
	r.mu.Lock()
	r.events = nil
	r.mu.Unlock()
}

// WaitFor blocks until a recorded change satisfies match or timeout elapses,
// returning the first matching change.
func (r *ChangeRecorder) WaitFor(t *testing.T, timeout time.Duration, desc string, match func(platform.Change) bool) platform.Change {
	t.Helper()
	if timeout <= 0 {
		timeout = defaultWaitTimeout
	}
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	for {
		r.mu.Lock()
		for _, event := range r.events {
			if match(event) {
				r.mu.Unlock()
				return event
			}
		}
		if r.signal == nil {
			r.signal = make(chan struct{})
		}
		ch := r.signal
		count := len(r.events)
		r.mu.Unlock()

		select {
		case <-ch:
		case <-deadline.C:
			t.Fatalf("timed out after %s waiting for change %s (recorded %d events)", timeout, desc, count)
		}
	}
}
