package node_test

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func newTestGeneration(test *testing.T) *generation.Service {
	test.Helper()
	service := generation.New(nil, nil, test.TempDir())
	if _, err := service.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: "MiniMax 测试账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	}); err != nil {
		test.Fatal(err)
	}
	return service
}

func newTestNodeStore(test *testing.T) (*platform.Store, *asset.Service, *platform.Changes, *node.Service, *generation.Service) {
	test.Helper()
	return newTestNodeStoreWithCatalog(test, newTestGeneration(test))
}

func newTestNodeStoreWithCatalog(test *testing.T, catalog *generation.Service) (*platform.Store, *asset.Service, *platform.Changes, *node.Service, *generation.Service) {
	test.Helper()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "nodes.db"))
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, catalog)
	return store, assets, changes, nodes, catalog
}
