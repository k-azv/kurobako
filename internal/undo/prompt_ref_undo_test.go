package undo_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestUndoConfigRestoresSlotAndRevivesPromptRef(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := context.Background()
	proj := f.createProject(t, "提示词引用复活")
	provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "撤销引用账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	image := f.importPNG(t, proj.ID, "undo-ref.png", 3)
	if err := f.nodes.SetConfigAsset(ctx, target.Node.ID, "reference", image.ID); err != nil {
		t.Fatal(err)
	}
	config, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil || len(config.References) != 1 || config.References[0].ID == "" {
		t.Fatalf("config slots = %#v, err=%v", config.References, err)
	}
	slotID := config.References[0].ID
	model, err := f.catalog.ResolveProviderModel(ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
	config.Params = generation.DefaultParams(model, "reference")
	config.Prompt = []generation.PromptToken{{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"}}
	saved, err := f.nodes.SaveNodeConfig(ctx, target.Node.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	if valid, err := f.nodes.ValidateNodeConfig(ctx, target.Node.ID, node.NodeConfigPatch{}); err != nil || !valid.Valid {
		t.Fatalf("initial validation = %#v, err=%v", valid, err)
	}

	empty := []node.ReferenceSlot{}
	revision := saved.Revision
	removed, err := f.undo.UpdateNodeConfig(ctx, target.Node.ID, node.NodeConfigPatch{
		ExpectedRevision: &revision, References: &empty,
	})
	if err != nil || len(removed.References) != 0 {
		t.Fatalf("remove slot = %#v, err=%v", removed.References, err)
	}
	if len(removed.Prompt) != 1 || removed.Prompt[0].SlotID != slotID {
		t.Fatalf("removal rewrote prompt = %#v", removed.Prompt)
	}
	if _, err := f.nodes.SaveNodeConfig(ctx, target.Node.ID, removed); err != nil {
		t.Fatalf("invalid ref must stay saveable: %v", err)
	}
	invalid, err := f.nodes.ValidateNodeConfig(ctx, target.Node.ID, node.NodeConfigPatch{})
	if err != nil || invalid.Valid || !hasPromptRefIssue(invalid) {
		t.Fatalf("removed validation = %#v, err=%v", invalid, err)
	}

	res, err := f.undo.UndoNodeConfig(ctx, proj.ID, target.Node.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindEditConfig {
		t.Fatalf("undo config = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil || len(restored.References) != 1 || restored.References[0].ID != slotID {
		t.Fatalf("restored slots = %#v, err=%v", restored.References, err)
	}
	if len(restored.Prompt) != 1 || restored.Prompt[0].SlotID != slotID {
		t.Fatalf("prompt ref not revived: %#v", restored.Prompt)
	}
	valid, err := f.nodes.ValidateNodeConfig(ctx, target.Node.ID, node.NodeConfigPatch{})
	if err != nil || !valid.Valid {
		t.Fatalf("revived validation = %#v, err=%v", valid, err)
	}
}

func hasPromptRefIssue(result generation.ValidationResult) bool {
	for _, issue := range result.Errors {
		if issue.Code == "prompt_ref_invalid" {
			return true
		}
	}
	return false
}

type undoSavedPromptReaderFunc func(context.Context, string, string) (node.SavedPromptRecipe, error)

func (fn undoSavedPromptReaderFunc) GetSavedPromptRecipe(ctx context.Context, id, projectID string) (node.SavedPromptRecipe, error) {
	return fn(ctx, id, projectID)
}

func TestUndoApplySavedPromptRestoresPreviousPromptAndSlots(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := context.Background()
	proj := f.createProject(t, "已保存提示词撤销")
	provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "已保存提示词账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.undo.CreateCanvasNode(ctx, proj.ID, "image", 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	beforeImg := f.importPNG(t, proj.ID, "before-ref.png", 3)
	savedImg := f.importPNG(t, proj.ID, "saved-ref.png", 4)
	if err := f.nodes.SetConfigAsset(ctx, target.Node.ID, "reference", beforeImg.ID); err != nil {
		t.Fatal(err)
	}
	config, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil || len(config.References) != 1 {
		t.Fatalf("initial config = %#v, err=%v", config, err)
	}
	beforeSlotID := config.References[0].ID
	model, err := f.catalog.ResolveProviderModel(ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
	config.Params = generation.DefaultParams(model, "reference")
	config.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "原配置 "},
		{Type: generation.PromptTokenTypeRef, SlotID: beforeSlotID, FallbackLabel: "原图"},
	}
	saved, err := f.nodes.SaveNodeConfig(ctx, target.Node.ID, config)
	if err != nil {
		t.Fatal(err)
	}

	f.nodes.AttachSavedPrompts(undoSavedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "saved-prompt-1", Scope: "global", NodeKind: "image",
			ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
			Prompt: []asset.ArchivedPromptToken{
				asset.NewArchivedRefToken(0, "新图"),
				asset.NewArchivedRefToken(-1, "未勾选参考"),
			},
			ParamsJSON: `{}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "reference", Kind: "image", Name: "saved-ref.png", BlobID: savedImg.BlobID},
			},
		}, nil
	}))

	applied, err := f.undo.ApplySavedPrompt(ctx, target.Node.ID, saved.Revision, "saved-prompt-1")
	if err != nil {
		t.Fatal(err)
	}
	if applied.UndoCommandID == "" || len(applied.References) != 1 || len(applied.Prompt) != 2 ||
		applied.Prompt[0].SlotID != applied.References[0].ID || applied.Prompt[1].FallbackLabel != "未勾选参考" {
		t.Fatalf("applied = %#v", applied)
	}
	invalid, err := f.nodes.ValidateNodeConfig(ctx, target.Node.ID, node.NodeConfigPatch{})
	if err != nil || invalid.Valid || !hasPromptRefIssue(invalid) {
		t.Fatalf("applied validation = %#v, err=%v", invalid, err)
	}

	res, err := f.undo.UndoCommand(ctx, proj.ID, applied.UndoScope, target.Node.ID, applied.UndoCommandID)
	if err != nil || !res.Applied {
		t.Fatalf("UndoCommand = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil || len(restored.References) != 1 || restored.References[0].ID != beforeSlotID ||
		len(restored.Prompt) != 2 || restored.Prompt[1].SlotID != beforeSlotID {
		t.Fatalf("restored config = %#v, err=%v", restored, err)
	}
	valid, err := f.nodes.ValidateNodeConfig(ctx, target.Node.ID, node.NodeConfigPatch{})
	if err != nil || !valid.Valid {
		t.Fatalf("restored validation = %#v, err=%v", valid, err)
	}
}
