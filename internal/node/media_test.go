package node_test

import (
	"bytes"
	"context"
	"github.com/k-azv/kurobako/internal/generation"
	"image"
	"image/png"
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
)

func TestImageMediaMetadataReuseAndReopen(test *testing.T) {
	ctx := context.Background()
	temp := test.TempDir()
	dbPath := filepath.Join(temp, "media.db")
	mediaRoot := filepath.Join(temp, "media")
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		test.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	media, err := platform.NewMediaServer(mediaRoot)
	if err != nil {
		test.Fatal(err)
	}
	defer func() { _ = media.Close() }()
	assets := asset.New(store, changes, media)
	nodes := node.New(store, assets, changes, newTestGeneration(test))
	assets.RegisterUsageChecker(nodes)
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})

	projectRecord, err := projects.CreateProject(ctx, "图片素材")
	if err != nil {
		test.Fatal(err)
	}
	source, err := projects.CreateCanvasNode(ctx, projectRecord.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	peer, err := projects.CreateCanvasNode(ctx, projectRecord.ID, "image", 300, 0)
	if err != nil {
		test.Fatal(err)
	}
	target, err := projects.CreateCanvasNode(ctx, projectRecord.ID, "video", 600, 0)
	if err != nil {
		test.Fatal(err)
	}
	pngData := testPNG(test, 11, 5)
	sourcePath := filepath.Join(test.TempDir(), "shared.png")
	if err := os.WriteFile(sourcePath, pngData, 0o600); err != nil {
		test.Fatal(err)
	}
	imageAsset, err := assets.ImportImageFile(ctx, projectRecord.ID, sourcePath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, source.Node.ID, imageAsset.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, peer.Node.ID, imageAsset.ID); err != nil {
		test.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.Node.ID, target.Node.ID); err != nil {
		test.Fatal(err)
	}

	detail, err := nodes.GetNode(ctx, source.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.Media == nil || detail.Media.Width != 11 || detail.Media.Height != 5 || detail.Media.Name != "shared.png" || detail.Media.MediaURL == "" {
		test.Fatalf("image node detail = %#v", detail)
	}
	summaries, err := nodes.ListProjectNodeSummaries(ctx, projectRecord.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(summaries) != 3 || summaries[0].Media == nil || summaries[1].Media == nil {
		test.Fatalf("summaries = %#v", summaries)
	}
	if summaries[0].Media.MediaURL != summaries[1].Media.MediaURL || summaries[0].CurrentAssetID != summaries[1].CurrentAssetID {
		test.Fatal("two image nodes did not reuse the same asset record and URL")
	}
	var targetSummary *node.Node
	for index := range summaries {
		if summaries[index].ID == target.Node.ID {
			targetSummary = &summaries[index]
			break
		}
	}
	if targetSummary == nil || len(targetSummary.NodeReferences) != 1 ||
		targetSummary.NodeReferences[0].SourceMedia == nil ||
		targetSummary.NodeReferences[0].SourceMedia.MediaURL != summaries[0].Media.MediaURL {
		test.Fatalf("summary reference media = %#v", targetSummary)
	}
	targetDetail, err := nodes.GetNode(ctx, target.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(targetDetail.NodeReferences) != 1 || targetDetail.NodeReferences[0].SourceMedia == nil || targetDetail.NodeReferences[0].SourceMedia.MediaURL != detail.Media.MediaURL {
		test.Fatalf("target reference media = %#v", targetDetail.NodeReferences)
	}

	entries, err := os.ReadDir(mediaRoot)
	if err != nil {
		test.Fatal(err)
	}
	if len(entries) != 1 {
		test.Fatalf("managed files = %d, want one file reused by both nodes", len(entries))
	}

	if err := store.Close(); err != nil {
		test.Fatal(err)
	}
	if err := media.Close(); err != nil {
		test.Fatal(err)
	}
	store, err = platform.OpenStore(ctx, dbPath)
	if err != nil {
		test.Fatal(err)
	}
	media, err = platform.NewMediaServer(mediaRoot)
	if err != nil {
		test.Fatal(err)
	}
	changes = platform.NewChanges()
	assets = asset.New(store, changes, media)
	nodes = node.New(store, assets, changes, newTestGeneration(test))
	assets.RegisterUsageChecker(nodes)
	projects = project.New(store, changes, project.Dependencies{Nodes: nodes})

	canvas, err := projects.GetCanvas(ctx, projectRecord.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(canvas.Nodes) != 3 || canvas.Nodes[0].Node.Media == nil || canvas.Nodes[0].Node.Media.Width != 11 || canvas.Nodes[0].Node.Media.Height != 5 {
		test.Fatalf("reopened canvas = %#v", canvas)
	}
	response, err := http.Get(canvas.Nodes[0].Node.Media.MediaURL)
	if err != nil {
		test.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		test.Fatal(err)
	}
	if response.StatusCode != http.StatusOK || !bytes.Equal(body, pngData) {
		test.Fatalf("reopened preview = %d %q", response.StatusCode, body)
	}

	if err := projects.DeleteCanvasNodes(ctx, projectRecord.ID, []string{source.Node.ID, peer.Node.ID}); err != nil {
		test.Fatal(err)
	}
	if _, err := assets.GetAsset(ctx, imageAsset.ID); err != nil {
		test.Fatalf("asset disappeared with its nodes: %v", err)
	}
	if err := assets.DeleteAsset(ctx, imageAsset.ID); err != nil {
		test.Fatal(err)
	}
	managed := filepath.Join(mediaRoot, filepath.FromSlash(imageAsset.RelativePath))
	if _, err := os.Stat(managed); !os.IsNotExist(err) {
		test.Fatalf("managed image remains after asset deletion: %v", err)
	}
}

func testPNG(test *testing.T, width, height int) []byte {
	test.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, width, height))); err != nil {
		test.Fatal(err)
	}
	return buffer.Bytes()
}

func testMediaServer(test *testing.T) *platform.MediaServer {
	test.Helper()
	media, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = media.Close() })
	return media
}

func TestAudioContentReuseAndReference(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "nodes.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, newTestGeneration(test))
	path := filepath.Join(test.TempDir(), "sample.wav")
	if output, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", path).CombinedOutput(); err != nil {
		test.Fatalf("%s %v", output, err)
	}
	record, err := assets.ImportMediaFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	source, err := nodes.CreateNode(ctx, "project", "audio")
	if err != nil {
		test.Fatal(err)
	}
	peer, err := nodes.CreateNode(ctx, "project", "audio")
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	for _, identity := range []string{source.ID, peer.ID} {
		if _, err := nodes.SetNodeContent(ctx, identity, record.ID); err != nil {
			test.Fatal(err)
		}
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	detail, err := nodes.GetNode(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceMedia == nil || detail.NodeReferences[0].SourceMedia.DurationMS != 1000 || detail.NodeReferences[0].SourceMedia.MediaURL != record.MediaURL {
		test.Fatalf("reference: %#v", detail)
	}
	summaries, err := nodes.ListProjectNodeSummaries(ctx, "project")
	if err != nil {
		test.Fatal(err)
	}
	for _, summary := range summaries {
		if summary.Type == "audio" && (summary.CurrentAssetID != record.ID || summary.Media == nil || summary.Media.MediaURL != record.MediaURL) {
			test.Fatalf("reuse: %#v", summary)
		}
	}
}

func TestVideoFPSPropagatesToNodeAndReference(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "video-fps.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, newTestGeneration(test))
	path := filepath.Join(test.TempDir(), "sample.mp4")
	if output, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=24", "-t", "1", "-c:v", "libx264", path).CombinedOutput(); err != nil {
		test.Fatalf("%s %v", output, err)
	}
	record, err := assets.ImportMediaFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	source, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, source.ID, record.ID); err != nil {
		test.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	detail, err := nodes.GetNode(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceMedia == nil || detail.NodeReferences[0].SourceMedia.FPS != 24 {
		test.Fatalf("reference fps: %#v", detail.NodeReferences)
	}
	summaries, err := nodes.ListProjectNodeSummaries(ctx, "project")
	if err != nil {
		test.Fatal(err)
	}
	for _, summary := range summaries {
		if summary.ID == source.ID && (summary.Media == nil || summary.Media.FPS != 24) {
			test.Fatalf("node fps: %#v", summary)
		}
	}
}
