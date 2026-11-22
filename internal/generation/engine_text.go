package generation

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

const interruptedTextMessage = "文本生成因应用重启中断，已保留原正文"

// reconcileInterruptedTextTasks fails text tasks whose local stream was
// interrupted before any remote task identifier was persisted. The original
// node body is not touched; only the task state and frozen inputs change.
func (service *Service) reconcileInterruptedTextTasks(ctx context.Context) error {
	var summaries []TaskSummary
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, err := service.store.Query(ctx, "SELECT "+taskColumns+`
			FROM generation_tasks
			WHERE node_kind='text' AND status IN ('local_queued','running') AND remote_task_id=''
			ORDER BY created_at,id`)
		if err != nil {
			return err
		}
		if len(rows.Values) == 0 {
			return nil
		}
		records := make([]taskRecord, 0, len(rows.Values))
		for _, row := range rows.Values {
			record, err := taskRecordFromRow(row)
			if err != nil {
				return err
			}
			records = append(records, record)
		}
		finishedAt := time.Now().UnixMilli()
		statements := make([]sqlite.Statement, 0, len(records)*2)
		summaries = make([]TaskSummary, 0, len(records))
		for _, record := range records {
			statements = append(statements,
				sqlite.Statement{
					SQL: `UPDATE generation_tasks SET status='failed',error_message=?,
						updated_at=?,finished_at=? WHERE id=?`,
					Args: []any{interruptedTextMessage, finishedAt, finishedAt, record.ID},
				},
				sqlite.Statement{
					SQL:  "DELETE FROM generation_task_inputs WHERE task_id=?",
					Args: []any{record.ID},
				},
			)
			summary := record.TaskSummary
			summary.Status = TaskStatusFailed
			summary.ErrorMessage = interruptedTextMessage
			summary.UpdatedAt = finishedAt
			summary.FinishedAt = finishedAt
			summaries = append(summaries, summary)
		}
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return err
	}
	for _, summary := range summaries {
		service.publishTask(summary, "updated", true)
	}
	return nil
}

func (service *Service) runText(job *taskJob, task taskRecord, request ExecutionRequest) {
	if _, err := service.setTaskStatus(job.ctx, task.ID, []TaskStatus{TaskStatusSubmitting},
		TaskStatusRunning, task.RemoteTaskID, "", "", 0); err != nil {
		service.tasks.finishSubmittingPhase(job)
		return
	}
	service.tasks.finishSubmittingPhase(job)
	driver, connection, err := service.driverConnection(task)
	if err != nil {
		service.settleTaskFailure(job, task, TaskStatusFailed, task.RemoteTaskID, task.Progress, err)
		return
	}
	callCtx, cancel := context.WithTimeout(job.ctx, service.tasks.options.RequestTimeout)
	var body strings.Builder
	err = driver.StreamText(callCtx, connection, request, func(delta string) error {
		if job.ctx.Err() != nil {
			return job.ctx.Err()
		}
		body.WriteString(delta)
		return nil
	})
	cancel()
	if job.ctx.Err() != nil {
		return
	}
	if err != nil {
		if job.ctx.Err() == nil {
			service.settleTaskFailure(job, task, TaskStatusFailed, task.RemoteTaskID, task.Progress, err)
		}
		return
	}
	if strings.TrimSpace(body.String()) == "" {
		service.settleTaskFailure(job, task, TaskStatusFailed, task.RemoteTaskID, task.Progress,
			&TaskError{Code: "empty_output", Message: "服务商未返回文本内容"})
		return
	}
	if err := service.archiveText(job, task, body.String()); err != nil && job.ctx.Err() == nil {
		if errors.Is(err, errTaskStale) {
			return
		}
		service.settleTaskFailure(job, task, TaskStatusFailed, task.RemoteTaskID, task.Progress, err)
	}
}

func (service *Service) archiveText(job *taskJob, task taskRecord, body string) error {
	builder := service.outcomeBuilderSnapshot()
	if builder == nil {
		return ErrOutcomeBuilderUnavailable
	}
	var summary TaskSummary
	var changes []platform.Change
	err := service.store.WithWrite(job.ctx, func(ctx context.Context) error {
		current, err := service.loadTaskRecord(ctx, task.ID)
		if err != nil {
			return err
		}
		if current.Status != TaskStatusRunning {
			return errTaskStale
		}
		finishedAt := time.Now().UnixMilli()
		plan, err := builder.BuildOutcomeStatements(ctx, Outcome{
			Task: current.TaskSummary, ProjectID: task.ProjectID, NodeID: task.NodeID,
			FinishedAt: finishedAt, Text: &TextOutcome{Body: body},
		})
		if err != nil {
			return err
		}
		if plan.OutputAssetID == "" {
			return errors.New("generation: text outcome has no output asset")
		}
		statements := append([]sqlite.Statement{}, plan.Statements...)
		succeededStatement, succeededSummary := succeedTask(
			current.TaskSummary, plan.OutputAssetID, finishedAt)
		statements = append(statements, succeededStatement,
			sqlite.Statement{SQL: "DELETE FROM generation_task_inputs WHERE task_id=?", Args: []any{task.ID}})
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		summary = succeededSummary
		changes = plan.Changes
		return nil
	})
	if err != nil {
		return err
	}
	for _, change := range changes {
		if service.changes != nil {
			service.changes.Publish(change)
		}
	}
	service.publishTask(summary, "updated", false)
	return nil
}
