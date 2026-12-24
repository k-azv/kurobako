package undo_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type fakeUndoDesignSheets struct {
	sheets map[string]node.DesignSheetData
}

func (s fakeUndoDesignSheets) GetAuthorizedDesignSheet(_ context.Context, id, _ string) (node.DesignSheetData, error) {
	sheet, ok := s.sheets[id]
	if !ok {
		return node.DesignSheetData{}, platform.NewAppError("design_sheet_not_found", nil)
	}
	return sheet, nil
}

func (s fakeUndoDesignSheets) GetAuthorizedDesignSheets(_ context.Context, ids []string, _ string) (map[string]node.DesignSheetData, error) {
	out := make(map[string]node.DesignSheetData, len(ids))
	for _, id := range ids {
		if sheet, ok := s.sheets[id]; ok {
			out[id] = sheet
		}
	}
	return out, nil
}

func TestDesignSheetTwoStepUndoRedoAndSlotSourceGuard(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	proj := f.createProject(t, "设定卡撤销")
	if _, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(),
	}); err != nil {
		t.Fatal(err)
	}
	f.nodes.AttachDesignSheets(fakeUndoDesignSheets{sheets: map[string]node.DesignSheetData{
		"ds-a": {ID: "ds-a", Scope: "project", ProjectID: proj.ID, Name: "林夏", Description: "银发红瞳"},
		"ds-b": {ID: "ds-b", Scope: "project", ProjectID: proj.ID, Name: "周明", Description: "黑发风衣"},
	}})

	target, err := f.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	models, err := f.catalog.ListModels(ctx, "image")
	if err != nil {
		t.Fatal(err)
	}
	providerID := ""
	for _, m := range models {
		if m.ModelID == "MiniMax-H3-Image" {
			providerID = m.ProviderID
			break
		}
	}
	initial, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	initial.ProviderID = providerID
	initial.ModelID = "MiniMax-H3-Image"
	initial.InputMode = "text-to-image"
	initial.Params = map[string]string{}
	saved, err := f.nodes.SaveNodeConfig(ctx, target.Node.ID, initial)
	if err != nil {
		t.Fatal(err)
	}

	// Step 1: atomic mount of ds-a via undo service.
	attached, err := f.undo.AddConfigDesignSheetReference(ctx, target.Node.ID, "ds-a", saved.Revision)
	if err != nil {
		t.Fatal(err)
	}
	// Step 2: prompt edit referencing the mounted design sheet slot.
	finalPrompt := []generation.PromptToken{
		{Type: generation.PromptTokenTypeRef, SlotID: attached.SlotID, FallbackLabel: "林夏"},
		{Type: generation.PromptTokenTypeText, Text: " 站台"},
	}
	afterPrompt, err := f.undo.CommitPromptEdit(ctx, target.Node.ID, attached.Config.Revision, []generation.PromptToken{}, finalPrompt)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterPrompt.Prompt) != 2 {
		t.Fatalf("after prompt = %+v", afterPrompt.Prompt)
	}

	// Undo 1: removes prompt pill while keeping design sheet slot.
	if _, err := f.undo.Undo(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	afterUndo1, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterUndo1.Prompt) != 0 || len(afterUndo1.References) != 1 || afterUndo1.References[0].ID != attached.SlotID {
		t.Fatalf("after undo 1 = %+v", afterUndo1)
	}

	// Undo 2: removes design sheet slot cleanly.
	if _, err := f.undo.Undo(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	afterUndo2, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterUndo2.References) != 0 {
		t.Fatalf("after undo 2 should remove design sheet slot, got %+v", afterUndo2.References)
	}

	// Redo 1 + Redo 2: restores slot with original SlotID and then prompt pill.
	if _, err := f.undo.Redo(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.Redo(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	afterRedo2, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterRedo2.References) != 1 || afterRedo2.References[0].ID != attached.SlotID || afterRedo2.References[0].DesignSheetID != "ds-a" {
		t.Fatalf("after redo 2 references = %+v", afterRedo2.References)
	}
	if !generation.PromptTokensEqual(afterRedo2.Prompt, finalPrompt) {
		t.Fatalf("after redo 2 prompt = %+v, want %+v", afterRedo2.Prompt, finalPrompt)
	}

	// ExpectedPromptSlotSources guard: undo prompt, hijack same SlotID with ds-b, then redo prompt must skip prompt restore.
	if _, err := f.undo.Undo(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	hijacked := []node.ReferenceSlot{{ID: attached.SlotID, Kind: "design_sheet", DesignSheetID: "ds-b", Role: "reference"}}
	if _, err := f.nodes.RestoreNodeConfigFields(ctx, target.Node.ID, node.NodeConfigPatch{References: &hijacked}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.Redo(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	afterHijackRedo, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterHijackRedo.Prompt) != 0 {
		t.Fatalf("ExpectedPromptSlotSources must block prompt restore after design_sheet_id rebind, got %+v", afterHijackRedo.Prompt)
	}
	if len(afterHijackRedo.References) != 1 || afterHijackRedo.References[0].DesignSheetID != "ds-b" {
		t.Fatalf("hijacked slot should stay intact, got %+v", afterHijackRedo.References)
	}

	// mergeReferenceRestore preserves concurrent design_sheet addition when undoing unrelated param edit.
	baseCfg, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(ctx, target.Node.ID, node.NodeConfigPatch{
		ExpectedRevision: &baseCfg.Revision,
		Params:           map[string]string{"resolution": "4K"},
	}); err != nil {
		t.Fatal(err)
	}
	curCfg, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.AddConfigDesignSheetReference(ctx, target.Node.ID, "ds-a", curCfg.Revision); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.Undo(ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	afterParamUndo, err := f.nodes.GetNodeConfig(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterParamUndo.References) != 2 {
		t.Fatalf("undo of unrelated param edit must preserve concurrent design sheet slot: %+v", afterParamUndo.References)
	}
}
