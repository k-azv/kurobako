package project_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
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

func TestProjectTimestampsAndViewportUpdatePreservesUpdatedAt(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, project.Migrations()...)
	svc := project.New(store, testkit.NewChanges(t), project.Dependencies{})

	created, err := svc.CreateProject(ctx, "时间戳")
	if err != nil {
		t.Fatal(err)
	}
	if created.CreatedAt <= 0 || created.UpdatedAt != created.CreatedAt {
		t.Fatalf("created timestamps = (%d, %d)", created.CreatedAt, created.UpdatedAt)
	}

	const pastCreated, pastUpdated int64 = 1_700_000_000_000, 1_700_000_500_000
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "UPDATE projects SET created_at=?, updated_at=? WHERE id=?",
		Args: []any{pastCreated, pastUpdated, created.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	updated, err := svc.UpdateViewport(ctx, created.ID, project.Viewport{X: 12, Y: -8, Zoom: 1.25})
	if err != nil {
		t.Fatal(err)
	}
	if updated.CreatedAt != pastCreated || updated.UpdatedAt != pastUpdated {
		t.Fatalf("UpdateViewport timestamps = (%d, %d), want (%d, %d)",
			updated.CreatedAt, updated.UpdatedAt, pastCreated, pastUpdated)
	}
	detail, err := svc.GetProject(ctx, created.ID)
	if err != nil || detail.CreatedAt != pastCreated || detail.UpdatedAt != pastUpdated {
		t.Fatalf("GetProject timestamps = (%d, %d), err=%v", detail.CreatedAt, detail.UpdatedAt, err)
	}
	listed, err := svc.ListProjects(ctx)
	if err != nil || len(listed) != 1 || listed[0].CreatedAt != pastCreated || listed[0].UpdatedAt != pastUpdated {
		t.Fatalf("ListProjects timestamps = %#v, err=%v", listed, err)
	}

	renamed, err := svc.RenameProject(ctx, created.ID, "已重命名")
	if err != nil {
		t.Fatal(err)
	}
	if renamed.CreatedAt != pastCreated || renamed.UpdatedAt <= pastUpdated {
		t.Fatalf("RenameProject timestamps = (%d, %d), want created %d and updated > %d",
			renamed.CreatedAt, renamed.UpdatedAt, pastCreated, pastUpdated)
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
	if _, err := svc.SetProjectPinned(ctx, created.ID, true); !errors.Is(err, platform.ErrWritesStopped) {
		t.Fatalf("pin after shutdown = %v", err)
	}
}

func TestProjectPinningPreservesUpdatedAtAndOrdersPinnedFirst(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, project.Migrations()...)
	changes := testkit.NewChanges(t)
	rec := testkit.NewChangeRecorder(t, changes)
	svc := project.New(store, changes, project.Dependencies{})

	older, err := svc.CreateProject(ctx, "旧项目")
	if err != nil {
		t.Fatal(err)
	}
	newer, err := svc.CreateProject(ctx, "新项目")
	if err != nil {
		t.Fatal(err)
	}
	if older.PinnedAt != nil || newer.PinnedAt != nil {
		t.Fatalf("initial pinned_at = (%v, %v), want nil", older.PinnedAt, newer.PinnedAt)
	}

	const olderUpdated, newerUpdated int64 = 1_700_000_100_000, 1_700_000_200_000
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "UPDATE projects SET updated_at=? WHERE id=?", Args: []any{olderUpdated, older.ID}},
		{SQL: "UPDATE projects SET updated_at=? WHERE id=?", Args: []any{newerUpdated, newer.ID}},
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := svc.SetProjectPinned(ctx, "missing", true); !errors.Is(err, project.ErrProjectNotFound) {
		t.Fatalf("pin missing project = %v, want ErrProjectNotFound", err)
	}

	pinned, err := svc.SetProjectPinned(ctx, older.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	if pinned.PinnedAt == nil || *pinned.PinnedAt <= 0 || pinned.UpdatedAt != olderUpdated {
		t.Fatalf("pinned project = %#v, want non-nil pinned_at and updated_at %d", pinned, olderUpdated)
	}

	listed, err := svc.ListProjects(ctx)
	if err != nil || len(listed) != 2 || listed[0].ID != older.ID || listed[1].ID != newer.ID {
		t.Fatalf("ListProjects after pin = %#v, err=%v", listed, err)
	}
	if listed[0].PinnedAt == nil || listed[1].PinnedAt != nil {
		t.Fatalf("ListProjects pinned_at = (%v, %v)", listed[0].PinnedAt, listed[1].PinnedAt)
	}

	unpinned, err := svc.SetProjectPinned(ctx, older.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if unpinned.PinnedAt != nil || unpinned.UpdatedAt != olderUpdated {
		t.Fatalf("unpinned project = %#v, want nil pinned_at and updated_at %d", unpinned, olderUpdated)
	}

	listed, err = svc.ListProjects(ctx)
	if err != nil || len(listed) != 2 || listed[0].ID != newer.ID || listed[1].ID != older.ID {
		t.Fatalf("ListProjects after unpin = %#v, err=%v", listed, err)
	}

	want := []platform.Change{
		{Resource: platform.ProjectResource, ID: older.ID, Kind: "created"},
		{Resource: platform.ProjectResource, ID: newer.ID, Kind: "created"},
		{Resource: platform.ProjectResource, ID: older.ID, Kind: "pinned"},
		{Resource: platform.ProjectResource, ID: older.ID, Kind: "unpinned"},
	}
	assertProjectChanges(t, rec.Snapshot(), want)
}
