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

// NonTerminalTaskChecker is implemented by modules that own asynchronous work.
type NonTerminalTaskChecker interface {
	HasNonTerminalProjectTasks(ctx context.Context, projectID string) (bool, error)
}

// ProjectCleanup is one module's statements and post-commit work for project
// deletion.
type ProjectCleanup struct {
	Statements []sqlite.Statement
	PostCommit func(context.Context) error
}

// ProjectCleanupHook lets a module delete its project-scoped records in the
// project deletion transaction.
type ProjectCleanupHook interface {
	DeleteProjectStatements(ctx context.Context, projectID string) (ProjectCleanup, error)
}

// ProjectCleanupFunc adapts a function to ProjectCleanupHook.
type ProjectCleanupFunc func(ctx context.Context, projectID string) (ProjectCleanup, error)

func (fn ProjectCleanupFunc) DeleteProjectStatements(ctx context.Context, projectID string) (ProjectCleanup, error) {
	return fn(ctx, projectID)
}

func (service *Service) RegisterTaskChecker(checker NonTerminalTaskChecker) {
	service.cleanupMu.Lock()
	defer service.cleanupMu.Unlock()
	service.taskCheckers = append(service.taskCheckers, checker)
}

func (service *Service) RegisterCleanupHook(hook ProjectCleanupHook) {
	service.cleanupMu.Lock()
	defer service.cleanupMu.Unlock()
	service.cleanupHooks = append(service.cleanupHooks, hook)
}

// DeleteProject rejects deletion while any registered task checker reports
// non-terminal work. Otherwise it removes canvas layout, nodes, registered
// module records, and the project in one transaction, then runs post-commit
// blob reclamation while still holding the write scope.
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

		service.cleanupMu.Lock()
		checkers := append([]NonTerminalTaskChecker(nil), service.taskCheckers...)
		hooks := append([]ProjectCleanupHook(nil), service.cleanupHooks...)
		service.cleanupMu.Unlock()

		for _, checker := range checkers {
			active, operationErr := checker.HasNonTerminalProjectTasks(ctx, id)
			if operationErr != nil {
				return operationErr
			}
			if active {
				return ErrProjectHasActiveTasks
			}
		}

		if service.nodes == nil {
			return errors.New("project: nodes service is not attached")
		}
		statements := []sqlite.Statement{
			{SQL: "DELETE FROM canvas_nodes WHERE project_id=?", Args: []any{id}},
		}
		statements = append(statements, service.nodes.DeleteProjectStatements(id)...)
		postCommits := make([]func(context.Context) error, 0, len(hooks))
		for _, hook := range hooks {
			cleanup, operationErr := hook.DeleteProjectStatements(ctx, id)
			if operationErr != nil {
				return operationErr
			}
			statements = append(statements, cleanup.Statements...)
			if cleanup.PostCommit != nil {
				postCommits = append(postCommits, cleanup.PostCommit)
			}
		}
		statements = append(statements, sqlite.Statement{
			SQL: "DELETE FROM projects WHERE id=?", Args: []any{id},
		})
		if _, operationErr := service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		deleted = true
		var postErr error
		for _, postCommit := range postCommits {
			postErr = errors.Join(postErr, postCommit(ctx))
		}
		return postErr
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
