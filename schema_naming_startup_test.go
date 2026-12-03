package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

type namingStartupProjectChecker struct{}

func (namingStartupProjectChecker) ProjectExists(context.Context, string) (bool, error) {
	return true, nil
}

func TestNodeNameV7StartupRebuildAndPreserve(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	mediaRoot := filepath.Join(dataDir, "media")

	var legacyMigrations []platform.Migration
	for _, migration := range appMigrations() {
		if migration.Version < 7 {
			legacyMigrations = append(legacyMigrations, migration)
		}
	}
	legacyStore, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := legacyStore.Migrate(ctx, legacyMigrations...); err != nil {
		t.Fatal(err)
	}
	legacyMedia, err := platform.NewMediaServer(mediaRoot)
	if err != nil {
		t.Fatal(err)
	}
	legacyChanges := platform.NewChanges()
	legacyAssets := asset.New(legacyStore, legacyChanges, legacyMedia)
	legacyAssets.RegisterProjectChecker(namingStartupProjectChecker{})
	legacyAsset, err := legacyAssets.ImportImageFile(ctx, "legacy-project",
		writeProjectCleanupPNG(t, dataDir, "legacy-managed.png", 5, 4))
	if err != nil {
		t.Fatal(err)
	}
	legacyPath := filepath.Join(mediaRoot, filepath.FromSlash(legacyAsset.RelativePath))
	if _, err := os.Stat(legacyPath); err != nil {
		t.Fatalf("legacy managed file: %v", err)
	}
	legacyChanges.Close()
	if err := legacyMedia.Close(); err != nil {
		t.Fatal(err)
	}
	if err := legacyStore.Close(); err != nil {
		t.Fatal(err)
	}

	if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()); err != nil {
		t.Fatal(err)
	}
	services, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir, DBPath: dbPath, MediaRoot: mediaRoot,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(legacyPath); !os.IsNotExist(err) {
		t.Fatalf("legacy managed file survived v6 to v7 startup: %v", err)
	}

	project, err := services.projects.CreateProject(ctx, "v7 节点名称")
	if err != nil {
		t.Fatal(err)
	}
	created, err := services.projects.CreateCanvasNode(ctx, project.ID, "image", 12, 34)
	if err != nil {
		t.Fatal(err)
	}
	if created.Node.Name != "图片 1" {
		t.Fatalf("v7 automatic name = %#v", created.Node)
	}
	renamed, err := services.nodes.RenameNode(ctx, created.Node.ID, "重启保留镜头")
	if err != nil {
		t.Fatal(err)
	}
	if renamed.Name != "重启保留镜头" || renamed.NameIsAuto {
		t.Fatalf("renamed node = %#v", renamed)
	}
	currentAsset, err := services.assets.ImportImageFile(ctx, project.ID,
		writeProjectCleanupPNG(t, dataDir, "v7-kept.png", 7, 6))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.nodes.SetNodeContent(ctx, created.Node.ID, currentAsset.ID); err != nil {
		t.Fatal(err)
	}
	currentPath := filepath.Join(mediaRoot, filepath.FromSlash(currentAsset.RelativePath))
	if _, err := os.Stat(currentPath); err != nil {
		t.Fatalf("v7 managed file before restart: %v", err)
	}
	if err := closeAssembledServices(services); err != nil {
		t.Fatal(err)
	}

	if err := platform.RebuildDatabaseOnSchemaMismatch(ctx, dbPath, appMigrations()); err != nil {
		t.Fatal(err)
	}
	restarted, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir, DBPath: dbPath, MediaRoot: mediaRoot,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeAssembledServices(restarted)
	canvas, err := restarted.projects.GetCanvas(ctx, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canvas.Nodes) != 1 {
		t.Fatalf("restarted canvas nodes = %#v", canvas.Nodes)
	}
	restored := canvas.Nodes[0].Node
	if restored.Name != "重启保留镜头" || restored.NameIsAuto ||
		restored.CurrentAssetID != currentAsset.ID {
		t.Fatalf("restarted node = %#v", restored)
	}
	if _, err := os.Stat(currentPath); err != nil {
		t.Fatalf("v7 managed file after restart: %v", err)
	}
}
