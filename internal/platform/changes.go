package platform

import (
	"sync"

	"github.com/egoist/mygo"
)

const ProjectResource = "project"
const CanvasLayoutResource = "canvas-layout"
const NodeResource = "node"
const AssetResource = "asset"
const TaskResource = "task"
const LibraryResource = "library"
const UndoResource = "undo"

const ProviderResource = "provider"

type Change struct {
	Resource string              `json:"resource"`
	ID       string              `json:"id,omitempty"`
	Kind     string              `json:"kind"`
	Layout   *CanvasLayoutChange `json:"layout,omitempty"`
	Revision uint64              `json:"revision,omitempty"`
}

type CanvasLayoutChange struct {
	NodeIDs []string `json:"node_ids"`
}

var ResourceChanged = mygo.NewEvent[Change]("resourceChanged")

type queuedDelivery struct {
	events []Change
	subs   []func(Change)
}

type Changes struct {
	mu       sync.Mutex
	next     uint64
	revision uint64
	subs     map[uint64]func(Change)
	// pending 与 delivering 组成单 drainer FIFO 队列：revision 分配与入队在同一锁内完成，
	// 保证订阅者和前端严格按 Revision 升序收到事件，同时允许订阅回调内重入 Publish 而不死锁
	pending    []queuedDelivery
	delivering bool
	released   bool
}

func NewChanges() *Changes {
	return &Changes{subs: make(map[uint64]func(Change))}
}

func (changes *Changes) CurrentRevision() uint64 {
	if changes == nil {
		return 0
	}
	changes.mu.Lock()
	revision := changes.revision
	changes.mu.Unlock()
	return revision
}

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

func (changes *Changes) PublishBatch(batch ...Change) {
	if len(batch) == 0 {
		return
	}
	type changeKey struct {
		resource string
		id       string
		kind     string
	}
	seen := make(map[changeKey]struct{}, len(batch))
	unique := make([]Change, 0, len(batch))
	for _, change := range batch {
		if change.Layout == nil {
			key := changeKey{resource: change.Resource, id: change.ID, kind: change.Kind}
			if _, duplicate := seen[key]; duplicate {
				continue
			}
			seen[key] = struct{}{}
		}
		unique = append(unique, change)
	}
	if len(unique) == 0 {
		return
	}

	changes.mu.Lock()
	if changes.released {
		changes.mu.Unlock()
		return
	}
	subs := make([]func(Change), 0, len(changes.subs))
	for _, fn := range changes.subs {
		subs = append(subs, fn)
	}
	for index := range unique {
		changes.revision++
		unique[index].Revision = changes.revision
	}
	changes.pending = append(changes.pending, queuedDelivery{events: unique, subs: subs})
	if changes.delivering {
		changes.mu.Unlock()
		return
	}
	changes.delivering = true
	for len(changes.pending) > 0 {
		item := changes.pending[0]
		changes.pending[0] = queuedDelivery{}
		changes.pending = changes.pending[1:]
		changes.mu.Unlock()

		for _, change := range item.events {
			for _, fn := range item.subs {
				fn(change)
			}
			_ = ResourceChanged.Broadcast(change)
		}

		changes.mu.Lock()
		if changes.released {
			changes.pending = nil
			break
		}
	}
	changes.delivering = false
	changes.mu.Unlock()
}

func (changes *Changes) Close() {
	changes.mu.Lock()
	changes.released = true
	changes.subs = nil
	changes.pending = nil
	changes.mu.Unlock()
}
