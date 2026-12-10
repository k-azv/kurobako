package undo_test

import (
	"context"
	"testing"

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
	if err := f.nodes.SetDraftAsset(ctx, target.Node.ID, "reference", image.ID); err != nil {
		t.Fatal(err)
	}
	draft, err := f.nodes.GetNodeDraft(ctx, target.Node.ID)
	if err != nil || len(draft.References) != 1 || draft.References[0].ID == "" {
		t.Fatalf("draft slots = %#v, err=%v", draft.References, err)
	}
	slotID := draft.References[0].ID
	model, err := f.catalog.ResolveProviderModel(ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	draft.ProviderID, draft.ModelID, draft.InputMode = provider.ID, "image-01", "reference"
	draft.Params = generation.DefaultParams(model, "reference")
	draft.Prompt = []generation.PromptToken{{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"}}
	saved, err := f.nodes.SaveNodeDraft(ctx, target.Node.ID, draft)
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
	if _, err := f.nodes.SaveNodeDraft(ctx, target.Node.ID, removed); err != nil {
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
	restored, err := f.nodes.GetNodeDraft(ctx, target.Node.ID)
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
