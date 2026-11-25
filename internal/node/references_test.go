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
	nodes := node.New(store, assets, changes, newTestGeneration(test))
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

func TestAddNodeReferenceSelectsCompatibleVideoRole(test *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(test)
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-last-frame"
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}
	first, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	second, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if err = nodes.AddNodeReference(ctx, first.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	assertReferenceRole := func(sourceID, want string) {
		test.Helper()
		current, currentErr := nodes.GetNodeDraft(ctx, target.ID)
		if currentErr != nil {
			test.Fatal(currentErr)
		}
		for _, slot := range current.References {
			if slot.SourceNodeID == sourceID {
				if slot.Role != want {
					test.Fatalf("source %s role = %q, want %q; references = %#v", sourceID, slot.Role, want, current.References)
				}
				return
			}
		}
		test.Fatalf("source %s missing from references = %#v", sourceID, current.References)
	}
	assertReferenceRole(first.ID, "first_frame")

	if err = nodes.AddNodeReference(ctx, second.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	assertReferenceRole(first.ID, "first_frame")
	assertReferenceRole(second.ID, "last_frame")

	if err = nodes.RemoveNodeReference(ctx, first.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	assertReferenceRole(second.ID, "first_frame")
	if err = nodes.AddNodeReference(ctx, first.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	assertReferenceRole(first.ID, "last_frame")
	assertReferenceRole(second.ID, "first_frame")

	third, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if err = nodes.AddNodeReference(ctx, third.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	assertReferenceRole(second.ID, "first_frame")
	assertReferenceRole(first.ID, "last_frame")
	assertReferenceRole(third.ID, "reference")

	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	for index := range draft.References {
		draft.References[index].Role = "last_frame"
	}
	saved, err := nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if saved.References[0].Role != "first_frame" ||
		saved.References[1].Role != "last_frame" ||
		saved.References[2].Role != "reference" {
		test.Fatalf("saved roles = %#v", saved.References)
	}
}

func TestDraftReferencesKeepDuplicateAssetsAndWireRolesStable(test *testing.T) {
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(test)
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-last-frame"
	draft.Prompt = "混排参考"
	if _, err := nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}

	textSource, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	textSource, err = nodes.UpdateTextNodeBody(ctx, textSource.ID, "旁白")
	if err != nil {
		test.Fatal(err)
	}
	imageSource, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	imagePath := filepath.Join(test.TempDir(), "shared-reference.png")
	if err := os.WriteFile(imagePath, testPNG(test, 9, 6), 0o600); err != nil {
		test.Fatal(err)
	}
	shared, err := assets.ImportImageFile(ctx, "project", imagePath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, imageSource.ID, shared.ID); err != nil {
		test.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, textSource.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, imageSource.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	textWire := onlyNodeReferenceSlot(test, draft.References, textSource.ID)
	imageWire := onlyNodeReferenceSlot(test, draft.References, imageSource.ID)
	textWire.Role = "reference"
	imageWire.Role = "reference"
	draft.References = []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: shared.ID, Role: "reference"},
		textWire,
		{Kind: "independent_asset", AssetID: shared.ID, Role: "first_frame"},
		imageWire,
	}
	saved, err := nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	assertDraftReferenceSlots(test, saved.References, []draftReferenceExpectation{
		{kind: "independent_asset", assetID: shared.ID, role: "first_frame"},
		{kind: "node_reference", sourceNodeID: textSource.ID, assetID: textSource.CurrentAssetID, role: "reference"},
		{kind: "independent_asset", assetID: shared.ID, role: "last_frame"},
		{kind: "node_reference", sourceNodeID: imageSource.ID, assetID: shared.ID, role: "reference"},
	})

	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	reordered := []node.ReferenceSlot{
		draft.References[3],
		draft.References[1],
		draft.References[2],
		draft.References[0],
	}
	draft.References = reordered
	saved, err = nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	assertDraftReferenceSlots(test, saved.References, []draftReferenceExpectation{
		{kind: "node_reference", sourceNodeID: imageSource.ID, assetID: shared.ID, role: "first_frame"},
		{kind: "node_reference", sourceNodeID: textSource.ID, assetID: textSource.CurrentAssetID, role: "reference"},
		{kind: "independent_asset", assetID: shared.ID, role: "last_frame"},
		{kind: "independent_asset", assetID: shared.ID, role: "reference"},
	})

	if err := nodes.RemoveNodeReference(ctx, imageSource.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	remaining, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	assertDraftReferenceSlots(test, remaining.References, []draftReferenceExpectation{
		{kind: "node_reference", sourceNodeID: textSource.ID, assetID: textSource.CurrentAssetID, role: "reference"},
		{kind: "independent_asset", assetID: shared.ID, role: "first_frame"},
		{kind: "independent_asset", assetID: shared.ID, role: "last_frame"},
	})
}

type draftReferenceExpectation struct {
	kind         string
	sourceNodeID string
	assetID      string
	role         string
}

func onlyNodeReferenceSlot(
	test *testing.T,
	references []node.ReferenceSlot,
	sourceNodeID string,
) node.ReferenceSlot {
	test.Helper()
	var matches []node.ReferenceSlot
	for _, reference := range references {
		if reference.Kind == "node_reference" && reference.SourceNodeID == sourceNodeID {
			matches = append(matches, reference)
		}
	}
	if len(matches) != 1 {
		test.Fatalf("source %s matches = %d, want 1; references = %#v", sourceNodeID, len(matches), references)
	}
	return matches[0]
}

func assertDraftReferenceSlots(
	test *testing.T,
	references []node.ReferenceSlot,
	expected []draftReferenceExpectation,
) {
	test.Helper()
	if len(references) != len(expected) {
		test.Fatalf("reference count = %d, want %d; references = %#v", len(references), len(expected), references)
	}
	for index, want := range expected {
		got := references[index]
		if got.Kind != want.kind || got.SourceNodeID != want.sourceNodeID ||
			got.AssetID != want.assetID || got.Role != want.role {
			test.Fatalf("reference %d = %#v, want %#v", index, got, want)
		}
	}
}
