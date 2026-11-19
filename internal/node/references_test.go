package node_test

import (
	"context"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"path/filepath"
	"testing"
)

func TestNodeReferences(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "references.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, generation.New())
	source, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if err = nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	detail, err := nodes.GetNode(ctx, target.ID)
	if err != nil || len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != source.ID {
		test.Fatal(detail, err)
	}
	if err = nodes.AddNodeReference(ctx, source.ID, target.ID); err == nil {
		test.Fatal("duplicate accepted")
	}
	if err = nodes.AddNodeReference(ctx, source.ID, source.ID); err == nil {
		test.Fatal("self reference accepted")
	}
	other, err := nodes.CreateNode(ctx, "other-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	for _, pair := range [][2]string{{source.ID, other.ID}, {"missing", target.ID}, {source.ID, "missing"}} {
		if err = nodes.AddNodeReference(ctx, pair[0], pair[1]); err == nil {
			test.Fatal("invalid reference accepted")
		}
	}
	first, err := assets.CreateText(ctx, "project", "first")
	if err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.SetNodeContent(ctx, source.ID, first.ID); err != nil {
		test.Fatal(err)
	}
	second, err := assets.CreateText(ctx, "project", "second")
	if err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.SetNodeContent(ctx, source.ID, second.ID); err != nil {
		test.Fatal(err)
	}
	detail, err = nodes.GetNode(ctx, target.ID)
	if err != nil || len(detail.NodeReferences) != 1 || detail.NodeReferences[0].CurrentAssetID != second.ID {
		test.Fatal(detail, err)
	}
	if err = nodes.RemoveNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	detail, err = nodes.GetNode(ctx, target.ID)
	if err != nil || len(detail.NodeReferences) != 0 {
		test.Fatal(detail, err)
	}
}
