package platform

import (
	"sync"

	"github.com/egoist/mygo"
)

// ProjectResource names project records and their viewport state.
const ProjectResource = "project"

// Change identifies a resource whose stored state has changed.
type Change struct {
	Resource string `json:"resource"`
	ID       string `json:"id,omitempty"`
	Kind     string `json:"kind"`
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
func (c *Changes) Subscribe(fn func(Change)) func() {
	c.mu.Lock()
	if c.released {
		c.mu.Unlock()
		return func() {}
	}
	c.next++
	id := c.next
	c.subs[id] = fn
	c.mu.Unlock()

	return func() {
		c.mu.Lock()
		delete(c.subs, id)
		c.mu.Unlock()
	}
}

func (c *Changes) Publish(change Change) {
	c.mu.Lock()
	subs := make([]func(Change), 0, len(c.subs))
	for _, fn := range c.subs {
		subs = append(subs, fn)
	}
	c.mu.Unlock()

	for _, fn := range subs {
		fn(change)
	}
	_ = ResourceChanged.Broadcast(change)
}

// Close releases subscribers. Later publishes have no listeners.
func (c *Changes) Close() {
	c.mu.Lock()
	c.released = true
	c.subs = nil
	c.mu.Unlock()
}
