package node_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestProjectSummariesUseCallerNodeOrderWithoutCanvasTable(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "summaries.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	canvasTable, err := store.Query(ctx, "PRAGMA table_info(canvas_nodes)")
	if err != nil {
		test.Fatal(err)
	}
	if len(canvasTable.Values) != 0 {
		test.Fatal("summary test must not create canvas_nodes")
	}

	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, newTestGeneration(test))
	imagePath := filepath.Join(test.TempDir(), "cover.png")
	if err = os.WriteFile(imagePath, testPNG(test, 9, 6), 0o600); err != nil {
		test.Fatal(err)
	}

	createImage := func(projectID string) (string, asset.Asset) {
		test.Helper()
		created, operationErr := nodes.CreateNode(ctx, projectID, "image")
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		imported, operationErr := assets.ImportImageFile(ctx, projectID, imagePath)
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		if _, operationErr = nodes.SetNodeContent(ctx, created.ID, imported.ID); operationErr != nil {
			test.Fatal(operationErr)
		}
		return created.ID, imported
	}

	firstNodeID, firstAsset := createImage("project-a")
	secondNodeID, secondAsset := createImage("project-a")
	thirdNodeID, thirdAsset := createImage("project-b")
	fourthNodeID, fourthAsset := createImage("project-b")

	single, err := nodes.ProjectSummary(ctx, "project-a")
	if err != nil {
		test.Fatal(err)
	}
	assertSummaryCover(test, single, 2, 2, firstAsset.MediaURL)

	defaults, err := nodes.ProjectSummaries(ctx, []string{"project-a", "project-b"})
	if err != nil {
		test.Fatal(err)
	}
	assertSummaryCover(test, defaults["project-a"], 2, 2, firstAsset.MediaURL)
	assertSummaryCover(test, defaults["project-b"], 2, 2, thirdAsset.MediaURL)

	ordered, err := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-a"}, map[string][]string{
		"project-a": {secondNodeID, firstNodeID},
	})
	if err != nil {
		test.Fatal(err)
	}
	assertSummaryCover(test, ordered["project-a"], 2, 2, secondAsset.MediaURL)

	unlisted, err := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-a"}, map[string][]string{
		"project-a": {"missing-node"},
	})
	if err != nil {
		test.Fatal(err)
	}
	assertSummaryCover(test, unlisted["project-a"], 2, 2, firstAsset.MediaURL)

	isolated, err := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-a", "project-b"}, map[string][]string{
		"project-a": {secondNodeID},
		"project-b": {fourthNodeID},
	})
	if err != nil {
		test.Fatal(err)
	}
	if len(isolated) != 2 {
		test.Fatalf("isolated summaries = %#v", isolated)
	}
	assertSummaryCover(test, isolated["project-a"], 2, 2, secondAsset.MediaURL)
	assertSummaryCover(test, isolated["project-b"], 2, 2, fourthAsset.MediaURL)

	duplicates, err := nodes.ProjectSummaries(ctx, []string{"project-a", "project-a", "project-b"})
	if err != nil {
		test.Fatal(err)
	}
	if len(duplicates) != 2 {
		test.Fatalf("duplicate project summaries = %#v", duplicates)
	}
	assertSummaryCover(test, duplicates["project-a"], 2, 2, firstAsset.MediaURL)
	assertSummaryCover(test, duplicates["project-b"], 2, 2, thirdAsset.MediaURL)

	empty, err := nodes.ProjectSummariesWithNodeOrder(ctx, nil, map[string][]string{
		"project-a": {thirdNodeID},
	})
	if err != nil {
		test.Fatal(err)
	}
	if len(empty) != 0 {
		test.Fatalf("empty summaries = %#v", empty)
	}
}

func assertSummaryCover(test *testing.T, summary node.ProjectSummary, nodeCount, assetCount int, coverURL string) {
	test.Helper()
	if summary.NodeCount != nodeCount || summary.AssetCount != assetCount || summary.CoverMediaURL != coverURL || summary.CoverMediaKind != "image" {
		test.Fatalf("summary = %#v, want counts (%d, %d) and coverage %q", summary, nodeCount, assetCount, coverURL)
	}
}
