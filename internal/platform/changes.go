package platform

import (
	"sync"

	"github.com/egoist/mygo"
)

// ProjectResource names project records and their viewport state.
const ProjectResource = "project"
const CanvasLayoutResource = "canvas-layout"
const NodeResource = "node"
const AssetResource = "asset"
const TaskResource = "task"
const LibraryResource = "library"

// ProviderResource names provider configuration records stored outside the project database.
const ProviderResource = "provider"

// Change identifies a resource whose stored state has changed.
type Change struct {
	Resource string              `json:"resource"`
	ID       string              `json:"id,omitempty"`
	Kind     string              `json:"kind"`
	Layout   *CanvasLayoutChange `json:"layout,omitempty"`
}

// CanvasLayoutChange identifies the existing canvas nodes affected by a position write.
type CanvasLayoutChange struct {
	NodeIDs []string `json:"node_ids"`
}

// ResourceChanged is the frontend notification for every resource change.
var ResourceChanged = mygo.NewEvent[Change]("resourceChanged")

// Changes publishes resource changes to in-process subscribers and the
// frontend event stream.
type Changes struct {
	mu       sync.Mutex
	next     uint64
	subs     map[uint64]func(Change)
	released bool
}

func NewChanges() *Changes {
	return &Changes{subs: make(map[uint64]func(Change))}
}

// Subscribe returns an no-op unsubscribe function if Close has already run.
func (changes *Changes) Subscribe(fn func(Change)) func() {
	changes.mu.Lock()
	if changes.released {
		changes.mu.Unlock()
		return func() {}
	}
	changes.next++
	id := changes.next
	changes.subs[id] = fn
	changes.mu.Unlock()

	return func() {
		changes.mu.Lock()
		delete(changes.subs, id)
		changes.mu.Unlock()
	}
}

func (changes *Changes) Publish(change Change) {
	changes.PublishBatch(change)
}

// PublishBatch snapshots subscribers once and delivers each distinct change in
// order, coalescing duplicates produced within the same operation.
func (changes *Changes) PublishBatch(batch ...Change) {
	if len(batch) == 0 {
		return
	}
	changes.mu.Lock()
	subs := make([]func(Change), 0, len(changes.subs))
	for _, fn := range changes.subs {
		subs = append(subs, fn)
	}
	changes.mu.Unlock()

	type changeKey struct {
		resource string
		id       string
		kind     string
	}
	seen := make(map[changeKey]struct{}, len(batch))
	for _, change := range batch {
		if change.Layout == nil {
			key := changeKey{resource: change.Resource, id: change.ID, kind: change.Kind}
			if _, duplicate := seen[key]; duplicate {
				continue
			}
			seen[key] = struct{}{}
		}
		for _, fn := range subs {
			fn(change)
		}
		_ = ResourceChanged.Broadcast(change)
	}
}

// Close releases subscribers. Later publishes have no listeners.
func (changes *Changes) Close() {
	changes.mu.Lock()
	changes.released = true
	changes.subs = nil
	changes.mu.Unlock()
}
