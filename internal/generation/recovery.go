package generation

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
)

type startupTaskChange struct {
	summary  TaskSummary
	terminal bool
}

// 无远端标识的中断任务直接失败或保留 uncertain，避免重复发起远端提交
func (service *Service) scanInterruptedTasks(ctx context.Context) ([]startupTaskChange, []taskQueueEntry, error) {
	var changes []startupTaskChange
	var recoveries []taskQueueEntry
	now := time.Now().UnixMilli()
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, "SELECT "+taskColumns+`
			FROM generation_tasks
			WHERE status IN (`+nonTerminalStatusList()+`)
			ORDER BY created_at ASC,id ASC`)
		if err != nil {
			return err
		}
		statements := []sqlite.Statement{}
		for _, row := range rows.Values {
			task, err := taskRecordFromRow(row)
			if err != nil {
				return err
			}
			if task.RemoteTaskID == "" {
				errorCode := ""
				next := TaskStatus("")
				switch task.Status {
				case TaskStatusLocalQueued:
					next = TaskStatusFailed
					errorCode = "local_queued_interrupted"
				case TaskStatusRunning:
					next = TaskStatusFailed
					errorCode = "text_stream_interrupted"
				case TaskStatusDownloadingArchiving:
					next = TaskStatusFailed
					errorCode = "sync_archive_interrupted"
				case TaskStatusSubmitting:
					next = TaskStatusUncertain
					errorCode = "submit_interrupted_uncertain"
				case TaskStatusUncertain:
				default:
					continue
				}
				if next == "" {
					continue
				}
				var errorParams map[string]string
				batch, summary := buildTaskStateBatch(task.TaskSummary, taskStateUpdate{
					Status: &next, ErrorCode: &errorCode, ErrorParams: &errorParams,
				}, now)
				statements = append(statements, batch...)
				changes = append(changes, startupTaskChange{
					summary: summary, terminal: isTerminalStatus(next),
				})
				continue
			}
			if task.Status == TaskStatusSubmitting {
				status := TaskStatusQueued
				batch, summary := buildTaskStateBatch(task.TaskSummary, taskStateUpdate{
					Status: &status,
				}, now)
				statements = append(statements, batch...)
				changes = append(changes, startupTaskChange{summary: summary})
			}
			recoveries = append(recoveries, taskQueueEntry{
				id: task.ID, nodeID: task.NodeID, providerID: task.ProviderID, recover: true,
			})
		}
		if len(statements) == 0 {
			return nil
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return nil, nil, fmt.Errorf("generation: reconcile interrupted tasks: %w", err)
	}
	return changes, recoveries, nil
}

// 重启前已在下载的任务仍需先查一次远端，以获取最新输出定位器
func (engine *taskEngine) runRecoveryJob(job *taskJob) {
	service := engine.service
	if service.isReadOnlyProtected() {
		return
	}
	task, err := service.loadTaskRecord(job.ctx, job.id)
	if err != nil || isTerminalStatus(task.Status) || task.RemoteTaskID == "" {
		return
	}
	if err := service.ready(); err != nil {
		return
	}
	driver, connection, err := service.driverConnection(task)
	if err != nil {
		if errors.Is(err, ErrDriverUnavailable) || errors.Is(err, ErrProviderNotFound) {
			return
		}
		service.settleTaskFailure(job, task, TaskStatusFailed, task.RemoteTaskID, task.Progress, err)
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
		return
	}
	summary, err := service.applyRemoteStatus(job.ctx, task, remote)
	if err != nil {
		if job.ctx.Err() == nil {
			service.settleTaskFailure(job, task, TaskStatusUncertain, task.RemoteTaskID, task.Progress, err)
		}
		return
	}
	switch summary.Status {
	case TaskStatusQueued, TaskStatusRunning:
		service.pollTask(job)
	case TaskStatusDownloadingArchiving:
		service.downloadAndArchive(job, summaryRecord(summary, task), summary.RemoteTaskID, remote.Output)
	}
}
