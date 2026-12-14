package undo

import (
	"context"
	"crypto/rand"
	"errors"
	"sync"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

const DefaultMaxDepth = 100

const (
	ScopeCanvas = "canvas"
	ScopeConfig = "config"
)

const (
	KindMoveNodes       = "move_nodes"
	KindCreateNode      = "create_node"
	KindDeleteSelection = "delete_selection"
	KindAddReference    = "add_reference"
	KindAddReferences   = "add_references"
	KindRemoveReference = "remove_reference"
	KindNodeContent     = "node_content"
	KindTextBody        = "text_body"
	KindEditConfig      = "edit_config"
	KindSelectVersion   = "select_version"
	KindRenameNode      = "rename_node"
	KindChangeNodeType  = "change_node_type"
)

const (
	NoticeAlreadyUndoneOrExpired         = "already_undone_or_expired"
	NoticeSupersededByNewerEdit          = "superseded_by_newer_edit"
	NoticeCreateSkippedHasOutputs        = "create_skipped_has_outputs"
	NoticeContentChangedSkipped          = "content_changed_skipped"
	NoticeTextChangedSkipped             = "text_changed_skipped"
	NoticeNodeTypeChangedSkipped         = "node_type_changed_skipped"
	NoticePromptEditedSkipped            = "prompt_edited_skipped"
	NoticeConfigUnchangedOrEditedSkipped = "config_unchanged_or_edited_skipped"
	NoticeVersionContentChangedSkipped   = "version_content_changed_skipped"
	NoticeVersionRestoredConfigSkipped   = "version_restored_config_skipped"
	NoticeRestoredWithSkipped            = "restored_with_skipped"
)

type StackState struct {
	ProjectID string `json:"project_id"`
	CanUndo   bool   `json:"can_undo"`
	Depth     int    `json:"depth"`
	NextKind  string `json:"next_kind,omitempty"`
}

type UndoNoticeParams struct {
	SkippedNodes    int `json:"skipped_nodes,omitempty"`
	SkippedAssets   int `json:"skipped_assets,omitempty"`
	SkippedVersions int `json:"skipped_versions,omitempty"`
	SkippedEdges    int `json:"skipped_edges,omitempty"`
}

type UndoResult struct {
	Applied      bool              `json:"applied"`
	Kind         string            `json:"kind,omitempty"`
	NoticeCode   string            `json:"notice_code,omitempty"`
	NoticeParams *UndoNoticeParams `json:"notice_params,omitempty"`
	CommandID    string            `json:"command_id,omitempty"`
	Scope        string            `json:"scope,omitempty"`
	State        StackState        `json:"state"`
}

type undoOutcome struct {
	applied      bool
	noticeCode   string
	noticeParams *UndoNoticeParams
}

type command interface {
	kind() string
	undo(ctx context.Context, service *Service) (undoOutcome, error)
}

type stackEntry struct {
	id             string
	commitRevision int
	cmd            command
}

type projectStack struct {
	// execMu 串行化同一项目的 Undo 执行，避免并发撤销竞争栈顶同时不阻塞其他项目
	execMu        sync.Mutex
	entries       []stackEntry
	configEntries map[string][]stackEntry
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

func (service *Service) push(projectID string, cmd command) string {
	if service == nil || projectID == "" || cmd == nil {
		return ""
	}
	entry := stackEntry{id: rand.Text(), cmd: cmd}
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
	stack.entries = append(stack.entries, entry)
	limit := service.maxDepth
	if limit <= 0 {
		limit = DefaultMaxDepth
	}
	if len(stack.entries) > limit {
		stack.entries = append([]stackEntry(nil), stack.entries[len(stack.entries)-limit:]...)
	}
	return entry.id
}

func (service *Service) pushNodeConfig(projectID, nodeID string, commitRevision int, cmd command) string {
	if service == nil || projectID == "" || nodeID == "" || cmd == nil {
		return ""
	}
	entry := stackEntry{id: rand.Text(), commitRevision: commitRevision, cmd: cmd}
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
		stack.configEntries = map[string][]stackEntry{}
	}
	entries := stack.configEntries[nodeID]
	// 按数据库提交 revision 顺序插入，确保同节点并发提交后撤销栈仍严格遵守提交顺序
	insertAt := len(entries)
	if commitRevision > 0 {
		for insertAt > 0 && entries[insertAt-1].commitRevision > commitRevision {
			insertAt--
		}
	}
	entries = append(entries, stackEntry{})
	copy(entries[insertAt+1:], entries[insertAt:])
	entries[insertAt] = entry
	limit := service.maxDepth
	if limit <= 0 {
		limit = DefaultMaxDepth
	}
	if len(entries) > limit {
		entries = append([]stackEntry(nil), entries[len(entries)-limit:]...)
	}
	stack.configEntries[nodeID] = entries
	return entry.id
}

func (service *Service) clearNodeConfig(projectID, nodeID string) {
	if service == nil || projectID == "" || nodeID == "" {
		return
	}
	service.mu.Lock()
	if stack := service.stacks[projectID]; stack != nil && stack.configEntries != nil {
		delete(stack.configEntries, nodeID)
	}
	service.mu.Unlock()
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
	state.NextKind = top.cmd.kind()
	return state
}

func (service *Service) nodeConfigStateLocked(projectID, nodeID string) StackState {
	state := StackState{ProjectID: projectID}
	stack := service.stacks[projectID]
	if stack == nil || stack.configEntries == nil {
		return state
	}
	entries := stack.configEntries[nodeID]
	if len(entries) == 0 {
		return state
	}
	top := entries[len(entries)-1]
	state.CanUndo = true
	state.Depth = len(entries)
	state.NextKind = top.cmd.kind()
	return state
}

func (service *Service) State(_ context.Context, projectID string) (StackState, error) {
	if projectID == "" {
		return StackState{}, platform.NewAppError("project_id_required", nil)
	}
	service.mu.Lock()
	state := service.stateLocked(projectID)
	service.mu.Unlock()
	return state, nil
}

func (service *Service) ClearProject(_ context.Context, projectID string) error {
	if projectID == "" {
		return platform.NewAppError("project_id_required", nil)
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
		return UndoResult{}, platform.NewAppError("project_id_required", nil)
	}
	stack := service.stackFor(projectID, false)
	if stack == nil {
		return UndoResult{Applied: false, Scope: ScopeCanvas, State: StackState{ProjectID: projectID}}, nil
	}

	stack.execMu.Lock()
	defer stack.execMu.Unlock()

	service.mu.Lock()
	if service.stacks[projectID] != stack || len(stack.entries) == 0 {
		state := service.stateLocked(projectID)
		service.mu.Unlock()
		return UndoResult{Applied: false, Scope: ScopeCanvas, State: state}, nil
	}
	topIndex := len(stack.entries) - 1
	entry := stack.entries[topIndex]
	stack.entries = stack.entries[:topIndex]
	service.mu.Unlock()

	outcome, err := entry.cmd.undo(ctx, service)
	if err != nil {
		service.mu.Lock()
		if shouldRetainOnUndoError(err) && service.stacks[projectID] == stack {
			stack.entries = append(stack.entries, entry)
		}
		state := service.stateLocked(projectID)
		service.mu.Unlock()
		return UndoResult{Applied: false, Scope: ScopeCanvas, State: state}, err
	}

	service.mu.Lock()
	state := service.stateLocked(projectID)
	service.mu.Unlock()
	return UndoResult{
		Applied:      outcome.applied,
		Kind:         entry.cmd.kind(),
		NoticeCode:   outcome.noticeCode,
		NoticeParams: outcome.noticeParams,
		CommandID:    entry.id,
		Scope:        ScopeCanvas,
		State:        state,
	}, nil
}

func (service *Service) UndoNodeConfig(ctx context.Context, projectID, nodeID string) (UndoResult, error) {
	if projectID == "" {
		return UndoResult{}, platform.NewAppError("project_id_required", nil)
	}
	if nodeID == "" {
		return UndoResult{}, platform.NewAppError("node_id_required", nil)
	}
	stack := service.stackFor(projectID, false)
	if stack == nil {
		return UndoResult{Applied: false, Scope: ScopeConfig, State: StackState{ProjectID: projectID}}, nil
	}

	stack.execMu.Lock()
	defer stack.execMu.Unlock()

	service.mu.Lock()
	if service.stacks[projectID] != stack || stack.configEntries == nil {
		state := service.nodeConfigStateLocked(projectID, nodeID)
		service.mu.Unlock()
		return UndoResult{Applied: false, Scope: ScopeConfig, State: state}, nil
	}
	entries := stack.configEntries[nodeID]
	if len(entries) == 0 {
		state := service.nodeConfigStateLocked(projectID, nodeID)
		service.mu.Unlock()
		return UndoResult{Applied: false, Scope: ScopeConfig, State: state}, nil
	}
	topIndex := len(entries) - 1
	entry := entries[topIndex]
	stack.configEntries[nodeID] = entries[:topIndex]
	service.mu.Unlock()

	outcome, err := entry.cmd.undo(ctx, service)
	if err != nil {
		service.mu.Lock()
		// 仅在项目栈未被并发 ClearProject 摘除且 map 有效时回填，防止写入 nil map 触发 panic
		if shouldRetainOnUndoError(err) && service.stacks[projectID] == stack && stack.configEntries != nil {
			stack.configEntries[nodeID] = append(stack.configEntries[nodeID], entry)
		}
		state := service.nodeConfigStateLocked(projectID, nodeID)
		service.mu.Unlock()
		return UndoResult{Applied: false, Scope: ScopeConfig, State: state}, err
	}

	service.mu.Lock()
	state := service.nodeConfigStateLocked(projectID, nodeID)
	service.mu.Unlock()
	return UndoResult{
		Applied:      outcome.applied,
		Kind:         entry.cmd.kind(),
		NoticeCode:   outcome.noticeCode,
		NoticeParams: outcome.noticeParams,
		CommandID:    entry.id,
		Scope:        ScopeConfig,
		State:        state,
	}, nil
}

// 供应用配置提示条按命令标识与所属域原子校验并撤销目标命令；目标已非栈顶时绝不误弹其他编辑
func (service *Service) UndoCommand(ctx context.Context, projectID, scope, nodeID, commandID string) (UndoResult, error) {
	if projectID == "" {
		return UndoResult{}, platform.NewAppError("project_id_required", nil)
	}
	if commandID == "" {
		return UndoResult{}, platform.NewAppError("undo_command_id_required", nil)
	}
	if scope != ScopeCanvas && scope != ScopeConfig {
		return UndoResult{}, platform.NewAppError("undo_invalid_scope", nil)
	}
	if scope == ScopeConfig && nodeID == "" {
		return UndoResult{}, platform.NewAppError("node_id_required", nil)
	}
	stack := service.stackFor(projectID, false)
	if stack == nil {
		return UndoResult{
			Applied:    false,
			Scope:      scope,
			NoticeCode: NoticeAlreadyUndoneOrExpired,
			State:      StackState{ProjectID: projectID},
		}, nil
	}

	stack.execMu.Lock()
	defer stack.execMu.Unlock()

	stateLocked := func() StackState {
		if scope == ScopeConfig {
			return service.nodeConfigStateLocked(projectID, nodeID)
		}
		return service.stateLocked(projectID)
	}

	service.mu.Lock()
	if service.stacks[projectID] != stack {
		state := stateLocked()
		service.mu.Unlock()
		return UndoResult{
			Applied: false, Scope: scope, NoticeCode: NoticeAlreadyUndoneOrExpired, State: state,
		}, nil
	}

	var entries []stackEntry
	if scope == ScopeConfig {
		if stack.configEntries != nil {
			entries = stack.configEntries[nodeID]
		}
	} else {
		entries = stack.entries
	}
	if len(entries) == 0 {
		state := stateLocked()
		service.mu.Unlock()
		return UndoResult{
			Applied: false, Scope: scope, NoticeCode: NoticeAlreadyUndoneOrExpired, State: state,
		}, nil
	}
	topIndex := len(entries) - 1
	if entries[topIndex].id != commandID {
		noticeCode := NoticeAlreadyUndoneOrExpired
		for index := range topIndex {
			if entries[index].id == commandID {
				noticeCode = NoticeSupersededByNewerEdit
				break
			}
		}
		state := stateLocked()
		service.mu.Unlock()
		return UndoResult{
			Applied: false, Scope: scope, NoticeCode: noticeCode, State: state,
		}, nil
	}

	entry := entries[topIndex]
	if scope == ScopeConfig {
		stack.configEntries[nodeID] = entries[:topIndex]
	} else {
		stack.entries = entries[:topIndex]
	}
	service.mu.Unlock()

	outcome, err := entry.cmd.undo(ctx, service)
	if err != nil {
		service.mu.Lock()
		if shouldRetainOnUndoError(err) && service.stacks[projectID] == stack {
			if scope == ScopeConfig {
				if stack.configEntries != nil {
					stack.configEntries[nodeID] = append(stack.configEntries[nodeID], entry)
				}
			} else {
				stack.entries = append(stack.entries, entry)
			}
		}
		state := stateLocked()
		service.mu.Unlock()
		return UndoResult{Applied: false, Scope: scope, State: state}, err
	}

	service.mu.Lock()
	state := stateLocked()
	service.mu.Unlock()
	return UndoResult{
		Applied:      outcome.applied,
		Kind:         entry.cmd.kind(),
		NoticeCode:   outcome.noticeCode,
		NoticeParams: outcome.noticeParams,
		CommandID:    entry.id,
		Scope:        scope,
		State:        state,
	}, nil
}

func shouldRetainOnUndoError(err error) bool {
	return errors.Is(err, generation.ErrNodeLocked) ||
		errors.Is(err, context.Canceled) ||
		errors.Is(err, context.DeadlineExceeded)
}
