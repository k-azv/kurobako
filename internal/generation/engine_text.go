package generation

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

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
