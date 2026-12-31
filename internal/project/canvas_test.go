package project_test

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func assertSummaryFromService(t *testing.T, f *projectFixture, projectID string, nodeCount, assetCount int, coverURL, coverKind string) {
	t.Helper()
	detail, err := f.projects.GetProject(f.ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	assertProjectSummary(t, detail, nodeCount, assetCount, coverURL, coverKind)
	listed, err := f.projects.ListProjects(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range listed {
		if r.ID == projectID {
			assertProjectSummary(t, r, nodeCount, assetCount, coverURL, coverKind)
			return
		}
	}
	t.Fatalf("project %s missing from list", projectID)
}

func TestProjectSummariesIncludeMediaCountsAndCovers(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	mediaDir := t.TempDir()
	videoPath := filepath.Join(mediaDir, "cover.mp4")
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c", "mpeg4", videoPath).CombinedOutput(); err != nil {
		t.Fatalf("sample video: %v %s", err, out)
	}
	audioPath := filepath.Join(mediaDir, "cover.wav")
	if err := os.WriteFile(audioPath, testkit.MinimalWAV(), 0o600); err != nil {
		t.Fatal(err)
	}
	importMedia := func(projectID, path string) asset.Asset {
		t.Helper()
		rec, err := f.assets.ImportMediaFile(f.ctx, projectID, path)
		if err != nil {
			t.Fatal(err)
		}
		return rec
	}

	mediaProj, err := f.projects.CreateProject(f.ctx, "媒体封面")
	if err != nil {
		t.Fatal(err)
	}
	textN, err := f.projects.CreateCanvasNode(f.ctx, mediaProj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	videoN, err := f.projects.CreateCanvasNode(f.ctx, mediaProj.ID, "video", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	imgN, err := f.projects.CreateCanvasNode(f.ctx, mediaProj.ID, "image", 480, 0)
	if err != nil {
		t.Fatal(err)
	}
	img2N, err := f.projects.CreateCanvasNode(f.ctx, mediaProj.ID, "image", 720, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, textN.Node.ID, "旁白"); err != nil {
		t.Fatal(err)
	}
	imgA := f.importPNG(t, mediaProj.ID, "cover.png", 8, 8)
	img2A := f.importPNG(t, mediaProj.ID, "cover2.png", 8, 8)
	vidA := importMedia(mediaProj.ID, videoPath)
	importMedia(mediaProj.ID, audioPath)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, videoN.Node.ID, vidA.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, imgN.Node.ID, imgA.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, img2N.Node.ID, img2A.ID); err != nil {
		t.Fatal(err)
	}

	videoProj, err := f.projects.CreateProject(f.ctx, "视频封面")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.projects.CreateCanvasNode(f.ctx, videoProj.ID, "image", 0, 0); err != nil {
		t.Fatal(err)
	}
	vcNode, err := f.projects.CreateCanvasNode(f.ctx, videoProj.ID, "video", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	f.importPNG(t, videoProj.ID, "unused.png", 8, 8)
	vcAsset := importMedia(videoProj.ID, videoPath)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, vcNode.Node.ID, vcAsset.ID); err != nil {
		t.Fatal(err)
	}

	assetProj, err := f.projects.CreateProject(f.ctx, "独立素材封面")
	if err != nil {
		t.Fatal(err)
	}
	atNode, err := f.projects.CreateCanvasNode(f.ctx, assetProj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, atNode.Node.ID, "没有媒体节点"); err != nil {
		t.Fatal(err)
	}
	fbImg := f.importPNG(t, assetProj.ID, "fb.png", 8, 8)
	importMedia(assetProj.ID, videoPath)
	importMedia(assetProj.ID, audioPath)

	emptyProj, _ := f.projects.CreateProject(f.ctx, "空项目")
	assertProjectSummary(t, emptyProj, 0, 0, "", "")

	for _, w := range []struct {
		id         string
		nodes, ast int
		url, kind  string
	}{
		{mediaProj.ID, 4, 4, imgA.MediaURL, "image"},
		{videoProj.ID, 2, 2, vcAsset.MediaURL, "video"},
		{assetProj.ID, 1, 3, fbImg.MediaURL, "image"},
		{emptyProj.ID, 0, 0, "", ""},
	} {
		assertSummaryFromService(t, f, w.id, w.nodes, w.ast, w.url, w.kind)
	}

	if err := f.projects.UpdateNodePositions(f.ctx, mediaProj.ID, []project.Position{
		{ID: imgN.Node.ID, X: 480, Y: 0, ZIndex: 7},
		{ID: img2N.Node.ID, X: 720, Y: 0, ZIndex: 7},
	}); err != nil {
		t.Fatal(err)
	}
	assertSummaryFromService(t, f, mediaProj.ID, 4, 4, imgA.MediaURL, "image")

	if err := f.projects.UpdateNodePositions(f.ctx, mediaProj.ID, []project.Position{
		{ID: imgN.Node.ID, X: 480, Y: 0, ZIndex: 7},
		{ID: img2N.Node.ID, X: 720, Y: 0, ZIndex: 0},
	}); err != nil {
		t.Fatal(err)
	}
	assertSummaryFromService(t, f, mediaProj.ID, 4, 4, img2A.MediaURL, "image")

	renamed, err := f.projects.RenameProject(f.ctx, mediaProj.ID, "媒体封面更新")
	if err != nil {
		t.Fatal(err)
	}
	assertProjectSummary(t, renamed, 4, 4, img2A.MediaURL, "image")
	if upd, err := f.projects.UpdateViewport(f.ctx, mediaProj.ID, project.Viewport{X: 12, Y: -8, Zoom: 1.25}); err != nil ||
		upd.Viewport != (project.Viewport{X: 12, Y: -8, Zoom: 1.25}) {
		t.Fatalf("viewport = %+v, err=%v", upd, err)
	}
}

func TestProjectSummaryExposesCoverThumbnailForNodeAndAssetFallback(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)

	nodeProject, err := f.projects.CreateProject(f.ctx, "节点缩略图")
	if err != nil {
		t.Fatal(err)
	}
	nodeValue, err := f.projects.CreateCanvasNode(f.ctx, nodeProject.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	nodeAsset := f.importPNG(t, nodeProject.ID, "node-cover.png", 640, 360)
	if nodeAsset.ThumbnailURL == "" {
		t.Fatal("node cover image should expose a thumbnail URL")
	}
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, nodeValue.Node.ID, nodeAsset.ID); err != nil {
		t.Fatal(err)
	}

	fallbackProject, err := f.projects.CreateProject(f.ctx, "素材兜底缩略图")
	if err != nil {
		t.Fatal(err)
	}
	fallbackAsset := f.importPNG(t, fallbackProject.ID, "project-cover.png", 640, 360)
	if fallbackAsset.ThumbnailURL == "" {
		t.Fatal("fallback cover image should expose a thumbnail URL")
	}

	for _, want := range []struct {
		projectID string
		mediaURL  string
		thumbURL  string
	}{
		{nodeProject.ID, nodeAsset.MediaURL, nodeAsset.ThumbnailURL},
		{fallbackProject.ID, fallbackAsset.MediaURL, fallbackAsset.ThumbnailURL},
	} {
		detail, err := f.projects.GetProject(f.ctx, want.projectID)
		if err != nil {
			t.Fatal(err)
		}
		if detail.CoverMediaURL != want.mediaURL || detail.CoverThumbnailURL != want.thumbURL {
			t.Fatalf("GetProject cover = (%q, %q), want (%q, %q)",
				detail.CoverMediaURL, detail.CoverThumbnailURL, want.mediaURL, want.thumbURL)
		}
		listed, err := f.projects.ListProjects(f.ctx)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, candidate := range listed {
			if candidate.ID != want.projectID {
				continue
			}
			found = true
			if candidate.CoverMediaURL != want.mediaURL || candidate.CoverThumbnailURL != want.thumbURL {
				t.Fatalf("ListProjects cover = (%q, %q), want (%q, %q)",
					candidate.CoverMediaURL, candidate.CoverThumbnailURL, want.mediaURL, want.thumbURL)
			}
		}
		if !found {
			t.Fatalf("project %s missing from list", want.projectID)
		}
	}
}

func TestProjectSummariesWithoutCanvasOrder(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	created, err := f.projects.CreateProject(f.ctx, "未迁移画布")
	if err != nil {
		t.Fatal(err)
	}
	var n node.Node
	if err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		var stmts []sqlite.Statement
		var opErr error
		n, stmts, opErr = f.nodes.PrepareNewNodeStatements(ctx, created.ID, "image")
		if opErr != nil {
			return opErr
		}
		_, opErr = f.store.Transaction(ctx, stmts)
		return opErr
	}); err != nil {
		t.Fatal(err)
	}
	img := f.importPNG(t, created.ID, "no-canvas.png", 8, 8)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, n.ID, img.ID); err != nil {
		t.Fatal(err)
	}
	assertSummaryFromService(t, f, created.ID, 1, 1, img.MediaURL, "image")
}

func TestCanvasRestoreAndBatchRollback(t *testing.T) {
	t.Parallel()
	t.Run("restore_single_text_node", func(t *testing.T) {
		t.Parallel()
		f := newProjectFixture(t)
		pr, _ := f.projects.CreateProject(f.ctx, "画布")
		v, err := f.projects.CreateCanvasNode(f.ctx, pr.ID, "text", 10, 20)
		if err != nil || v.Width != 224 || v.Height != 0 {
			t.Fatalf("create = %#v, err=%v", v, err)
		}
		if _, err := f.nodes.UpdateTextNodeBody(f.ctx, v.Node.ID, "剧本"); err != nil {
			t.Fatal(err)
		}
		canvas, err := f.projects.GetCanvas(f.ctx, pr.ID)
		if err != nil {
			t.Fatal(err)
		}
		v = canvas.Nodes[0]
		if v.Node.TextBody != "" {
			t.Fatal("summary loaded body")
		}
		v.Node, err = f.nodes.GetNode(f.ctx, v.Node.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.projects.DeleteCanvasSelection(f.ctx, pr.ID, []string{v.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		if _, err := f.assets.GetAsset(f.ctx, v.Node.CurrentAssetID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.projects.RestoreCanvasNodesWithOptions(f.ctx, pr.ID, canvasSnapshot(v), node.RestoreNodesOptions{}); err != nil {
			t.Fatal(err)
		}
		canvas, _ = f.projects.GetCanvas(f.ctx, pr.ID)
		restored, _ := f.nodes.GetNode(f.ctx, v.Node.ID)
		if len(canvas.Nodes) != 1 || canvas.Nodes[0].X != 10 || restored.TextBody != "剧本" {
			t.Fatalf("restored = %#v / %#v", canvas.Nodes, restored)
		}
	})

	t.Run("batch_rollback_on_triggers_and_duplicates", func(t *testing.T) {
		t.Parallel()
		f := newProjectFixture(t)
		rec, _ := f.projects.CreateProject(f.ctx, "atomic")
		chg := testkit.NewChangeRecorder(t, f.changes)

		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "CREATE TRIGGER reject_layout BEFORE INSERT ON canvas_nodes BEGIN SELECT RAISE(ABORT,'layout rejected'); END"}}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.projects.CreateCanvasNode(f.ctx, rec.ID, "text", 0, 0); err == nil {
			t.Fatal("expected layout failure")
		}
		if count := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes WHERE project_id=?", rec.ID); count != 0 || len(chg.Snapshot()) != 0 {
			t.Fatalf("rolled back create leaked nodes=%d events=%v", count, chg.Snapshot())
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "DROP TRIGGER reject_layout"}}); err != nil {
			t.Fatal(err)
		}

		first, err := f.projects.CreateCanvasNode(f.ctx, rec.ID, "text", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		second, err := f.projects.CreateCanvasNode(f.ctx, rec.ID, "image", 1, 1)
		if err != nil {
			t.Fatal(err)
		}
		chg.Reset()
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "CREATE TRIGGER reject_delete BEFORE DELETE ON nodes WHEN OLD.type='image' BEGIN SELECT RAISE(ABORT,'delete rejected'); END"}}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.projects.DeleteCanvasSelection(f.ctx, rec.ID, []string{first.Node.ID, second.Node.ID}, nil); err == nil {
			t.Fatal("expected delete failure")
		}
		if canvas, _ := f.projects.GetCanvas(f.ctx, rec.ID); len(canvas.Nodes) != 2 || len(chg.Snapshot()) != 0 {
			t.Fatalf("rolled back delete leaked: nodes=%d events=%v", len(canvas.Nodes), chg.Snapshot())
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "DROP TRIGGER reject_delete"}}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.projects.DeleteCanvasSelection(f.ctx, rec.ID, []string{first.Node.ID, second.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}

		chg.Reset()
		if _, err := f.projects.RestoreCanvasNodesWithOptions(f.ctx, rec.ID, canvasSnapshot(first, second, first), node.RestoreNodesOptions{}); err == nil {
			t.Fatal("expected duplicate restore failure")
		}
		if canvas, _ := f.projects.GetCanvas(f.ctx, rec.ID); len(canvas.Nodes) != 0 || len(chg.Snapshot()) != 0 {
			t.Fatalf("rolled back restore leaked: nodes=%d events=%v", len(canvas.Nodes), chg.Snapshot())
		}
	})
}

func TestCanvasReferencesAndDownstreamCascades(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	rec, err := f.projects.CreateProject(f.ctx, "references")
	if err != nil {
		t.Fatal(err)
	}
	src, err := f.projects.CreateCanvasNode(f.ctx, rec.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	mid, err := f.projects.CreateCanvasNode(f.ctx, rec.ID, "image", 320, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.projects.CreateCanvasNode(f.ctx, rec.ID, "video", 640, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, src.Node.ID, mid.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, mid.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}

	updated, err := f.nodes.UpdateTextNodeBody(f.ctx, src.Node.ID, "latest")
	if err != nil {
		t.Fatal(err)
	}
	canvas, err := f.projects.GetCanvas(f.ctx, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canvas.Nodes[1].Node.NodeReferences) != 1 || canvas.Nodes[1].Node.NodeReferences[0].CurrentAssetID != updated.CurrentAssetID ||
		len(canvas.Nodes[2].Node.NodeReferences) != 1 || canvas.Nodes[2].Node.NodeReferences[0].SourceNodeID != mid.Node.ID {
		t.Fatalf("canvas refs = %#v", canvas.Nodes)
	}

	f.reopen(t)
	canvas, _ = f.projects.GetCanvas(f.ctx, rec.ID)
	if len(canvas.Nodes[1].Node.NodeReferences) != 1 {
		t.Fatalf("reopened refs = %#v", canvas.Nodes[1].Node.NodeReferences)
	}
	chg := testkit.NewChangeRecorder(t, f.changes)
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, rec.ID, []string{src.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if detail, _ := f.nodes.GetNode(f.ctx, mid.Node.ID); len(detail.NodeReferences) != 0 {
		t.Fatalf("downstream refs after delete = %#v", detail.NodeReferences)
	}
	if config, _ := f.nodes.GetNodeConfig(f.ctx, mid.Node.ID); config.Revision != 2 || len(config.References) != 0 {
		t.Fatalf("downstream config after batch delete = %#v", config)
	}
	wantChg := platform.Change{Resource: platform.NodeResource, ID: mid.Node.ID, Kind: "updated"}
	if !slices.ContainsFunc(chg.Snapshot(), func(event platform.Change) bool {
		return event.Resource == wantChg.Resource && event.ID == wantChg.ID && event.Kind == wantChg.Kind && event.Revision > 0
	}) {
		t.Fatalf("missing downstream update change in %#v", chg.Snapshot())
	}

	if _, err := f.projects.RestoreCanvasNodesWithOptions(f.ctx, rec.ID, canvasSnapshot(canvas.Nodes[:1]...), node.RestoreNodesOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, src.Node.ID, mid.Node.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, rec.ID, []string{src.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if detail, _ := f.nodes.GetNode(f.ctx, mid.Node.ID); len(detail.NodeReferences) != 0 {
		t.Fatalf("downstream refs after DeleteCanvasSelection = %#v", detail.NodeReferences)
	}
}

func TestCanvasZIndexOrderReopenAndRestore(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	rec, _ := f.projects.CreateProject(f.ctx, "stacking")
	created := make([]project.CanvasNode, 0, 3)
	ids := make([]string, 0, 3)
	for i, kind := range []string{"text", "image", "video"} {
		cn, err := f.projects.CreateCanvasNode(f.ctx, rec.ID, kind, float64(i*100), float64(i*10))
		if err != nil || cn.ZIndex != i+1 {
			t.Fatalf("create[%d] = %#v, err=%v", i, cn, err)
		}
		created = append(created, cn)
		ids = append(ids, cn.Node.ID)
	}
	canvas, _ := f.projects.GetCanvas(f.ctx, rec.ID)
	assertCanvasOrder(t, canvas, ids, []int{1, 2, 3})

	chg := testkit.NewChangeRecorder(t, f.changes)
	reordered := []string{created[2].Node.ID, created[1].Node.ID, created[0].Node.ID}
	if err := f.projects.UpdateNodePositions(f.ctx, rec.ID, []project.Position{
		{ID: reordered[0], X: 300, Y: 30, ZIndex: 1},
		{ID: reordered[1], X: 200, Y: 20, ZIndex: 2},
		{ID: reordered[2], X: 100, Y: 10, ZIndex: 3},
	}); err != nil {
		t.Fatal(err)
	}
	events := chg.Snapshot()
	if len(events) != 1 || events[0].Resource != platform.CanvasLayoutResource || events[0].ID != rec.ID ||
		events[0].Layout == nil || !slices.Equal(events[0].Layout.NodeIDs, reordered) {
		t.Fatalf("position events = %#v", events)
	}
	pos, _ := f.projects.GetCanvasPositions(f.ctx, rec.ID, []string{reordered[0], "missing", reordered[0]})
	if want := (project.Position{ID: reordered[0], X: 300, Y: 30, ZIndex: 1}); !slices.Equal(pos, []project.Position{want}) {
		t.Fatalf("positions = %#v", pos)
	}
	if otherPos, err := f.projects.GetCanvasPositions(f.ctx, "other", reordered); err != nil || len(otherPos) != 0 {
		t.Fatalf("other project positions = %#v, %v", otherPos, err)
	}

	f.reopen(t)
	canvas, _ = f.projects.GetCanvas(f.ctx, rec.ID)
	assertCanvasOrder(t, canvas, reordered, []int{1, 2, 3})
	for i, v := range canvas.Nodes {
		if v.X != float64(300-i*100) || v.Y != float64(30-i*10) {
			t.Fatalf("node %d pos = (%v, %v)", i, v.X, v.Y)
		}
	}

	// Delete and restore preserves non-contiguous z-index ordering.
	if err := f.projects.UpdateNodePositions(f.ctx, rec.ID, []project.Position{
		{ID: created[0].Node.ID, X: 10, Y: 10, ZIndex: 30},
		{ID: created[1].Node.ID, X: 20, Y: 20, ZIndex: 10},
		{ID: created[2].Node.ID, X: 30, Y: 30, ZIndex: 20},
	}); err != nil {
		t.Fatal(err)
	}
	snap, err := f.projects.GetCanvas(f.ctx, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	wantOrder := []string{snap.Nodes[0].Node.ID, snap.Nodes[1].Node.ID, snap.Nodes[2].Node.ID}
	assertCanvasOrder(t, snap, wantOrder, []int{10, 20, 30})
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, rec.ID, ids, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := f.projects.RestoreCanvasNodesWithOptions(f.ctx, rec.ID, canvasSnapshot(snap.Nodes[2], snap.Nodes[1], snap.Nodes[0]), node.RestoreNodesOptions{}); err != nil {
		t.Fatal(err)
	}
	canvas, err = f.projects.GetCanvas(f.ctx, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	assertCanvasOrder(t, canvas, wantOrder, []int{10, 20, 30})
}
