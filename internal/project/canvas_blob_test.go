package project_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func TestCreateCanvasNodeFromLibraryItemSharesBlobAndEnforcesScope(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "canvas-blob.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	libraries := library.New(store, assets, changes)
	assets.RegisterProjectChecker(projects)

	sourceProject, err := projects.CreateProject(ctx, "来源项目")
	if err != nil {
		test.Fatal(err)
	}
	targetProject, err := projects.CreateProject(ctx, "目标项目")
	if err != nil {
		test.Fatal(err)
	}
	sourcePath := filepath.Join(test.TempDir(), "library.png")
	if err := os.WriteFile(sourcePath, projectPNG(test, 11, 6), 0o600); err != nil {
		test.Fatal(err)
	}
	source, err := assets.ImportImageFile(ctx, sourceProject.ID, sourcePath)
	if err != nil {
		test.Fatal(err)
	}
	globalItem, err := libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeGlobal, AssetID: source.ID, Name: "共享图片",
	})
	if err != nil {
		test.Fatal(err)
	}
	projectItem, err := libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: sourceProject.ID, AssetID: source.ID, Name: "来源项目图片",
	})
	if err != nil {
		test.Fatal(err)
	}
	textItem, err := libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "全局文本", TextBody: "不能作为媒体节点创建",
	})
	if err != nil {
		test.Fatal(err)
	}

	// Fail-closed when LibraryItemReader is not attached.
	if _, err := projects.CreateCanvasNodeFromLibraryItem(ctx, targetProject.ID, globalItem.ID, 12, 34); err == nil {
		test.Fatal("expected CreateCanvasNodeFromLibraryItem to fail when LibraryItemReader is not attached")
	}

	nodes.AttachLibraryItems(testLibraryItemReader{library: libraries})
	nodes.AttachLibraryTextItems(testLibraryTextItemReader{library: libraries})

	// Reject cross-project project-scoped library items.
	if _, err := projects.CreateCanvasNodeFromLibraryItem(ctx, targetProject.ID, projectItem.ID, 12, 34); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("cross-project library item error = %v, want %v", err, library.ErrScopeMismatch)
	}
	// Reject non-library IDs (including raw blob IDs and missing IDs).
	if _, err := projects.CreateCanvasNodeFromLibraryItem(ctx, targetProject.ID, source.BlobID, 12, 34); !errors.Is(err, library.ErrItemNotFound) {
		test.Fatalf("raw blob ID error = %v, want %v", err, library.ErrItemNotFound)
	}
	if _, err := projects.CreateCanvasNodeFromLibraryItem(ctx, targetProject.ID, "missing-item", 12, 34); !errors.Is(err, library.ErrItemNotFound) {
		test.Fatalf("missing item error = %v, want %v", err, library.ErrItemNotFound)
	}
	// Reject text library items.
	if _, err := projects.CreateCanvasNodeFromLibraryItem(ctx, targetProject.ID, textItem.ID, 12, 34); err == nil {
		test.Fatal("expected text library item to be rejected")
	}

	// Allow project-scoped library items within the owning project.
	ownedNode, err := projects.CreateCanvasNodeFromLibraryItem(ctx, sourceProject.ID, projectItem.ID, 10, 20)
	if err != nil {
		test.Fatal(err)
	}
	if ownedNode.Node.ProjectID != sourceProject.ID || ownedNode.Node.Type != "image" ||
		ownedNode.Node.CurrentAssetID != source.ID || !ownedNode.Node.TypeLocked ||
		ownedNode.Node.Name != "来源项目图片" ||
		ownedNode.Node.Media == nil || ownedNode.Node.Media.Width != 11 || ownedNode.Node.Media.Height != 6 {
		test.Fatalf("created owned project library node = %#v", ownedNode)
	}

	// Share blob across projects for global library items.
	first, err := projects.CreateCanvasNodeFromLibraryItem(ctx, targetProject.ID, globalItem.ID, 12, 34)
	if err != nil {
		test.Fatal(err)
	}
	second, err := projects.CreateCanvasNodeFromLibraryItem(ctx, targetProject.ID, globalItem.ID, 56, 78)
	if err != nil {
		test.Fatal(err)
	}
	if first.Node.ProjectID != targetProject.ID || first.Node.Type != "image" ||
		first.Node.CurrentAssetID == "" || !first.Node.TypeLocked ||
		first.Node.Name != "共享图片" || second.Node.Name != "共享图片 2" ||
		first.Node.Media == nil || first.Node.Media.Width != 11 || first.Node.Media.Height != 6 {
		test.Fatalf("created library node = %#v", first)
	}
	if first.X != 12 || first.Y != 34 || second.X != 56 || second.Y != 78 || second.ZIndex != first.ZIndex+1 {
		test.Fatalf("canvas geometry = %#v %#v", first, second)
	}
	if first.Node.CurrentAssetID != second.Node.CurrentAssetID {
		test.Fatalf("same blob created two project assets: %q and %q", first.Node.CurrentAssetID, second.Node.CurrentAssetID)
	}
	reused, err := assets.GetAsset(ctx, first.Node.CurrentAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if reused.ProjectID != targetProject.ID || reused.BlobID != source.BlobID || reused.RelativePath != source.RelativePath {
		test.Fatalf("reused project asset = %#v", reused)
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM blobs")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		test.Fatalf("blob rows = %#v", rows.Values)
	}
	rows, err = store.Query(ctx, "SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id=?", targetProject.ID, source.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		test.Fatalf("project asset rows = %#v", rows.Values)
	}
	canvas, err := projects.GetCanvas(ctx, targetProject.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(canvas.Nodes) != 2 || canvas.Nodes[0].Node.ID != first.Node.ID || canvas.Nodes[1].Node.ID != second.Node.ID {
		test.Fatalf("canvas = %#v", canvas.Nodes)
	}
}

func TestCreateCanvasNodeWithTextMaterializesTextContent(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "canvas-text.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	assets.RegisterProjectChecker(projects)

	targetProject, err := projects.CreateProject(ctx, "文本项目")
	if err != nil {
		test.Fatal(err)
	}
	created, err := projects.CreateCanvasNodeWithText(ctx, targetProject.ID, "第一段正文", 21, 43)
	if err != nil {
		test.Fatal(err)
	}
	if created.Node.Type != "text" || created.Node.TextBody != "第一段正文" ||
		created.Node.CurrentAssetID == "" || !created.Node.TypeLocked ||
		created.X != 21 || created.Y != 43 {
		test.Fatalf("created text node = %#v", created)
	}
	assetRecord, err := assets.GetAsset(ctx, created.Node.CurrentAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if assetRecord.Kind != "text" || assetRecord.TextBody != "第一段正文" || assetRecord.ProjectID != targetProject.ID {
		test.Fatalf("text asset = %#v", assetRecord)
	}
	detail, err := nodes.GetNode(ctx, created.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.TextBody != "第一段正文" || detail.CurrentAssetID != created.Node.CurrentAssetID {
		test.Fatalf("text node detail = %#v", detail)
	}
}
