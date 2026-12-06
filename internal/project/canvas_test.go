package project_test

import (
	"bytes"
	"context"
	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"image"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

type testLibraryItemReader struct {
	library *library.Service
}

func (reader testLibraryItemReader) GetLibraryMediaItem(ctx context.Context, id, targetProjectID string) (node.LibraryItemMedia, error) {
	item, err := reader.library.GetAuthorizedMediaItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryItemMedia{}, err
	}
	return node.LibraryItemMedia{
		ID:        item.ID,
		Scope:     item.Scope,
		ProjectID: item.ProjectID,
		Kind:      item.Kind,
		Name:      item.Name,
		BlobID:    item.BlobID,
	}, nil
}

type testLibraryTextItemReader struct {
	library *library.Service
}

func (reader testLibraryTextItemReader) GetLibraryTextItem(ctx context.Context, id, targetProjectID string) (node.LibraryTextItem, error) {
	item, err := reader.library.GetAuthorizedTextItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryTextItem{}, err
	}
	return node.LibraryTextItem{
		ID:        item.ID,
		Scope:     item.Scope,
		ProjectID: item.ProjectID,
		Kind:      item.Kind,
		Name:      item.Name,
		TextBody:  item.TextBody,
	}, nil
}

func TestProjectSummariesIncludeMediaCountsAndCovers(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "project-summaries.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := allMigrations()
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})

	mediaDirectory := test.TempDir()
	imagePath := filepath.Join(mediaDirectory, "cover.png")
	var imageData bytes.Buffer
	if err = png.Encode(&imageData, image.NewRGBA(image.Rect(0, 0, 8, 8))); err != nil {
		test.Fatal(err)
	}
	if err = os.WriteFile(imagePath, imageData.Bytes(), 0o600); err != nil {
		test.Fatal(err)
	}
	videoPath := filepath.Join(mediaDirectory, "cover.mp4")
	if output, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c", "mpeg4", videoPath).CombinedOutput(); err != nil {
		test.Fatalf("sample video: %v %s", err, output)
	}
	audioPath := filepath.Join(mediaDirectory, "cover.wav")
	if output, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", audioPath).CombinedOutput(); err != nil {
		test.Fatalf("sample audio: %v %s", err, output)
	}
	importImage := func(projectID string) asset.Asset {
		test.Helper()
		record, operationErr := assets.ImportImageFile(ctx, projectID, imagePath)
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		return record
	}
	importMedia := func(projectID, path string) asset.Asset {
		test.Helper()
		record, operationErr := assets.ImportMediaFile(ctx, projectID, path)
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		return record
	}

	mediaProject, err := projects.CreateProject(ctx, "媒体封面")
	if err != nil {
		test.Fatal(err)
	}
	textNode, err := projects.CreateCanvasNode(ctx, mediaProject.ID, "text", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	videoNode, err := projects.CreateCanvasNode(ctx, mediaProject.ID, "video", 240, 0)
	if err != nil {
		test.Fatal(err)
	}
	imageNode, err := projects.CreateCanvasNode(ctx, mediaProject.ID, "image", 480, 0)
	if err != nil {
		test.Fatal(err)
	}
	secondImageNode, err := projects.CreateCanvasNode(ctx, mediaProject.ID, "image", 720, 0)
	if err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.UpdateTextNodeBody(ctx, textNode.Node.ID, "旁白"); err != nil {
		test.Fatal(err)
	}
	imageAsset := importImage(mediaProject.ID)
	secondImageAsset := importImage(mediaProject.ID)
	videoAsset := importMedia(mediaProject.ID, videoPath)
	importMedia(mediaProject.ID, audioPath)
	if _, err = nodes.SetNodeContent(ctx, videoNode.Node.ID, videoAsset.ID); err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.SetNodeContent(ctx, imageNode.Node.ID, imageAsset.ID); err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.SetNodeContent(ctx, secondImageNode.Node.ID, secondImageAsset.ID); err != nil {
		test.Fatal(err)
	}

	videoProject, err := projects.CreateProject(ctx, "视频封面")
	if err != nil {
		test.Fatal(err)
	}
	if _, err = projects.CreateCanvasNode(ctx, videoProject.ID, "image", 0, 0); err != nil {
		test.Fatal(err)
	}
	videoCoverNode, err := projects.CreateCanvasNode(ctx, videoProject.ID, "video", 240, 0)
	if err != nil {
		test.Fatal(err)
	}
	importImage(videoProject.ID)
	videoCoverAsset := importMedia(videoProject.ID, videoPath)
	if _, err = nodes.SetNodeContent(ctx, videoCoverNode.Node.ID, videoCoverAsset.ID); err != nil {
		test.Fatal(err)
	}
	assetProject, err := projects.CreateProject(ctx, "独立素材封面")
	if err != nil {
		test.Fatal(err)
	}
	assetTextNode, err := projects.CreateCanvasNode(ctx, assetProject.ID, "text", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.UpdateTextNodeBody(ctx, assetTextNode.Node.ID, "没有媒体节点"); err != nil {
		test.Fatal(err)
	}
	fallbackImage := importImage(assetProject.ID)
	importMedia(assetProject.ID, videoPath)
	importMedia(assetProject.ID, audioPath)

	emptyProject, err := projects.CreateProject(ctx, "空项目")
	if err != nil {
		test.Fatal(err)
	}
	assertProjectSummary(test, emptyProject, 0, 0, "", "")

	listed, err := projects.ListProjects(ctx)
	if err != nil {
		test.Fatal(err)
	}
	byID := map[string]project.Project{}
	for _, record := range listed {
		byID[record.ID] = record
	}
	expected := []struct {
		id         string
		nodeCount  int
		assetCount int
		coverURL   string
		coverKind  string
	}{
		{mediaProject.ID, 4, 4, imageAsset.MediaURL, "image"},
		{videoProject.ID, 2, 2, videoCoverAsset.MediaURL, "video"},
		{assetProject.ID, 1, 3, fallbackImage.MediaURL, "image"},
		{emptyProject.ID, 0, 0, "", ""},
	}
	for _, want := range expected {
		listedRecord, ok := byID[want.id]
		if !ok {
			test.Fatalf("project %s missing from list", want.id)
		}
		assertProjectSummary(test, listedRecord, want.nodeCount, want.assetCount, want.coverURL, want.coverKind)
		detail, operationErr := projects.GetProject(ctx, want.id)
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		assertProjectSummary(test, detail, want.nodeCount, want.assetCount, want.coverURL, want.coverKind)
	}

	tiedPositions := []project.Position{
		{ID: imageNode.Node.ID, X: 480, Y: 0, ZIndex: 7},
		{ID: secondImageNode.Node.ID, X: 720, Y: 0, ZIndex: 7},
	}
	if err = projects.UpdateNodePositions(ctx, mediaProject.ID, tiedPositions); err != nil {
		test.Fatal(err)
	}
	assertSummaryCoverFromServices(test, ctx, projects, mediaProject.ID, 4, 4, imageAsset.MediaURL, "image")

	raisedPositions := []project.Position{
		{ID: imageNode.Node.ID, X: 480, Y: 0, ZIndex: 7},
		{ID: secondImageNode.Node.ID, X: 720, Y: 0, ZIndex: 0},
	}
	if err = projects.UpdateNodePositions(ctx, mediaProject.ID, raisedPositions); err != nil {
		test.Fatal(err)
	}
	assertSummaryCoverFromServices(test, ctx, projects, mediaProject.ID, 4, 4, secondImageAsset.MediaURL, "image")

	renamed, err := projects.RenameProject(ctx, mediaProject.ID, "媒体封面更新")
	if err != nil {
		test.Fatal(err)
	}
	assertProjectSummary(test, renamed, 4, 4, secondImageAsset.MediaURL, "image")

	updated, err := projects.UpdateViewport(ctx, mediaProject.ID, project.Viewport{X: 12, Y: -8, Zoom: 1.25})
	if err != nil {
		test.Fatal(err)
	}
	if updated.Viewport != (project.Viewport{X: 12, Y: -8, Zoom: 1.25}) {
		test.Fatalf("updated viewport = %+v", updated.Viewport)
	}
}

func TestProjectSummariesWithoutCanvasOrder(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "project-summaries-no-canvas.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := allMigrations()
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	created, err := projects.CreateProject(ctx, "未迁移画布")
	if err != nil {
		test.Fatal(err)
	}
	nodeRecord, err := nodes.CreateNode(ctx, created.ID, "image")
	if err != nil {
		test.Fatal(err)
	}
	imagePath := filepath.Join(test.TempDir(), "without-canvas.png")
	var imageData bytes.Buffer
	if err = png.Encode(&imageData, image.NewRGBA(image.Rect(0, 0, 8, 8))); err != nil {
		test.Fatal(err)
	}
	if err = os.WriteFile(imagePath, imageData.Bytes(), 0o600); err != nil {
		test.Fatal(err)
	}
	imageAsset, err := assets.ImportImageFile(ctx, created.ID, imagePath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.SetNodeContent(ctx, nodeRecord.ID, imageAsset.ID); err != nil {
		test.Fatal(err)
	}
	assertSummaryCoverFromServices(test, ctx, projects, created.ID, 1, 1, imageAsset.MediaURL, "image")
}

func assertSummaryCoverFromServices(test *testing.T, ctx context.Context, projects *project.Service, projectID string, nodeCount, assetCount int, coverURL, coverKind string) {
	test.Helper()
	detail, err := projects.GetProject(ctx, projectID)
	if err != nil {
		test.Fatal(err)
	}
	assertProjectSummary(test, detail, nodeCount, assetCount, coverURL, coverKind)
	listed, err := projects.ListProjects(ctx)
	if err != nil {
		test.Fatal(err)
	}
	for _, record := range listed {
		if record.ID == projectID {
			assertProjectSummary(test, record, nodeCount, assetCount, coverURL, coverKind)
			return
		}
	}
	test.Fatalf("project %s missing from list", projectID)
}

func assertProjectSummary(test *testing.T, record project.Project, nodeCount, assetCount int, coverURL, coverKind string) {
	test.Helper()
	if record.NodeCount != nodeCount || record.AssetCount != assetCount || record.CoverMediaURL != coverURL || record.CoverMediaKind != coverKind {
		test.Fatalf("project summary = (%d, %d, %q, %q), want (%d, %d, %q, %q)",
			record.NodeCount, record.AssetCount, record.CoverMediaURL, record.CoverMediaKind,
			nodeCount, assetCount, coverURL, coverKind)
	}
}

func TestCanvasRestore(test *testing.T) {
	ctx := context.Background()
	store, operationErr := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "db"))
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	defer store.Close()
	migrations := allMigrations()
	if operationErr = store.Migrate(ctx, migrations...); operationErr != nil {
		test.Fatal(operationErr)
	}
	assetRecord := asset.New(store, platform.NewChanges(), testMediaServer(test))
	nodeRecord := node.New(store, assetRecord, platform.NewChanges(), generation.New(nil, nil, ""))
	assetRecord.RegisterUsageChecker(nodeRecord)
	projects := project.New(store, platform.NewChanges(), project.Dependencies{Nodes: nodeRecord})
	pr, operationErr := projects.CreateProject(ctx, "画布")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	value, operationErr := projects.CreateCanvasNode(ctx, pr.ID, "text", 10, 20)
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	if value.Width != 224 || value.Height != 126 {
		test.Fatalf("created node size = %vx%v, want 224x126", value.Width, value.Height)
	}
	_, operationErr = nodeRecord.UpdateTextNodeBody(ctx, value.Node.ID, "剧本")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	canvas, operationErr := projects.GetCanvas(ctx, pr.ID)
	if operationErr != nil || len(canvas.Nodes) != 1 {
		test.Fatal(canvas, operationErr)
	}
	value = canvas.Nodes[0]
	if value.Node.TextBody != "" {
		test.Fatal("summary loaded body")
	}
	value.Node, operationErr = nodeRecord.GetNode(ctx, value.Node.ID)
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	if operationErr = projects.DeleteCanvasNodes(ctx, pr.ID, []string{value.Node.ID}); operationErr != nil {
		test.Fatal(operationErr)
	}
	if _, operationErr = assetRecord.GetAsset(ctx, value.Node.CurrentAssetID); operationErr != nil {
		test.Fatal(operationErr)
	}
	if _, operationErr = projects.RestoreCanvasNodes(ctx, pr.ID, canvasSnapshot(value)); operationErr != nil {
		test.Fatal(operationErr)
	}
	canvas, operationErr = projects.GetCanvas(ctx, pr.ID)
	if operationErr != nil || len(canvas.Nodes) != 1 || canvas.Nodes[0].X != 10 {
		test.Fatal(canvas, operationErr)
	}
	restored, operationErr := nodeRecord.GetNode(ctx, value.Node.ID)
	if operationErr != nil || restored.TextBody != "剧本" {
		test.Fatal(restored, operationErr)
	}
}

func TestCanvasBatchRollback(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := allMigrations()
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	record, err := projects.CreateProject(ctx, "atomic")
	if err != nil {
		test.Fatal(err)
	}
	notifications := 0
	changes.Subscribe(func(platform.Change) { notifications++ })
	// A layout failure must also roll back its node insert
	if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "CREATE TRIGGER reject_layout BEFORE INSERT ON canvas_nodes BEGIN SELECT RAISE(ABORT,'layout rejected'); END"}}); err != nil {
		test.Fatal(err)
	}
	if _, err := projects.CreateCanvasNode(ctx, record.ID, "text", 0, 0); err == nil {
		test.Fatal("expected layout failure")
	}
	summaries, err := nodes.ListProjectNodeSummaries(ctx, record.ID)
	if err != nil || len(summaries) != 0 || notifications != 0 {
		test.Fatal(summaries, notifications, err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "DROP TRIGGER reject_layout"}}); err != nil {
		test.Fatal(err)
	}
	first, err := projects.CreateCanvasNode(ctx, record.ID, "text", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	second, err := projects.CreateCanvasNode(ctx, record.ID, "image", 1, 1)
	if err != nil {
		test.Fatal(err)
	}
	notifications = 0
	if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "CREATE TRIGGER reject_delete BEFORE DELETE ON nodes WHEN OLD.type='image' BEGIN SELECT RAISE(ABORT,'delete rejected'); END"}}); err != nil {
		test.Fatal(err)
	}
	if err := projects.DeleteCanvasNodes(ctx, record.ID, []string{first.Node.ID, second.Node.ID}); err == nil {
		test.Fatal("expected delete failure")
	}
	canvas, err := projects.GetCanvas(ctx, record.ID)
	if err != nil || len(canvas.Nodes) != 2 || notifications != 0 {
		test.Fatal(canvas, notifications, err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "DROP TRIGGER reject_delete"}}); err != nil {
		test.Fatal(err)
	}
	if err := projects.DeleteCanvasNodes(ctx, record.ID, []string{first.Node.ID, second.Node.ID}); err != nil {
		test.Fatal(err)
	}
	notifications = 0
	if _, err := projects.RestoreCanvasNodes(ctx, record.ID, canvasSnapshot(first, second, first)); err == nil {
		test.Fatal("expected duplicate restore failure")
	}
	canvas, err = projects.GetCanvas(ctx, record.ID)
	if err != nil || len(canvas.Nodes) != 0 || notifications != 0 {
		test.Fatal(canvas, notifications, err)
	}
}

func TestCanvasReferencesFollowContentAndDeletion(test *testing.T) {
	ctx := context.Background()
	databasePath := filepath.Join(test.TempDir(), "references.db")
	store, err := platform.OpenStore(ctx, databasePath)
	if err != nil {
		test.Fatal(err)
	}
	defer func() { store.Close() }()
	migrations := allMigrations()
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	media := testMediaServer(test)
	assets := asset.New(store, changes, media)
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	record, err := projects.CreateProject(ctx, "references")
	if err != nil {
		test.Fatal(err)
	}
	source, err := projects.CreateCanvasNode(ctx, record.ID, "text", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	middle, err := projects.CreateCanvasNode(ctx, record.ID, "image", 320, 0)
	if err != nil {
		test.Fatal(err)
	}
	target, err := projects.CreateCanvasNode(ctx, record.ID, "video", 640, 0)
	if err != nil {
		test.Fatal(err)
	}
	for _, pair := range [][2]string{{source.Node.ID, middle.Node.ID}, {middle.Node.ID, target.Node.ID}} {
		if err = nodes.AddNodeReference(ctx, pair[0], pair[1]); err != nil {
			test.Fatal(err)
		}
	}
	updated, err := nodes.UpdateTextNodeBody(ctx, source.Node.ID, "latest")
	if err != nil {
		test.Fatal(err)
	}
	canvas, err := projects.GetCanvas(ctx, record.ID)
	if err != nil || len(canvas.Nodes[1].Node.NodeReferences) != 1 || canvas.Nodes[1].Node.NodeReferences[0].CurrentAssetID != updated.CurrentAssetID || len(canvas.Nodes[2].Node.NodeReferences) != 1 || canvas.Nodes[2].Node.NodeReferences[0].SourceNodeID != middle.Node.ID {
		test.Fatal(canvas, err)
	}
	store.Close()
	store, err = platform.OpenStore(ctx, databasePath)
	if err != nil {
		test.Fatal(err)
	}
	nodes = node.New(store, asset.New(store, changes, media), changes, generation.New(nil, nil, ""))
	projects = project.New(store, changes, project.Dependencies{Nodes: nodes})
	canvas, err = projects.GetCanvas(ctx, record.ID)
	if err != nil || len(canvas.Nodes[1].Node.NodeReferences) != 1 {
		test.Fatal(canvas, err)
	}
	if err = projects.DeleteCanvasNodes(ctx, record.ID, []string{source.Node.ID}); err != nil {
		test.Fatal(err)
	}
	detail, err := nodes.GetNode(ctx, middle.Node.ID)
	if err != nil || len(detail.NodeReferences) != 0 {
		test.Fatal(detail, err)
	}
	if _, err = projects.RestoreCanvasNodes(ctx, record.ID, canvasSnapshot(canvas.Nodes[:1]...)); err != nil {
		test.Fatal(err)
	}
	if err = nodes.AddNodeReference(ctx, source.Node.ID, middle.Node.ID); err != nil {
		test.Fatal(err)
	}
	if err = nodes.DeleteNode(ctx, source.Node.ID); err != nil {
		test.Fatal(err)
	}
	detail, err = nodes.GetNode(ctx, middle.Node.ID)
	if err != nil || len(detail.NodeReferences) != 0 {
		test.Fatal(detail, err)
	}
}

func TestCanvasCreateNodeZIndexOrder(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "canvas-z-index-create.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := allMigrations()
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	record, err := projects.CreateProject(ctx, "stacking")
	if err != nil {
		test.Fatal(err)
	}
	ids := make([]string, 0, 3)
	for index, kind := range []string{"text", "image", "video"} {
		created, operationErr := projects.CreateCanvasNode(ctx, record.ID, kind, float64(index*320), 0)
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		if created.ZIndex != index+1 {
			test.Fatalf("created node %d z_index = %d, want %d", index, created.ZIndex, index+1)
		}
		ids = append(ids, created.Node.ID)
	}
	canvas, err := projects.GetCanvas(ctx, record.ID)
	if err != nil {
		test.Fatal(err)
	}
	assertCanvasOrder(test, canvas, ids, []int{1, 2, 3})
}

func TestCanvasZIndexPersistsAcrossReopen(test *testing.T) {
	ctx := context.Background()
	databasePath := filepath.Join(test.TempDir(), "canvas-z-index-reopen.db")
	store, err := platform.OpenStore(ctx, databasePath)
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	migrations := allMigrations()
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	media := testMediaServer(test)
	assets := asset.New(store, changes, media)
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	record, err := projects.CreateProject(ctx, "reopen")
	if err != nil {
		test.Fatal(err)
	}
	created := make([]project.CanvasNode, 0, 3)
	for index, kind := range []string{"text", "image", "video"} {
		value, operationErr := projects.CreateCanvasNode(ctx, record.ID, kind, float64(index*100), float64(index*10))
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		created = append(created, value)
	}
	expectedIDs := []string{created[2].Node.ID, created[1].Node.ID, created[0].Node.ID}
	var notifications []platform.Change
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		notifications = append(notifications, change)
	})
	defer unsubscribe()
	if err = projects.UpdateNodePositions(ctx, record.ID, []project.Position{
		{ID: expectedIDs[0], X: 300, Y: 30, ZIndex: 1},
		{ID: expectedIDs[1], X: 200, Y: 20, ZIndex: 2},
		{ID: expectedIDs[2], X: 100, Y: 10, ZIndex: 3},
	}); err != nil {
		test.Fatal(err)
	}
	if len(notifications) != 1 {
		test.Fatalf("position notifications = %#v", notifications)
	}
	event := notifications[0]
	if event.Resource != platform.CanvasLayoutResource || event.ID != record.ID ||
		event.Kind != "updated" || event.Layout == nil || !slices.Equal(event.Layout.NodeIDs, expectedIDs) {
		test.Fatalf("position notification = %#v", event)
	}
	positions, err := projects.GetCanvasPositions(ctx, record.ID, []string{expectedIDs[0], "missing", expectedIDs[0]})
	if err != nil {
		test.Fatal(err)
	}
	if want := (project.Position{ID: expectedIDs[0], X: 300, Y: 30, ZIndex: 1}); !slices.Equal(positions, []project.Position{want}) {
		test.Fatalf("positions = %#v, want %#v", positions, want)
	}
	positions, err = projects.GetCanvasPositions(ctx, "other-project", expectedIDs)
	if err != nil || len(positions) != 0 {
		test.Fatalf("positions from another project = %#v, error = %v", positions, err)
	}
	canvas, err := projects.GetCanvas(ctx, record.ID)
	if err != nil {
		test.Fatal(err)
	}
	assertCanvasOrder(test, canvas, expectedIDs, []int{1, 2, 3})
	if err = store.Close(); err != nil {
		test.Fatal(err)
	}
	store, err = platform.OpenStore(ctx, databasePath)
	if err != nil {
		test.Fatal(err)
	}
	assets = asset.New(store, changes, media)
	nodes = node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects = project.New(store, changes, project.Dependencies{Nodes: nodes})
	canvas, err = projects.GetCanvas(ctx, record.ID)
	if err != nil {
		test.Fatal(err)
	}
	assertCanvasOrder(test, canvas, expectedIDs, []int{1, 2, 3})
	for index, value := range canvas.Nodes {
		if value.X != float64(300-index*100) || value.Y != float64(30-index*10) {
			test.Fatalf("node %d position = (%v, %v), want (%v, %v)", index, value.X, value.Y, 300-index*100, 30-index*10)
		}
	}
}

func TestCanvasZIndexRestoredAfterDeletion(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "canvas-z-index-restore.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := allMigrations()
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	record, err := projects.CreateProject(ctx, "restore")
	if err != nil {
		test.Fatal(err)
	}
	created := make([]project.CanvasNode, 0, 3)
	for index, kind := range []string{"text", "image", "video"} {
		value, operationErr := projects.CreateCanvasNode(ctx, record.ID, kind, float64(index*100), float64(index*10))
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		created = append(created, value)
	}
	if err = projects.UpdateNodePositions(ctx, record.ID, []project.Position{
		{ID: created[0].Node.ID, X: 10, Y: 10, ZIndex: 30},
		{ID: created[1].Node.ID, X: 20, Y: 20, ZIndex: 10},
		{ID: created[2].Node.ID, X: 30, Y: 30, ZIndex: 20},
	}); err != nil {
		test.Fatal(err)
	}
	snapshot, err := projects.GetCanvas(ctx, record.ID)
	if err != nil {
		test.Fatal(err)
	}
	expectedIDs := []string{snapshot.Nodes[0].Node.ID, snapshot.Nodes[1].Node.ID, snapshot.Nodes[2].Node.ID}
	assertCanvasOrder(test, snapshot, expectedIDs, []int{10, 20, 30})
	if err = projects.DeleteCanvasNodes(ctx, record.ID, []string{created[0].Node.ID, created[1].Node.ID, created[2].Node.ID}); err != nil {
		test.Fatal(err)
	}
	if _, err = projects.RestoreCanvasNodes(ctx, record.ID, canvasSnapshot(
		snapshot.Nodes[2],
		snapshot.Nodes[1],
		snapshot.Nodes[0],
	)); err != nil {
		test.Fatal(err)
	}
	canvas, err := projects.GetCanvas(ctx, record.ID)
	if err != nil {
		test.Fatal(err)
	}
	assertCanvasOrder(test, canvas, expectedIDs, []int{10, 20, 30})
}

func assertCanvasOrder(test *testing.T, canvas project.Canvas, ids []string, zIndexes []int) {
	test.Helper()
	if len(canvas.Nodes) != len(ids) || len(ids) != len(zIndexes) {
		test.Fatalf("canvas has %d nodes, want ids %v and z_indexes %v", len(canvas.Nodes), ids, zIndexes)
	}
	for index, value := range canvas.Nodes {
		if value.Node.ID != ids[index] || value.ZIndex != zIndexes[index] {
			test.Fatalf("node %d = (id %q, z_index %d), want (id %q, z_index %d)", index, value.Node.ID, value.ZIndex, ids[index], zIndexes[index])
		}
	}
}

func canvasSnapshot(layouts ...project.CanvasNode) project.RestoreCanvasSnapshot {
	nodes := make([]project.RestoreCanvasNode, 0, len(layouts))
	for _, layout := range layouts {
		nodes = append(nodes, project.RestoreCanvasNode{CanvasNode: layout})
	}
	return project.RestoreCanvasSnapshot{Nodes: nodes}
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

func allMigrations() []platform.Migration {
	migrations := append([]platform.Migration{}, project.Migrations()...)
	migrations = append(migrations, asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, library.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	return migrations
}

func TestDeleteCanvasNodesCascadesDownstreamDraftRevisions(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "canvas-cascade.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err = store.Migrate(ctx, allMigrations()...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	record, err := projects.CreateProject(ctx, "级联删除")
	if err != nil {
		test.Fatal(err)
	}
	source, err := projects.CreateCanvasNode(ctx, record.ID, "text", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	target, err := projects.CreateCanvasNode(ctx, record.ID, "image", 240, 0)
	if err != nil {
		test.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.Node.ID, target.Node.ID); err != nil {
		test.Fatal(err)
	}
	initial, err := nodes.GetNodeDraft(ctx, target.Node.ID)
	if err != nil || initial.Revision != 1 || len(initial.References) != 1 {
		test.Fatalf("initial downstream draft = %#v, err = %v", initial, err)
	}
	updated := make(chan string, 1)
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.NodeResource && change.ID == target.Node.ID && change.Kind == "updated" {
			select {
			case updated <- change.ID:
			default:
			}
		}
	})
	defer unsubscribe()
	if err = projects.DeleteCanvasNodes(ctx, record.ID, []string{source.Node.ID}); err != nil {
		test.Fatal(err)
	}
	after, err := nodes.GetNodeDraft(ctx, target.Node.ID)
	if err != nil || after.Revision != 2 || len(after.References) != 0 {
		test.Fatalf("downstream draft after batch delete = %#v, err = %v", after, err)
	}
	select {
	case <-updated:
	default:
		test.Fatal("downstream node update was not published")
	}
}
