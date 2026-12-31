package project_test

import (
	"math"
	"testing"

	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func assertInvalidCanvasLayout(t *testing.T, label string, err error) {
	t.Helper()
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != "invalid_canvas_layout" {
		t.Fatalf("%s: err = %v, want AppError code %q", label, err, "invalid_canvas_layout")
	}
}

func TestDefaultCanvasNodeDimensionsByKindAcrossCreationEntries(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	f.attachLibraryReaders()
	proj, err := f.projects.CreateProject(f.ctx, "默认尺寸")
	if err != nil {
		t.Fatal(err)
	}

	wantByKind := map[string][2]float64{
		"image": {224, 126},
		"video": {224, 126},
		"audio": {224, 64},
		"text":  {224, 0},
	}
	for kind, want := range wantByKind {
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, kind, 10, 20)
		if err != nil {
			t.Fatalf("CreateCanvasNode(%s): %v", kind, err)
		}
		if created.Width != want[0] || created.Height != want[1] {
			t.Fatalf("CreateCanvasNode(%s) size = (%v, %v), want (%v, %v)", kind, created.Width, created.Height, want[0], want[1])
		}
	}

	img := f.importPNG(t, proj.ID, "sample.png", 16, 9)
	fromAsset, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, img.ID, 30, 40)
	if err != nil || fromAsset.Width != 224 || fromAsset.Height != 126 {
		t.Fatalf("CreateCanvasNodeFromAsset = %#v, err=%v", fromAsset, err)
	}

	withText, err := f.projects.CreateCanvasNodeWithText(f.ctx, proj.ID, "正文", 50, 60)
	if err != nil || withText.Width != 224 || withText.Height != 0 {
		t.Fatalf("CreateCanvasNodeWithText = %#v, err=%v", withText, err)
	}

	fromFile, err := f.projects.CreateCanvasNodeFromMediaFile(f.ctx, proj.ID, testkit.WritePNG(t, "", "file.png", 10, 10), 70, 80)
	if err != nil || fromFile.Width != 224 || fromFile.Height != 126 {
		t.Fatalf("CreateCanvasNodeFromMediaFile = %#v, err=%v", fromFile, err)
	}
}

func TestUpdateNodeLayoutValidationZeroSideEffectsAndRestore(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "布局更新")
	if err != nil {
		t.Fatal(err)
	}
	other, err := f.projects.CreateProject(f.ctx, "其他项目")
	if err != nil {
		t.Fatal(err)
	}
	imgNode, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	vidNode, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "video", 30, 40)
	if err != nil {
		t.Fatal(err)
	}
	audNode, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "audio", 50, 60)
	if err != nil {
		t.Fatal(err)
	}
	txtNode, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 70, 80)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.projects.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: imgNode.Node.ID, X: 10, Y: 20, ZIndex: 42},
	}); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name   string
		layout project.NodeLayoutUpdate
	}{
		{"nan_x", project.NodeLayoutUpdate{ID: imgNode.Node.ID, X: math.NaN(), Y: 20, Width: 224, Height: 126}},
		{"inf_width", project.NodeLayoutUpdate{ID: imgNode.Node.ID, X: 10, Y: 20, Width: math.Inf(1), Height: 126}},
		{"image_too_narrow", project.NodeLayoutUpdate{ID: imgNode.Node.ID, X: 10, Y: 20, Width: 159.9, Height: 90}},
		{"image_too_wide", project.NodeLayoutUpdate{ID: imgNode.Node.ID, X: 10, Y: 20, Width: 1200.1, Height: 675}},
		{"image_zero_height", project.NodeLayoutUpdate{ID: imgNode.Node.ID, X: 10, Y: 20, Width: 224, Height: 0}},
		{"video_neg_height", project.NodeLayoutUpdate{ID: vidNode.Node.ID, X: 30, Y: 40, Width: 224, Height: -1}},
		{"audio_too_narrow", project.NodeLayoutUpdate{ID: audNode.Node.ID, X: 50, Y: 60, Width: 179.9, Height: 64}},
		{"audio_wrong_height", project.NodeLayoutUpdate{ID: audNode.Node.ID, X: 50, Y: 60, Width: 240, Height: 88}},
		{"text_too_narrow", project.NodeLayoutUpdate{ID: txtNode.Node.ID, X: 70, Y: 80, Width: 159, Height: 0}},
		{"text_invalid_explicit_low", project.NodeLayoutUpdate{ID: txtNode.Node.ID, X: 70, Y: 80, Width: 240, Height: 125}},
		{"text_invalid_explicit_high", project.NodeLayoutUpdate{ID: txtNode.Node.ID, X: 70, Y: 80, Width: 240, Height: 961}},
	} {
		err := f.projects.UpdateNodeLayout(f.ctx, proj.ID, tc.layout)
		assertInvalidCanvasLayout(t, tc.name, err)
	}

	recorder := testkit.NewChangeRecorder(t, f.changes)
	projectBefore, err := f.projects.GetProject(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}

	// 目标缺失与值无变化均零副作用：不写库、不推进 updated_at、不发事件
	if before, after, changed, err := f.projects.UpdateNodeLayoutCaptured(f.ctx, proj.ID, project.NodeLayoutUpdate{
		ID: "missing-node", X: 1, Y: 2, Width: 300, Height: 168.75,
	}); err != nil || changed || before != (project.NodeLayoutUpdate{}) || after != (project.NodeLayoutUpdate{}) {
		t.Fatalf("missing node = (%#v, %#v, %v, %v)", before, after, changed, err)
	}
	if _, _, changed, err := f.projects.UpdateNodeLayoutCaptured(f.ctx, proj.ID, project.NodeLayoutUpdate{
		ID: imgNode.Node.ID, X: 10, Y: 20, Width: 224, Height: 126,
	}); err != nil || changed {
		t.Fatalf("no-op layout = changed=%v err=%v", changed, err)
	}
	if afterNoOp, err := f.projects.GetProject(f.ctx, proj.ID); err != nil || afterNoOp.UpdatedAt != projectBefore.UpdatedAt {
		t.Fatalf("updated_at changed on no-op: before=%d after=%d err=%v", projectBefore.UpdatedAt, afterNoOp.UpdatedAt, err)
	}
	if events := recorder.Snapshot(); len(events) != 0 {
		t.Fatalf("unexpected events on no-op: %#v", events)
	}

	// 极端宽高比（如 1600×160 缩至 160 宽时高 16）与正常放大均放行，且 z_index 保持 42 不变
	target := project.NodeLayoutUpdate{ID: imgNode.Node.ID, X: -40, Y: -15, Width: 360, Height: 202.5}
	before, after, changed, err := f.projects.UpdateNodeLayoutCaptured(f.ctx, proj.ID, target)
	if err != nil || !changed {
		t.Fatalf("UpdateNodeLayoutCaptured = changed=%v err=%v", changed, err)
	}
	wantBefore := project.NodeLayoutUpdate{ID: imgNode.Node.ID, X: 10, Y: 20, Width: 224, Height: 126}
	if before != wantBefore || after != target {
		t.Fatalf("captured = (before=%#v, after=%#v), want (before=%#v, after=%#v)", before, after, wantBefore, target)
	}
	events := recorder.Snapshot()
	if len(events) != 1 || events[0].Resource != platform.CanvasLayoutResource ||
		events[0].ID != proj.ID || events[0].Kind != "updated" ||
		events[0].Layout == nil || len(events[0].Layout.NodeIDs) != 1 || events[0].Layout.NodeIDs[0] != imgNode.Node.ID {
		t.Fatalf("events after resize = %#v", events)
	}

	layouts, err := f.projects.GetCanvasLayouts(f.ctx, proj.ID, []string{imgNode.Node.ID, "missing", imgNode.Node.ID})
	if err != nil || len(layouts) != 1 {
		t.Fatalf("GetCanvasLayouts = %#v, err=%v", layouts, err)
	}
	wantLayout := project.NodeLayout{ID: imgNode.Node.ID, X: -40, Y: -15, Width: 360, Height: 202.5, ZIndex: 42}
	if layouts[0] != wantLayout {
		t.Fatalf("layout = %#v, want %#v", layouts[0], wantLayout)
	}
	if otherLayouts, err := f.projects.GetCanvasLayouts(f.ctx, other.ID, []string{imgNode.Node.ID}); err != nil || len(otherLayouts) != 0 {
		t.Fatalf("other project layouts = %#v, err=%v", otherLayouts, err)
	}

	// 恢复路径兼容跨类型切换遗留高度（例如 text 节点恢复历史 height=64），仍拦截非有限/非正宽/负高
	if _, _, changed, err := f.projects.RestoreNodeLayoutCaptured(f.ctx, proj.ID, project.NodeLayoutUpdate{
		ID: txtNode.Node.ID, X: 70, Y: 80, Width: 260, Height: 64,
	}); err != nil || !changed {
		t.Fatalf("RestoreNodeLayoutCaptured cross-type height=64: changed=%v err=%v", changed, err)
	}
	for _, bad := range []project.NodeLayoutUpdate{
		{ID: txtNode.Node.ID, X: 0, Y: 0, Width: 0, Height: 126},
		{ID: txtNode.Node.ID, X: 0, Y: 0, Width: 224, Height: -1},
		{ID: txtNode.Node.ID, X: math.NaN(), Y: 0, Width: 224, Height: 126},
	} {
		_, _, _, err := f.projects.RestoreNodeLayoutCaptured(f.ctx, proj.ID, bad)
		assertInvalidCanvasLayout(t, "restore_bad", err)
	}

	// 选区删除/恢复保留自定义尺寸
	snap, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{imgNode.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.projects.RestoreCanvasNodesWithOptions(f.ctx, proj.ID, snap, node.RestoreNodesOptions{}); err != nil {
		t.Fatal(err)
	}
	restoredLayouts, err := f.projects.GetCanvasLayouts(f.ctx, proj.ID, []string{imgNode.Node.ID})
	if err != nil || len(restoredLayouts) != 1 || restoredLayouts[0] != wantLayout {
		t.Fatalf("restored layout = %#v, want %#v, err=%v", restoredLayouts, wantLayout, err)
	}
}
