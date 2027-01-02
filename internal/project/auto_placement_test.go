package project_test

import (
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestAutoNodePlacementAndNearAvoidance(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "自动落位")
	if err != nil {
		t.Fatal(err)
	}

	// 空画布首个节点落在 (0, 0)
	first, err := f.projects.CreateCanvasNodeAuto(f.ctx, proj.ID, "image", "")
	if err != nil {
		t.Fatal(err)
	}
	if first.X != 0 || first.Y != 0 || first.Width != 224 || first.Height != 126 {
		t.Fatalf("first auto node = (%v,%v %vx%v), want (0,0 224x126)", first.X, first.Y, first.Width, first.Height)
	}

	// 非空画布无 near 时以包围盒左上角为起点按 4 列网格行优先落位，间距 gapX=36
	moved, _, err := f.projects.UpdateNodePositionsCaptured(f.ctx, proj.ID, []project.Position{
		{ID: first.Node.ID, X: 100, Y: 80, ZIndex: first.ZIndex},
	})
	if err != nil || len(moved) != 1 {
		t.Fatalf("move first = %#v, err=%v", moved, err)
	}
	second, err := f.projects.CreateCanvasNodeAuto(f.ctx, proj.ID, "text", "")
	if err != nil {
		t.Fatal(err)
	}
	if second.X != 100+224+36 || second.Y != 80 {
		t.Fatalf("second auto node = (%v,%v), want (360,80)", second.X, second.Y)
	}

	// 在 second 右侧放一个障碍节点，指定 near=first 应避开 second 向下落 gapY=24
	if err := f.projects.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: second.Node.ID, X: 360, Y: 80, ZIndex: second.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	// second（text 默认展示高 126）占 [80, 206]；audio（高 64）行步长 64+24=88，row0=80 与 row1=168 均重叠，row2=256 首次避开
	nearFirst, err := f.projects.CreateCanvasNodeAuto(f.ctx, proj.ID, "audio", first.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if nearFirst.X != 360 || nearFirst.Y != 80+2*(64+24) {
		t.Fatalf("near first audio node = (%v,%v), want (360,256)", nearFirst.X, nearFirst.Y)
	}

	// 媒体文件自动落位按 4 列网格行优先填入第 3 列（100+2*(224+36)=620, minY=80）且无重叠
	imgPath := testkit.WritePNG(t, t.TempDir(), "auto.png", 64, 48)
	mediaNode, err := f.projects.CreateCanvasNodeFromMediaFileAuto(f.ctx, proj.ID, imgPath, "")
	if err != nil {
		t.Fatal(err)
	}
	if mediaNode.X != 360+224+36 || mediaNode.Y != 80 || mediaNode.Node.Type != "image" {
		t.Fatalf("auto media node = (%v,%v type=%s), want (620,80 type=image)", mediaNode.X, mediaNode.Y, mediaNode.Node.Type)
	}

	// 不存在的 near 节点返回 source_node_not_found
	if _, err := f.projects.CreateCanvasNodeAuto(f.ctx, proj.ID, "image", "missing-node"); err == nil {
		t.Fatal("expected error for missing near node")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "source_node_not_found" {
		t.Fatalf("missing near err = %v, want source_node_not_found", err)
	}

	// 文本与引用自动落位均无重叠，且 GetCanvasNodePlacement 返回最新坐标尺寸与分组
	textNode, err := f.projects.CreateCanvasNodeWithTextAuto(f.ctx, proj.ID, "hello world", first.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if textNode.Node.Type != "text" || textNode.Node.TextBody != "hello world" {
		t.Fatalf("textNode = %+v", textNode)
	}
	wired, err := f.projects.CreateCanvasNodeWithReferencesAuto(f.ctx, proj.ID, "video", []string{first.Node.ID}, textNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(wired.ConnectedSourceIDs) != 1 || wired.ConnectedSourceIDs[0] != first.Node.ID {
		t.Fatalf("wired = %+v", wired)
	}
	placement, found, err := f.projects.GetCanvasNodePlacement(f.ctx, proj.ID, wired.Node.Node.ID)
	if err != nil || !found || placement.X != wired.Node.X || placement.Y != wired.Node.Y || placement.Width != wired.Node.Width {
		t.Fatalf("placement = (%+v, found=%v, err=%v)", placement, found, err)
	}
}

func TestAutoNodePlacementGridWrapsAfterFourColumns(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "网格换行落位")
	if err != nil {
		t.Fatal(err)
	}

	const count = 6
	nodes := make([]project.CanvasNode, 0, count)
	for range count {
		created, err := f.projects.CreateCanvasNodeAuto(f.ctx, proj.ID, "image", "")
		if err != nil {
			t.Fatal(err)
		}
		nodes = append(nodes, created)
	}

	stepX := 224.0 + 36.0
	stepY := 126.0 + 24.0
	want := [][2]float64{
		{0, 0},
		{stepX, 0},
		{2 * stepX, 0},
		{3 * stepX, 0},
		{0, stepY},
		{stepX, stepY},
	}
	for i, w := range want {
		if nodes[i].X != w[0] || nodes[i].Y != w[1] {
			t.Fatalf("nodes[%d] = (%v,%v), want (%v,%v)", i, nodes[i].X, nodes[i].Y, w[0], w[1])
		}
	}

	for i := range nodes {
		a := nodes[i]
		for j := i + 1; j < len(nodes); j++ {
			b := nodes[j]
			overlaps := a.X < b.X+b.Width && a.X+a.Width > b.X && a.Y < b.Y+b.Height && a.Y+a.Height > b.Y
			if overlaps {
				t.Fatalf("nodes[%d] (%v,%v %vx%v) overlaps nodes[%d] (%v,%v %vx%v)",
					i, a.X, a.Y, a.Width, a.Height, j, b.X, b.Y, b.Width, b.Height)
			}
		}
	}
}
