package generation

import (
	"context"
	"fmt"

	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) WithdrawTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	task, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	if task.Status != TaskStatusLocalQueued {
		return TaskSummary{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, task.Status)
	}
	return service.setTaskStatus(ctx, taskID, []TaskStatus{TaskStatusLocalQueued}, TaskStatusCancelled,
		task.RemoteTaskID, "", nil, task.OutputAssetID, task.Progress)
}

func (service *Service) AbandonTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.store == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	task, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	if isTerminalStatus(task.Status) {
		return TaskSummary{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, task.Status)
	}
	summary, err := service.setTaskStatus(ctx, taskID, []TaskStatus{task.Status}, TaskStatusAbandoned,
		task.RemoteTaskID, "", nil, task.OutputAssetID, task.Progress)
	if err != nil {
		return TaskSummary{}, err
	}
	if job := service.tasks.jobFor(taskID); job != nil {
		job.cancel()
	}
	return summary, nil
}

func (service *Service) RefreshTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.tasks == nil || service.store == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	service.tasks.mu.Lock()
	paused := service.tasks.paused
	service.tasks.mu.Unlock()
	if paused {
		return TaskSummary{}, ErrTaskEnginePaused
	}
	task, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	if task.RemoteTaskID == "" {
		return TaskSummary{}, platform.WrapAppError("task_no_remote_id", nil, ErrTaskStateConflict)
	}
	switch task.Status {
	case TaskStatusQueued, TaskStatusRunning, TaskStatusDownloadingArchiving, TaskStatusUncertain:
	default:
		return TaskSummary{}, fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, taskID, task.Status)
	}
	if job := service.tasks.jobFor(taskID); job != nil {
		switch task.Status {
		case TaskStatusQueued, TaskStatusRunning:
			command := taskCommand{reply: make(chan taskCommandReply, 1)}
			select {
			case job.refreshCh <- command:
			default:
				return TaskSummary{}, ErrTaskBusy
			}
			return waitTaskReply(ctx, service, job, command.reply, taskID)
		default:
			return TaskSummary{}, ErrTaskBusy
		}
	}
	job, err := service.tasks.tryStartManual(task, true, false, nil)
	if err != nil {
		return TaskSummary{}, err
	}
	return waitTaskReply(ctx, service, job, job.reply, taskID)
}

func waitTaskReply(ctx context.Context, service *Service, job *taskJob, replies <-chan taskCommandReply, taskID string) (TaskSummary, error) {
	if replies == nil {
		return service.GetTask(ctx, taskID)
	}
	select {
	case reply := <-replies:
		return reply.task, reply.err
	case <-ctx.Done():
		return TaskSummary{}, ctx.Err()
	case <-service.tasks.ctx.Done():
		return TaskSummary{}, context.Canceled
	case <-job.done:
		if reply, ok := takeReply(replies); ok {
			return reply.task, reply.err
		}
		return service.GetTask(ctx, taskID)
	}
}

func (engine *taskEngine) runRefreshJob(job *taskJob) {
	service := engine.service
	task, err := service.loadTaskRecord(job.ctx, job.id)
	if err != nil {
		engine.replyRefresh(job, TaskSummary{}, err)
		return
	}
	if task.RemoteTaskID == "" {
		engine.replyRefresh(job, task.TaskSummary, platform.WrapAppError("task_no_remote_id", nil, ErrTaskStateConflict))
		return
	}
	driver, connection, err := service.driverConnection(task)
	if err != nil {
		service.settleTaskFailure(job, task, TaskStatusFailed, task.RemoteTaskID, task.Progress, err)
		engine.replyCurrentRefresh(job, task)
		return
	}
	callCtx, cancel := context.WithTimeout(job.ctx, engine.options.RequestTimeout)
	remote, err := driver.GetTask(callCtx, connection, task.RemoteTaskID)
	cancel()
	if job.ctx.Err() != nil {
		return
	}
	if err != nil {
		service.settleTaskFailure(job, task, TaskStatusUncertain, task.RemoteTaskID, task.Progress, err)
		engine.replyCurrentRefresh(job, task)
		return
	}
	summary, err := service.applyRemoteStatus(job.ctx, task, remote)
	if err != nil {
		engine.replyRefresh(job, TaskSummary{}, err)
		return
	}
	engine.replyRefresh(job, summary, nil)
	switch summary.Status {
	case TaskStatusQueued, TaskStatusRunning:
		service.pollTask(job)
	case TaskStatusDownloadingArchiving:
		service.drainPendingRefreshBeforeArchive(job)
		service.downloadAndArchive(job, summaryRecord(summary, task), summary.RemoteTaskID, remote.Output)
	}
}

func (engine *taskEngine) replyCurrentRefresh(job *taskJob, task taskRecord) {
	if job.reply == nil {
		return
	}
	summary, err := engine.service.GetTask(job.ctx, task.ID)
	engine.replyRefresh(job, summary, err)
}

func (engine *taskEngine) replyRefresh(job *taskJob, summary TaskSummary, err error) {
	if job.reply == nil {
		return
	}
	select {
	case job.reply <- taskCommandReply{task: summary, err: err}:
	default:
	}
}

func takeReply(replies <-chan taskCommandReply) (taskCommandReply, bool) {
	if replies == nil {
		return taskCommandReply{}, false
	}
	select {
	case reply := <-replies:
		return reply, true
	default:
		return taskCommandReply{}, false
	}
}
