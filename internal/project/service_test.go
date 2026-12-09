package project_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestProjectLifecyclePersistsViewportAndNotifies(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "projects.db")
	store := testkit.OpenStoreAt(t, dbPath, project.Migrations()...)
	changes := testkit.NewChanges(t)
	rec := testkit.NewChangeRecorder(t, changes)
	svc := project.New(store, changes, project.Dependencies{})

	created, err := svc.CreateProject(ctx, "第一幕")
	if err != nil || created.Name != "第一幕" || created.Viewport != (project.Viewport{Zoom: 1}) {
		t.Fatalf("CreateProject = %#v, err=%v", created, err)
	}
	assertProjectSummary(t, created, 0, 0, "", "")

	list, err := svc.ListProjects(ctx)
	if err != nil || len(list) != 1 || list[0].ID != created.ID {
		t.Fatalf("ListProjects = %#v, err=%v", list, err)
	}
	renamed, err := svc.RenameProject(ctx, created.ID, "开场")
	if err != nil || renamed.Name != "开场" {
		t.Fatalf("RenameProject = %#v, err=%v", renamed, err)
	}
	vp := project.Viewport{X: 128.5, Y: -72.25, Zoom: 1.6}
	updated, err := svc.UpdateViewport(ctx, created.ID, vp)
	if err != nil || updated.Viewport != vp {
		t.Fatalf("UpdateViewport = %#v, err=%v", updated, err)
	}

	want := []platform.Change{
		{Resource: platform.ProjectResource, ID: created.ID, Kind: "created"},
		{Resource: platform.ProjectResource, ID: created.ID, Kind: "renamed"},
		{Resource: platform.ProjectResource, ID: created.ID, Kind: "viewport-updated"},
	}
	assertProjectChanges(t, rec.Snapshot(), want)

	_ = store.Close()
	reopenedSvc := project.New(testkit.OpenStoreAt(t, dbPath), testkit.NewChanges(t), project.Dependencies{})
	reopened, err := reopenedSvc.GetProject(ctx, created.ID)
	if err != nil || reopened.Name != "开场" || reopened.Viewport != vp {
		t.Fatalf("reopened = %#v, err=%v", reopened, err)
	}
}

func assertProjectChanges(t *testing.T, got, want []platform.Change) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("changes = %#v, want %#v", got, want)
	}
	var prevRev uint64
	for i := range want {
		if got[i].Resource != want[i].Resource || got[i].ID != want[i].ID || got[i].Kind != want[i].Kind || got[i].Revision <= prevRev {
			t.Fatalf("changes = %#v, want %#v (monotonic revision)", got, want)
		}
		prevRev = got[i].Revision
	}
}

func TestProjectRejectsChangesAfterShutdown(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, project.Migrations()...)
	changes := testkit.NewChanges(t)
	svc := project.New(store, changes, project.Dependencies{})
	created, _ := svc.CreateProject(ctx, "退出测试")

	if err := platform.NewQuitCoordinator(store, changes, nil).Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RenameProject(ctx, created.ID, "不应保存"); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("rename after shutdown = %v", err)
	}
	if _, err := svc.UpdateViewport(ctx, created.ID, project.Viewport{Zoom: 2}); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("viewport after shutdown = %v", err)
	}
	if _, err := svc.CreateProject(ctx, "不应创建"); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("create after shutdown = %v", err)
	}
}
