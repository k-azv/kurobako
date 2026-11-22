package generation

import (
	"context"
	"fmt"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
)

type startupTaskChange struct {
	summary  TaskSummary
	terminal bool
}

// scanInterruptedTasks converges tasks left non-terminal by a previous
// process before the dispatcher starts. Identified tasks are queued for one
// authoritative GetTask query; unidentified interrupted tasks either fail or
// remain locked as uncertain without risking a duplicate remote submission.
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
				message := ""
				next := TaskStatus("")
				switch task.Status {
				case TaskStatusLocalQueued:
					next = TaskStatusFailed
					message = "应用退出或重启，本地排队任务已中断"
				case TaskStatusRunning:
					next = TaskStatusFailed
					message = "应用重启，文本生成流已中断"
				case TaskStatusDownloadingArchiving:
					next = TaskStatusFailed
					message = "应用重启，同步媒体归档未完成"
				case TaskStatusSubmitting:
					next = TaskStatusUncertain
					message = "提交期间应用中断，远端状态待确认"
				case TaskStatusUncertain:
				default:
					continue
				}
				if next == "" {
					continue
				}
				if isTerminalStatus(next) {
					statements = append(statements,
						sqlite.Statement{
							SQL: `UPDATE generation_tasks SET
								status=?,error_message=?,updated_at=?,finished_at=?
								WHERE id=?`,
							Args: []any{string(next), message, now, now, task.ID},
						},
						sqlite.Statement{
							SQL:  "DELETE FROM generation_task_inputs WHERE task_id=?",
							Args: []any{task.ID},
						},
					)
				} else {
					statements = append(statements, sqlite.Statement{
						SQL: `UPDATE generation_tasks SET
							status=?,error_message=?,updated_at=?
							WHERE id=?`,
						Args: []any{string(next), message, now, task.ID},
					})
				}
				task.Status = next
				task.ErrorMessage = message
				task.UpdatedAt = now
				if isTerminalStatus(next) {
					task.FinishedAt = now
				}
				changes = append(changes, startupTaskChange{
					summary: task.TaskSummary, terminal: isTerminalStatus(next),
				})
				continue
			}
			if task.Status == TaskStatusSubmitting {
				statements = append(statements, sqlite.Statement{
					SQL:  "UPDATE generation_tasks SET status='queued',updated_at=? WHERE id=?",
					Args: []any{now, task.ID},
				})
				task.Status = TaskStatusQueued
				task.UpdatedAt = now
				changes = append(changes, startupTaskChange{summary: task.TaskSummary})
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

// runRecoveryJob queries the remote task before continuing any stage. A task
// that was downloading before restart still needs the latest output locator.
func (engine *taskEngine) runRecoveryJob(job *taskJob) {
	service := engine.service
	task, err := service.loadTaskRecord(job.ctx, job.id)
	if err != nil || isTerminalStatus(task.Status) || task.RemoteTaskID == "" {
		return
	}
	driver, connection, err := service.driverConnection(task)
	if err != nil {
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
		service.pollTask(job, summaryRecord(summary, task), summary.Progress)
	case TaskStatusDownloadingArchiving:
		service.downloadAndArchive(job, summaryRecord(summary, task), summary.RemoteTaskID, remote.Output)
	}
}
