package control

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

func registerTaskOps(s *Server) {
	registerOp(s, controlwire.OpNodeSubmit, s.handleNodeSubmit)
	registerOp(s, controlwire.OpTaskList, s.handleTaskList)
	registerOp(s, controlwire.OpTaskGet, s.handleTaskGet)
	registerOp(s, controlwire.OpTaskWait, s.handleTaskWait)
	registerOp(s, controlwire.OpTaskCancel, s.handleTaskCancel)
	registerOp(s, controlwire.OpTaskAbandon, s.handleTaskAbandon)
}

func (s *Server) handleNodeSubmit(ctx context.Context, req controlwire.NodeSubmitRequest) (controlwire.NodeSubmitResult, error) {
	if s.opts.Services == nil || s.opts.Services.Nodes == nil {
		return controlwire.NodeSubmitResult{}, errors.New("control: node service unavailable")
	}
	nodeID := strings.TrimSpace(req.NodeID)
	if nodeID == "" {
		return controlwire.NodeSubmitResult{}, newWireResponseError(controlwire.CodeInvalidArgs, nil, "node_id is required.", nil)
	}
	created, err := s.opts.Services.Nodes.SubmitNodeTasks(ctx, nodeID, node.SubmitNodeOptions{SkipUndo: true})
	if err != nil {
		return controlwire.NodeSubmitResult{}, err
	}
	details := make([]controlwire.TaskDetail, 0, len(created))
	for _, task := range created {
		details = append(details, projectTaskDetail(ctx, s, task, false))
	}
	return controlwire.NodeSubmitResult{
		NodeID:    nodeID,
		ProjectID: created[0].ProjectID,
		BatchID:   created[0].BatchID,
		Tasks:     details,
	}, nil
}

func (s *Server) handleTaskList(ctx context.Context, req controlwire.TaskListRequest) (controlwire.TaskListResult, error) {
	if s.opts.Services == nil || s.opts.Services.Catalog == nil {
		return controlwire.TaskListResult{}, errors.New("control: generation service unavailable")
	}
	page, err := s.opts.Services.Catalog.ListTasks(ctx, generation.TaskListFilter{
		ProjectID: req.ProjectID,
		NodeID:    req.NodeID,
		Status:    req.Status,
		Limit:     req.Limit,
		Offset:    req.Offset,
	})
	if err != nil {
		return controlwire.TaskListResult{}, err
	}
	items := make([]controlwire.TaskDetail, 0, len(page.Items))
	for _, task := range page.Items {
		items = append(items, projectTaskDetail(ctx, s, task, false))
	}
	return controlwire.TaskListResult{
		Items:   items,
		Total:   page.Total,
		Limit:   page.Limit,
		Offset:  page.Offset,
		HasMore: page.HasMore,
	}, nil
}

func (s *Server) handleTaskGet(ctx context.Context, req controlwire.TaskGetRequest) (controlwire.TaskDetail, error) {
	if s.opts.Services == nil || s.opts.Services.Catalog == nil {
		return controlwire.TaskDetail{}, errors.New("control: generation service unavailable")
	}
	taskID := strings.TrimSpace(req.TaskID)
	if taskID == "" {
		return controlwire.TaskDetail{}, newWireResponseError(controlwire.CodeInvalidArgs, nil, "task_id is required.", nil)
	}
	var (
		summary generation.TaskSummary
		err     error
	)
	if req.Refresh {
		summary, err = s.opts.Services.Catalog.RefreshTask(ctx, taskID)
	} else {
		summary, err = s.opts.Services.Catalog.GetTask(ctx, taskID)
	}
	if err != nil {
		return controlwire.TaskDetail{}, err
	}
	return projectTaskDetail(ctx, s, summary, true), nil
}

func (s *Server) handleTaskCancel(ctx context.Context, req controlwire.TaskControlRequest) (controlwire.TaskCancelResult, error) {
	if s.opts.Services == nil || s.opts.Services.Catalog == nil {
		return controlwire.TaskCancelResult{}, errors.New("control: generation service unavailable")
	}
	taskIDs := dedupeTrimmedIDs(req.TaskIDs)
	if len(taskIDs) == 0 {
		return controlwire.TaskCancelResult{}, newWireResponseError(controlwire.CodeInvalidArgs, nil, "At least one task_id is required.", nil)
	}
	catalog := s.opts.Services.Catalog
	states, err := catalog.GetTaskStates(ctx, taskIDs)
	if err != nil {
		return controlwire.TaskCancelResult{}, err
	}
	requested := make(map[string]bool, len(taskIDs))
	for _, id := range taskIDs {
		requested[id] = true
	}

	withdrawBatches := map[string]bool{}
	for _, st := range states {
		if err := validateTaskCancelable(ctx, catalog, st, requested, withdrawBatches); err != nil {
			return controlwire.TaskCancelResult{}, err
		}
	}

	withdrawnBatchDone := map[string]bool{}
	items := make([]controlwire.TaskCancelItem, 0, len(states))
	for _, st := range states {
		if st.BatchID != "" && withdrawBatches[st.BatchID] {
			if withdrawnBatchDone[st.BatchID] {
				continue
			}
			withdrawnBatchDone[st.BatchID] = true
			batchRes, err := catalog.WithdrawBatch(ctx, st.BatchID)
			if err != nil {
				return controlwire.TaskCancelResult{}, err
			}
			for _, member := range batchRes.Tasks {
				if requested[member.ID] {
					items = append(items, controlwire.TaskCancelItem{
						Outcome: string(generation.CancelOutcomeCancelled),
						Task:    projectTaskDetail(ctx, s, member, true),
					})
				}
			}
			continue
		}
		if st.Status == generation.TaskStatusPending {
			summary, err := catalog.WithdrawTask(ctx, st.ID)
			if err != nil {
				return controlwire.TaskCancelResult{}, err
			}
			items = append(items, controlwire.TaskCancelItem{
				Outcome: string(generation.CancelOutcomeCancelled),
				Task:    projectTaskDetail(ctx, s, summary, true),
			})
			continue
		}
		if st.NodeKind == generation.NodeKindText && st.Status == generation.TaskStatusRunning {
			res, err := catalog.StopTextTask(ctx, st.ID)
			if err != nil {
				return controlwire.TaskCancelResult{}, err
			}
			items = append(items, controlwire.TaskCancelItem{
				Outcome: string(res.Outcome),
				Task:    projectTaskDetail(ctx, s, res.Task, true),
			})
			continue
		}
		res, err := catalog.CancelTask(ctx, st.ID)
		if err != nil {
			if errors.Is(err, generation.ErrExecutionDriverUnavailable) {
				detail := projectTaskDetail(ctx, s, st.TaskSummary, true)
				return controlwire.TaskCancelResult{}, newWireResponseError(
					controlwire.CodeTaskCancelUnsupported,
					map[string]string{"task_id": st.ID},
					fmt.Sprintf("Task %s cannot be cancelled by its execution driver; task was left running.", st.ID),
					controlwire.TaskCancelResult{Items: []controlwire.TaskCancelItem{{Outcome: string(generation.CancelOutcomeUnsupportedInState), Task: detail}}},
				)
			}
			return controlwire.TaskCancelResult{}, err
		}
		detail := projectTaskDetail(ctx, s, res.Task, true)
		if res.Outcome == generation.CancelOutcomeUnsupportedInState {
			return controlwire.TaskCancelResult{}, newWireResponseError(
				controlwire.CodeTaskCancelUnsupported,
				map[string]string{"task_id": st.ID, "status": string(res.Task.Status)},
				fmt.Sprintf("Remote provider rejected cancellation for task %s; task was preserved.", st.ID),
				controlwire.TaskCancelResult{Items: []controlwire.TaskCancelItem{{Outcome: string(res.Outcome), Task: detail}}},
			)
		}
		items = append(items, controlwire.TaskCancelItem{
			Outcome: string(res.Outcome),
			Task:    detail,
		})
	}
	return controlwire.TaskCancelResult{Items: items}, nil
}

func validateTaskCancelable(
	ctx context.Context,
	catalog *generation.Service,
	st generation.TaskState,
	requested map[string]bool,
	withdrawBatches map[string]bool,
) error {
	switch st.Status {
	case generation.TaskStatusPending:
		if st.BatchID != "" && !slices.Contains(st.AllowedActions, generation.TaskActionWithdraw) &&
			slices.Contains(st.BatchAllowedActions, generation.TaskActionWithdraw) {
			siblings, err := catalog.ListBatchTasks(ctx, st.BatchID)
			if err != nil {
				return err
			}
			var pendingIDs, missingIDs []string
			for _, sib := range siblings {
				if sib.Status != generation.TaskStatusPending {
					continue
				}
				pendingIDs = append(pendingIDs, sib.ID)
				if !requested[sib.ID] {
					missingIDs = append(missingIDs, sib.ID)
				}
			}
			if len(missingIDs) > 0 {
				return newWireResponseError(
					controlwire.CodeBatchCancelIncomplete,
					map[string]string{
						"batch_id":    st.BatchID,
						"sibling_ids": strings.Join(pendingIDs, ","),
						"missing_ids": strings.Join(missingIDs, ","),
					},
					fmt.Sprintf("Cannot cancel partial pending coalesced batch %s; missing sibling task IDs: %s (all pending siblings: %s).",
						st.BatchID, strings.Join(missingIDs, ", "), strings.Join(pendingIDs, ", ")),
					nil,
				)
			}
			withdrawBatches[st.BatchID] = true
			return nil
		}
		if !slices.Contains(st.AllowedActions, generation.TaskActionWithdraw) {
			return newWireResponseError(
				controlwire.CodeTaskStateConflict,
				map[string]string{"task_id": st.ID, "status": string(st.Status)},
				fmt.Sprintf("Task %s cannot be withdrawn in its current state.", st.ID),
				nil,
			)
		}
		return nil
	case generation.TaskStatusRunning:
		if st.NodeKind == generation.NodeKindText {
			if !slices.Contains(st.AllowedActions, generation.TaskActionStop) {
				return newWireResponseError(
					controlwire.CodeTaskStateConflict,
					map[string]string{"task_id": st.ID, "status": string(st.Status)},
					fmt.Sprintf("Text task %s cannot be stopped in its current state.", st.ID),
					nil,
				)
			}
			return nil
		}
		if !slices.Contains(st.AllowedActions, generation.TaskActionCancel) {
			return newWireResponseError(
				controlwire.CodeTaskCancelUnsupported,
				map[string]string{"task_id": st.ID, "status": string(st.Status)},
				fmt.Sprintf("Task %s does not support cancellation in status %s.", st.ID, st.Status),
				nil,
			)
		}
		return nil
	case generation.TaskStatusQueued:
		if !slices.Contains(st.AllowedActions, generation.TaskActionCancel) {
			return newWireResponseError(
				controlwire.CodeTaskCancelUnsupported,
				map[string]string{"task_id": st.ID, "status": string(st.Status)},
				fmt.Sprintf("Task %s does not support cancellation in status %s.", st.ID, st.Status),
				nil,
			)
		}
		return nil
	default:
		return newWireResponseError(
			controlwire.CodeTaskStateConflict,
			map[string]string{"task_id": st.ID, "status": string(st.Status)},
			fmt.Sprintf("Task %s cannot be cancelled in status %s.", st.ID, st.Status),
			nil,
		)
	}
}

func (s *Server) handleTaskAbandon(ctx context.Context, req controlwire.TaskControlRequest) (controlwire.TaskAbandonResult, error) {
	if s.opts.Services == nil || s.opts.Services.Catalog == nil {
		return controlwire.TaskAbandonResult{}, errors.New("control: generation service unavailable")
	}
	taskIDs := dedupeTrimmedIDs(req.TaskIDs)
	if len(taskIDs) == 0 {
		return controlwire.TaskAbandonResult{}, newWireResponseError(controlwire.CodeInvalidArgs, nil, "At least one task_id is required.", nil)
	}
	catalog := s.opts.Services.Catalog
	states, err := catalog.GetTaskStates(ctx, taskIDs)
	if err != nil {
		return controlwire.TaskAbandonResult{}, err
	}
	for _, st := range states {
		if !slices.Contains(st.AllowedActions, generation.TaskActionAbandon) {
			return controlwire.TaskAbandonResult{}, newWireResponseError(
				controlwire.CodeTaskStateConflict,
				map[string]string{"task_id": st.ID, "status": string(st.Status)},
				fmt.Sprintf("Task %s cannot be abandoned in status %s.", st.ID, st.Status),
				nil,
			)
		}
	}
	tasks := make([]controlwire.TaskDetail, 0, len(taskIDs))
	for _, id := range taskIDs {
		summary, err := catalog.AbandonTask(ctx, id)
		if err != nil {
			return controlwire.TaskAbandonResult{}, err
		}
		tasks = append(tasks, projectTaskDetail(ctx, s, summary, true))
	}
	return controlwire.TaskAbandonResult{Tasks: tasks}, nil
}

// projectTaskDetail 是 task list/get/wait/cancel/abandon/submit 共用的白名单 DTO 投影入口
func projectTaskDetail(ctx context.Context, s *Server, summary generation.TaskSummary, includeDeliverables bool) controlwire.TaskDetail {
	detail := controlwire.TaskDetail{
		ID:           summary.ID,
		ProjectID:    summary.ProjectID,
		NodeID:       summary.NodeID,
		NodeKind:     summary.NodeKind,
		TargetKind:   string(summary.TargetKind),
		DriverKind:   string(summary.DriverKind),
		Operation:    summary.Operation,
		SourceNodeID: summary.SourceNodeID,
		OutputNodeID: summary.OutputNodeID,
		BatchID:      summary.BatchID,
		BatchIndex:   summary.BatchIndex,
		ProviderID:   summary.ProviderID,
		ModelID:      summary.ModelID,
		Status:       string(summary.Status),
		Progress:     summary.Progress,
		CreatedAt:    summary.CreatedAt,
		UpdatedAt:    summary.UpdatedAt,
		FinishedAt:   summary.FinishedAt,
	}
	if summary.Status != generation.TaskStatusSucceeded {
		detail.SubmitEvidence = string(summary.SubmitEvidence)
		detail.ErrorCode = summary.ErrorCode
		if len(summary.ErrorParams) > 0 {
			params := make(map[string]string, len(summary.ErrorParams))
			for k, v := range summary.ErrorParams {
				params[k] = v
			}
			detail.ErrorParams = params
		}
		if len(summary.AllowedActions) > 0 {
			actions := make([]string, len(summary.AllowedActions))
			for i, a := range summary.AllowedActions {
				actions[i] = string(a)
			}
			detail.AllowedActions = actions
		}
		return detail
	}
	if !includeDeliverables || s.opts.Services == nil {
		return detail
	}
	if summary.NodeKind == generation.NodeKindText {
		detail.FinishReason = summary.FinishReason
		if summary.OutputAssetID != "" && s.opts.Services.Assets != nil {
			assetRec, err := s.opts.Services.Assets.GetAsset(ctx, summary.OutputAssetID)
			if err == nil {
				detail.OutputAssetID = assetRec.ID
				body := assetRec.TextBody
				detail.TextBody = &body
			}
		}
		return detail
	}
	// 历史成功任务若关联版本或素材已删除，静默省略对应字段并保持 succeeded 终态
	if summary.VersionID != "" {
		detail.VersionID = summary.VersionID
		vn := summary.VersionNumber
		detail.VersionNumber = &vn
		if s.opts.Services.Nodes != nil && summary.NodeID != "" {
			if nodeRec, err := s.opts.Services.Nodes.GetNode(ctx, summary.NodeID); err == nil {
				adopted := nodeRec.SelectedVersionID == summary.VersionID
				detail.AdoptedAsCurrent = &adopted
			}
		}
	}
	if summary.OutputAssetID != "" && s.opts.Services.Assets != nil {
		assetRec, err := s.opts.Services.Assets.GetAsset(ctx, summary.OutputAssetID)
		if err == nil {
			detail.OutputAssetID = assetRec.ID
			if assetRec.BlobID != "" {
				if filePath, pathErr := s.opts.Services.Assets.ResolveBlobPath(ctx, assetRec.BlobID); pathErr == nil {
					readOnly := true
					detail.OutputFilePath = filePath
					detail.ReadOnly = &readOnly
				}
			}
			var duration int64
			switch summary.NodeKind {
			case generation.NodeKindVideo:
				duration = assetRec.EffectiveVideoDurationMS()
			case generation.NodeKindAudio:
				duration = assetRec.DurationMS
			}
			detail.Media = &controlwire.TaskMediaInfo{
				MIMEType:   assetRec.MIMEType,
				Width:      assetRec.Width,
				Height:     assetRec.Height,
				DurationMS: duration,
				SizeBytes:  assetRec.SizeBytes,
			}
		} else if !errors.Is(err, asset.ErrAssetNotFound) {
			return detail
		}
	}
	return detail
}
