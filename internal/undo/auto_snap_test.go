package undo_test

import (
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestUndoAutoSnapRestoresBothParamsInSingleStep(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "自动吸附撤销")
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "吸附撤销账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "video", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID = provider.ID
	config.ModelID = "MiniMax-H3-Max"
	config.InputMode = "text-to-video"
	config.Prompt = generation.PromptTokensFromText("镜头推进")
	config.Params = map[string]string{"duration": "15", "resolution": "768P", "aspect_ratio": "16:9"}
	saved, err := f.nodes.SaveNodeConfig(f.ctx, target.Node.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
		Params: map[string]string{"resolution": "2K"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Revision != saved.Revision+1 || updated.Params["resolution"] != "2K" || updated.Params["duration"] != "10" {
		t.Fatalf("auto-snapped update = %#v", updated)
	}
	result, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !result.Applied || result.Kind != undo.KindEditConfig {
		t.Fatalf("undo = %#v, err=%v", result, err)
	}
	restored, err := f.nodes.GetNodeConfig(f.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.Revision <= saved.Revision || restored.Params["resolution"] != "768P" || restored.Params["duration"] != "15" {
		t.Fatalf("restored = %#v", restored)
	}
}
