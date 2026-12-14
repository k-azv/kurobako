package generation

import (
	"context"
	"fmt"
	"maps"
	"time"
)

func (service *Service) handleAsyncSubmit(job *taskJob, task taskRecord, result SubmitResult, submitCtx context.Context) {
	engine := service.tasks
	remoteTaskID := result.RemoteTaskID
	if remoteTaskID == "" {
		remoteTaskID = task.RemoteTaskID
	}
	switch result.Status {
	case RemoteStatusFailed, RemoteStatusNotFound:
		closeMediaOutput(result.Output)
		err := result.Error
		if err == nil {
			code := "remote_task_failed"
			if result.Status == RemoteStatusNotFound {
				code = "remote_task_not_found"
			}
			err = &TaskError{Code: code, Retryable: false}
		}
		service.settleTaskFailure(job, task, TaskStatusFailed, remoteTaskID, result.Progress, err)
		engine.finishSubmittingPhase(job)
		return
	case RemoteStatusCancelled:
		closeMediaOutput(result.Output)
		service.settleTaskFailure(job, task, TaskStatusCancelled, remoteTaskID, result.Progress, result.Error)
		engine.finishSubmittingPhase(job)
		return
	case RemoteStatusCompleted:
		if _, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusSubmitting},
			TaskStatusDownloadingArchiving, remoteTaskID, "", nil, "", result.Progress); err != nil {
			closeMediaOutput(result.Output)
			engine.finishSubmittingPhase(job)
			return
		}
		engine.finishSubmittingPhase(job)
		downloadTask := task
		downloadTask.RemoteTaskID = remoteTaskID
		downloadTask.Progress = result.Progress
		if result.Output != nil {
			if err := service.archiveMedia(job, downloadTask, result.Output, remoteTaskID, submitCtx); err != nil &&
				job.ctx.Err() == nil && err != errTaskStale {
				service.settleArchiveFailure(job, downloadTask, remoteTaskID, err)
			}
			return
		}
		service.downloadAndArchive(job, downloadTask, remoteTaskID, nil)
		return
	case RemoteStatusQueued, RemoteStatusRunning:
		closeMediaOutput(result.Output)
		if remoteTaskID == "" {
			service.settleTaskFailure(job, task, TaskStatusUncertain, "", result.Progress,
				&TaskError{Code: "remote_task_id_missing", Retryable: false})
			engine.finishSubmittingPhase(job)
			return
		}
		next := TaskStatusQueued
		if result.Status == RemoteStatusRunning {
			next = TaskStatusRunning
		}
		_, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusSubmitting},
			next, remoteTaskID, "", nil, "", result.Progress)
		if err != nil {
			engine.finishSubmittingPhase(job)
			return
		}
		engine.finishSubmittingPhase(job)
		service.pollTask(job)
		return
	default:
		closeMediaOutput(result.Output)
		if result.Error != nil && !result.Error.Retryable {
			service.settleTaskFailure(job, task, TaskStatusFailed, remoteTaskID, result.Progress, result.Error)
			engine.finishSubmittingPhase(job)
			return
		}
		if result.Status == "" && remoteTaskID != "" {
			_, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusSubmitting},
				TaskStatusQueued, remoteTaskID, "", nil, "", result.Progress)
			if err != nil {
				engine.finishSubmittingPhase(job)
				return
			}
			engine.finishSubmittingPhase(job)
			service.pollTask(job)
			return
		}
		service.settleTaskFailure(job, task, TaskStatusUncertain, remoteTaskID, result.Progress,
			&TaskError{Code: "remote_submit_unconfirmed", Retryable: false})
		engine.finishSubmittingPhase(job)
	}
}

func (service *Service) applyRemoteStatus(ctx context.Context, current taskRecord, remote RemoteTask) (TaskSummary, error) {
	remoteTaskID := remote.RemoteTaskID
	if remoteTaskID == "" {
		remoteTaskID = current.RemoteTaskID
	}
	next := TaskStatusUncertain
	var errorCode string
	var errorParams map[string]string
	switch remote.Status {
	case RemoteStatusQueued:
		next = TaskStatusQueued
	case RemoteStatusRunning:
		next = TaskStatusRunning
	case RemoteStatusCompleted:
		next = TaskStatusDownloadingArchiving
	case RemoteStatusFailed:
		next = TaskStatusFailed
		errorCode, errorParams = taskErrorFrom(remote.Error)
		if errorCode == "" {
			errorCode = "remote_task_failed"
		}
	case RemoteStatusNotFound:
		next = TaskStatusFailed
		errorCode, errorParams = taskErrorFrom(remote.Error)
		if errorCode == "" {
			errorCode = "remote_task_not_found"
		}
	case RemoteStatusCancelled:
		next = TaskStatusCancelled
		errorCode, errorParams = taskErrorFrom(remote.Error)
	default:
		errorCode = "remote_status_unconfirmed"
	}
	progress := remote.Progress
	if progress == 0 {
		progress = current.Progress
	}
	// An unchanged poll result skips the write scope; current was loaded by the
	// caller, and a concurrent change is picked up by the next poll.
	if current.Status == next && current.RemoteTaskID == remoteTaskID &&
		current.Progress == progress && current.ErrorCode == errorCode &&
		maps.Equal(current.ErrorParams, errorParams) {
		return current.TaskSummary, nil
	}
	return service.setTaskStatus(ctx, current.ID, []TaskStatus{current.Status}, next,
		remoteTaskID, errorCode, errorParams, current.OutputAssetID, progress)
}

func (service *Service) pollTask(job *taskJob) {
	engine := service.tasks
	for {
		if job.ctx.Err() != nil {
			return
		}
		select {
		case command := <-job.commands:
			if service.handleCancelCommand(job, command) {
				continue
			}
			return
		default:
		}
		select {
		case command := <-job.refreshCh:
			if service.handleRefreshCommand(job, command) {
				continue
			}
			return
		default:
		}
		current, err := service.loadTaskRecord(job.ctx, job.id)
		if err != nil || isTerminalStatus(current.Status) || current.Status == TaskStatusUncertain {
			return
		}
		switch current.Status {
		case TaskStatusQueued, TaskStatusRunning:
		case TaskStatusDownloadingArchiving:
			service.drainPendingRefreshBeforeArchive(job)
			service.downloadAndArchive(job, current, current.RemoteTaskID, nil)
			return
		default:
			return
		}
		driver, connection, err := service.driverConnection(current)
		if err != nil {
			service.settleTaskFailure(job, current, TaskStatusUncertain, current.RemoteTaskID, current.Progress, err)
			return
		}
		callCtx, cancel := context.WithTimeout(job.ctx, engine.options.RequestTimeout)
		remote, err := driver.GetTask(callCtx, connection, current.RemoteTaskID)
		cancel()
		if job.ctx.Err() != nil {
			return
		}
		if err != nil {
			service.settleTaskFailure(job, current, TaskStatusUncertain, current.RemoteTaskID, current.Progress, err)
			return
		}
		summary, err := service.applyRemoteStatus(job.ctx, current, remote)
		if err != nil {
			return
		}
		switch summary.Status {
		case TaskStatusQueued, TaskStatusRunning:
		case TaskStatusDownloadingArchiving:
			service.drainPendingRefreshBeforeArchive(job)
			service.downloadAndArchive(job, summaryRecord(summary, current), summary.RemoteTaskID, remote.Output)
			return
		default:
			return
		}
		timer := time.NewTimer(engine.options.PollInterval)
		select {
		case <-job.ctx.Done():
			timer.Stop()
			return
		case command := <-job.commands:
			timer.Stop()
			if service.handleCancelCommand(job, command) {
				continue
			}
			return
		case command := <-job.refreshCh:
			timer.Stop()
			if service.handleRefreshCommand(job, command) {
				continue
			}
			return
		case <-timer.C:
		}
	}
}

func (service *Service) handleRefreshCommand(job *taskJob, command taskCommand) bool {
	current, err := service.loadTaskRecord(job.ctx, job.id)
	if err != nil {
		command.respond(TaskSummary{}, err)
		return false
	}
	if current.Status == TaskStatusDownloadingArchiving {
		command.respond(TaskSummary{}, ErrTaskBusy)
		return true
	}
	if isTerminalStatus(current.Status) || current.Status == TaskStatusUncertain {
		command.respond(current.TaskSummary, nil)
		return false
	}
	if current.Status != TaskStatusQueued && current.Status != TaskStatusRunning {
		command.respond(current.TaskSummary,
			fmt.Errorf("%w: %s is %s", ErrTaskStateConflict, job.id, current.Status))
		return false
	}
	driver, connection, err := service.driverConnection(current)
	if err != nil {
		service.settleTaskFailure(job, current, TaskStatusUncertain, current.RemoteTaskID, current.Progress, err)
		service.replyCurrentCommand(job, command, current)
		return false
	}
	engine := service.tasks
	callCtx, cancel := context.WithTimeout(job.ctx, engine.options.RequestTimeout)
	remote, err := driver.GetTask(callCtx, connection, current.RemoteTaskID)
	cancel()
	if job.ctx.Err() != nil {
		return false
	}
	if err != nil {
		service.settleTaskFailure(job, current, TaskStatusUncertain, current.RemoteTaskID, current.Progress, err)
		service.replyCurrentCommand(job, command, current)
		return false
	}
	summary, err := service.applyRemoteStatus(job.ctx, current, remote)
	if err != nil {
		command.respond(TaskSummary{}, err)
		return false
	}
	command.respond(summary, nil)
	switch summary.Status {
	case TaskStatusQueued, TaskStatusRunning:
		return true
	case TaskStatusDownloadingArchiving:
		service.drainPendingRefreshBeforeArchive(job)
		service.downloadAndArchive(job, summaryRecord(summary, current), summary.RemoteTaskID, remote.Output)
	}
	return false
}

func (service *Service) drainPendingRefreshBeforeArchive(job *taskJob) {
	select {
	case command := <-job.refreshCh:
		command.respond(TaskSummary{}, ErrTaskBusy)
	default:
	}
}

func (service *Service) replyCurrentCommand(job *taskJob, command taskCommand, task taskRecord) {
	summary, err := service.GetTask(job.ctx, task.ID)
	command.respond(summary, err)
}

func summaryRecord(summary TaskSummary, current taskRecord) taskRecord {
	current.TaskSummary = summary
	return current
}

func (service *Service) downloadAndArchive(job *taskJob, task taskRecord, remoteTaskID string, output *RemoteOutput) {
	engine := service.tasks
	driver, connection, err := service.driverConnection(task)
	if err != nil {
		service.settleArchiveFailure(job, task, remoteTaskID, err)
		return
	}
	callCtx, cancel := context.WithTimeout(job.ctx, engine.options.DownloadTimeout)
	media, err := driver.Download(callCtx, connection, remoteTaskID, output)
	if job.ctx.Err() != nil {
		closeMediaOutput(media)
		cancel()
		return
	}
	if err != nil {
		closeMediaOutput(media)
		cancel()
		service.settleArchiveFailure(job, task, remoteTaskID, err)
		return
	}
	if media == nil || media.Body == nil {
		closeMediaOutput(media)
		cancel()
		service.settleArchiveFailure(job, task, remoteTaskID, &TaskError{
			Code: "download_empty", Retryable: false,
		})
		return
	}
	archiveErr := service.archiveMedia(job, task, media, remoteTaskID, callCtx)
	cancel()
	if archiveErr != nil && job.ctx.Err() == nil && archiveErr != errTaskStale {
		service.settleArchiveFailure(job, task, remoteTaskID, archiveErr)
	}
}
