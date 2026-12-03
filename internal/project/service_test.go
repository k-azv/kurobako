package project_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func TestProjectLifecyclePersistsViewportAndNotifies(test *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(test.TempDir(), "projects.db")
	store, changes, service := openService(test, dbPath)

	notifications := make(chan platform.Change, 8)
	changes.Subscribe(func(change platform.Change) { notifications <- change })

	created, err := service.CreateProject(ctx, "第一幕")
	if err != nil {
		test.Fatal(err)
	}
	if created.Name != "第一幕" || created.Viewport != (project.Viewport{X: 0, Y: 0, Zoom: 1}) {
		test.Fatalf("created project = %#v", created)
	}
	assertProjectSummary(test, created, 0, 0, "", "")
	assertChange(test, notifications, platform.Change{
		Resource: platform.ProjectResource,
		ID:       created.ID,
		Kind:     "created",
	})

	projects, err := service.ListProjects(ctx)
	if err != nil {
		test.Fatal(err)
	}
	if len(projects) != 1 || projects[0].ID != created.ID {
		test.Fatalf("projects = %#v", projects)
	}
	assertProjectSummary(test, projects[0], 0, 0, "", "")

	renamed, err := service.RenameProject(ctx, created.ID, "开场")
	if err != nil {
		test.Fatal(err)
	}
	if renamed.Name != "开场" {
		test.Fatalf("renamed project = %#v", renamed)
	}
	assertProjectSummary(test, renamed, 0, 0, "", "")
	assertChange(test, notifications, platform.Change{
		Resource: platform.ProjectResource,
		ID:       created.ID,
		Kind:     "renamed",
	})

	viewport := project.Viewport{X: 128.5, Y: -72.25, Zoom: 1.6}
	updated, err := service.UpdateViewport(ctx, created.ID, viewport)
	if err != nil {
		test.Fatal(err)
	}
	if updated.Viewport != viewport {
		test.Fatalf("viewport = %#v, want %#v", updated.Viewport, viewport)
	}
	assertProjectSummary(test, updated, 0, 0, "", "")
	assertChange(test, notifications, platform.Change{
		Resource: platform.ProjectResource,
		ID:       created.ID,
		Kind:     "viewport-updated",
	})

	if err := store.Close(); err != nil {
		test.Fatal(err)
	}
	store, _, service = openService(test, dbPath)

	reopened, err := service.GetProject(ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if reopened.Name != "开场" || reopened.Viewport != viewport {
		test.Fatalf("reopened project = %#v", reopened)
	}
	assertProjectSummary(test, reopened, 0, 0, "", "")
}

func TestProjectRejectsChangesAfterShutdown(test *testing.T) {
	ctx := context.Background()
	store, changes, service := openService(test, filepath.Join(test.TempDir(), "projects.db"))
	created, err := service.CreateProject(ctx, "退出测试")
	if err != nil {
		test.Fatal(err)
	}

	coordinator := platform.NewQuitCoordinator(store, changes, nil)
	if err := coordinator.Shutdown(ctx); err != nil {
		test.Fatal(err)
	}

	if _, err := service.RenameProject(ctx, created.ID, "不应保存"); !errors.Is(err, platform.ErrWritesStopped) {
		test.Fatalf("rename after shutdown = %v, want ErrWritesStopped", err)
	}
	if _, err := service.UpdateViewport(ctx, created.ID, project.Viewport{Zoom: 2}); !errors.Is(err, platform.ErrWritesStopped) {
		test.Fatalf("viewport after shutdown = %v, want ErrWritesStopped", err)
	}
	if _, err := service.CreateProject(ctx, "不应创建"); !errors.Is(err, platform.ErrWritesStopped) {
		test.Fatalf("create after shutdown = %v, want ErrWritesStopped", err)
	}
}

func openService(test *testing.T, dbPath string) (*platform.Store, *platform.Changes, *project.Service) {
	test.Helper()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx, project.Migrations()...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	test.Cleanup(changes.Close)
	return store, changes, project.New(store, changes, project.Dependencies{})
}

func assertChange(test *testing.T, notifications <-chan platform.Change, want platform.Change) {
	test.Helper()
	got := <-notifications
	if got != want {
		test.Fatalf("change = %#v, want %#v", got, want)
	}
}
