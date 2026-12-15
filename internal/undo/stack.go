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
	KindMoveNodes               = "move_nodes"
	KindCreateNode              = "create_node"
	KindDeleteSelection         = "delete_selection"
	KindAddReference            = "add_reference"
	KindAddReferences           = "add_references"
	KindRemoveReference         = "remove_reference"
	KindNodeContent             = "node_content"
	KindTextBody                = "text_body"
	KindEditConfig              = "edit_config"
	KindSelectVersion           = "select_version"
	KindSelectVersionWithConfig = "select_version_with_config"
	KindRenameNode              = "rename_node"
	KindChangeNodeType          = "change_node_type"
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
	ProjectID     string `json:"project_id"`
	CanUndo       bool   `json:"can_undo"`
	Depth         int    `json:"depth"`
	NextKind      string `json:"next_kind,omitempty"`
	HeadCommandID string `json:"head_command_id,omitempty"`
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
	TargetNodeID string            `json:"target_node_id,omitempty"`
	OpensConfig  bool              `json:"opens_config,omitempty"`
	State        StackState        `json:"state"`
}

type undoOutcome struct {
	applied      bool
	noticeCode   string
	noticeParams *UndoNoticeParams
	targetNodeID string
	opensConfig  bool
}

type command interface {
	kind() string
	undo(ctx context.Context, service *Service) (undoOutcome, error)
}

type stackEntry struct {
	id  string
	cmd command
}

type projectStack struct {
	// execMu 串行化同一项目的可逆写入、入栈、撤销与重试保留；持久存活直到无在途执行且栈为空或被清空
	execMu      sync.Mutex
	activeExecs int
	epoch       uint64
	cleared     bool
	entries     []stackEntry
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

// acquireProjectLock 在 service.mu 下登记活跃执行并锁定持久 execMu，使 ClearProject 无需阻塞等待该锁也能清空栈并推进 epoch
func (service *Service) acquireProjectLock(projectID string, create bool) (*projectStack, uint64, func()) {
	service.mu.Lock()
	if service.stacks == nil {
		if !create {
			service.mu.Unlock()
			return nil, 0, func() {}
		}
		service.stacks = map[string]*projectStack{}
	}
	stack := service.stacks[projectID]
	if stack == nil {
		if !create {
			service.mu.Unlock()
			return nil, 0, func() {}
		}
		stack = &projectStack{}
		service.stacks[projectID] = stack
	}
	stack.activeExecs++
	service.mu.Unlock()

	stack.execMu.Lock()

	service.mu.Lock()
	epoch := stack.epoch
	stack.cleared = false
	service.mu.Unlock()

	return stack, epoch, func() {
		stack.execMu.Unlock()
		service.mu.Lock()
		stack.activeExecs--
		if stack.activeExecs == 0 && (stack.cleared || len(stack.entries) == 0) &&
			service.stacks[projectID] == stack {
			delete(service.stacks, projectID)
		}
		service.mu.Unlock()
	}
}

func (service *Service) lockProjectForNode(ctx context.Context, nodeID string) (projectID string, stack *projectStack, epoch uint64, unlock func(), err error) {
	projectID, err = service.nodes.NodeProjectID(ctx, nodeID)
	if err != nil {
		return "", nil, 0, nil, err
	}
	stack, epoch, unlock = service.acquireProjectLock(projectID, true)
	return projectID, stack, epoch, unlock, nil
}

// runProjectUndoable 在项目串行锁内执行写入，且仅当最终栈状态变化时在释放锁后发布 UndoResource 事件
func (service *Service) runProjectUndoable(projectID string, write func(stack *projectStack, epoch uint64) bool) {
	stack, epoch, unlock := service.acquireProjectLock(projectID, true)
	changed := false
	defer func() {
		if changed {
			service.publishUndoChanged(projectID)
		}
	}()
	defer unlock()
	changed = write(stack, epoch)
}

func (service *Service) runNodeUndoable(ctx context.Context, nodeID string, write func(projectID string, stack *projectStack, epoch uint64) bool) error {
	projectID, stack, epoch, unlock, err := service.lockProjectForNode(ctx, nodeID)
	if err != nil {
		return err
	}
	changed := false
	defer func() {
		if changed {
			service.publishUndoChanged(projectID)
		}
	}()
	defer unlock()
	changed = write(projectID, stack, epoch)
	return nil
}

func (service *Service) pushOnStack(projectID string, stack *projectStack, epoch uint64, cmd command) (string, bool) {
	if service == nil || projectID == "" || stack == nil || cmd == nil {
		return "", false
	}
	entry := stackEntry{id: rand.Text(), cmd: cmd}
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.stacks[projectID] != stack || stack.epoch != epoch {
		return "", false
	}
	stack.entries = append(stack.entries, entry)
	limit := service.maxDepth
	if limit <= 0 {
		limit = DefaultMaxDepth
	}
	if len(stack.entries) > limit {
		stack.entries = append([]stackEntry(nil), stack.entries[len(stack.entries)-limit:]...)
	}
	return entry.id, true
}

func (service *Service) publishUndoChanged(projectID string) {
	if service == nil || service.changes == nil {
		return
	}
	service.changes.Publish(platform.Change{Resource: platform.UndoResource, ID: projectID, Kind: "updated"})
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
	state.HeadCommandID = top.id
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
	stack := service.stacks[projectID]
	hadEntries := stack != nil && len(stack.entries) > 0
	if stack != nil {
		stack.entries = nil
		stack.epoch++
		stack.cleared = true
		if stack.activeExecs == 0 {
			delete(service.stacks, projectID)
		}
	}
	service.mu.Unlock()
	if hadEntries {
		service.publishUndoChanged(projectID)
	}
	return nil
}

func (service *Service) Undo(ctx context.Context, projectID string) (UndoResult, error) {
	if projectID == "" {
		return UndoResult{}, platform.NewAppError("project_id_required", nil)
	}
	stack, epoch, unlock := service.acquireProjectLock(projectID, false)
	if stack == nil {
		return UndoResult{State: StackState{ProjectID: projectID}}, nil
	}
	stackChanged := false
	defer func() {
		if stackChanged {
			service.publishUndoChanged(projectID)
		}
	}()
	defer unlock()

	service.mu.Lock()
	var (
		entry stackEntry
		found bool
	)
	if service.stacks[projectID] == stack && stack.epoch == epoch && len(stack.entries) > 0 {
		entry = stack.entries[len(stack.entries)-1]
		found = true
	}
	service.mu.Unlock()
	if !found {
		service.mu.Lock()
		state := service.stateLocked(projectID)
		service.mu.Unlock()
		return UndoResult{State: state}, nil
	}

	outcome, err := entry.cmd.undo(ctx, service)
	service.mu.Lock()
	shouldPop := err == nil || !shouldRetainOnUndoError(err)
	if shouldPop && service.stacks[projectID] == stack && stack.epoch == epoch &&
		len(stack.entries) > 0 && stack.entries[len(stack.entries)-1].id == entry.id {
		stack.entries = stack.entries[:len(stack.entries)-1]
		stackChanged = true
	}
	state := service.stateLocked(projectID)
	service.mu.Unlock()
	if err != nil {
		return UndoResult{Applied: false, State: state}, err
	}
	return UndoResult{
		Applied:      outcome.applied,
		Kind:         entry.cmd.kind(),
		NoticeCode:   outcome.noticeCode,
		NoticeParams: outcome.noticeParams,
		CommandID:    entry.id,
		TargetNodeID: outcome.targetNodeID,
		OpensConfig:  outcome.opensConfig,
		State:        state,
	}, nil
}

// 供应用配置提示条按命令标识校验并撤销目标命令；仅当目标仍为项目唯一栈顶时才执行，绝不误弹其他编辑
func (service *Service) UndoCommand(ctx context.Context, projectID, commandID string) (UndoResult, error) {
	if projectID == "" {
		return UndoResult{}, platform.NewAppError("project_id_required", nil)
	}
	if commandID == "" {
		return UndoResult{}, platform.NewAppError("undo_command_id_required", nil)
	}
	stack, epoch, unlock := service.acquireProjectLock(projectID, false)
	if stack == nil {
		return UndoResult{
			Applied:    false,
			NoticeCode: NoticeAlreadyUndoneOrExpired,
			State:      StackState{ProjectID: projectID},
		}, nil
	}
	stackChanged := false
	defer func() {
		if stackChanged {
			service.publishUndoChanged(projectID)
		}
	}()
	defer unlock()

	service.mu.Lock()
	if service.stacks[projectID] != stack || stack.epoch != epoch || len(stack.entries) == 0 {
		state := service.stateLocked(projectID)
		service.mu.Unlock()
		return UndoResult{
			Applied: false, NoticeCode: NoticeAlreadyUndoneOrExpired, State: state,
		}, nil
	}
	topIndex := len(stack.entries) - 1
	entry := stack.entries[topIndex]
	if entry.id != commandID {
		noticeCode := NoticeAlreadyUndoneOrExpired
		for index := range topIndex {
			if stack.entries[index].id == commandID {
				noticeCode = NoticeSupersededByNewerEdit
				break
			}
		}
		state := service.stateLocked(projectID)
		service.mu.Unlock()
		return UndoResult{
			Applied: false, NoticeCode: noticeCode, State: state,
		}, nil
	}
	service.mu.Unlock()

	outcome, err := entry.cmd.undo(ctx, service)
	service.mu.Lock()
	shouldPop := err == nil || !shouldRetainOnUndoError(err)
	if shouldPop && service.stacks[projectID] == stack && stack.epoch == epoch &&
		len(stack.entries) > 0 && stack.entries[len(stack.entries)-1].id == entry.id {
		stack.entries = stack.entries[:len(stack.entries)-1]
		stackChanged = true
	}
	state := service.stateLocked(projectID)
	service.mu.Unlock()
	if err != nil {
		return UndoResult{Applied: false, State: state}, err
	}
	return UndoResult{
		Applied:      outcome.applied,
		Kind:         entry.cmd.kind(),
		NoticeCode:   outcome.noticeCode,
		NoticeParams: outcome.noticeParams,
		CommandID:    entry.id,
		TargetNodeID: outcome.targetNodeID,
		OpensConfig:  outcome.opensConfig,
		State:        state,
	}, nil
}

func shouldRetainOnUndoError(err error) bool {
	return errors.Is(err, generation.ErrNodeLocked) ||
		errors.Is(err, context.Canceled) ||
		errors.Is(err, context.DeadlineExceeded)
}
