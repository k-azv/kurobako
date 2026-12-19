package project_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

type cloneDuplicationStub struct {
	calls        int
	plan         project.ClonePlan
	err          error
	srcProjectID string
	dstProjectID string
	nodeOrder    []string
	now          int64
}

func (stub *cloneDuplicationStub) PrepareClone(_ context.Context, srcProjectID, dstProjectID string, nodeOrder []string, now int64) (project.ClonePlan, error) {
	stub.calls++
	stub.srcProjectID, stub.dstProjectID = srcProjectID, dstProjectID
	stub.nodeOrder = append([]string(nil), nodeOrder...)
	stub.now = now
	return stub.plan, stub.err
}

func newDuplicateProjectService(t *testing.T, stub project.Duplication) (*project.Service, *testkit.ChangeRecorder, *platform.Changes) {
	t.Helper()
	migrations := append([]platform.Migration{}, project.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	store := testkit.OpenStore(t, migrations...)
	changes := testkit.NewChanges(t)
	rec := testkit.NewChangeRecorder(t, changes)
	return project.New(store, changes, project.Dependencies{Duplication: stub}), rec, changes
}

func utf16Units(value string) int {
	return len(utf16.Encode([]rune(value)))
}

func TestDuplicateProjectDeduplicatesNamesAcrossAllProjects(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	stub := &cloneDuplicationStub{}
	svc, _, changes := newDuplicateProjectService(t, stub)

	source, err := svc.CreateProject(ctx, "分镜")
	if err != nil {
		t.Fatal(err)
	}
	viewport := project.Viewport{X: 42.5, Y: -18.25, Zoom: 1.75}
	if _, err := svc.UpdateViewport(ctx, source.ID, viewport); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetProjectPinned(ctx, source.ID, true); err != nil {
		t.Fatal(err)
	}
	conflict, err := svc.CreateProject(ctx, "分镜 副本")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetProjectPinned(ctx, conflict.ID, true); err != nil {
		t.Fatal(err)
	}

	rec := testkit.NewChangeRecorder(t, changes)
	first, err := svc.DuplicateProject(ctx, source.ID, "副本")
	if err != nil {
		t.Fatal(err)
	}
	if first.Name != "分镜 副本 2" {
		t.Fatalf("first duplicate name = %q, want %q", first.Name, "分镜 副本 2")
	}
	if first.ID == source.ID || first.ID == conflict.ID || first.PinnedAt != nil ||
		first.Viewport != viewport || first.CreatedAt <= 0 || first.CreatedAt != first.UpdatedAt {
		t.Fatalf("first duplicate = %#v", first)
	}
	if stub.calls != 1 || stub.srcProjectID != source.ID || stub.dstProjectID != first.ID || stub.now != first.CreatedAt {
		t.Fatalf("PrepareClone call = %#v, want src=%s dst=%s now=%d", stub, source.ID, first.ID, first.CreatedAt)
	}
	if len(stub.nodeOrder) != 0 {
		t.Fatalf("PrepareClone nodeOrder = %v, want empty", stub.nodeOrder)
	}
	got := rec.Snapshot()
	if len(got) != 1 || got[0].Resource != platform.ProjectResource || got[0].ID != first.ID || got[0].Kind != "created" {
		t.Fatalf("duplicate changes = %#v", got)
	}
	reloaded, err := svc.GetProject(ctx, first.ID)
	if err != nil || reloaded.Name != first.Name || reloaded.Viewport != viewport || reloaded.PinnedAt != nil {
		t.Fatalf("reloaded duplicate = %#v, err=%v", reloaded, err)
	}
	pinnedSource, err := svc.GetProject(ctx, source.ID)
	if err != nil || pinnedSource.PinnedAt == nil {
		t.Fatalf("source pin = %#v, err=%v", pinnedSource, err)
	}

	second, err := svc.DuplicateProject(ctx, source.ID, "副本")
	if err != nil {
		t.Fatal(err)
	}
	if second.Name != "分镜 副本 3" {
		t.Fatalf("second duplicate name = %q, want %q", second.Name, "分镜 副本 3")
	}
	third, err := svc.DuplicateProject(ctx, source.ID, "Copy")
	if err != nil {
		t.Fatal(err)
	}
	if third.Name != "分镜 Copy" {
		t.Fatalf("english suffix duplicate name = %q, want %q", third.Name, "分镜 Copy")
	}
	listed, err := svc.ListProjects(ctx)
	if err != nil || len(listed) != 5 {
		t.Fatalf("ListProjects count = %d, err=%v", len(listed), err)
	}
}

func TestDuplicateProjectTruncatesNamesToUTF16Limit(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cjk := strings.Repeat("镜", 120)
	cjkCopy := strings.Repeat("镜", 117) + " 副本"
	emoji := strings.Repeat("🎬", 60)
	emojiCopy := strings.Repeat("🎬", 57) + " Copy"
	emojiCopy2 := strings.Repeat("🎬", 56) + " Copy 2"
	cases := []struct {
		name      string
		base      string
		conflicts []string
		suffix    string
		want      string
	}{
		{
			name:   "ascii boundary fits without truncation",
			base:   strings.Repeat("a", 115),
			suffix: "Copy",
			want:   strings.Repeat("a", 115) + " Copy",
		},
		{
			name:   "ascii truncates prefix",
			base:   strings.Repeat("a", 116),
			suffix: "Copy",
			want:   strings.Repeat("a", 115) + " Copy",
		},
		{
			name:   "cjk truncates by utf16 units",
			base:   cjk,
			suffix: "副本",
			want:   cjkCopy,
		},
		{
			name:      "cjk collision recomputes prefix for counter",
			base:      cjk,
			conflicts: []string{cjkCopy},
			suffix:    "副本",
			want:      strings.Repeat("镜", 115) + " 副本 2",
		},
		{
			name:   "emoji surrogate pair never split",
			base:   emoji,
			suffix: "Copy",
			want:   emojiCopy,
		},
		{
			name:      "emoji collision recomputes prefix for counter",
			base:      emoji,
			conflicts: []string{emojiCopy},
			suffix:    "Copy",
			want:      emojiCopy2,
		},
		{
			name:   "mixed cjk and emoji stops on rune boundary",
			base:   strings.Repeat("镜", 60) + strings.Repeat("🎬", 30),
			suffix: "Copy",
			want:   strings.Repeat("镜", 60) + strings.Repeat("🎬", 27) + " Copy",
		},
		{
			name: "multi digit counter recomputes prefix",
			base: cjk,
			conflicts: func() []string {
				conflicts := make([]string, 0, 9)
				for counter := 1; counter <= 9; counter++ {
					suffixPart := " 副本 " + string(rune('0'+counter))
					if counter == 1 {
						suffixPart = " 副本"
					}
					conflicts = append(conflicts, strings.Repeat("镜", 120-utf16Units(suffixPart))+suffixPart)
				}
				return conflicts
			}(),
			suffix: "副本",
			want:   strings.Repeat("镜", 114) + " 副本 10",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			stub := &cloneDuplicationStub{}
			svc, _, _ := newDuplicateProjectService(t, stub)
			source, err := svc.CreateProject(ctx, tc.base)
			if err != nil {
				t.Fatal(err)
			}
			for _, conflictName := range tc.conflicts {
				conflict, err := svc.CreateProject(ctx, conflictName)
				if err != nil {
					t.Fatalf("create conflict %q: %v", conflictName, err)
				}
				if _, err := svc.SetProjectPinned(ctx, conflict.ID, true); err != nil {
					t.Fatalf("pin conflict %q: %v", conflictName, err)
				}
			}
			duplicated, err := svc.DuplicateProject(ctx, source.ID, tc.suffix)
			if err != nil {
				t.Fatal(err)
			}
			if duplicated.Name != tc.want {
				t.Fatalf("duplicate name = %q (%d units), want %q (%d units)",
					duplicated.Name, utf16Units(duplicated.Name), tc.want, utf16Units(tc.want))
			}
			if units := utf16Units(duplicated.Name); units > 120 {
				t.Fatalf("duplicate name has %d utf16 units, want <= 120", units)
			}
			if !utf8.ValidString(duplicated.Name) {
				t.Fatalf("duplicate name is not valid utf8: %q", duplicated.Name)
			}
			if !strings.HasSuffix(duplicated.Name, " "+tc.suffix) && !strings.Contains(duplicated.Name, " "+tc.suffix+" ") {
				t.Fatalf("duplicate name %q lost suffix %q", duplicated.Name, tc.suffix)
			}
			for _, conflictName := range tc.conflicts {
				if duplicated.Name == conflictName {
					t.Fatalf("duplicate name collided with existing %q", conflictName)
				}
			}
		})
	}
}

func TestDuplicateProjectReturnsCommittedBaselineWhenPostCommitReadFails(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	stub := &cloneDuplicationStub{}
	migrations := append([]platform.Migration{}, project.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	store := testkit.OpenStore(t, migrations...)
	changes := testkit.NewChanges(t)

	setup := project.New(store, changes, project.Dependencies{Duplication: stub})
	source, err := setup.CreateProject(ctx, "分镜")
	if err != nil {
		t.Fatal(err)
	}
	viewport := project.Viewport{X: 12.5, Y: -4.25, Zoom: 1.25}
	if _, err := setup.UpdateViewport(ctx, source.ID, viewport); err != nil {
		t.Fatal(err)
	}

	// 提交后的摘要读取查询 nodes 表，用未迁移的独立库让 GetProject 稳定失败
	unpreparedNodes := node.New(testkit.OpenStore(t), nil, changes, nil)
	svc := project.New(store, changes, project.Dependencies{
		Nodes:       unpreparedNodes,
		Duplication: stub,
	})
	rec := testkit.NewChangeRecorder(t, changes)

	duplicated, err := svc.DuplicateProject(ctx, source.ID, "副本")
	if err != nil {
		t.Fatalf("DuplicateProject after post-commit read failure = %v", err)
	}
	if duplicated.ID == source.ID || duplicated.Name != "分镜 副本" || duplicated.Viewport != viewport ||
		duplicated.CreatedAt <= 0 || duplicated.CreatedAt != duplicated.UpdatedAt || duplicated.PinnedAt != nil {
		t.Fatalf("fallback duplicate = %#v", duplicated)
	}
	got := rec.Snapshot()
	if len(got) != 1 || got[0].Resource != platform.ProjectResource || got[0].ID != duplicated.ID || got[0].Kind != "created" {
		t.Fatalf("duplicate changes = %#v", got)
	}
	reloaded, err := setup.GetProject(ctx, duplicated.ID)
	if err != nil || reloaded.Name != duplicated.Name || reloaded.Viewport != viewport || reloaded.CreatedAt != duplicated.CreatedAt {
		t.Fatalf("committed duplicate = %#v, err=%v", reloaded, err)
	}
}

func TestDuplicateProjectMissingSourceReturnsNotFound(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	stub := &cloneDuplicationStub{}
	svc, rec, _ := newDuplicateProjectService(t, stub)

	if _, err := svc.DuplicateProject(ctx, "missing-project", "Copy"); !errors.Is(err, project.ErrProjectNotFound) {
		t.Fatalf("DuplicateProject missing source = %v, want ErrProjectNotFound", err)
	}
	if stub.calls != 0 || len(rec.Snapshot()) != 0 {
		t.Fatalf("missing source called PrepareClone %d times and published %#v", stub.calls, rec.Snapshot())
	}
	listed, err := svc.ListProjects(ctx)
	if err != nil || len(listed) != 0 {
		t.Fatalf("ListProjects = %#v, err=%v", listed, err)
	}
}
