package project_test

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

type libraryMediaAdapter struct{ lib *library.Service }

func (a libraryMediaAdapter) GetLibraryMediaItem(ctx context.Context, id, targetProjectID string) (node.LibraryItemMedia, error) {
	item, err := a.lib.GetAuthorizedMediaItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryItemMedia{}, err
	}
	return node.LibraryItemMedia{ID: item.ID, Scope: item.Scope, ProjectID: item.ProjectID, Kind: item.Kind, Name: item.Name, BlobID: item.BlobID}, nil
}

type libraryTextAdapter struct{ lib *library.Service }

func (a libraryTextAdapter) GetLibraryTextItem(ctx context.Context, id, targetProjectID string) (node.LibraryTextItem, error) {
	item, err := a.lib.GetAuthorizedTextItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryTextItem{}, err
	}
	return node.LibraryTextItem{ID: item.ID, Scope: item.Scope, ProjectID: item.ProjectID, Kind: item.Kind, Name: item.Name, TextBody: item.TextBody}, nil
}

func allMigrations() []platform.Migration {
	m := append([]platform.Migration{}, project.Migrations()...)
	m = append(m, asset.Migrations()...)
	m = append(m, generation.Migrations()...)
	m = append(m, node.Migrations()...)
	m = append(m, library.Migrations()...)
	return append(m, project.CanvasMigrations()...)
}

type projectFixture struct {
	ctx       context.Context
	dbPath    string
	store     *platform.Store
	changes   *platform.Changes
	media     *platform.MediaServer
	assets    *asset.Service
	catalog   *generation.Service
	nodes     *node.Service
	projects  *project.Service
	libraries *library.Service
}

func newProjectFixture(t *testing.T) *projectFixture {
	t.Helper()
	return openProjectFixtureAt(t, filepath.Join(t.TempDir(), "project.db"))
}

func openProjectFixtureAt(t *testing.T, dbPath string) *projectFixture {
	t.Helper()
	store := testkit.OpenStoreAt(t, dbPath, allMigrations()...)
	changes := testkit.NewChanges(t)
	media := testkit.NewMediaServer(t)
	f := &projectFixture{
		ctx: context.Background(), dbPath: dbPath,
		store: store, changes: changes, media: media,
	}
	f.wire()
	return f
}

func (f *projectFixture) wire() {
	f.assets = asset.New(f.store, f.changes, f.media)
	f.catalog = generation.New(nil, nil, "")
	if _, err := llm.Register(f.catalog.Registry(), llm.Options{}); err != nil {
		panic(err)
	}
	if err := minimax.Register(f.catalog.Registry(), minimax.Options{}); err != nil {
		panic(err)
	}
	if err := f.catalog.Registry().Freeze(); err != nil {
		panic(err)
	}
	if err := f.catalog.LoadProviders(); err != nil {
		panic(err)
	}
	f.nodes = node.New(f.store, f.assets, f.changes, f.catalog)
	f.assets.RegisterUsageChecker(f.nodes)
	f.projects = project.New(f.store, f.changes, project.Dependencies{Nodes: f.nodes})
	f.libraries = library.New(f.store, f.assets, f.changes)
	f.assets.RegisterProjectChecker(f.projects)
}

func (f *projectFixture) attachLibraryReaders() {
	f.nodes.AttachLibraryItems(libraryMediaAdapter{lib: f.libraries})
	f.nodes.AttachLibraryTextItems(libraryTextAdapter{lib: f.libraries})
}

func (f *projectFixture) reopen(t *testing.T) {
	t.Helper()
	if err := f.store.Close(); err != nil {
		t.Fatal(err)
	}
	f.store = testkit.OpenStoreAt(t, f.dbPath)
	f.wire()
}

func (f *projectFixture) importPNG(t *testing.T, projectID, name string, w, h int) asset.Asset {
	t.Helper()
	record, err := f.assets.ImportImageFile(f.ctx, projectID, testkit.WritePNG(t, "", name, w, h))
	if err != nil {
		t.Fatal(err)
	}
	return record
}

func assertProjectSummary(t *testing.T, record project.Project, nodeCount, assetCount int, coverURL, coverKind string) {
	t.Helper()
	if record.NodeCount != nodeCount || record.AssetCount != assetCount ||
		record.CoverMediaURL != coverURL || record.CoverMediaKind != coverKind {
		t.Fatalf("summary = (%d, %d, %q, %q), want (%d, %d, %q, %q)",
			record.NodeCount, record.AssetCount, record.CoverMediaURL, record.CoverMediaKind,
			nodeCount, assetCount, coverURL, coverKind)
	}
}

func assertCanvasOrder(t *testing.T, canvas project.Canvas, ids []string, zIndexes []int) {
	t.Helper()
	if len(canvas.Nodes) != len(ids) || len(ids) != len(zIndexes) {
		t.Fatalf("canvas has %d nodes, want ids %v z_indexes %v", len(canvas.Nodes), ids, zIndexes)
	}
	for i, n := range canvas.Nodes {
		if n.Node.ID != ids[i] || n.ZIndex != zIndexes[i] {
			t.Fatalf("node %d = (%q, %d), want (%q, %d)", i, n.Node.ID, n.ZIndex, ids[i], zIndexes[i])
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
