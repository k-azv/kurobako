package generation

import (
	"context"
	"errors"
	"fmt"
	"time"
)

type connectionResolver func(taskRecord) (Driver, Connection, error)

// CancelTask requests remote cancellation and waits for confirmation up to one
// absolute deadline. Cancelling the caller context stops only that wait.
func (service *Service) CancelTask(ctx context.Context, taskID string) (TaskSummary, error) {
	if service == nil || service.tasks == nil || service.store == nil {
		return TaskSummary{}, ErrTaskNotFound
	}
	service.tasks.mu.Lock()
	paused := service.tasks.paused
	service.tasks.mu.Unlock()
	if paused {
		return TaskSummary{}, ErrTaskEnginePaused
	}
	if err := ctx.Err(); err != nil {
		return TaskSummary{}, err
	}
	task, err := service.loadTaskRecord(ctx, taskID)
	if err != nil {
		return TaskSummary{}, err
	}
	if task.Status != TaskStatusQueued {
		return TaskSummary{}, fmt.Errorf("%w: %s is %s", ErrTaskCannotCancel, taskID, task.Status)
	}
	if !task.SupportsCancel || task.RemoteTaskID == "" {
		return TaskSummary{}, fmt.Errorf("%w: task has no remote cancellable state", ErrTaskCannotCancel)
	}
	deadline := time.Now().Add(service.tasks.options.CancelTimeout)
	waitCtx, cancelWait := context.WithDeadline(ctx, deadline)
	defer cancelWait()
	command := taskCommand{deadline: deadline, reply: make(chan taskCommandReply, 1)}
	job := service.tasks.jobFor(taskID)
	if job == nil {
		job, err = service.tasks.tryStartManual(task, false, true, &command)
		if err != nil {
			return TaskSummary{}, err
		}
	} else {
		select {
		case job.commands <- command:
		case <-waitCtx.Done():
			return cancelWaitError(ctx, deadline)
		case <-job.done:
			return waitForTaskWithContext(waitCtx, service, taskID)
		}
	}
	return waitForCancelReply(waitCtx, ctx, deadline, service, job, command.reply, taskID)
}

func waitForCancelReply(waitCtx, callerCtx context.Context, deadline time.Time, service *Service, job *taskJob, replies <-chan taskCommandReply, taskID string) (TaskSummary, error) {
	if reply, ok := takeReply(replies); ok {
		return reply.task, reply.err
	}
	select {
	case reply := <-replies:
		return reply.task, reply.err
	case <-job.done:
		if reply, ok := takeReply(replies); ok {
			return reply.task, reply.err
		}
		return waitForTaskWithContext(waitCtx, service, taskID)
	case <-waitCtx.Done():
		if reply, ok := takeReply(replies); ok {
			return reply.task, reply.err
		}
		if err := callerCtx.Err(); err != nil {
			return TaskSummary{}, err
		}
		if !time.Now().Before(deadline) {
			return TaskSummary{}, context.DeadlineExceeded
		}
		return TaskSummary{}, waitCtx.Err()
	}
}

func waitForTaskWithContext(ctx context.Context, service *Service, taskID string) (TaskSummary, error) {
	summary, err := service.GetTask(ctx, taskID)
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return TaskSummary{}, context.DeadlineExceeded
		}
		return TaskSummary{}, err
	}
	return summary, nil
}

func cancelWaitError(callerCtx context.Context, deadline time.Time) (TaskSummary, error) {
	if err := callerCtx.Err(); err != nil {
		return TaskSummary{}, err
	}
	if !time.Now().Before(deadline) {
		return TaskSummary{}, context.DeadlineExceeded
	}
	return TaskSummary{}, context.Canceled
}

func (engine *taskEngine) runCancelOnlyJob(job *taskJob) {
	service := engine.service
	var command taskCommand
	select {
	case command = <-job.commands:
	case <-job.ctx.Done():
		return
	}
	task, err := service.loadTaskRecord(job.ctx, job.id)
	if err != nil {
		service.replyCommand(job, command, TaskSummary{}, err)
		return
	}
	if service.handleCancelCommand(job, command) {
		service.pollTask(job, task, task.Progress)
	}
}

func (engine *taskEngine) replyCommand(job *taskJob, command taskCommand, summary TaskSummary, err error) {
	if command.reply == nil {
		return
	}
	select {
	case command.reply <- taskCommandReply{task: summary, err: err}:
	default:
	}
}

func (service *Service) replyCommand(job *taskJob, command taskCommand, summary TaskSummary, err error) {
	service.tasks.replyCommand(job, command, summary, err)
}

// handleCancelCommand returns whether ordinary polling should continue.
func (service *Service) handleCancelCommand(job *taskJob, command taskCommand) bool {
	return service.handleCancelCommandWith(job, command, service.driverConnection)
}

func (service *Service) handleCancelCommandWith(job *taskJob, command taskCommand, resolve connectionResolver) bool {
	current, err := service.loadTaskRecord(job.ctx, job.id)
	if err != nil {
		service.replyCommand(job, command, TaskSummary{}, err)
		return false
	}
	if current.Status == TaskStatusRunning {
		service.replyCommand(job, command, current.TaskSummary,
			fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, job.id, current.Status))
		return true
	}
	if current.Status != TaskStatusQueued {
		service.replyCommand(job, command, current.TaskSummary,
			fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, job.id, current.Status))
		return false
	}
	if !current.SupportsCancel || current.RemoteTaskID == "" {
		service.replyCommand(job, command, current.TaskSummary, ErrTaskCannotCancel)
		return true
	}
	deadline := command.deadline
	if deadline.IsZero() {
		deadline = time.Now().Add(service.tasks.options.CancelTimeout)
	}
	if !time.Now().Before(deadline) {
		return true
	}
	driver, connection, err := resolve(current)
	if !time.Now().Before(deadline) {
		return true
	}
	if err != nil {
		service.settleTaskFailure(job, current, TaskStatusUncertain, current.RemoteTaskID, current.Progress, err)
		summary, _ := service.GetTask(job.ctx, current.ID)
		service.replyCommand(job, command, summary, nil)
		return false
	}
	cancelCtx, cancel := context.WithDeadline(job.ctx, deadline)
	result, err := driver.Cancel(cancelCtx, connection, current.RemoteTaskID)
	cancel()
	if job.ctx.Err() != nil {
		return false
	}
	if err != nil {
		service.settleTaskFailure(job, current, TaskStatusUncertain, current.RemoteTaskID, current.Progress,
			cancelMessage(err, deadline))
		summary, _ := service.GetTask(job.ctx, current.ID)
		service.replyCommand(job, command, summary, nil)
		return false
	}
	if !result.Accepted {
		if handled, keepPolling := service.applyCancelRemoteStatus(job, command, current, RemoteTask{
			Status: result.Status, Progress: result.Progress, Error: result.Error,
		}, current.RemoteTaskID); handled {
			return keepPolling
		}
		service.replyCommand(job, command, current.TaskSummary, ErrTaskCannotCancel)
		return true
	}
	return service.confirmCancellation(job, command, current, deadline, resolve)
}

func (service *Service) confirmCancellation(job *taskJob, command taskCommand, task taskRecord, deadline time.Time, resolve connectionResolver) bool {
	engine := service.tasks
	for {
		if !time.Now().Before(deadline) {
			return service.markCancelTimeout(job, command, task)
		}
		driver, connection, err := resolve(task)
		if !time.Now().Before(deadline) {
			return service.markCancelTimeout(job, command, task)
		}
		if err != nil {
			service.settleTaskFailure(job, task, TaskStatusUncertain, task.RemoteTaskID, task.Progress, err)
			summary, _ := service.GetTask(job.ctx, task.ID)
			service.replyCommand(job, command, summary, nil)
			return false
		}
		callCtx, cancel := context.WithDeadline(job.ctx, deadline)
		remote, err := driver.GetTask(callCtx, connection, task.RemoteTaskID)
		cancel()
		if job.ctx.Err() != nil {
			return false
		}
		if err == nil {
			remoteTaskID := remote.RemoteTaskID
			if remoteTaskID == "" {
				remoteTaskID = task.RemoteTaskID
			}
			if handled, keepPolling := service.applyCancelRemoteStatus(job, command, task, remote, remoteTaskID); handled {
				return keepPolling
			}
		}
		if !time.Now().Before(deadline) {
			return service.markCancelTimeout(job, command, task)
		}
		if !waitCancelInterval(job, min(engine.options.PollInterval, time.Until(deadline))) {
			if job.ctx.Err() != nil {
				return false
			}
			if !time.Now().Before(deadline) {
				return service.markCancelTimeout(job, command, task)
			}
			return false
		}
	}
}

// applyCancelRemoteStatus shares the running, completed, cancelled and
// failed/not_found handling between a cancel response and confirmation query.
// It reports whether the status was handled and whether polling should continue.
func (service *Service) applyCancelRemoteStatus(job *taskJob, command taskCommand, task taskRecord, remote RemoteTask, remoteTaskID string) (bool, bool) {
	switch remote.Status {
	case RemoteStatusRunning:
		if _, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusQueued},
			TaskStatusRunning, remoteTaskID, "", task.OutputAssetID, remote.Progress); err != nil {
			service.replyCommand(job, command, TaskSummary{}, err)
			return true, false
		}
		summary, _ := service.GetTask(job.ctx, task.ID)
		service.replyCommand(job, command, summary, nil)
		return true, true
	case RemoteStatusCancelled:
		return true, service.finishCancel(job, command, task, TaskStatusCancelled, "", remoteTaskID, remote.Progress)
	case RemoteStatusCompleted:
		return true, service.finishCancelDownload(job, command, task, remoteTaskID, remote.Output, remote.Progress)
	case RemoteStatusFailed, RemoteStatusNotFound:
		return true, service.finishCancel(job, command, task, TaskStatusFailed,
			safeTaskMessage(remote.Error), remoteTaskID, remote.Progress)
	default:
		return false, false
	}
}

func cancelMessage(err error, deadline time.Time) error {
	if !time.Now().Before(deadline) || errors.Is(err, context.DeadlineExceeded) {
		return &TaskError{Code: "cancel_timeout", Message: "等待远端取消确认超时"}
	}
	return err
}

func (service *Service) markCancelTimeout(job *taskJob, command taskCommand, task taskRecord) bool {
	summary, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusQueued},
		TaskStatusUncertain, task.RemoteTaskID, "等待远端取消确认超时", task.OutputAssetID, task.Progress)
	if err != nil {
		service.replyCommand(job, command, TaskSummary{}, err)
		return false
	}
	service.replyCommand(job, command, summary, err)
	return false
}

func waitCancelInterval(job *taskJob, duration time.Duration) bool {
	if duration <= 0 {
		return false
	}
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-job.ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (service *Service) finishCancel(job *taskJob, command taskCommand, task taskRecord, status TaskStatus, message, remoteTaskID string, progress float64) bool {
	_, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusQueued},
		status, remoteTaskID, message, task.OutputAssetID, progress)
	if err != nil {
		service.replyCommand(job, command, TaskSummary{}, err)
		return false
	}
	summary, err := service.GetTask(job.ctx, task.ID)
	service.replyCommand(job, command, summary, err)
	return false
}

func (service *Service) finishCancelDownload(job *taskJob, command taskCommand, task taskRecord, remoteTaskID string, output *RemoteOutput, progress float64) bool {
	next, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusQueued},
		TaskStatusDownloadingArchiving, remoteTaskID, "", task.OutputAssetID, progress)
	if err != nil {
		service.replyCommand(job, command, TaskSummary{}, err)
		return false
	}
	service.replyCommand(job, command, next, nil)
	service.downloadAndArchive(job, summaryRecord(next, task), remoteTaskID, output)
	return false
}
