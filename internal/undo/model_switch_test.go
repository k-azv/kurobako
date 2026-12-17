package undo_test

import (
	"maps"
	"slices"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/undo"
)

func setUndoModelEnabled(models []generation.ProviderModelInput, modelID string, enabled bool) []generation.ProviderModelInput {
	out := make([]generation.ProviderModelInput, len(models))
	for index, model := range models {
		if model.ModelID == modelID {
			model.Enabled = enabled
		}
		out[index] = model
	}
	return out
}

func TestUndo_SwitchModelRestoresOriginalParamsAndWires(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	proj := f.createProject(t, "切模型撤销")
	provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "切模型撤销账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.nodes.CreateNode(ctx, proj.ID, "video")
	if err != nil {
		t.Fatal(err)
	}
	imageSource, err := f.nodes.CreateNode(ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	imageContent := f.importPNG(t, proj.ID, "wire-image-source.png", 1)
	if _, err := f.nodes.SetNodeContent(ctx, imageSource.ID, imageContent.ID); err != nil {
		t.Fatal(err)
	}
	textSource, err := f.nodes.CreateNode(ctx, proj.ID, "text")
	if err != nil {
		t.Fatal(err)
	}
	textContent, err := f.assets.CreateText(ctx, proj.ID, "连线文本")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SetNodeContent(ctx, textSource.ID, textContent.ID); err != nil {
		t.Fatal(err)
	}
	independent := f.importPNG(t, proj.ID, "independent-reference.png", 2)
	resolved := f.catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	config, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "omni-reference"
	config.Prompt = generation.PromptTokensFromText("保留提示词")
	config.Params = generation.DefaultParamValues(resolved.Capabilities, "omni-reference")
	config.Params["duration"], config.Params["resolution"], config.Params["aspect_ratio"] = "15", "1080P", "16:9"
	if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.SetConfigAsset(ctx, target.ID, "reference", independent.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, imageSource.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, textSource.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	before, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(before.References) != 3 {
		t.Fatalf("pre-switch references = %#v", before.References)
	}

	switched, err := f.undo.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ProviderID: &provider.ID, ModelID: strPtr("MiniMax-Hailuo-02"),
	})
	if err != nil {
		t.Fatal(err)
	}
	hailuo := f.catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
	if switched.ModelID != "MiniMax-Hailuo-02" || switched.InputMode != "first-frame" ||
		!maps.Equal(switched.Params, generation.DefaultParamValues(hailuo.Capabilities, "first-frame")) ||
		len(switched.References) != 1 || switched.References[0].SourceNodeID != textSource.ID {
		t.Fatalf("switched config = %#v", switched)
	}
	if rows, err := f.store.Query(ctx, "SELECT source_node_id FROM node_references WHERE target_node_id=? ORDER BY source_node_id", target.ID); err != nil || len(rows.Values) != 1 {
		t.Fatalf("post-switch node_references = %#v, err=%v", rows.Values, err)
	}

	res, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindEditConfig || res.TargetNodeID != target.ID {
		t.Fatalf("undo model switch = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.ModelID != "MiniMax-H3" || restored.InputMode != "omni-reference" ||
		promptText(restored.Prompt) != "保留提示词" || !maps.Equal(restored.Params, before.Params) {
		t.Fatalf("restored config = %#v, want params %#v", restored, before.Params)
	}
	if !restored.Evaluated.CanSubmit {
		t.Fatalf("restored evaluated cannot submit: %#v", restored.Evaluated)
	}
	if len(restored.References) != len(before.References) {
		t.Fatalf("restored references = %#v, want %#v", restored.References, before.References)
	}
	for index := range before.References {
		wantSlot, gotSlot := before.References[index], restored.References[index]
		if gotSlot.ID != wantSlot.ID || gotSlot.Kind != wantSlot.Kind ||
			gotSlot.SourceNodeID != wantSlot.SourceNodeID || gotSlot.AssetID != wantSlot.AssetID ||
			gotSlot.Role != wantSlot.Role {
			t.Fatalf("restored reference[%d] = %#v, want %#v", index, gotSlot, wantSlot)
		}
	}
	rows, err := f.store.Query(ctx, "SELECT source_node_id FROM node_references WHERE target_node_id=? ORDER BY source_node_id", target.ID)
	if err != nil {
		t.Fatal(err)
	}
	gotSources := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		gotSources = append(gotSources, row[0].(string))
	}
	wantSources := []string{imageSource.ID, textSource.ID}
	slices.Sort(wantSources)
	if !slices.Equal(gotSources, wantSources) {
		t.Fatalf("restored node_references = %#v, want %#v", gotSources, wantSources)
	}
}

func TestUndoVersionConfigLiteralRestoresDisabledModel(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	ctx := f.ctx
	proj := f.createProject(t, "版本撤销禁用模型")
	provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "版本撤销禁用账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.nodes.CreateNode(ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	resolved := f.catalog.ResolveModelForNode(ctx, provider.ID, "image-01", generation.NodeKindImage)
	config, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
	config.Prompt = generation.PromptTokensFromText("旧提示词")
	config.Params = generation.DefaultParamValues(resolved.Capabilities, "reference")
	config.Params["aspect_ratio"] = "1:1"
	saved, err := f.nodes.SaveNodeConfig(ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	output := f.importPNG(t, proj.ID, "version-model-b.png", 3)
	f.seedVersion(t, proj.ID, target.ID, "ver-model-b", "task-model-b", 1, output, provider.ID, "MiniMax-H3-Image", "reference", "版本提示词")

	switched, err := f.undo.SelectNodeVersionWithConfig(ctx, target.ID, "ver-model-b", true, int64(saved.Revision), wireSignature(saved.References))
	if err != nil || !switched.AppliedConfig || switched.ApplyResult == nil ||
		switched.ApplyResult.Config.ModelID != "MiniMax-H3-Image" ||
		promptText(switched.ApplyResult.Config.Prompt) != "版本提示词" {
		t.Fatalf("version switch = %#v, err=%v", switched, err)
	}
	if _, err := f.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: setUndoModelEnabled(allMiniMaxUndoModels(), "image-01", false),
	}); err != nil {
		t.Fatal(err)
	}

	res, err := f.undo.Undo(ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindSelectVersionWithConfig || res.NoticeCode != "" {
		t.Fatalf("undo version switch = %#v, err=%v", res, err)
	}
	restored, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.ModelID != "image-01" || restored.InputMode != "reference" ||
		promptText(restored.Prompt) != "旧提示词" || restored.Params["aspect_ratio"] != "1:1" {
		t.Fatalf("literal restored config = %#v", restored)
	}
	if restored.Evaluated.ModelStatus != node.ModelStatusDisabled || restored.Evaluated.CanSubmit {
		t.Fatalf("restored disabled evaluated = %#v", restored.Evaluated)
	}
	if _, err := f.nodes.SubmitNodeTask(ctx, target.ID); err == nil {
		t.Fatal("submit restored disabled model succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "config_validation_failed" {
		t.Fatalf("resubmit error = %v", err)
	} else {
		found := false
		for _, issue := range appErr.Issues {
			if issue.Code == "model_disabled" {
				found = true
			}
		}
		if !found {
			t.Fatalf("resubmit issues = %#v, want model_disabled", appErr.Issues)
		}
	}
}
