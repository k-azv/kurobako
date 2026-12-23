package project_test

import (
	"testing"

	"github.com/k-azv/kurobako/internal/project"
)

func TestUpdateNodePositionsCapturedReturnsChangedLiveSubset(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	rec, err := f.projects.CreateProject(f.ctx, "坐标捕获")
	if err != nil {
		t.Fatal(err)
	}
	first, err := f.projects.CreateCanvasNode(f.ctx, rec.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.projects.CreateCanvasNode(f.ctx, rec.ID, "image", 30, 40)
	if err != nil {
		t.Fatal(err)
	}

	before, after, err := f.projects.UpdateNodePositionsCaptured(f.ctx, rec.ID, []project.Position{
		{ID: first.Node.ID, X: 110, Y: 120, ZIndex: first.ZIndex},
		{ID: first.Node.ID, X: 115, Y: 125, ZIndex: first.ZIndex + 2},
		{ID: second.Node.ID, X: 30, Y: 40, ZIndex: second.ZIndex},
		{ID: "missing-node", X: 1, Y: 2, ZIndex: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := []project.Position{{ID: first.Node.ID, X: 10, Y: 20, ZIndex: first.ZIndex}}; len(before) != 1 || before[0] != want[0] {
		t.Fatalf("before = %#v, want %#v", before, want)
	}
	if want := []project.Position{{ID: first.Node.ID, X: 115, Y: 125, ZIndex: first.ZIndex + 2}}; len(after) != 1 || after[0] != want[0] {
		t.Fatalf("after = %#v, want %#v", after, want)
	}

	// 零位移、缺失节点与重复目标均不产生前后坐标，也不推进项目时间
	unchangedBefore, unchangedAfter, err := f.projects.UpdateNodePositionsCaptured(f.ctx, rec.ID, []project.Position{
		{ID: first.Node.ID, X: 115, Y: 125, ZIndex: first.ZIndex + 2},
		{ID: "missing-node", X: 1, Y: 2, ZIndex: 1},
	})
	if err != nil || len(unchangedBefore) != 0 || len(unchangedAfter) != 0 {
		t.Fatalf("unchanged captured = (%#v, %#v, %v)", unchangedBefore, unchangedAfter, err)
	}
}
