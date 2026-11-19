package node_test

import (
	"context"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDraftPersistenceAndReferences(test *testing.T) {
	ctx := context.Background()
	databasePath := filepath.Join(test.TempDir(), "draft.db")
	store, err := platform.OpenStore(ctx, databasePath)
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
	source, _ := nodes.CreateNode(ctx, "project", "text")
	target, _ := nodes.CreateNode(ctx, "project", "video")
	if err = nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || len(draft.References) != 1 {
		test.Fatal(draft, err)
	}
	draft.ModelID = "demo-video-text"
	draft.Prompt = "镜头缓慢推进"
	draft.InputMode = "text-to-video"
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}
	if err = store.Close(); err != nil {
		test.Fatal(err)
	}
	reopened, err := platform.OpenStore(ctx, databasePath)
	if err != nil {
		test.Fatal(err)
	}
	defer reopened.Close()
	assets = asset.New(reopened, changes, testMediaServer(test))
	nodes = node.New(reopened, assets, changes, generation.New())
	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || draft.Prompt != "镜头缓慢推进" || len(draft.References) != 1 {
		test.Fatal(draft, err)
	}
	text, _ := assets.CreateText(ctx, "project", "正文")
	draft.References = append(draft.References, node.ReferenceSlot{Kind: "independent_asset", AssetID: text.ID, Role: "reference"})
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err == nil {
		test.Fatal("text accepted")
	}
}

func TestIndependentMediaSurvivesSourceChanges(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "independent.db"))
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
	assets.RegisterUsageChecker(nodes)
	source, _ := nodes.CreateNode(ctx, "project", "image")
	target, _ := nodes.CreateNode(ctx, "project", "video")
	path := filepath.Join(test.TempDir(), "reference.png")
	if err = os.WriteFile(path, testPNG(test, 11, 5), 0600); err != nil {
		test.Fatal(err)
	}
	original, err := assets.ImportImageFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	replacement, err := assets.ImportImageFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.SetNodeContent(ctx, source.ID, original.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-frame"
	draft.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: original.ID, Role: "first_frame"}}
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.SetNodeContent(ctx, source.ID, replacement.ID); err != nil {
		test.Fatal(err)
	}
	if err = nodes.DeleteNode(ctx, source.ID); err != nil {
		test.Fatal(err)
	}
	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || draft.References[0].AssetID != original.ID || draft.References[0].Media == nil {
		test.Fatal(draft, err)
	}
	detail, _ := nodes.GetNode(ctx, target.ID)
	if len(detail.NodeReferences) != 0 {
		test.Fatal(detail)
	}
	if err = assets.DeleteAsset(ctx, original.ID); err == nil || !strings.Contains(err.Error(), target.ID) {
		test.Fatal(err)
	}
	draft.References = []node.ReferenceSlot{}
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}
	if err = assets.DeleteAsset(ctx, original.ID); err != nil {
		test.Fatal(err)
	}
}

func TestChangeNodeTypeResetsDraftAndPreservesReferences(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "change-type.db"))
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
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	if err = nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	path := filepath.Join(test.TempDir(), "reference.png")
	if err = os.WriteFile(path, testPNG(test, 5, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	image, err := assets.ImportImageFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.Prompt = "旧视频草稿"
	draft.Params["duration"] = "10"
	draft.References = append(draft.References, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: image.ID, Role: "reference",
	})
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}

	changed, err := nodes.ChangeNodeType(ctx, target.ID, "audio")
	if err != nil {
		test.Fatal(err)
	}
	if changed.Type != "audio" || changed.Draft != nil || len(changed.DraftAssets) != 0 || len(changed.NodeReferences) != 1 {
		test.Fatalf("changed node = %#v", changed)
	}

	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.ModelID != "demo-audio" || draft.InputMode != "tts" || draft.Prompt != "" ||
		draft.Params["voice"] != "neutral" || draft.Params["speed"] != "1" {
		test.Fatalf("reset draft = %#v", draft)
	}
	if len(draft.References) != 1 || draft.References[0].Kind != "node_reference" ||
		draft.References[0].SourceNodeID != source.ID || draft.References[0].AssetID != "" {
		test.Fatalf("references = %#v", draft.References)
	}
}

func TestTextDraftSupportsPromptAndIndependentImage(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "text-draft.db"))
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

	text, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, text.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.ModelID != "demo-text" || draft.InputMode != "script" {
		test.Fatalf("default text draft = %#v", draft)
	}
	path := filepath.Join(test.TempDir(), "reference.png")
	if err = os.WriteFile(path, testPNG(test, 8, 4), 0o600); err != nil {
		test.Fatal(err)
	}
	image, err := assets.ImportImageFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	draft.Prompt = "扩写第三镜"
	draft.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: image.ID, Role: "reference",
	}}
	saved, err := nodes.SaveNodeDraft(ctx, text.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if saved.Prompt != draft.Prompt || len(saved.References) != 1 || saved.References[0].AssetID != image.ID {
		test.Fatalf("saved text draft = %#v", saved)
	}
	if len(saved.Warnings) != 0 {
		test.Fatalf("text draft warnings = %#v", saved.Warnings)
	}
}
