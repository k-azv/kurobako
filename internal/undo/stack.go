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
	NoticeTargetsUnavailableSkipped      = "targets_unavailable_skipped"
	NoticeDeleteSkippedNewOutputs        = "delete_skipped_new_outputs"
	NoticeReferenceChangedSkipped        = "reference_changed_skipped"
	NoticeNodeTypeLockedSkipped          = "node_type_locked_skipped"
)

type StackState struct {
	ProjectID     string `json:"project_id"`
	CanUndo       bool   `json:"can_undo"`
	Depth         int    `json:"depth"`
	NextKind      string `json:"next_kind,omitempty"`
	HeadCommandID string `json:"head_command_id,omitempty"`
	CanRedo       bool   `json:"can_redo"`
	RedoDepth     int    `json:"redo_depth"`
	NextRedoKind  string `json:"next_redo_kind,omitempty"`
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

type textAssetRebind struct {
	nodeID     string
	oldAssetID string
	newAssetID string
}

type applyOutcome struct {
	applied         bool
	noticeCode      string
	noticeParams    *UndoNoticeParams
	targetNodeID    string
	opensConfig     bool
	inverse         command
	textAssetRebind *textAssetRebind
}

type command interface {
	kind() string
	apply(ctx context.Context, service *Service) (applyOutcome, error)
}

// optional command capability consumed by undo settlement when a text restore forks a new exclusive asset
type textAssetRebindable interface {
	rebindTextAsset(rebind textAssetRebind) command
}

type stackEntry struct {
	id  string
	cmd command
}

type historyDirection int

const (
	directionUndo historyDirection = iota
	directionRedo
)

type projectStack struct {
	// execMu 串行化同一项目的可逆写入、入栈、撤销与重试保留；持久存活直到无在途执行且双栈为空或被清空
	execMu      sync.Mutex
	activeExecs int
	epoch       uint64
	cleared     bool
	entries     []stackEntry
	redoEntries []stackEntry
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
		if stack.activeExecs == 0 && (stack.cleared || (len(stack.entries) == 0 && len(stack.redoEntries) == 0)) &&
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
	clearStackEntries(&stack.redoEntries)
	stack.entries = append(stack.entries, entry)
	limit := service.maxDepth
	if limit <= 0 {
		limit = DefaultMaxDepth
	}
	if len(stack.entries) > limit {
		drop := len(stack.entries) - limit
		for index := range drop {
			stack.entries[index] = stackEntry{}
		}
		stack.entries = append([]stackEntry(nil), stack.entries[drop:]...)
	}
	return entry.id, true
}

func clearStackEntries(entries *[]stackEntry) {
	for index := range *entries {
		(*entries)[index] = stackEntry{}
	}
	*entries = nil
}

func popStackEntry(entries *[]stackEntry) (stackEntry, bool) {
	if len(*entries) == 0 {
		return stackEntry{}, false
	}
	last := len(*entries) - 1
	entry := (*entries)[last]
	(*entries)[last] = stackEntry{}
	*entries = (*entries)[:last]
	return entry, true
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
	if stack == nil {
		return state
	}
	if len(stack.entries) > 0 {
		top := stack.entries[len(stack.entries)-1]
		state.CanUndo = true
		state.Depth = len(stack.entries)
		state.NextKind = top.cmd.kind()
		state.HeadCommandID = top.id
	}
	if len(stack.redoEntries) > 0 {
		top := stack.redoEntries[len(stack.redoEntries)-1]
		state.CanRedo = true
		state.RedoDepth = len(stack.redoEntries)
		state.NextRedoKind = top.cmd.kind()
	}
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
	hadEntries := stack != nil && (len(stack.entries) > 0 || len(stack.redoEntries) > 0)
	if stack != nil {
		clearStackEntries(&stack.entries)
		clearStackEntries(&stack.redoEntries)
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

	result, changed, err := service.executeAndSettleTop(ctx, projectID, stack, epoch, directionUndo, entry)
	stackChanged = changed
	return result, err
}

func (service *Service) Redo(ctx context.Context, projectID string) (UndoResult, error) {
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
	if service.stacks[projectID] == stack && stack.epoch == epoch && len(stack.redoEntries) > 0 {
		entry = stack.redoEntries[len(stack.redoEntries)-1]
		found = true
	}
	service.mu.Unlock()
	if !found {
		service.mu.Lock()
		state := service.stateLocked(projectID)
		service.mu.Unlock()
		return UndoResult{State: state}, nil
	}

	result, changed, err := service.executeAndSettleTop(ctx, projectID, stack, epoch, directionRedo, entry)
	stackChanged = changed
	return result, err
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

	result, changed, err := service.executeAndSettleTop(ctx, projectID, stack, epoch, directionUndo, entry)
	stackChanged = changed
	return result, err
}

func (service *Service) executeAndSettleTop(
	ctx context.Context,
	projectID string,
	stack *projectStack,
	epoch uint64,
	direction historyDirection,
	entry stackEntry,
) (UndoResult, bool, error) {
	outcome, err := entry.cmd.apply(ctx, service)
	service.mu.Lock()
	shouldConsume := err == nil || !shouldRetainOnApplyError(err)
	changed := false
	if shouldConsume && service.stacks[projectID] == stack && stack.epoch == epoch {
		source := &stack.entries
		if direction == directionRedo {
			source = &stack.redoEntries
		}
		if len(*source) > 0 && (*source)[len(*source)-1].id == entry.id {
			popStackEntry(source)
			changed = true
			if err == nil && outcome.applied {
				if outcome.inverse != nil {
					inverseEntry := stackEntry{id: entry.id, cmd: outcome.inverse}
					if direction == directionUndo {
						stack.redoEntries = append(stack.redoEntries, inverseEntry)
					} else {
						stack.entries = append(stack.entries, inverseEntry)
					}
				} else if direction == directionUndo {
					// 过渡期未接入 inverse 的命令撤销后不可重做，避免 Redo 跨越缺口破坏时间线顺序
					clearStackEntries(&stack.redoEntries)
				}
				if outcome.textAssetRebind != nil {
					rebindTextAssetLocked(stack, *outcome.textAssetRebind)
				}
			}
		}
	}
	state := service.stateLocked(projectID)
	service.mu.Unlock()
	if err != nil {
		return UndoResult{Applied: false, State: state}, changed, err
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
	}, changed, nil
}

func rebindTextAssetLocked(stack *projectStack, rebind textAssetRebind) {
	for _, entries := range [][]stackEntry{stack.entries, stack.redoEntries} {
		for index := range entries {
			if rebindable, ok := entries[index].cmd.(textAssetRebindable); ok {
				entries[index].cmd = rebindable.rebindTextAsset(rebind)
			}
		}
	}
}

func shouldRetainOnApplyError(err error) bool {
	return errors.Is(err, generation.ErrNodeLocked) ||
		errors.Is(err, context.Canceled) ||
		errors.Is(err, context.DeadlineExceeded)
}
