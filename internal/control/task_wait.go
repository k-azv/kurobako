package control

import (
	"context"
	"errors"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const waitFallbackInterval = 30 * time.Second

func (s *Server) handleTaskWait(ctx context.Context, req controlwire.TaskWaitRequest) (controlwire.TaskWaitResult, error) {
	if s.opts.Services == nil || s.opts.Services.Catalog == nil || s.opts.Services.Changes == nil {
		return controlwire.TaskWaitResult{}, errors.New("control: generation or changes service unavailable")
	}
	taskIDs := dedupeTrimmedIDs(req.TaskIDs)
	if len(taskIDs) == 0 {
		return controlwire.TaskWaitResult{}, newWireResponseError(controlwire.CodeInvalidArgs, nil, "At least one task_id is required.", nil)
	}
	if req.TimeoutMS <= 0 {
		return controlwire.TaskWaitResult{}, newWireResponseError(controlwire.CodeInvalidArgs, nil, "timeout_ms must be greater than zero.", nil)
	}

	targetSet := make(map[string]bool, len(taskIDs))
	for _, id := range taskIDs {
		targetSet[id] = true
	}

	// 必须先订阅变更再读取初态，消除查库与订阅之间的唤醒竞态窗口
	wake := make(chan struct{}, 1)
	unsub := s.opts.Services.Changes.Subscribe(func(change platform.Change) {
		if (change.Resource == platform.TaskResource && targetSet[change.ID]) ||
			change.Resource == platform.ProviderResource {
			select {
			case wake <- struct{}{}:
			default:
			}
		}
	})
	defer unsub()

	timer := time.NewTimer(time.Duration(req.TimeoutMS) * time.Millisecond)
	defer timer.Stop()
	fallback := time.NewTicker(waitFallbackInterval)
	defer fallback.Stop()

	loadSnapshot := func(readCtx context.Context) (controlwire.TaskWaitResult, bool, bool, error) {
		states, err := s.opts.Services.Catalog.GetTaskStates(readCtx, taskIDs)
		if err != nil {
			return controlwire.TaskWaitResult{}, false, false, err
		}
		allTerminal := true
		anyStalled := false
		stalledCount := 0
		details := make([]controlwire.TaskDetail, 0, len(states))
		for _, st := range states {
			if !isTaskTerminal(st.Status) {
				allTerminal = false
			}
			if isTaskStalled(st) {
				anyStalled = true
				stalledCount++
			}
			details = append(details, projectTaskDetail(readCtx, s, st.TaskSummary, true))
		}
		return controlwire.SummarizeWaitTasks(details, false, stalledCount), allTerminal, anyStalled, nil
	}

	shutdownWithSnapshot := func(last *controlwire.TaskWaitResult) (controlwire.TaskWaitResult, error) {
		snapCtx, cancel := s.SnapshotContext()
		defer cancel()
		snap, _, _, snapErr := loadSnapshot(snapCtx)
		if snapErr == nil {
			return controlwire.TaskWaitResult{}, newWireResponseError(controlwire.CodeDesktopShuttingDown, nil, "", snap)
		}
		if last != nil {
			return controlwire.TaskWaitResult{}, newWireResponseError(controlwire.CodeDesktopShuttingDown, nil, "", *last)
		}
		return controlwire.TaskWaitResult{}, ErrDesktopShuttingDown
	}

	var lastSnap *controlwire.TaskWaitResult
	for {
		if s.IsClosing() {
			return shutdownWithSnapshot(lastSnap)
		}
		snap, allTerminal, anyStalled, err := loadSnapshot(ctx)
		if err != nil {
			if s.IsClosing() {
				return shutdownWithSnapshot(lastSnap)
			}
			return controlwire.TaskWaitResult{}, err
		}
		lastSnap = &snap
		if allTerminal || anyStalled {
			if snap.Summary.Succeeded == snap.Summary.Total && snap.Summary.Total > 0 {
				return snap, nil
			}
			return controlwire.TaskWaitResult{}, newWireResponseError(controlwire.CodeTaskNotSucceeded, nil, "", snap)
		}

		select {
		case <-wake:
		case <-fallback.C:
		case <-timer.C:
			fresh := snap
			if s.IsClosing() {
				return shutdownWithSnapshot(lastSnap)
			}
			if reloaded, term, stalled, reloadErr := loadSnapshot(ctx); reloadErr == nil {
				fresh = reloaded
				if (term || stalled) && fresh.Summary.Succeeded == fresh.Summary.Total && fresh.Summary.Total > 0 {
					return fresh, nil
				}
				if term || stalled {
					return controlwire.TaskWaitResult{}, newWireResponseError(controlwire.CodeTaskNotSucceeded, nil, "", fresh)
				}
			}
			fresh.TimedOut = true
			return controlwire.TaskWaitResult{}, newWireResponseError(
				controlwire.CodeTimeout,
				nil,
				"Task wait timed out; background tasks were not cancelled.",
				fresh,
			)
		case <-s.WaitDone():
			return shutdownWithSnapshot(lastSnap)
		case <-ctx.Done():
			if s.IsClosing() {
				return shutdownWithSnapshot(lastSnap)
			}
			return controlwire.TaskWaitResult{}, ctx.Err()
		}
	}
}

func isTaskTerminal(status generation.TaskStatus) bool {
	switch status {
	case generation.TaskStatusSucceeded, generation.TaskStatusFailed, generation.TaskStatusCancelled, generation.TaskStatusAbandoned:
		return true
	default:
		return false
	}
}

func isTaskStalled(st generation.TaskState) bool {
	if isTaskTerminal(st.Status) {
		return false
	}
	if st.Status == generation.TaskStatusUncertain {
		return true
	}
	if st.DriverKind == generation.TaskDriverCloud && (st.ProtectedMode || st.ErrorCode == generation.CodeProviderMissing) {
		return true
	}
	// 云端媒体任务持有 remote_task_id 但 next_poll_at=0 表示后端已停止自动轮询推进
	return st.DriverKind == generation.TaskDriverCloud &&
		st.NodeKind != generation.NodeKindText &&
		(st.Status == generation.TaskStatusQueued || st.Status == generation.TaskStatusRunning) &&
		st.RemoteTaskID != "" &&
		st.NextPollAt == 0
}
