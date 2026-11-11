package project_test

import (
	"context"
	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"path/filepath"
	"testing"
)

func TestCanvasRestore(test *testing.T) {
	ctx := context.Background()
	store, operationErr := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "db"))
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	defer store.Close()
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if operationErr = store.Migrate(ctx, migrations...); operationErr != nil {
		test.Fatal(operationErr)
	}
	assetRecord := asset.New(store, platform.NewChanges(), testMediaServer(test))
	nodeRecord := node.New(store, assetRecord, platform.NewChanges(), generation.New())
	assetRecord.RegisterUsageChecker(nodeRecord)
	projects := project.New(store, platform.NewChanges())
	projects.AttachNodes(nodeRecord)
	pr, operationErr := projects.CreateProject(ctx, "画布")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	value, operationErr := projects.CreateCanvasNode(ctx, pr.ID, "text", 10, 20)
	if operationErr != nil {
		test.Fatal(operationErr)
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
	if operationErr = projects.RestoreCanvasNodes(ctx, pr.ID, []project.CanvasNode{value}); operationErr != nil {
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
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New())
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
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
	if err := projects.RestoreCanvasNodes(ctx, record.ID, []project.CanvasNode{first, second, first}); err == nil {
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
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	media := testMediaServer(test)
	assets := asset.New(store, changes, media)
	nodes := node.New(store, assets, changes, generation.New())
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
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
	nodes = node.New(store, asset.New(store, changes, media), changes, generation.New())
	projects = project.New(store, changes)
	projects.AttachNodes(nodes)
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
	if err = projects.RestoreCanvasNodes(ctx, record.ID, canvas.Nodes[:1]); err != nil {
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

func testMediaServer(test *testing.T) *platform.MediaServer {
	test.Helper()
	media, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = media.Close() })
	return media
}
