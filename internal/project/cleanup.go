package project

import (
	"context"
	"errors"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

var (
	ErrProjectHasActiveTasks = platform.NewAppError("project_has_active_tasks", nil)
	ErrProjectReclaimFailed  = platform.NewAppError("project_reclaim_failed", nil)
)

type Deletion interface {
	HasNonTerminalTasks(ctx context.Context, projectID string) (bool, error)
	PrepareCleanup(ctx context.Context, projectID string) (CleanupPlan, error)
	ReclaimBlobs(ctx context.Context, projectID string, libraryBlobIDs, projectAssetBlobIDs []string) error
}

type CleanupPlan struct {
	Statements          []sqlite.Statement
	LibraryBlobIDs      []string
	ProjectAssetBlobIDs []string
}

func (service *Service) DeleteProject(ctx context.Context, id string) (err error) {
	ctx, finish := service.tracer.Start(ctx, "delete-project")
	defer func() { finish(err) }()

	deleted := false
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		rows, operationErr := service.store.Query(ctx, "SELECT 1 FROM projects WHERE id=?", id)
		if operationErr != nil {
			return operationErr
		}
		if len(rows.Values) == 0 {
			return fmt.Errorf("%w: %s", ErrProjectNotFound, id)
		}

		if service.deletion == nil {
			return errors.New("project: deletion dependencies are required")
		}
		active, operationErr := service.deletion.HasNonTerminalTasks(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if active {
			return ErrProjectHasActiveTasks
		}

		if service.nodes == nil {
			return errors.New("project: nodes service is not attached")
		}
		cleanup, operationErr := service.deletion.PrepareCleanup(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		statements := []sqlite.Statement{
			{SQL: "DELETE FROM canvas_nodes WHERE project_id=?", Args: []any{id}},
			{SQL: "DELETE FROM canvas_groups WHERE project_id=?", Args: []any{id}},
		}
		statements = append(statements, service.nodes.DeleteProjectStatements(id)...)
		statements = append(statements, cleanup.Statements...)
		statements = append(statements, sqlite.Statement{
			SQL: "DELETE FROM projects WHERE id=?", Args: []any{id},
		})
		if _, operationErr := service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		deleted = true
		if reclaimErr := service.deletion.ReclaimBlobs(ctx, id, cleanup.LibraryBlobIDs, cleanup.ProjectAssetBlobIDs); reclaimErr != nil {
			return fmt.Errorf("%w: %w", ErrProjectReclaimFailed, reclaimErr)
		}
		return nil
	})
	if deleted {
		service.ClearCanvasClipboard(id)
		service.changes.Publish(platform.Change{
			Resource: platform.ProjectResource,
			ID:       id,
			Kind:     "deleted",
		})
	}
	return err
}
