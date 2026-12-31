package node_test

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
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
			Prompt: asset.ArchivedPromptTokensFromText("复用提示词"), ParamsJSON: `{"seed":"7","style":"clean"}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "槽位一", BlobID: source.BlobID},
				{SlotIndex: 1, Role: "last_frame", Kind: "image", Name: "槽位二", BlobID: source.BlobID},
			},
		}, nil
	}))
	target, _ := nodes.CreateNodeForTest(ctx, "target-project", "image")
	saved, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "[]", "prompt")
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
	rows, _ := store.Query(ctx, "SELECT slot,asset_id FROM node_config_assets WHERE node_id=? ORDER BY slot", target.ID)
	if len(rows.Values) != 2 || rows.Values[0][0] != "reference:0:first_frame" || rows.Values[1][0] != "reference:1:last_frame" ||
		rows.Values[0][1] != saved.References[0].AssetID || rows.Values[1][1] != saved.References[1].AssetID {
		t.Fatalf("stored config assets = %#v", rows.Values)
	}
	if fresh, _ := nodes.GetNodeConfig(ctx, target.ID); !reflect.DeepEqual(saved, fresh) {
		t.Fatalf("returned != persisted: %#v vs %#v", saved, fresh)
	}
	if usages, _ := nodes.AssetUsages(ctx, saved.References[0].AssetID); len(usages) != 2 || usages[0].NodeID != target.ID || usages[1].NodeID != target.ID {
		t.Fatalf("config asset usages = %#v", usages)
	}
}

func TestApplySavedPromptPreservesWiresAndDeduplicates(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	source := importTestImage(t, assets, "source-project", "wire-source.png", 6, 4)
	oldIndep := importTestImage(t, assets, "source-project", "old-independent.png", 3, 2)
	target, _ := nodes.CreateNodeForTest(ctx, "target-project", "video")
	sourceNode, _ := nodes.CreateNodeForTest(ctx, "target-project", "image")
	attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
		"wire-source-item":     {ID: "wire-source-item", Scope: "global", Kind: "image", Name: "源图", BlobID: source.BlobID},
		"old-independent-item": {ID: "old-independent-item", Scope: "global", Kind: "image", Name: "旧独立", BlobID: oldIndep.BlobID},
	}, errors.New("scope mismatch"))
	_, _ = nodes.FillEmptyNodeFromLibraryItem(ctx, sourceNode.ID, "wire-source-item")
	_ = nodes.AddNodeReference(ctx, sourceNode.ID, target.ID)
	config, _ := nodes.GetNodeConfig(ctx, target.ID)
	config.InputMode = "first-last-frame"
	config.References[0].Role = "first_frame"
	saved, _ := nodes.SaveNodeConfig(ctx, target.ID, config)
	withOld, _ := nodes.AddConfigLibraryReference(ctx, target.ID, saved.Revision, "old-independent-item", "last_frame")
	nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt", Scope: "global", NodeKind: "video", Prompt: asset.ArchivedPromptTokensFromText("带动画参考"), ParamsJSON: `{"duration":"5"}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "首帧", BlobID: source.BlobID},
				{SlotIndex: 1, Role: "last_frame", Kind: "image", Name: "尾帧", BlobID: source.BlobID},
			},
		}, nil
	}))
	applied, err := nodes.ApplySavedPrompt(ctx, target.ID, int64(withOld.Revision), testWireSignature(withOld.References), "prompt")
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
		target, _ := nodes.CreateNodeForTest(ctx, "target-project", "image")
		attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
			"existing-item": {ID: "existing-item", Scope: "global", Kind: "image", Name: "现有", BlobID: existing.BlobID},
		}, errors.New("scope mismatch"))
		_, _ = nodes.AddConfigLibraryReference(ctx, target.ID, 0, "existing-item", "reference")
		nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "prompt", Scope: "global", NodeKind: "image", Prompt: asset.ArchivedPromptTokensFromText("过期"), ParamsJSON: `{}`,
				Attachments: []node.SavedPromptAttachmentRecipe{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "不应创建", BlobID: rejected.BlobID}},
			}, nil
		}))
		if _, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "[]", "prompt"); !errors.Is(err, node.ErrConfigRevisionConflict) {
			t.Fatalf("stale prompt err = %v", err)
		}
		if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", rejected.BlobID); got != 0 {
			t.Fatalf("stale prompt left %d assets", got)
		}
		if d, _ := nodes.GetNodeConfig(ctx, target.ID); d.Revision != 1 || promptText(d.Prompt) != "" || len(d.References) != 1 {
			t.Fatalf("config changed = %#v", d)
		}
	})

	t.Run("invalid_params_without_creating_asset", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, nil)
		source := importTestImage(t, assets, "source-project", "invalid-params.png", 4, 3)
		nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "prompt", Scope: "global", NodeKind: "image", Prompt: asset.ArchivedPromptTokensFromText("非法参数"), ParamsJSON: `{"seed":`,
				Attachments: []node.SavedPromptAttachmentRecipe{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "附件", BlobID: source.BlobID}},
			}, nil
		}))
		target, _ := nodes.CreateNodeForTest(ctx, "target-project", "image")
		if _, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "[]", "prompt"); err == nil {
			t.Fatal("invalid params JSON accepted")
		}
		if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project' AND blob_id=?", source.BlobID); got != 0 {
			t.Fatalf("invalid params left %d assets", got)
		}
		if d, _ := nodes.GetNodeConfig(ctx, target.ID); d.Revision != 0 || promptText(d.Prompt) != "" || len(d.References) != 0 {
			t.Fatalf("config changed = %#v", d)
		}
	})

	t.Run("restores_deleted_provider_config", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		catalog := newTestGeneration(t)
		models, _ := catalog.ListModels(ctx, "image")
		model := models[0]
		resolved := catalog.ResolveModelForNode(ctx, model.ProviderID, model.ModelID, "image")
		inputMode := resolved.Capabilities.Modes[0].ID
		_ = catalog.DeleteProvider(ctx, model.ProviderID)
		_, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, catalog)
		source := importTestImage(t, assets, "source-project", "deleted-provider.png", 7, 3)
		nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "prompt", Scope: "global", NodeKind: "image",
				ProviderID: model.ProviderID, ModelID: model.ModelID, InputMode: inputMode,
				Prompt: asset.ArchivedPromptTokensFromText("保留的提示词"), ParamsJSON: `{"resolution":"1K"}`,
				Attachments: []node.SavedPromptAttachmentRecipe{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "附件", BlobID: source.BlobID}},
			}, nil
		}))
		target, _ := nodes.CreateNodeForTest(ctx, "target-project", "image")
		applied, err := nodes.ApplySavedPrompt(ctx, target.ID, 0, "[]", "prompt")
		if err != nil || applied.Evaluated.ModelStatus != node.ModelStatusUnavailable ||
			promptText(applied.Prompt) != "保留的提示词" || applied.Params["resolution"] != "1K" ||
			len(applied.References) != 1 || applied.References[0].Media == nil ||
			!hasConfigIssue(applied.Evaluated.SubmitErrors, "provider_unavailable") {
			t.Fatalf("deleted provider applied = %#v, err=%v", applied, err)
		}
	})
}

func TestApplySavedPromptRemapsSlotsWithOneToOneWireReuseAndDetachedRef(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	catalog := newTestGeneration(t)
	models, err := catalog.ListModels(ctx, "video")
	if err != nil || len(models) == 0 {
		t.Fatalf("ListModels = %#v, %v", models, err)
	}
	model := models[0]
	inputMode := "omni-reference"
	_, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, catalog)

	shared := importTestImage(t, assets, "source-project", "hero.png", 6, 4)
	target, _ := nodes.CreateNodeForTest(ctx, "target-project", "video")
	wireNodeA, _ := nodes.CreateNodeForTest(ctx, "target-project", "image")
	wireNodeB, _ := nodes.CreateNodeForTest(ctx, "target-project", "image")
	attachTestLibraryItems(nodes, map[string]node.LibraryItemMedia{
		"shared-item": {ID: "shared-item", Scope: "global", Kind: "image", Name: "主角", BlobID: shared.BlobID},
	}, errors.New("scope mismatch"))
	_, _ = nodes.FillEmptyNodeFromLibraryItem(ctx, wireNodeA.ID, "shared-item")
	_, _ = nodes.FillEmptyNodeFromLibraryItem(ctx, wireNodeB.ID, "shared-item")
	if err := nodes.AddNodeReference(ctx, wireNodeA.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, wireNodeB.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	beforeConfig, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil || len(beforeConfig.References) != 2 {
		t.Fatalf("beforeConfig = %#v, %v", beforeConfig, err)
	}
	wireAID := beforeConfig.References[0].ID
	wireBID := beforeConfig.References[1].ID

	nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt-remap", Scope: "global", NodeKind: "video",
			ProviderID: model.ProviderID, ModelID: model.ModelID, InputMode: inputMode,
			Prompt: []asset.ArchivedPromptToken{
				asset.NewArchivedTextToken("合成 "),
				asset.NewArchivedRefToken(0, "图A"),
				asset.NewArchivedRefToken(1, "图B"),
				asset.NewArchivedRefToken(2, "图C"),
				asset.NewArchivedRefToken(-1, "未勾选背景"),
			},
			ParamsJSON: `{}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "reference", Kind: "image", Name: "hero-a.png", BlobID: shared.BlobID},
				{SlotIndex: 1, Role: "reference", Kind: "image", Name: "hero-b.png", BlobID: shared.BlobID},
				{SlotIndex: 2, Role: "reference", Kind: "image", Name: "hero-c.png", BlobID: shared.BlobID},
			},
		}, nil
	}))

	applied, transition, err := nodes.ApplySavedPromptWithTransition(ctx, target.ID, int64(beforeConfig.Revision), testWireSignature(beforeConfig.References), "prompt-remap")
	if err != nil {
		t.Fatal(err)
	}
	if len(applied.References) != 3 {
		t.Fatalf("expected 3 references (2 reused wires + 1 new independent), got %#v", applied.References)
	}
	newIndepID := applied.References[2].ID
	if applied.References[0].ID != wireAID || applied.References[1].ID != wireBID ||
		applied.References[2].Kind != "independent_asset" || newIndepID == "" ||
		newIndepID == wireAID || newIndepID == wireBID {
		t.Fatalf("unexpected slot IDs = %#v", applied.References)
	}
	if len(applied.Prompt) != 5 {
		t.Fatalf("unexpected prompt tokens = %#v", applied.Prompt)
	}
	if applied.Prompt[1].Type != generation.PromptTokenTypeRef || applied.Prompt[1].SlotID != wireAID || applied.Prompt[1].FallbackLabel != "图A" {
		t.Fatalf("ref 0 = %#v, want slot %s", applied.Prompt[1], wireAID)
	}
	if applied.Prompt[2].Type != generation.PromptTokenTypeRef || applied.Prompt[2].SlotID != wireBID || applied.Prompt[2].FallbackLabel != "图B" {
		t.Fatalf("ref 1 = %#v, want slot %s", applied.Prompt[2], wireBID)
	}
	if applied.Prompt[3].Type != generation.PromptTokenTypeRef || applied.Prompt[3].SlotID != newIndepID || applied.Prompt[3].FallbackLabel != "图C" {
		t.Fatalf("ref 2 = %#v, want slot %s", applied.Prompt[3], newIndepID)
	}
	detached := applied.Prompt[4]
	if detached.Type != generation.PromptTokenTypeRef || detached.SlotID == "" || detached.FallbackLabel != "未勾选背景" {
		t.Fatalf("detached ref = %#v", detached)
	}
	for _, ref := range applied.References {
		if ref.ID == detached.SlotID {
			t.Fatalf("detached ref slot_id %s collided with live reference", detached.SlotID)
		}
	}
	validation, err := validateNodeConfigStored(t, ctx, nodes, target.ID)
	if err != nil || validation.Valid || !hasValidationCode(validation, "prompt_ref_invalid") {
		t.Fatalf("expected prompt_ref_invalid validation error, got %#v, err=%v", validation, err)
	}
	if len(transition.After.Prompt) != 5 {
		t.Fatalf("transition.After.Prompt = %#v", transition.After.Prompt)
	}
}

func TestCreateNodeFromSavedPromptRemapsSlotsAndDetachedRefBlocksSubmit(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	catalog := newTestGeneration(t)
	models, err := catalog.ListModels(ctx, "image")
	if err != nil || len(models) == 0 {
		t.Fatalf("ListModels = %#v, %v", models, err)
	}
	model := models[0]
	store, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, catalog)
	shared := importTestImage(t, assets, "source-project", "ref.png", 6, 4)

	nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt-create", Scope: "global", NodeKind: "image",
			ProviderID: model.ProviderID, ModelID: model.ModelID, InputMode: "text-to-image",
			Prompt: []asset.ArchivedPromptToken{
				asset.NewArchivedRefToken(0, "参考一"),
				asset.NewArchivedTextToken(" + "),
				asset.NewArchivedRefToken(1, "参考二"),
				asset.NewArchivedRefToken(-1, "已移除视频"),
			},
			ParamsJSON: `{}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "reference", Kind: "image", Name: "ref-1.png", BlobID: shared.BlobID},
				{SlotIndex: 1, Role: "reference", Kind: "image", Name: "ref-2.png", BlobID: shared.BlobID},
			},
		}, nil
	}))

	created, statements, _, err := nodes.PrepareNodeFromSavedPromptStatements(ctx, "target-project", "prompt-create")
	if err != nil {
		t.Fatal(err)
	}
	if created.Config == nil || len(created.Config.References) != 2 {
		t.Fatalf("created.Config = %#v", created.Config)
	}
	slot0ID := created.Config.References[0].ID
	slot1ID := created.Config.References[1].ID
	if slot0ID == "" || slot1ID == "" || slot0ID == slot1ID {
		t.Fatalf("slot IDs = %q, %q", slot0ID, slot1ID)
	}
	if len(created.Config.Prompt) != 4 ||
		created.Config.Prompt[0].SlotID != slot0ID ||
		created.Config.Prompt[2].SlotID != slot1ID ||
		created.Config.Prompt[3].SlotID == "" ||
		created.Config.Prompt[3].SlotID == slot0ID ||
		created.Config.Prompt[3].SlotID == slot1ID ||
		created.Config.Prompt[3].FallbackLabel != "已移除视频" {
		t.Fatalf("created.Config.Prompt = %#v", created.Config.Prompt)
	}
	if len(created.Config.Evaluated.SubmitErrors) == 0 {
		t.Fatalf("expected submit error on created node config, got %#v", created.Config)
	}
	if _, err := store.Transaction(ctx, statements); err != nil {
		t.Fatal(err)
	}
	validation, err := validateNodeConfigStored(t, ctx, nodes, created.ID)
	if err != nil || validation.Valid || !hasValidationCode(validation, "prompt_ref_invalid") {
		t.Fatalf("expected prompt_ref_invalid on created node, got %#v, err=%v", validation, err)
	}
}
