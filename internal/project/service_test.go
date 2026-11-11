package project_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func TestProjectLifecyclePersistsViewportAndNotifies(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "projects.db")
	store, changes, service := openService(t, dbPath)

	notifications := make(chan platform.Change, 8)
	changes.Subscribe(func(change platform.Change) { notifications <- change })

	created, err := service.CreateProject(ctx, "第一幕")
	if err != nil {
		t.Fatal(err)
	}
	if created.Name != "第一幕" || created.Viewport != (project.Viewport{X: 0, Y: 0, Zoom: 1}) {
		t.Fatalf("created project = %#v", created)
	}
	assertChange(t, notifications, platform.Change{
		Resource: platform.ProjectResource,
		ID:       created.ID,
		Kind:     "created",
	})

	projects, err := service.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 1 || projects[0].ID != created.ID {
		t.Fatalf("projects = %#v", projects)
	}

	renamed, err := service.RenameProject(ctx, created.ID, "开场")
	if err != nil {
		t.Fatal(err)
	}
	if renamed.Name != "开场" {
		t.Fatalf("renamed project = %#v", renamed)
	}
	assertChange(t, notifications, platform.Change{
		Resource: platform.ProjectResource,
		ID:       created.ID,
		Kind:     "renamed",
	})

	viewport := project.Viewport{X: 128.5, Y: -72.25, Zoom: 1.6}
	updated, err := service.UpdateViewport(ctx, created.ID, viewport)
	if err != nil {
		t.Fatal(err)
	}
	if updated.Viewport != viewport {
		t.Fatalf("viewport = %#v, want %#v", updated.Viewport, viewport)
	}
	assertChange(t, notifications, platform.Change{
		Resource: platform.ProjectResource,
		ID:       created.ID,
		Kind:     "viewport-updated",
	})

	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, _, service = openService(t, dbPath)

	reopened, err := service.GetProject(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.Name != "开场" || reopened.Viewport != viewport {
		t.Fatalf("reopened project = %#v", reopened)
	}
}

func TestProjectRejectsChangesAfterShutdown(t *testing.T) {
	ctx := context.Background()
	store, changes, service := openService(t, filepath.Join(t.TempDir(), "projects.db"))
	created, err := service.CreateProject(ctx, "退出测试")
	if err != nil {
		t.Fatal(err)
	}

	coordinator := platform.NewQuitCoordinator(store, changes, nil)
	if err := coordinator.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}

	if _, err := service.RenameProject(ctx, created.ID, "不应保存"); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("rename after shutdown = %v, want ErrWritesStopped", err)
	}
	if _, err := service.UpdateViewport(ctx, created.ID, project.Viewport{Zoom: 2}); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("viewport after shutdown = %v, want ErrWritesStopped", err)
	}
	if _, err := service.CreateProject(ctx, "不应创建"); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("create after shutdown = %v, want ErrWritesStopped", err)
	}
}

func openService(t *testing.T, dbPath string) (*platform.Store, *platform.Changes, *project.Service) {
	t.Helper()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx, project.Migrations()...); err != nil {
		t.Fatal(err)
	}
	changes := platform.NewChanges()
	t.Cleanup(changes.Close)
	return store, changes, project.New(store, changes)
}

func assertChange(t *testing.T, notifications <-chan platform.Change, want platform.Change) {
	t.Helper()
	got := <-notifications
	if got != want {
		t.Fatalf("change = %#v, want %#v", got, want)
	}
}
