package undo_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/undo"
)

func seedImageConfig(t *testing.T, f *undoFixture, nodeID, providerID, prompt string, params map[string]string) node.NodeConfig {
	t.Helper()
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, providerID, "image-01", generation.NodeKindImage)
	config.ProviderID, config.ModelID, config.InputMode = providerID, "image-01", "reference"
	config.Prompt = generation.PromptTokensFromText(prompt)
	config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
	for key, value := range params {
		config.Params[key] = value
	}
	saved, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, config)
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func assertEditConfigRoundTrip(
	t *testing.T,
	f *undoFixture,
	projectID, nodeID string,
	check func(stage string),
) {
	t.Helper()
	check("after")
	if state, err := f.undo.State(f.ctx, projectID); err != nil || !state.CanUndo || state.NextKind != undo.KindEditConfig {
		t.Fatalf("state after edit = %#v, err=%v", state, err)
	}
	undone, err := f.undo.Undo(f.ctx, projectID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindEditConfig ||
		undone.TargetNodeID != nodeID || !undone.OpensConfig || undone.NoticeCode != "" {
		t.Fatalf("undo edit_config = %#v, err=%v", undone, err)
	}
	check("undo")
	redone, err := f.undo.Redo(f.ctx, projectID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindEditConfig ||
		redone.TargetNodeID != nodeID || !redone.OpensConfig || redone.NoticeCode != "" {
		t.Fatalf("redo edit_config = %#v, err=%v", redone, err)
	}
	check("redo")
	undoneAgain, err := f.undo.Undo(f.ctx, projectID)
	if err != nil || !undoneAgain.Applied || undoneAgain.Kind != undo.KindEditConfig ||
		undoneAgain.TargetNodeID != nodeID || !undoneAgain.OpensConfig {
		t.Fatalf("second undo edit_config = %#v, err=%v", undoneAgain, err)
	}
	check("undo")
}

func TestRedoEditConfigSevenEntryPointsRoundTrip(t *testing.T) {
	t.Parallel()

	t.Run("update_node_config", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "配置更新重做账号")
		proj := f.createProject(t, "配置更新重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		seedImageConfig(t, f, target.ID, provider.ID, "初始提示词", map[string]string{"aspect_ratio": "1:1"})
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: promptTokensPtr("变更提示词"),
			Params: map[string]string{"aspect_ratio": "9:16"},
		}); err != nil {
			t.Fatal(err)
		}
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			wantPrompt, wantRatio := "初始提示词", "1:1"
			if stage == "after" || stage == "redo" {
				wantPrompt, wantRatio = "变更提示词", "9:16"
			}
			if promptText(config.Prompt) != wantPrompt || config.Params["aspect_ratio"] != wantRatio {
				t.Fatalf("stage %s config = prompt %q ratio %q, want %q/%q", stage, promptText(config.Prompt), config.Params["aspect_ratio"], wantPrompt, wantRatio)
			}
		})
	})

	t.Run("commit_prompt_edit", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "提示词提交重做账号")
		proj := f.createProject(t, "提示词提交重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		initial := seedImageConfig(t, f, target.ID, provider.ID, "基线提示词", map[string]string{"aspect_ratio": "1:1"})
		baseline := generation.PromptTokensFromText("基线提示词")
		final := generation.PromptTokensFromText("最终提示词")
		if _, err := f.undo.CommitPromptEdit(f.ctx, target.ID, initial.Revision, baseline, final); err != nil {
			t.Fatal(err)
		}
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			want := "基线提示词"
			if stage == "after" || stage == "redo" {
				want = "最终提示词"
			}
			if promptText(config.Prompt) != want || config.Params["aspect_ratio"] != "1:1" {
				t.Fatalf("stage %s prompt = %q ratio %q, want %q/1:1", stage, promptText(config.Prompt), config.Params["aspect_ratio"], want)
			}
		})
	})

	t.Run("save_node_config", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "保存配置重做账号")
		proj := f.createProject(t, "保存配置重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		seedImageConfig(t, f, target.ID, provider.ID, "保存前", map[string]string{"aspect_ratio": "1:1"})
		config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.Prompt = generation.PromptTokensFromText("保存后")
		config.Params["aspect_ratio"] = "9:16"
		if _, err := f.undo.SaveNodeConfig(f.ctx, target.ID, config); err != nil {
			t.Fatal(err)
		}
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			wantPrompt, wantRatio := "保存前", "1:1"
			if stage == "after" || stage == "redo" {
				wantPrompt, wantRatio = "保存后", "9:16"
			}
			if promptText(got.Prompt) != wantPrompt || got.Params["aspect_ratio"] != wantRatio {
				t.Fatalf("stage %s config = prompt %q ratio %q, want %q/%q", stage, promptText(got.Prompt), got.Params["aspect_ratio"], wantPrompt, wantRatio)
			}
		})
	})

	t.Run("apply_saved_prompt", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "已保存提示词重做账号")
		proj := f.createProject(t, "已保存提示词重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		initial := seedImageConfig(t, f, target.ID, provider.ID, "当前提示词", map[string]string{"aspect_ratio": "9:16"})
		f.nodes.AttachSavedPrompts(undoSavedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "saved-prompt-redo", Scope: "global", NodeKind: "image",
				ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
				Prompt:     asset.ArchivedPromptTokensFromText("已保存提示词"),
				ParamsJSON: `{"aspect_ratio":"1:1"}`,
			}, nil
		}))
		applied, err := f.undo.ApplySavedPrompt(f.ctx, target.ID, int64(initial.Revision), wireSignature(initial.References), "saved-prompt-redo")
		if err != nil || applied.UndoCommandID == "" {
			t.Fatalf("apply saved prompt = %#v, err=%v", applied, err)
		}
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			wantPrompt, wantRatio := "当前提示词", "9:16"
			if stage == "after" || stage == "redo" {
				wantPrompt, wantRatio = "已保存提示词", "1:1"
			}
			if promptText(got.Prompt) != wantPrompt || got.Params["aspect_ratio"] != wantRatio {
				t.Fatalf("stage %s config = prompt %q ratio %q, want %q/%q", stage, promptText(got.Prompt), got.Params["aspect_ratio"], wantPrompt, wantRatio)
			}
		})
	})

	t.Run("add_config_library_reference", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		f.nodes.AttachLibraryItems(undoLibraryMediaAdapter{library: f.libraries})
		provider := createTimelineProvider(t, f, "资源库引用重做账号")
		proj := f.createProject(t, "资源库引用重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		initial := seedImageConfig(t, f, target.ID, provider.ID, "资源库引用", map[string]string{"aspect_ratio": "1:1"})
		sourceAsset := f.importPNG(t, proj.ID, "library-ref.png", 2)
		item, err := f.libraries.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{
			Scope: library.ScopeProject, ProjectID: proj.ID, AssetID: sourceAsset.ID, Name: "资源库参考.png",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.AddConfigLibraryReference(f.ctx, target.ID, initial.Revision, item.ID, "reference"); err != nil {
			t.Fatal(err)
		}
		var addedAssetID string
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			if stage == "after" || stage == "redo" {
				if len(got.References) != 1 || got.References[0].Kind != "independent_asset" || got.References[0].AssetID == "" {
					t.Fatalf("stage %s references = %#v", stage, got.References)
				}
				if addedAssetID == "" {
					addedAssetID = got.References[0].AssetID
				} else if got.References[0].AssetID != addedAssetID {
					t.Fatalf("stage %s asset = %q, want %q", stage, got.References[0].AssetID, addedAssetID)
				}
				return
			}
			if len(got.References) != 0 {
				t.Fatalf("stage %s references = %#v, want empty", stage, got.References)
			}
		})
	})

	t.Run("apply_version_config", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "版本配置应用重做账号")
		proj := f.createProject(t, "版本配置应用重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		initial := seedImageConfig(t, f, target.ID, provider.ID, "当前草稿", map[string]string{"aspect_ratio": "1:1"})
		output := f.importPNG(t, proj.ID, "version-config-out.png", 3)
		f.seedVersion(t, proj.ID, target.ID, "ver-config", "task-config", 1, output, provider.ID, "image-01", "reference", "版本提示词")
		result, err := f.undo.ApplyVersionConfig(f.ctx, target.ID, "ver-config", int64(initial.Revision), wireSignature(initial.References), "")
		if err != nil || result.UndoCommandID == "" {
			t.Fatalf("apply version config = %#v, err=%v", result, err)
		}
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			wantPrompt, wantRatio := "当前草稿", "1:1"
			if stage == "after" || stage == "redo" {
				wantPrompt, wantRatio = "版本提示词", "16:9"
			}
			if promptText(got.Prompt) != wantPrompt || got.Params["aspect_ratio"] != wantRatio {
				t.Fatalf("stage %s config = prompt %q ratio %q, want %q/%q", stage, promptText(got.Prompt), got.Params["aspect_ratio"], wantPrompt, wantRatio)
			}
		})
	})

	t.Run("set_config_asset", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "设置配置素材重做账号")
		proj := f.createProject(t, "设置配置素材重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		seedImageConfig(t, f, target.ID, provider.ID, "设置素材", map[string]string{"aspect_ratio": "1:1"})
		image := f.importPNG(t, proj.ID, "set-config-asset.png", 4)
		if err := f.undo.SetConfigAsset(f.ctx, target.ID, "reference", image.ID); err != nil {
			t.Fatal(err)
		}
		assertEditConfigRoundTrip(t, f, proj.ID, target.ID, func(stage string) {
			got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			if stage == "after" || stage == "redo" {
				if len(got.References) != 1 || got.References[0].Kind != "independent_asset" || got.References[0].AssetID != image.ID {
					t.Fatalf("stage %s references = %#v", stage, got.References)
				}
				return
			}
			if len(got.References) != 0 {
				t.Fatalf("stage %s references = %#v, want empty", stage, got.References)
			}
		})
	})
}

func TestRedoConfigLiteralRestoresDisabledAndUnavailableModel(t *testing.T) {
	t.Parallel()

	t.Run("disabled_model", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "禁用模型重做账号")
		proj := f.createProject(t, "禁用模型重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		seedImageConfig(t, f, target.ID, provider.ID, "旧提示词", map[string]string{"aspect_ratio": "1:1"})
		if _, err := f.catalog.UpdateProvider(f.ctx, generation.UpdateProviderInput{
			ID: provider.ID, Name: provider.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
			Models: setUndoModelEnabled(allMiniMaxUndoModels(), "image-01", false),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID),
			ModelID:    strPtr("MiniMax-H3-Image"),
			InputMode:  strPtr("reference"),
			Prompt:     promptTokensPtr("新提示词"),
		}); err != nil {
			t.Fatal(err)
		}
		undone, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindEditConfig || !undone.OpensConfig {
			t.Fatalf("undo disabled restore = %#v, err=%v", undone, err)
		}
		restored, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || restored.ModelID != "image-01" || promptText(restored.Prompt) != "旧提示词" ||
			restored.Params["aspect_ratio"] != "1:1" || restored.Evaluated.ModelStatus != node.ModelStatusDisabled ||
			restored.Evaluated.CanSubmit {
			t.Fatalf("restored disabled config = %#v, err=%v", restored, err)
		}
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindEditConfig {
			t.Fatalf("redo disabled restore = %#v, err=%v", redone, err)
		}
		afterRedo, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || afterRedo.ModelID != "MiniMax-H3-Image" || promptText(afterRedo.Prompt) != "新提示词" {
			t.Fatalf("config after redo = %#v, err=%v", afterRedo, err)
		}
	})

	t.Run("unavailable_model", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "不可用模型重做账号")
		targetProvider := createTimelineProvider(t, f, "不可用模型新账号")
		proj := f.createProject(t, "不可用模型重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		seedImageConfig(t, f, target.ID, provider.ID, "旧提示词", map[string]string{"aspect_ratio": "1:1"})
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: strPtr(targetProvider.ID),
			ModelID:    strPtr("MiniMax-H3-Image"),
			InputMode:  strPtr("reference"),
			Prompt:     promptTokensPtr("新提示词"),
		}); err != nil {
			t.Fatal(err)
		}
		if err := f.catalog.DeleteProvider(f.ctx, provider.ID); err != nil {
			t.Fatal(err)
		}
		undone, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindEditConfig {
			t.Fatalf("undo unavailable restore = %#v, err=%v", undone, err)
		}
		restored, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || restored.ProviderID != provider.ID || restored.ModelID != "image-01" ||
			promptText(restored.Prompt) != "旧提示词" || restored.Params["aspect_ratio"] != "1:1" ||
			restored.Evaluated.ModelStatus != node.ModelStatusUnavailable || restored.Evaluated.CanSubmit {
			t.Fatalf("restored unavailable config = %#v, err=%v", restored, err)
		}
		if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindEditConfig {
			t.Fatalf("redo unavailable restore = %#v, err=%v", res, err)
		}
	})
}

func TestRedoEditConfigPromptDriftAndSlotSourceConflict(t *testing.T) {
	t.Parallel()

	t.Run("prompt_drift_skips_redo", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "提示词漂移重做账号")
		proj := f.createProject(t, "提示词漂移重做")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		initial := seedImageConfig(t, f, target.ID, provider.ID, "基线 A", map[string]string{"aspect_ratio": "1:1"})
		if _, err := f.undo.CommitPromptEdit(
			f.ctx, target.ID, initial.Revision,
			generation.PromptTokensFromText("基线 A"), generation.PromptTokensFromText("最终 B"),
		); err != nil {
			t.Fatal(err)
		}
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindEditConfig {
			t.Fatalf("undo prompt edit = %#v, err=%v", res, err)
		}
		if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: promptTokensPtr("外部漂移 C"),
		}); err != nil {
			t.Fatal(err)
		}
		skipped, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindEditConfig ||
			skipped.NoticeCode != undo.NoticePromptEditedSkipped || !skipped.OpensConfig ||
			skipped.State.CanRedo || skipped.State.RedoDepth != 0 {
			t.Fatalf("redo after prompt drift = %#v, err=%v", skipped, err)
		}
		got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || promptText(got.Prompt) != "外部漂移 C" {
			t.Fatalf("drifted prompt after skipped redo = %#v, err=%v", got, err)
		}
	})

	t.Run("independent_asset_slot_conflict_skips_prompt_only", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "独立槽位冲突账号")
		proj := f.createProject(t, "独立槽位冲突")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		imageA := f.importPNG(t, proj.ID, "slot-a.png", 1)
		imageB := f.importPNG(t, proj.ID, "slot-b.png", 2)
		config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
		config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
		config.References = []node.ReferenceSlot{{ID: "slot-s", Kind: "independent_asset", AssetID: imageA.ID, Role: "reference"}}
		config.Prompt = []generation.PromptToken{
			{Type: generation.PromptTokenTypeText, Text: "旧 "},
			{Type: generation.PromptTokenTypeRef, SlotID: "slot-s", FallbackLabel: "参考"},
		}
		saved, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
		if err != nil {
			t.Fatal(err)
		}
		baseline := generation.ClonePromptTokens(saved.Prompt)
		final := generation.PromptTokensFromText("新提示词")
		if _, err := f.undo.CommitPromptEdit(f.ctx, target.ID, saved.Revision, baseline, final); err != nil {
			t.Fatal(err)
		}
		// 外部将同一槽位身份改绑到另一素材后回放旧提示词
		current, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		current.References = []node.ReferenceSlot{{ID: "slot-s", Kind: "independent_asset", AssetID: imageB.ID, Role: "reference"}}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, current); err != nil {
			t.Fatal(err)
		}
		skipped, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindEditConfig ||
			skipped.NoticeCode != undo.NoticePromptEditedSkipped || !skipped.OpensConfig {
			t.Fatalf("slot conflict undo = %#v, err=%v", skipped, err)
		}
		got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || promptText(got.Prompt) != "新提示词" || len(got.References) != 1 ||
			got.References[0].AssetID != imageB.ID {
			t.Fatalf("config after slot conflict skip = %#v, err=%v", got, err)
		}
	})

	t.Run("mixed_patch_skips_conflicting_prompt_but_restores_other_fields", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "混合槽位冲突账号")
		proj := f.createProject(t, "混合槽位冲突")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		imageA := f.importPNG(t, proj.ID, "mixed-a.png", 3)
		imageB := f.importPNG(t, proj.ID, "mixed-b.png", 4)
		config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
		config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
		config.Params["aspect_ratio"] = "1:1"
		config.References = []node.ReferenceSlot{{ID: "slot-s", Kind: "independent_asset", AssetID: imageA.ID, Role: "reference"}}
		config.Prompt = []generation.PromptToken{
			{Type: generation.PromptTokenTypeText, Text: "旧 "},
			{Type: generation.PromptTokenTypeRef, SlotID: "slot-s", FallbackLabel: "参考"},
		}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: promptTokensPtr("新提示词"),
			Params: map[string]string{"aspect_ratio": "9:16"},
		}); err != nil {
			t.Fatal(err)
		}
		current, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		current.References = []node.ReferenceSlot{{ID: "slot-s", Kind: "independent_asset", AssetID: imageB.ID, Role: "reference"}}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, current); err != nil {
			t.Fatal(err)
		}
		undone, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !undone.Applied || undone.Kind != undo.KindEditConfig || undone.NoticeCode != "" {
			t.Fatalf("mixed conflict undo = %#v, err=%v", undone, err)
		}
		got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || promptText(got.Prompt) != "新提示词" || got.Params["aspect_ratio"] != "1:1" ||
			len(got.References) != 1 || got.References[0].AssetID != imageB.ID {
			t.Fatalf("config after mixed conflict undo = %#v, err=%v", got, err)
		}
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindEditConfig {
			t.Fatalf("mixed conflict redo = %#v, err=%v", redone, err)
		}
		got, err = f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || promptText(got.Prompt) != "新提示词" || got.Params["aspect_ratio"] != "9:16" ||
			len(got.References) != 1 || got.References[0].AssetID != imageB.ID {
			t.Fatalf("config after mixed conflict redo = %#v, err=%v", got, err)
		}
	})

	t.Run("node_reference_slot_conflict_skips_prompt", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		provider := createTimelineProvider(t, f, "连线槽位冲突账号")
		proj := f.createProject(t, "连线槽位冲突")
		target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		sourceA, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		sourceB, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, sourceA.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
		config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
		slotID := config.References[0].ID
		config.Prompt = []generation.PromptToken{
			{Type: generation.PromptTokenTypeText, Text: "旧 "},
			{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "来源"},
		}
		saved, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
		if err != nil {
			t.Fatal(err)
		}
		baseline := generation.ClonePromptTokens(saved.Prompt)
		final := generation.PromptTokensFromText("新提示词")
		if _, err := f.undo.CommitPromptEdit(f.ctx, target.ID, saved.Revision, baseline, final); err != nil {
			t.Fatal(err)
		}
		current, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		current.References = []node.ReferenceSlot{{ID: slotID, Kind: "node_reference", SourceNodeID: sourceB.ID, Role: "reference"}}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, current); err != nil {
			t.Fatal(err)
		}
		skipped, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || skipped.Applied || skipped.Kind != undo.KindEditConfig ||
			skipped.NoticeCode != undo.NoticePromptEditedSkipped {
			t.Fatalf("node_reference slot conflict undo = %#v, err=%v", skipped, err)
		}
		got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || promptText(got.Prompt) != "新提示词" || len(got.References) != 1 ||
			got.References[0].SourceNodeID != sourceB.ID {
			t.Fatalf("config after node_reference conflict = %#v, err=%v", got, err)
		}
	})
}

func TestRedoEditConfigThreeWayReferenceMergeRoundTrip(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "三路合并往返账号")
	proj := f.createProject(t, "三路合并往返")
	target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	wireSource, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	seedImageConfig(t, f, target.ID, provider.ID, "三路合并", map[string]string{"aspect_ratio": "1:1"})
	image := f.importPNG(t, proj.ID, "merge-ref.png", 5)
	initial, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	refs := []node.ReferenceSlot{{ID: "merge-slot", Kind: "independent_asset", AssetID: image.ID, Role: "reference"}}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		ExpectedRevision: intPtr(initial.Revision),
		References:       &refs,
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, wireSource.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	assertRefs := func(stage string, wantIndependent bool) {
		t.Helper()
		config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		hasIndependent, hasWire := false, false
		for _, slot := range config.References {
			if slot.Kind == "independent_asset" && slot.AssetID == image.ID {
				hasIndependent = true
			}
			if slot.Kind == "node_reference" && slot.SourceNodeID == wireSource.ID {
				hasWire = true
			}
		}
		if hasIndependent != wantIndependent || !hasWire {
			t.Fatalf("stage %s references = %#v, want independent=%v wire=true", stage, config.References, wantIndependent)
		}
		rows, err := f.store.Query(f.ctx, "SELECT source_node_id FROM node_references WHERE target_node_id=?", target.ID)
		if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != wireSource.ID {
			t.Fatalf("stage %s node_references = %#v, err=%v", stage, rows.Values, err)
		}
	}
	assertRefs("after", true)
	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindEditConfig || !undone.OpensConfig {
		t.Fatalf("undo three-way config = %#v, err=%v", undone, err)
	}
	assertRefs("undo", false)
	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindEditConfig || !redone.OpensConfig {
		t.Fatalf("redo three-way config = %#v, err=%v", redone, err)
	}
	assertRefs("redo", true)
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindEditConfig {
		t.Fatalf("second undo three-way config = %#v, err=%v", res, err)
	}
	assertRefs("undo2", false)
}
