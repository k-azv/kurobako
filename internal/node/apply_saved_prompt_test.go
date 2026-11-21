package node_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
)

type savedPromptReaderFunc func(context.Context, string, string) (node.SavedPromptRecipe, error)

func (read savedPromptReaderFunc) GetSavedPromptRecipe(ctx context.Context, id, targetProjectID string) (node.SavedPromptRecipe, error) {
	return read(ctx, id, targetProjectID)
}

type libraryItemReaderFunc func(context.Context, string, string) (node.LibraryItemMedia, error)

func (read libraryItemReaderFunc) GetLibraryMediaItem(ctx context.Context, id, targetProjectID string) (node.LibraryItemMedia, error) {
	return read(ctx, id, targetProjectID)
}

func importTestBlob(test *testing.T, assets *asset.Service, name string, width, height int) asset.Asset {
	test.Helper()
	path := filepath.Join(test.TempDir(), name)
	if err := os.WriteFile(path, testPNG(test, width, height), 0o600); err != nil {
		test.Fatal(err)
	}
	record, err := assets.ImportImageFile(context.Background(), "source-project", path)
	if err != nil {
		test.Fatal(err)
	}
	return record
}

func TestApplySavedPromptSharesBlobAcrossSlotsAndHydratesPendingAssets(test *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStoreWithCatalog(test, nil)
	source := importTestBlob(test, assets, "shared-slot.png", 8, 5)
	reader := savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt", Scope: "global", NodeKind: "image",
			ProviderID: "provider", ModelID: "model", InputMode: "reference",
			Prompt: "复用提示词", ParamsJSON: `{"seed":"7","style":"clean"}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "槽位一", BlobID: source.BlobID},
				{SlotIndex: 1, Role: "last_frame", Kind: "image", Name: "槽位二", BlobID: source.BlobID},
			},
		}, nil
	})
	nodes.AttachSavedPrompts(reader)
	target, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	saved, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "prompt")
	if err != nil {
		test.Fatal(err)
	}
	if saved.Revision != 1 || saved.Prompt != "复用提示词" || saved.ProviderID != "provider" ||
		saved.ModelID != "model" || saved.InputMode != "reference" ||
		saved.Params["seed"] != "7" || saved.Params["style"] != "clean" ||
		len(saved.References) != 2 {
		test.Fatalf("applied saved prompt = %#v", saved)
	}
	if saved.References[0].AssetID == "" || saved.References[0].AssetID != saved.References[1].AssetID ||
		saved.References[0].Role != "first_frame" || saved.References[1].Role != "last_frame" {
		test.Fatalf("saved prompt references = %#v", saved.References)
	}
	for _, slot := range saved.References {
		if slot.Media == nil || slot.Media.Width != 8 || slot.Media.Height != 5 {
			test.Fatalf("unhydrated slot = %#v", slot)
		}
	}
	assetRecord, err := assets.GetAsset(ctx, saved.References[0].AssetID)
	if err != nil {
		test.Fatal(err)
	}
	if assetRecord.ProjectID != "target-project" || assetRecord.BlobID != source.BlobID {
		test.Fatalf("materialized asset = %#v", assetRecord)
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", source.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		test.Fatalf("project asset count = %#v", rows.Values)
	}
	rows, err = store.Query(ctx, "SELECT slot,asset_id FROM node_drafts WHERE node_id=? ORDER BY slot", target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 2 ||
		rows.Values[0][0] != "reference:0:first_frame" ||
		rows.Values[1][0] != "reference:1:last_frame" ||
		rows.Values[0][1] != saved.References[0].AssetID ||
		rows.Values[1][1] != saved.References[1].AssetID {
		test.Fatalf("stored draft assets = %#v", rows.Values)
	}
	fresh, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(saved, fresh) {
		test.Fatalf("returned draft differs from persisted draft:\nreturned %#v\nfresh %#v", saved, fresh)
	}
	usages, err := nodes.AssetUsages(ctx, saved.References[0].AssetID)
	if err != nil {
		test.Fatal(err)
	}
	if len(usages) != 2 || usages[0].NodeID != target.ID || usages[1].NodeID != target.ID {
		test.Fatalf("draft asset usages = %#v", usages)
	}
}

func TestApplySavedPromptPreservesWiresAndDeduplicatesByBlobAndRole(test *testing.T) {
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(test)
	source := importTestBlob(test, assets, "wire-source.png", 6, 4)
	oldIndependent := importTestBlob(test, assets, "old-independent.png", 3, 2)
	target, err := nodes.CreateNode(ctx, "target-project", "video")
	if err != nil {
		test.Fatal(err)
	}
	sourceNode, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	items := map[string]node.LibraryItemMedia{
		"wire-source-item": {
			ID: "wire-source-item", Scope: "global", Kind: "image", Name: "源图", BlobID: source.BlobID,
		},
		"old-independent-item": {
			ID: "old-independent-item", Scope: "global", Kind: "image", Name: "旧独立素材", BlobID: oldIndependent.BlobID,
		},
	}
	nodes.AttachLibraryItems(libraryItemReaderFunc(func(_ context.Context, id, _ string) (node.LibraryItemMedia, error) {
		item, ok := items[id]
		if !ok {
			return node.LibraryItemMedia{}, errors.New("missing item")
		}
		return item, nil
	}))
	if _, err := nodes.FillEmptyNodeFromLibraryItem(ctx, sourceNode.ID, "wire-source-item"); err != nil {
		test.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, sourceNode.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-last-frame"
	draft.References[0].Role = "first_frame"
	if _, err := nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}
	withOld, err := nodes.AddDraftLibraryReference(ctx, target.ID, draft.Revision+1, "old-independent-item", "last_frame")
	if err != nil {
		test.Fatal(err)
	}
	reader := savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt", Scope: "global", NodeKind: "video",
			Prompt: "带动画参考", ParamsJSON: `{"duration":"5"}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "首帧", BlobID: source.BlobID},
				{SlotIndex: 1, Role: "last_frame", Kind: "image", Name: "尾帧", BlobID: source.BlobID},
			},
		}, nil
	})
	nodes.AttachSavedPrompts(reader)
	applied, err := nodes.ApplySavedPrompt(ctx, target.ID, withOld.Revision, "prompt")
	if err != nil {
		test.Fatal(err)
	}
	if len(applied.References) != 2 {
		test.Fatalf("applied references = %#v", applied.References)
	}
	if applied.References[0].Kind != "node_reference" || applied.References[0].SourceNodeID != sourceNode.ID ||
		applied.References[0].Role != "first_frame" {
		test.Fatalf("wire was not preserved = %#v", applied.References[0])
	}
	if applied.References[1].Kind != "independent_asset" || applied.References[1].Role != "last_frame" {
		test.Fatalf("last frame was deduplicated away = %#v", applied.References[1])
	}
	for _, reference := range applied.References {
		if reference.Kind == "independent_asset" && reference.AssetID == oldIndependent.ID {
			test.Fatal("old independent asset survived prompt application")
		}
	}
	detail, err := nodes.GetNode(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != sourceNode.ID {
		test.Fatalf("canvas wire was lost = %#v", detail.NodeReferences)
	}
}

func TestApplySavedPromptRejectsStaleRevisionWithoutCreatingAsset(test *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStoreWithCatalog(test, nil)
	existing := importTestBlob(test, assets, "existing.png", 4, 4)
	rejected := importTestBlob(test, assets, "rejected.png", 5, 3)
	target, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	nodes.AttachLibraryItems(libraryItemReaderFunc(func(_ context.Context, id, _ string) (node.LibraryItemMedia, error) {
		if id != "existing-item" {
			return node.LibraryItemMedia{}, errors.New("missing item")
		}
		return node.LibraryItemMedia{
			ID: "existing-item", Scope: "global", Kind: "image", Name: "现有", BlobID: existing.BlobID,
		}, nil
	}))
	if _, err := nodes.AddDraftLibraryReference(ctx, target.ID, 0, "existing-item", "reference"); err != nil {
		test.Fatal(err)
	}
	reader := savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt", Scope: "global", NodeKind: "image", Prompt: "过期",
			ParamsJSON: `{}`,
			Attachments: []node.SavedPromptAttachmentRecipe{{
				SlotIndex: 0, Role: "reference", Kind: "image", Name: "不应创建", BlobID: rejected.BlobID,
			}},
		}, nil
	})
	nodes.AttachSavedPrompts(reader)
	if _, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "prompt"); !errors.Is(err, node.ErrDraftRevisionConflict) {
		test.Fatalf("stale prompt application = %v", err)
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", rejected.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("stale prompt left an asset = %#v", rows.Values)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.Revision != 1 || draft.Prompt != "" || len(draft.References) != 1 {
		test.Fatalf("draft changed after stale prompt = %#v", draft)
	}
}

func TestApplySavedPromptRejectsInvalidParamsWithoutCreatingAsset(test *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStoreWithCatalog(test, nil)
	source := importTestBlob(test, assets, "invalid-params.png", 4, 3)
	reader := savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt", Scope: "global", NodeKind: "image",
			Prompt: "非法参数", ParamsJSON: `{"seed":`,
			Attachments: []node.SavedPromptAttachmentRecipe{{
				SlotIndex: 0, Role: "reference", Kind: "image", Name: "附件", BlobID: source.BlobID,
			}},
		}, nil
	})
	nodes.AttachSavedPrompts(reader)
	target, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "prompt"); err == nil {
		test.Fatal("invalid params JSON was accepted")
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", source.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("invalid params left an asset = %#v", rows.Values)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.Revision != 0 || draft.Prompt != "" || len(draft.References) != 0 {
		test.Fatalf("draft changed after invalid params = %#v", draft)
	}
}

func TestApplySavedPromptRestoresDeletedProviderConfiguration(test *testing.T) {
	ctx := context.Background()
	catalog := newTestGeneration(test)
	models, err := catalog.ListModels(ctx, "image")
	if err != nil {
		test.Fatal(err)
	}
	if len(models) == 0 || len(models[0].Modes) == 0 {
		test.Fatalf("image models = %#v", models)
	}
	model := models[0]
	providerID := model.ProviderID
	if err := catalog.DeleteProvider(ctx, providerID); err != nil {
		test.Fatal(err)
	}
	_, assets, _, nodes, _ := newTestNodeStoreWithCatalog(test, catalog)
	source := importTestBlob(test, assets, "deleted-provider.png", 7, 3)
	reader := savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt", Scope: "global", NodeKind: "image",
			ProviderID: providerID, ModelID: model.ID, InputMode: model.Modes[0].ID,
			Prompt: "保留的提示词", ParamsJSON: `{"resolution":"1K"}`,
			Attachments: []node.SavedPromptAttachmentRecipe{{
				SlotIndex: 0, Role: "reference", Kind: "image", Name: "附件", BlobID: source.BlobID,
			}},
		}, nil
	})
	nodes.AttachSavedPrompts(reader)
	target, err := nodes.CreateNode(ctx, "target-project", "image")
	if err != nil {
		test.Fatal(err)
	}
	applied, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "prompt")
	if err != nil {
		test.Fatal(err)
	}
	if applied.ProviderAvailable || applied.ModelAvailable {
		test.Fatalf("deleted provider availability = %#v", applied)
	}
	if applied.Prompt != "保留的提示词" || applied.Params["resolution"] != "1K" ||
		len(applied.References) != 1 || applied.References[0].Media == nil {
		test.Fatalf("deleted provider draft lost configuration = %#v", applied)
	}
	if !strings.Contains(strings.Join(applied.Errors, "\n"), "原服务商已被删除或不可用") {
		test.Fatalf("deleted provider errors = %#v", applied.Errors)
	}
}
