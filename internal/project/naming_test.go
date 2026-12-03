package project_test

import (
	"context"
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

func TestCanvasNamingEntrypointsAndDeletionUndo(t *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(t.TempDir(), "canvas-naming.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		t.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(t))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	libraries := library.New(store, assets, changes)
	assets.RegisterProjectChecker(projects)
	nodes.AttachLibraryItems(testLibraryItemReader{library: libraries})
	nodes.AttachLibraryTextItems(testLibraryTextItemReader{library: libraries})

	createdProject, err := projects.CreateProject(ctx, "命名画布")
	if err != nil {
		t.Fatal(err)
	}
	imagePath := filepath.Join(t.TempDir(), "画面.png")
	if err := os.WriteFile(imagePath, projectPNG(t, 8, 5), 0o600); err != nil {
		t.Fatal(err)
	}
	local, err := assets.ImportImageFile(ctx, createdProject.ID, imagePath)
	if err != nil {
		t.Fatal(err)
	}
	first, err := projects.CreateCanvasNodeFromAsset(ctx, createdProject.ID, local.ID, 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	second, err := projects.CreateCanvasNodeFromAsset(ctx, createdProject.ID, local.ID, 30, 40)
	if err != nil {
		t.Fatal(err)
	}
	if first.Node.Name != "画面" || second.Node.Name != "画面 2" ||
		first.Node.CurrentAssetID != local.ID || second.Node.CurrentAssetID != local.ID {
		t.Fatalf("project asset canvas nodes = %#v, %#v", first, second)
	}
	if first.X != 10 || first.Y != 20 || second.X != 30 || second.Y != 40 {
		t.Fatalf("project asset positions = %#v, %#v", first, second)
	}

	generatedPath := filepath.Join(t.TempDir(), "provider-random.png")
	if err := os.WriteFile(generatedPath, projectPNG(t, 6, 4), 0o600); err != nil {
		t.Fatal(err)
	}
	generated, err := assets.ImportImageFile(ctx, createdProject.ID, generatedPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: generated.ID, ProjectID: createdProject.ID, ModelID: "image-model",
		InputMode: "text-to-image", Inputs: []asset.AssetMetadataInput{},
	}); err != nil {
		t.Fatal(err)
	}
	generatedNode, err := projects.CreateCanvasNodeFromAsset(ctx, createdProject.ID, generated.ID, 50, 60)
	if err != nil {
		t.Fatal(err)
	}
	if generatedNode.Node.Name != "图片 1" {
		t.Fatalf("generated canvas node name = %q", generatedNode.Node.Name)
	}

	textItem, err := libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "第一场对白", TextBody: "雨落在灯上",
	})
	if err != nil {
		t.Fatal(err)
	}
	textNode, err := projects.CreateCanvasNodeFromLibraryTextItem(ctx, createdProject.ID, textItem.ID, 70, 80)
	if err != nil {
		t.Fatal(err)
	}
	if textNode.Node.Name != "第一场对白" || textNode.Node.TextBody != "雨落在灯上" {
		t.Fatalf("library text canvas node = %#v", textNode)
	}

	renamed, err := nodes.RenameNode(ctx, first.Node.ID, "主镜头")
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := projects.DeleteCanvasSelection(ctx, createdProject.ID,
		[]string{first.Node.ID, second.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	result, err := projects.RestoreCanvasNodes(ctx, createdProject.ID, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.RestoredNodeIDs) != 2 {
		t.Fatalf("restored IDs = %#v", result.RestoredNodeIDs)
	}
	canvas, err := projects.GetCanvas(ctx, createdProject.ID)
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]node.Node{}
	for _, value := range canvas.Nodes {
		names[value.Node.ID] = value.Node
	}
	if restored := names[renamed.ID]; restored.Name != "主镜头" || restored.NameIsAuto {
		t.Fatalf("restored manual name = %#v", restored)
	}
	if restored := names[second.Node.ID]; restored.Name != "画面 2" || !restored.NameIsAuto {
		t.Fatalf("restored automatic name = %#v", restored)
	}
}

func TestUndoAfterAutomaticNameReuseKeepsBothNodes(t *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(t.TempDir(), "canvas-name-reuse.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		t.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(t))
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	createdProject, err := projects.CreateProject(ctx, "重名撤销")
	if err != nil {
		t.Fatal(err)
	}
	first, err := projects.CreateCanvasNode(ctx, createdProject.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	if first.Node.Name != "图片 1" || !first.Node.NameIsAuto {
		t.Fatalf("first automatic name = %#v", first.Node)
	}
	snapshot, err := projects.DeleteCanvasSelection(ctx, createdProject.ID, []string{first.Node.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	replacement, err := projects.CreateCanvasNode(ctx, createdProject.ID, "image", 30, 40)
	if err != nil {
		t.Fatal(err)
	}
	if replacement.Node.Name != "图片 1" {
		t.Fatalf("reused automatic name = %#v", replacement.Node)
	}
	if _, err := projects.RestoreCanvasNodes(ctx, createdProject.ID, snapshot); err != nil {
		t.Fatal(err)
	}
	restored, err := nodes.GetNode(ctx, first.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.Name != "图片 1" || !restored.NameIsAuto {
		t.Fatalf("restored duplicate automatic name = %#v", restored)
	}
}
