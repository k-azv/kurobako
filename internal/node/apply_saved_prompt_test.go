package node_test

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestApplySavedPromptSharesBlobAndHydrates(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, nil)
	source := importTestImage(t, assets, "source-project", "shared-slot.png", 8, 5)
	nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt", Scope: "global", NodeKind: "image",
			ProviderID: "provider", ModelID: "model", InputMode: "reference",
			Prompt: "复用提示词", ParamsJSON: `{"seed":"7","style":"clean"}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "槽位一", BlobID: source.BlobID},
				{SlotIndex: 1, Role: "last_frame", Kind: "image", Name: "槽位二", BlobID: source.BlobID},
			},
		}, nil
	}))
	target, _ := nodes.CreateNode(ctx, "target-project", "image")
	saved, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "prompt")
	if err != nil {
		t.Fatal(err)
	}
	if saved.Revision != 1 || promptText(saved.Prompt) != "复用提示词" || saved.ProviderID != "provider" ||
		saved.ModelID != "model" || saved.InputMode != "reference" ||
		saved.Params["seed"] != "7" || saved.Params["style"] != "clean" ||
		len(saved.References) != 2 || saved.References[0].AssetID == "" ||
		saved.References[0].AssetID != saved.References[1].AssetID ||
		saved.References[0].Role != "first_frame" || saved.References[1].Role != "last_frame" {
		t.Fatalf("applied saved prompt = %#v", saved)
	}
	for _, s := range saved.References {
		if s.Media == nil || s.Media.Width != 8 || s.Media.Height != 5 {
			t.Fatalf("unhydrated slot = %#v", s)
		}
	}
	a, _ := assets.GetAsset(ctx, saved.References[0].AssetID)
	if a.ProjectID != "target-project" || a.BlobID != source.BlobID ||
		testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", source.BlobID) != 1 {
		t.Fatalf("materialized asset = %#v", a)
	}
	rows, _ := store.Query(ctx, "SELECT slot,asset_id FROM node_drafts WHERE node_id=? ORDER BY slot", target.ID)
	if len(rows.Values) != 2 || rows.Values[0][0] != "reference:0:first_frame" || rows.Values[1][0] != "reference:1:last_frame" ||
		rows.Values[0][1] != saved.References[0].AssetID || rows.Values[1][1] != saved.References[1].AssetID {
		t.Fatalf("stored draft assets = %#v", rows.Values)
	}
	if fresh, _ := nodes.GetNodeDraft(ctx, target.ID); !reflect.DeepEqual(saved, fresh) {
		t.Fatalf("returned != persisted: %#v vs %#v", saved, fresh)
	}
	if usages, _ := nodes.AssetUsages(ctx, saved.References[0].AssetID); len(usages) != 2 || usages[0].NodeID != target.ID || usages[1].NodeID != target.ID {
		t.Fatalf("draft asset usages = %#v", usages)
	}
}

func TestApplySavedPromptPreservesWiresAndDeduplicates(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	source := importTestImage(t, assets, "source-project", "wire-source.png", 6, 4)
	oldIndep := importTestImage(t, assets, "source-project", "old-independent.png", 3, 2)
	target, _ := nodes.CreateNode(ctx, "target-project", "video")
	sourceNode, _ := nodes.CreateNode(ctx, "target-project", "image")
	attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
		"wire-source-item":     {ID: "wire-source-item", Scope: "global", Kind: "image", Name: "源图", BlobID: source.BlobID},
		"old-independent-item": {ID: "old-independent-item", Scope: "global", Kind: "image", Name: "旧独立", BlobID: oldIndep.BlobID},
	}, errors.New("scope mismatch"))
	_, _ = nodes.FillEmptyNodeFromLibraryItem(ctx, sourceNode.ID, "wire-source-item")
	_ = nodes.AddNodeReference(ctx, sourceNode.ID, target.ID)
	draft, _ := nodes.GetNodeDraft(ctx, target.ID)
	draft.InputMode = "first-last-frame"
	draft.References[0].Role = "first_frame"
	saved, _ := nodes.SaveNodeDraft(ctx, target.ID, draft)
	withOld, _ := nodes.AddDraftLibraryReference(ctx, target.ID, saved.Revision, "old-independent-item", "last_frame")
	nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt", Scope: "global", NodeKind: "video", Prompt: "带动画参考", ParamsJSON: `{"duration":"5"}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "首帧", BlobID: source.BlobID},
				{SlotIndex: 1, Role: "last_frame", Kind: "image", Name: "尾帧", BlobID: source.BlobID},
			},
		}, nil
	}))
	applied, err := nodes.ApplySavedPrompt(ctx, target.ID, withOld.Revision, "prompt")
	if err != nil || len(applied.References) != 2 ||
		applied.References[0].Kind != "node_reference" || applied.References[0].SourceNodeID != sourceNode.ID || applied.References[0].Role != "first_frame" ||
		applied.References[1].Kind != "independent_asset" || applied.References[1].Role != "last_frame" {
		t.Fatalf("applied = %#v, err=%v", applied, err)
	}
	for _, r := range applied.References {
		if r.Kind == "independent_asset" && r.AssetID == oldIndep.ID {
			t.Fatal("old independent asset survived prompt application")
		}
	}
	if detail, _ := nodes.GetNode(ctx, target.ID); len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != sourceNode.ID {
		t.Fatalf("canvas wire lost = %#v", detail.NodeReferences)
	}
}

func TestApplySavedPromptErrorsAndDeletedProvider(t *testing.T) {
	t.Parallel()
	t.Run("stale_revision_without_creating_asset", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, nil)
		existing := importTestImage(t, assets, "source-project", "existing.png", 4, 4)
		rejected := importTestImage(t, assets, "source-project", "rejected.png", 5, 3)
		target, _ := nodes.CreateNode(ctx, "target-project", "image")
		attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
			"existing-item": {ID: "existing-item", Scope: "global", Kind: "image", Name: "现有", BlobID: existing.BlobID},
		}, errors.New("scope mismatch"))
		_, _ = nodes.AddDraftLibraryReference(ctx, target.ID, 0, "existing-item", "reference")
		nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "prompt", Scope: "global", NodeKind: "image", Prompt: "过期", ParamsJSON: `{}`,
				Attachments: []node.SavedPromptAttachmentRecipe{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "不应创建", BlobID: rejected.BlobID}},
			}, nil
		}))
		if _, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "prompt"); !errors.Is(err, node.ErrDraftRevisionConflict) {
			t.Fatalf("stale prompt err = %v", err)
		}
		if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", rejected.BlobID); got != 0 {
			t.Fatalf("stale prompt left %d assets", got)
		}
		if d, _ := nodes.GetNodeDraft(ctx, target.ID); d.Revision != 1 || promptText(d.Prompt) != "" || len(d.References) != 1 {
			t.Fatalf("draft changed = %#v", d)
		}
	})

	t.Run("invalid_params_without_creating_asset", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, nil)
		source := importTestImage(t, assets, "source-project", "invalid-params.png", 4, 3)
		nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "prompt", Scope: "global", NodeKind: "image", Prompt: "非法参数", ParamsJSON: `{"seed":`,
				Attachments: []node.SavedPromptAttachmentRecipe{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "附件", BlobID: source.BlobID}},
			}, nil
		}))
		target, _ := nodes.CreateNode(ctx, "target-project", "image")
		if _, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "prompt"); err == nil {
			t.Fatal("invalid params JSON accepted")
		}
		if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", source.BlobID); got != 0 {
			t.Fatalf("invalid params left %d assets", got)
		}
		if d, _ := nodes.GetNodeDraft(ctx, target.ID); d.Revision != 0 || promptText(d.Prompt) != "" || len(d.References) != 0 {
			t.Fatalf("draft changed = %#v", d)
		}
	})

	t.Run("restores_deleted_provider_config", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		catalog := newTestGeneration(t)
		models, _ := catalog.ListModels(ctx, "image")
		model := models[0]
		_ = catalog.DeleteProvider(ctx, model.ProviderID)
		_, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, catalog)
		source := importTestImage(t, assets, "source-project", "deleted-provider.png", 7, 3)
		nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "prompt", Scope: "global", NodeKind: "image",
				ProviderID: model.ProviderID, ModelID: model.ID, InputMode: model.Modes[0].ID,
				Prompt: "保留的提示词", ParamsJSON: `{"resolution":"1K"}`,
				Attachments: []node.SavedPromptAttachmentRecipe{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "附件", BlobID: source.BlobID}},
			}, nil
		}))
		target, _ := nodes.CreateNode(ctx, "target-project", "image")
		applied, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "prompt")
		if err != nil || applied.ProviderAvailable || applied.ModelAvailable ||
			promptText(applied.Prompt) != "保留的提示词" || applied.Params["resolution"] != "1K" ||
			len(applied.References) != 1 || applied.References[0].Media == nil ||
			!strings.Contains(strings.Join(applied.Errors, "\n"), "原服务商已被删除或不可用") {
			t.Fatalf("deleted provider applied = %#v, err=%v", applied, err)
		}
	})
}
