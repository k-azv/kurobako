package node_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestImageMediaMetadataReuseAndReopen(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	temp := t.TempDir()
	dbPath, mediaRoot := filepath.Join(temp, "media.db"), filepath.Join(temp, "media")
	openStack := func() (*platform.Store, *platform.MediaServer, *asset.Service, *node.Service, *project.Service) {
		store := testkit.OpenStoreAt(t, dbPath, allNodeMigrations()...)
		media, err := platform.NewMediaServer(mediaRoot)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = media.Close() })
		changes := testkit.NewChanges(t)
		assets := asset.New(store, changes, media)
		nodes := node.New(store, assets, changes, newTestGeneration(t))
		assets.RegisterUsageChecker(nodes)
		projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
		return store, media, assets, nodes, projects
	}
	store, media, assets, nodes, projects := openStack()
	proj, _ := projects.CreateProject(ctx, "图片素材")
	src, _ := projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	peer, _ := projects.CreateCanvasNode(ctx, proj.ID, "image", 300, 0)
	target, _ := projects.CreateCanvasNode(ctx, proj.ID, "video", 600, 0)

	pngData := testkit.PNG(11, 5)
	imgAsset := importTestImage(t, assets, proj.ID, "shared.png", 11, 5)
	if _, err := nodes.FillEmptyNodeFromAsset(ctx, src.Node.ID, imgAsset.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := nodes.FillEmptyNodeFromAsset(ctx, peer.Node.ID, imgAsset.ID); err != nil {
		t.Fatal(err)
	}
	_ = nodes.AddNodeReference(ctx, src.Node.ID, target.Node.ID)

	detail, _ := nodes.GetNode(ctx, src.Node.ID)
	if detail.Media == nil || detail.Media.Width != 11 || detail.Media.Height != 5 ||
		detail.Media.Name != "shared.png" || detail.Media.MediaURL == "" {
		t.Fatalf("image node detail = %#v", detail)
	}
	canvasBefore, err := projects.GetCanvas(ctx, proj.ID)
	if err != nil || len(canvasBefore.Nodes) != 3 ||
		canvasBefore.Nodes[0].Node.Media.MediaURL != canvasBefore.Nodes[1].Node.Media.MediaURL ||
		canvasBefore.Nodes[0].Node.CurrentAssetID != canvasBefore.Nodes[1].Node.CurrentAssetID {
		t.Fatalf("canvas reuse mismatch = %#v, err=%v", canvasBefore, err)
	}
	var targetSum *node.Node
	for i := range canvasBefore.Nodes {
		if canvasBefore.Nodes[i].Node.ID == target.Node.ID {
			targetSum = &canvasBefore.Nodes[i].Node
		}
	}
	targetDetail, _ := nodes.GetNode(ctx, target.Node.ID)
	if targetSum == nil || len(targetSum.NodeReferences) != 1 ||
		targetSum.NodeReferences[0].SourceMedia.MediaURL != canvasBefore.Nodes[0].Node.Media.MediaURL ||
		len(targetDetail.NodeReferences) != 1 || targetDetail.NodeReferences[0].SourceMedia.MediaURL != detail.Media.MediaURL {
		t.Fatalf("reference media = %#v / %#v", targetSum, targetDetail.NodeReferences)
	}
	if entries, _ := os.ReadDir(mediaRoot); len(entries) != 1 {
		t.Fatalf("managed files = %d, want 1", len(entries))
	}

	_ = store.Close()
	_ = media.Close()
	_, _, assets, _, projects = openStack()
	canvas, err := projects.GetCanvas(ctx, proj.ID)
	if err != nil || len(canvas.Nodes) != 3 || canvas.Nodes[0].Node.Media == nil ||
		canvas.Nodes[0].Node.Media.Width != 11 || canvas.Nodes[0].Node.Media.Height != 5 {
		t.Fatalf("reopened canvas = %#v, err=%v", canvas, err)
	}
	resp, err := http.Get(canvas.Nodes[0].Node.Media.MediaURL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !bytes.Equal(body, pngData) {
		t.Fatalf("reopened preview = %d %d bytes", resp.StatusCode, len(body))
	}
	_, _ = projects.DeleteCanvasSelection(ctx, proj.ID, []string{src.Node.ID, peer.Node.ID}, nil)
	if _, err := assets.GetAsset(ctx, imgAsset.ID); err != nil {
		t.Fatalf("asset disappeared with nodes: %v", err)
	}
	if err := assets.DeleteAsset(ctx, imgAsset.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(mediaRoot, filepath.FromSlash(imgAsset.RelativePath))); !os.IsNotExist(err) {
		t.Fatalf("managed file remains: %v", err)
	}
}

func TestAudioContentReuseAndReference(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	path := filepath.Join(t.TempDir(), "sample.wav")
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", path).CombinedOutput(); err != nil {
		t.Fatalf("%s %v", out, err)
	}
	rec, err := assets.ImportMediaFile(ctx, "project", path)
	if err != nil {
		t.Fatal(err)
	}
	src, _ := nodes.CreateNodeForTest(ctx, "project", "audio")
	peer, _ := nodes.CreateNodeForTest(ctx, "project", "audio")
	target, _ := nodes.CreateNodeForTest(ctx, "project", "video")
	for _, id := range []string{src.ID, peer.ID} {
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, id, rec.ID); err != nil {
			t.Fatal(err)
		}
	}
	_ = nodes.AddNodeReference(ctx, src.ID, target.ID)
	detail, _ := nodes.GetNode(ctx, target.ID)
	if len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceMedia == nil ||
		detail.NodeReferences[0].SourceMedia.DurationMS != 1000 || detail.NodeReferences[0].SourceMedia.MediaURL != rec.MediaURL {
		t.Fatalf("reference: %#v", detail)
	}
	for _, id := range []string{src.ID, peer.ID} {
		n, err := nodes.GetNode(ctx, id)
		if err != nil || n.CurrentAssetID != rec.ID || n.Media == nil || n.Media.MediaURL != rec.MediaURL {
			t.Fatalf("reuse: %#v, err=%v", n, err)
		}
	}
}

func TestVideoFPSPropagatesToNodeAndReference(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	path := filepath.Join(t.TempDir(), "sample.mp4")
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=24", "-t", "1", "-c:v", "libx264", path).CombinedOutput(); err != nil {
		t.Fatalf("%s %v", out, err)
	}
	rec, err := assets.ImportMediaFile(ctx, "project", path)
	if err != nil {
		t.Fatal(err)
	}
	src, _ := nodes.CreateNodeForTest(ctx, "project", "video")
	target, _ := nodes.CreateNodeForTest(ctx, "project", "video")
	if _, err := nodes.FillEmptyNodeFromAsset(ctx, src.ID, rec.ID); err != nil {
		t.Fatal(err)
	}
	_ = nodes.AddNodeReference(ctx, src.ID, target.ID)
	detail, _ := nodes.GetNode(ctx, target.ID)
	if len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceMedia == nil || detail.NodeReferences[0].SourceMedia.FPS != 24 {
		t.Fatalf("reference fps: %#v", detail.NodeReferences)
	}
	srcDetail, err := nodes.GetNode(ctx, src.ID)
	if err != nil || srcDetail.Media == nil || srcDetail.Media.FPS != 24 {
		t.Fatalf("node fps: %#v, err=%v", srcDetail, err)
	}
}
