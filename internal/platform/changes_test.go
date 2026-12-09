package platform_test

import (
	"slices"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
)

func TestChangesRevisionMonotonicAndDeduplicated(t *testing.T) {
	t.Parallel()

	var nilChanges *platform.Changes
	if got := nilChanges.CurrentRevision(); got != 0 {
		t.Fatalf("nil CurrentRevision() = %d, want 0", got)
	}

	changes := platform.NewChanges()
	t.Cleanup(changes.Close)

	if got := changes.CurrentRevision(); got != 0 {
		t.Fatalf("initial CurrentRevision() = %d, want 0", got)
	}

	var received []platform.Change
	unsub := changes.Subscribe(func(change platform.Change) {
		received = append(received, change)
	})
	defer unsub()

	changes.PublishBatch()
	if got := changes.CurrentRevision(); got != 0 || len(received) != 0 {
		t.Fatalf("empty batch bumped revision=%d received=%d", got, len(received))
	}

	changes.Publish(platform.Change{Resource: platform.ProjectResource, ID: "p1", Kind: "created"})
	changes.PublishBatch(
		platform.Change{Resource: platform.NodeResource, ID: "n1", Kind: "updated"},
		platform.Change{Resource: platform.NodeResource, ID: "n1", Kind: "updated"},
		platform.Change{Resource: platform.CanvasLayoutResource, ID: "p1", Kind: "updated", Layout: &platform.CanvasLayoutChange{NodeIDs: []string{"n1"}}},
		platform.Change{Resource: platform.CanvasLayoutResource, ID: "p1", Kind: "updated", Layout: &platform.CanvasLayoutChange{NodeIDs: []string{"n2"}}},
	)

	if got := changes.CurrentRevision(); got != 4 {
		t.Fatalf("CurrentRevision() = %d, want 4", got)
	}
	if len(received) != 4 {
		t.Fatalf("received %d events, want 4: %#v", len(received), received)
	}
	for index, event := range received {
		wantRev := uint64(index + 1)
		if event.Revision != wantRev {
			t.Fatalf("event[%d].Revision = %d, want %d", index, event.Revision, wantRev)
		}
	}
}

func TestChangesRevisionConcurrentUniqueness(t *testing.T) {
	t.Parallel()

	changes := platform.NewChanges()
	t.Cleanup(changes.Close)

	var (
		mu        sync.Mutex
		revisions []uint64
	)
	unsub := changes.Subscribe(func(change platform.Change) {
		mu.Lock()
		revisions = append(revisions, change.Revision)
		mu.Unlock()
	})
	defer unsub()

	const workers = 8
	const perWorker = 25
	var wg sync.WaitGroup
	wg.Add(workers)
	for worker := range workers {
		go func(worker int) {
			defer wg.Done()
			for step := range perWorker {
				changes.Publish(platform.Change{
					Resource: platform.NodeResource,
					ID:       "n",
					Kind:     "updated",
					Revision: uint64(worker*perWorker + step), // 应被 Changes 内部的单调版本覆盖
				})
				_ = changes.CurrentRevision()
			}
		}(worker)
	}
	wg.Wait()

	wantTotal := workers * perWorker
	if got := changes.CurrentRevision(); got != uint64(wantTotal) {
		t.Fatalf("CurrentRevision() = %d, want %d", got, wantTotal)
	}
	mu.Lock()
	observed := append([]uint64(nil), revisions...)
	mu.Unlock()
	if len(observed) != wantTotal {
		t.Fatalf("received %d revisions, want %d", len(observed), wantTotal)
	}
	// 并发发布必须严格按 Revision 升序投递，不允许任何乱序反转
	for index, rev := range observed {
		if rev != uint64(index+1) {
			t.Fatalf("out-of-order delivery at index %d: got revision %d, want %d", index, rev, index+1)
		}
	}
	_ = slices.IsSorted(observed)
}
