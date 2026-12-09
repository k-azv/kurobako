package undo

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

const DefaultMaxDepth = 100

const (
	KindMoveNodes       = "move_nodes"
	KindCreateNode      = "create_node"
	KindDeleteSelection = "delete_selection"
	KindAddReference    = "add_reference"
	KindRemoveReference = "remove_reference"
	KindNodeContent     = "node_content"
	KindTextBody        = "text_body"
	KindEditConfig      = "edit_config"
	KindSelectVersion   = "select_version"
	KindRenameNode      = "rename_node"
	KindChangeNodeType  = "change_node_type"
)

type StackState struct {
	ProjectID string `json:"project_id"`
	CanUndo   bool   `json:"can_undo"`
	Depth     int    `json:"depth"`
	NextKind  string `json:"next_kind,omitempty"`
	NextLabel string `json:"next_label,omitempty"`
}

type UndoResult struct {
	Applied bool       `json:"applied"`
	Kind    string     `json:"kind,omitempty"`
	Label   string     `json:"label,omitempty"`
	Notice  string     `json:"notice,omitempty"`
	State   StackState `json:"state"`
}

type command interface {
	kind() string
	label() string
	undo(ctx context.Context, service *Service) (string, error)
}

type projectStack struct {
	// execMu 串行化同一项目的 Undo 执行，避免并发撤销竞争栈顶同时不阻塞其他项目
	execMu        sync.Mutex
	entries       []command
	configEntries map[string][]command
}

type Service struct {
	projects *project.Service
	nodes    *node.Service
	changes  *platform.Changes

	mu       sync.Mutex
	stacks   map[string]*projectStack
	maxDepth int
}

func New(
	projects *project.Service,
	nodes *node.Service,
	_ *asset.Service,
	_ *generation.Service,
	changes *platform.Changes,
) *Service {
	return &Service{
		projects: projects,
		nodes:    nodes,
		changes:  changes,
		stacks:   map[string]*projectStack{},
		maxDepth: DefaultMaxDepth,
	}
}

func (service *Service) CurrentRevision() uint64 {
	if service == nil || service.changes == nil {
		return 0
	}
	return service.changes.CurrentRevision()
}

func (service *Service) stackFor(projectID string, create bool) *projectStack {
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.stacks == nil {
		if !create {
			return nil
		}
		service.stacks = map[string]*projectStack{}
	}
	stack := service.stacks[projectID]
	if stack == nil && create {
		stack = &projectStack{}
		service.stacks[projectID] = stack
	}
	return stack
}

func (service *Service) push(projectID string, cmd command) {
	if service == nil || projectID == "" || cmd == nil {
		return
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.stacks == nil {
		service.stacks = map[string]*projectStack{}
	}
	stack := service.stacks[projectID]
	if stack == nil {
		stack = &projectStack{}
		service.stacks[projectID] = stack
	}
	stack.entries = append(stack.entries, cmd)
	limit := service.maxDepth
	if limit <= 0 {
		limit = DefaultMaxDepth
	}
	if len(stack.entries) > limit {
		stack.entries = append([]command(nil), stack.entries[len(stack.entries)-limit:]...)
	}
}

func (service *Service) pushNodeConfig(projectID, nodeID string, cmd command) {
	if service == nil || projectID == "" || nodeID == "" || cmd == nil {
		return
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.stacks == nil {
		service.stacks = map[string]*projectStack{}
	}
	stack := service.stacks[projectID]
	if stack == nil {
		stack = &projectStack{}
		service.stacks[projectID] = stack
	}
	if stack.configEntries == nil {
		stack.configEntries = map[string][]command{}
	}
	entries := append(stack.configEntries[nodeID], cmd)
	limit := service.maxDepth
	if limit <= 0 {
		limit = DefaultMaxDepth
	}
	if len(entries) > limit {
		entries = append([]command(nil), entries[len(entries)-limit:]...)
	}
	stack.configEntries[nodeID] = entries
}

func (service *Service) stateLocked(projectID string) StackState {
	state := StackState{ProjectID: projectID}
	stack := service.stacks[projectID]
	if stack == nil || len(stack.entries) == 0 {
		return state
	}
	top := stack.entries[len(stack.entries)-1]
	state.CanUndo = true
	state.Depth = len(stack.entries)
	state.NextKind = top.kind()
	state.NextLabel = top.label()
	return state
}

func (service *Service) nodeConfigStateLocked(projectID, nodeID string) StackState {
	state := StackState{ProjectID: projectID}
	stack := service.stacks[projectID]
	if stack == nil {
		return state
	}
	entries := stack.configEntries[nodeID]
	if len(entries) == 0 {
		return state
	}
	top := entries[len(entries)-1]
	state.CanUndo = true
	state.Depth = len(entries)
	state.NextKind = top.kind()
	state.NextLabel = top.label()
	return state
}

func (service *Service) State(_ context.Context, projectID string) (StackState, error) {
	if projectID == "" {
		return StackState{}, fmt.Errorf("undo: project id is required")
	}
	service.mu.Lock()
	state := service.stateLocked(projectID)
	service.mu.Unlock()
	return state, nil
}

func (service *Service) ClearProject(_ context.Context, projectID string) error {
	if projectID == "" {
		return fmt.Errorf("undo: project id is required")
	}
	service.mu.Lock()
	if stack := service.stacks[projectID]; stack != nil {
		stack.entries = nil
		stack.configEntries = nil
	}
	delete(service.stacks, projectID)
	service.mu.Unlock()
	return nil
}

func (service *Service) Undo(ctx context.Context, projectID string) (UndoResult, error) {
	if projectID == "" {
		return UndoResult{}, fmt.Errorf("undo: project id is required")
	}
	stack := service.stackFor(projectID, false)
	if stack == nil {
		return UndoResult{Applied: false, State: StackState{ProjectID: projectID}}, nil
	}

	stack.execMu.Lock()
	defer stack.execMu.Unlock()

	service.mu.Lock()
	if len(stack.entries) == 0 {
		state := service.stateLocked(projectID)
		service.mu.Unlock()
		return UndoResult{Applied: false, State: state}, nil
	}
	topIndex := len(stack.entries) - 1
	cmd := stack.entries[topIndex]
	stack.entries = stack.entries[:topIndex]
	service.mu.Unlock()

	notice, err := cmd.undo(ctx, service)
	if err != nil {
		service.mu.Lock()
		if shouldRetainOnUndoError(err) {
			stack.entries = append(stack.entries, cmd)
		}
		state := service.stateLocked(projectID)
		service.mu.Unlock()
		return UndoResult{Applied: false, State: state}, err
	}

	service.mu.Lock()
	state := service.stateLocked(projectID)
	service.mu.Unlock()
	return UndoResult{
		Applied: true,
		Kind:    cmd.kind(),
		Label:   cmd.label(),
		Notice:  notice,
		State:   state,
	}, nil
}

func (service *Service) UndoNodeConfig(ctx context.Context, projectID, nodeID string) (UndoResult, error) {
	if projectID == "" {
		return UndoResult{}, fmt.Errorf("undo: project id is required")
	}
	if nodeID == "" {
		return UndoResult{}, fmt.Errorf("undo: node id is required")
	}
	stack := service.stackFor(projectID, false)
	if stack == nil {
		return UndoResult{Applied: false, State: StackState{ProjectID: projectID}}, nil
	}

	stack.execMu.Lock()
	defer stack.execMu.Unlock()

	service.mu.Lock()
	entries := stack.configEntries[nodeID]
	if len(entries) == 0 {
		state := service.nodeConfigStateLocked(projectID, nodeID)
		service.mu.Unlock()
		return UndoResult{Applied: false, State: state}, nil
	}
	topIndex := len(entries) - 1
	cmd := entries[topIndex]
	stack.configEntries[nodeID] = entries[:topIndex]
	service.mu.Unlock()

	notice, err := cmd.undo(ctx, service)
	if err != nil {
		service.mu.Lock()
		if shouldRetainOnUndoError(err) {
			stack.configEntries[nodeID] = append(stack.configEntries[nodeID], cmd)
		}
		state := service.nodeConfigStateLocked(projectID, nodeID)
		service.mu.Unlock()
		return UndoResult{Applied: false, State: state}, err
	}

	service.mu.Lock()
	state := service.nodeConfigStateLocked(projectID, nodeID)
	service.mu.Unlock()
	return UndoResult{
		Applied: true,
		Kind:    cmd.kind(),
		Label:   cmd.label(),
		Notice:  notice,
		State:   state,
	}, nil
}

func shouldRetainOnUndoError(err error) bool {
	return errors.Is(err, generation.ErrNodeLocked) ||
		errors.Is(err, context.Canceled) ||
		errors.Is(err, context.DeadlineExceeded)
}
