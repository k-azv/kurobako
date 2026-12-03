package project

import (
	"context"
	"errors"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

// ErrProjectHasActiveTasks is returned when project deletion would strand a
// non-terminal generation task.
var ErrProjectHasActiveTasks = errors.New("project: non-terminal generation tasks")

// Deletion handles the records owned by other modules. All methods run inside
// the project write scope. PrepareCleanup builds statements without writing.
type Deletion interface {
	HasNonTerminalTasks(ctx context.Context, projectID string) (bool, error)
	PrepareCleanup(ctx context.Context, projectID string) (CleanupPlan, error)
	ReclaimBlobs(ctx context.Context, libraryBlobIDs, projectAssetBlobIDs []string) error
}

type CleanupPlan struct {
	Statements          []sqlite.Statement
	LibraryBlobIDs      []string
	ProjectAssetBlobIDs []string
}

// DeleteProject checks task locks before deleting the project in one transaction.
// Blob reclamation runs after commit while the write scope is still held.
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
		return service.deletion.ReclaimBlobs(ctx, cleanup.LibraryBlobIDs, cleanup.ProjectAssetBlobIDs)
	})
	if deleted {
		service.changes.Publish(platform.Change{
			Resource: platform.ProjectResource,
			ID:       id,
			Kind:     "deleted",
		})
	}
	return err
}
