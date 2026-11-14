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

func TestCanvasZIndexMigrationFromVersion4(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "canvas-z-index-migration.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	legacyMigrations := append(project.Migrations(), asset.Migrations()...)
	legacyMigrations = append(legacyMigrations, node.Migrations()...)
	for _, migration := range project.CanvasMigrations() {
		if migration.Version == 4 {
			legacyMigrations = append(legacyMigrations, migration)
		}
	}
	if err = store.Migrate(ctx, legacyMigrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New())
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
	record, err := projects.CreateProject(ctx, "migration")
	if err != nil {
		test.Fatal(err)
	}
	legacyIDs := []string{}
	for index := range 2 {
		legacyNode, operationErr := nodes.CreateNode(ctx, record.ID, "text")
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		legacyIDs = append(legacyIDs, legacyNode.ID)
		if _, operationErr = store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "INSERT INTO canvas_nodes(node_id,project_id,x,y,width,height) VALUES(?,?,?,?,?,?)",
			Args: []any{legacyNode.ID, record.ID, float64(index * 10), 0.0, 280.0, 200.0},
		}}); operationErr != nil {
			test.Fatal(operationErr)
		}
	}
	if err = store.Migrate(ctx, project.CanvasMigrations()...); err != nil {
		test.Fatal(err)
	}
	canvas, err := projects.GetCanvas(ctx, record.ID)
	if err != nil {
		test.Fatal(err)
	}
	assertCanvasOrder(test, canvas, legacyIDs, []int{0, 0})
	created, err := projects.CreateCanvasNode(ctx, record.ID, "image", 20, 0)
	if err != nil {
		test.Fatal(err)
	}
	if created.ZIndex != 1 {
		test.Fatalf("created z_index = %d, want 1", created.ZIndex)
	}
	canvas, err = projects.GetCanvas(ctx, record.ID)
	if err != nil {
		test.Fatal(err)
	}
	assertCanvasOrder(test, canvas, append(legacyIDs, created.Node.ID), []int{0, 0, 1})
}

func TestCanvasCreateNodeZIndexOrder(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "canvas-z-index-create.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New())
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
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
	if err = projects.UpdateNodePositions(ctx, record.ID, []project.Position{
		{ID: expectedIDs[0], X: 300, Y: 30, ZIndex: 1},
		{ID: expectedIDs[1], X: 200, Y: 20, ZIndex: 2},
		{ID: expectedIDs[2], X: 100, Y: 10, ZIndex: 3},
	}); err != nil {
		test.Fatal(err)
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
	nodes = node.New(store, assets, changes, generation.New())
	projects = project.New(store, changes)
	projects.AttachNodes(nodes)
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
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New())
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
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
	if err = projects.RestoreCanvasNodes(ctx, record.ID, []project.CanvasNode{
		snapshot.Nodes[2],
		snapshot.Nodes[1],
		snapshot.Nodes[0],
	}); err != nil {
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

func testMediaServer(test *testing.T) *platform.MediaServer {
	test.Helper()
	media, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = media.Close() })
	return media
}
