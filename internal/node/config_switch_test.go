package node_test

import (
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func switchModelFixture(t *testing.T) (*configPlanFixture, generation.ProviderSummary) {
	t.Helper()
	f := newConfigPlanFixture(t)
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "切模型账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	return f, provider
}

func replaceNodeConfig(
	t *testing.T,
	nodes *node.Service,
	ctx context.Context,
	nodeID string,
	mutate func(*node.NodeConfig),
) node.NodeConfig {
	t.Helper()
	config, err := nodes.GetNodeConfig(ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	mutate(&config)
	saved, err := nodes.SaveNodeConfig(ctx, nodeID, config)
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func queryReferenceSources(t *testing.T, f *configPlanFixture, targetID string) []string {
	t.Helper()
	rows, err := f.store.Query(f.ctx, "SELECT source_node_id FROM node_references WHERE target_node_id=? ORDER BY source_node_id", targetID)
	if err != nil {
		t.Fatal(err)
	}
	sources := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		sourceID, ok := row[0].(string)
		if !ok {
			t.Fatalf("node_references source_node_id type = %T", row[0])
		}
		sources = append(sources, sourceID)
	}
	return sources
}

func setModelEnabled(models []generation.ProviderModelInput, modelID string, enabled bool) []generation.ProviderModelInput {
	out := make([]generation.ProviderModelInput, len(models))
	for index, model := range models {
		if model.ModelID == modelID {
			model.Enabled = enabled
		}
		out[index] = model
	}
	return out
}

func TestSwitchModel_CleanResetAndModeRetention(t *testing.T) {
	t.Parallel()

	t.Run("plan_retains_compatible_mode_and_slots_and_resets_params", func(t *testing.T) {
		t.Parallel()
		f, provider := switchModelFixture(t)
		target := f.createNode(t, "video")
		firstImage, lastImage := f.importImage(t, "retain-first.png"), f.importImage(t, "retain-last.png")
		resolved := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
		oldParams := generation.DefaultParamValues(resolved.Capabilities, "first-last-frame")
		oldParams["duration"], oldParams["resolution"], oldParams["aspect_ratio"] = "15", "1080P", "16:9"
		saved := replaceNodeConfig(t, f.nodes, f.ctx, target.ID, func(config *node.NodeConfig) {
			config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "first-last-frame"
			config.Prompt = promptTokens("保留提示词")
			config.Params = oldParams
			config.References = []node.ReferenceSlot{
				{ID: "slot-first", Kind: "independent_asset", AssetID: firstImage.ID, Role: "first_frame"},
				{ID: "slot-last", Kind: "independent_asset", AssetID: lastImage.ID, Role: "last_frame"},
			}
		})

		planned := mustPlanModel(t, f, target.ID, saved, provider.ID, "MiniMax-Hailuo-02", "", nil)
		targetModel := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
		wantParams := generation.DefaultParamValues(targetModel.Capabilities, "first-last-frame")
		if planned.ProviderID != provider.ID || planned.ModelID != "MiniMax-Hailuo-02" ||
			planned.InputMode != "first-last-frame" || promptText(planned.Prompt) != "保留提示词" ||
			!maps.Equal(planned.Params, wantParams) {
			t.Fatalf("planned clean switch = %#v, want params %#v", planned, wantParams)
		}
		if planned.Params["duration"] == "15" || planned.Params["resolution"] == "1080P" {
			t.Fatalf("old model params inherited: %#v", planned.Params)
		}
		if len(planned.References) != 2 ||
			planned.References[0].ID != "slot-first" || planned.References[0].Role != "first_frame" ||
			planned.References[1].ID != "slot-last" || planned.References[1].Role != "last_frame" ||
			planned.References[0].AssetID != firstImage.ID || planned.References[1].AssetID != lastImage.ID {
			t.Fatalf("planned retained slots = %#v", planned.References)
		}
		stored, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || stored.ModelID != "MiniMax-H3" || stored.Revision != saved.Revision {
			t.Fatalf("plan mutated stored config = %#v, err=%v", stored, err)
		}
	})

	t.Run("update_resets_when_switching_provider_for_same_model_id", func(t *testing.T) {
		t.Parallel()
		f, provider := switchModelFixture(t)
		secondProvider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
			Name: "切模型账号 B", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(), APIKey: "secret",
		})
		if err != nil {
			t.Fatal(err)
		}
		target := f.createNode(t, "video")
		image := f.importImage(t, "provider-switch.png")
		resolved := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
		oldParams := generation.DefaultParamValues(resolved.Capabilities, "first-last-frame")
		oldParams["duration"], oldParams["resolution"] = "15", "1080P"
		replaceNodeConfig(t, f.nodes, f.ctx, target.ID, func(config *node.NodeConfig) {
			config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "first-last-frame"
			config.Prompt = promptTokens("保留提示词")
			config.Params = oldParams
			config.References = []node.ReferenceSlot{{
				ID: "slot-first", Kind: "independent_asset", AssetID: image.ID, Role: "first_frame",
			}}
		})

		updated, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: &secondProvider.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		targetModel := f.catalog.ResolveModelForNode(f.ctx, secondProvider.ID, "MiniMax-H3", generation.NodeKindVideo)
		wantParams := generation.DefaultParamValues(targetModel.Capabilities, "first-last-frame")
		if updated.ProviderID != secondProvider.ID || updated.ModelID != "MiniMax-H3" ||
			updated.Evaluated.ProviderName != "切模型账号 B" || updated.InputMode != "first-last-frame" ||
			promptText(updated.Prompt) != "保留提示词" || !maps.Equal(updated.Params, wantParams) {
			t.Fatalf("provider switch update = %#v, want params %#v", updated, wantParams)
		}
		if len(updated.References) != 1 || updated.References[0].ID != "slot-first" ||
			updated.References[0].Role != "first_frame" || updated.References[0].AssetID != image.ID {
			t.Fatalf("provider switch references = %#v", updated.References)
		}
		rows, err := f.store.Query(f.ctx, "SELECT config FROM node_config WHERE node_id=?", target.ID)
		if err != nil || len(rows.Values) != 1 {
			t.Fatalf("stored config rows = %#v, err=%v", rows.Values, err)
		}
		raw := rows.Values[0][0].(string)
		if strings.Contains(raw, "param"+"_"+"stash") {
			t.Fatalf("persisted config contains legacy stash field: %s", raw)
		}
	})
}

func TestSwitchModel_IncompatibleModeFallbackAndPruneWires(t *testing.T) {
	t.Parallel()
	f, provider := switchModelFixture(t)
	ctx := f.ctx
	target := f.createNode(t, "video")

	imageSource := f.createNode(t, "image")
	imageContent := f.importImage(t, "wire-source.png")
	if _, err := f.nodes.SetNodeContent(ctx, imageSource.ID, imageContent.ID); err != nil {
		t.Fatal(err)
	}
	textSource := f.createNode(t, "text")
	textContent, err := f.assets.CreateText(ctx, "project", "连线文本")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SetNodeContent(ctx, textSource.ID, textContent.ID); err != nil {
		t.Fatal(err)
	}
	independent := f.importImage(t, "independent-reference.png")
	resolved := f.catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	replaceNodeConfig(t, f.nodes, ctx, target.ID, func(config *node.NodeConfig) {
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "omni-reference"
		config.Prompt = promptTokens("保留提示词")
		config.Params = map[string]string{"duration": "15", "resolution": "1080P", "aspect_ratio": "16:9"}
	})
	if resolved.Capabilities.Modes[0].ID != "omni-reference" {
		t.Fatalf("unexpected H3 default mode = %q", resolved.Capabilities.Modes[0].ID)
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
	var textSlotID string
	for _, slot := range before.References {
		if slot.Kind == "node_reference" && slot.SourceNodeID == textSource.ID {
			textSlotID = slot.ID
		}
	}
	if textSlotID == "" {
		t.Fatalf("missing text wire slot in %#v", before.References)
	}
	wantSources := []string{textSource.ID, imageSource.ID}
	slices.Sort(wantSources)
	if sources := queryReferenceSources(t, f, target.ID); !slices.Equal(sources, wantSources) {
		t.Fatalf("pre-switch node_references = %#v, want %#v", sources, wantSources)
	}

	targetModel := f.catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
	wantParams := generation.DefaultParamValues(targetModel.Capabilities, "first-frame")
	updated, err := f.nodes.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ProviderID: &provider.ID, ModelID: strPtr("MiniMax-Hailuo-02"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.ModelID != "MiniMax-Hailuo-02" || updated.InputMode != "first-frame" ||
		promptText(updated.Prompt) != "保留提示词" || !maps.Equal(updated.Params, wantParams) {
		t.Fatalf("fallback switch update = %#v, want params %#v", updated, wantParams)
	}
	if len(updated.References) != 1 || updated.References[0].Kind != "node_reference" ||
		updated.References[0].SourceNodeID != textSource.ID || updated.References[0].ID != textSlotID ||
		updated.References[0].Role != "reference" {
		t.Fatalf("pruned references = %#v, want text slot %q", updated.References, textSlotID)
	}
	if sources := queryReferenceSources(t, f, target.ID); !slices.Equal(sources, []string{textSource.ID}) {
		t.Fatalf("node_references not pruned atomically: %#v", sources)
	}
	reloaded, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil || len(reloaded.References) != 1 || reloaded.References[0].SourceNodeID != textSource.ID {
		t.Fatalf("reloaded references resurrected pruned slots = %#v, err=%v", reloaded.References, err)
	}

	// 计划态同样按目标默认模式清理不兼容槽位，并保留合法文本槽位身份
	planned := mustPlanModel(t, f, target.ID, before, provider.ID, "MiniMax-Hailuo-02", "omni-reference", nil)
	if planned.InputMode != "first-frame" || !maps.Equal(planned.Params, wantParams) ||
		len(planned.References) != 1 || planned.References[0].SourceNodeID != textSource.ID ||
		planned.References[0].ID != textSlotID {
		t.Fatalf("planned fallback/prune = %#v, want params %#v", planned, wantParams)
	}
	explicit := mustPlanModel(t, f, target.ID, before, provider.ID, "MiniMax-Hailuo-02", "text-to-video", nil)
	if explicit.InputMode != "text-to-video" || !maps.Equal(explicit.Params, wantParams) ||
		len(explicit.References) != 1 || explicit.References[0].SourceNodeID != textSource.ID {
		t.Fatalf("explicit compatible mode plan = %#v", explicit)
	}
}

func TestRestoreNodeConfigFieldsChecked_LiteralAllowsDisabledUnavailableProtected(t *testing.T) {
	t.Parallel()

	t.Run("disabled_target_literal_restore_and_resubmit_block", func(t *testing.T) {
		t.Parallel()
		f, provider := switchModelFixture(t)
		ctx := f.ctx
		target := f.createNode(t, "video")
		image := f.importImage(t, "restore-disabled.png")
		resolved := f.catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
		replaceNodeConfig(t, f.nodes, ctx, target.ID, func(config *node.NodeConfig) {
			config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "first-last-frame"
			config.Prompt = promptTokens("当前提示词")
			config.Params = generation.DefaultParamValues(resolved.Capabilities, "first-last-frame")
		})
		if _, err := f.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
			ID: provider.ID, Name: provider.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
			Models: setModelEnabled(allMiniMaxTestModels(), "MiniMax-H3-Max", false),
		}); err != nil {
			t.Fatal(err)
		}
		oldPrompt := promptTokens("旧提示词")
		oldParams := map[string]string{
			"duration": "15", "resolution": "1080P", "aspect_ratio": "16:9", "prompt_expansion_mode": "quality",
		}
		oldRefs := []node.ReferenceSlot{{ID: "old-slot", Kind: "independent_asset", AssetID: image.ID, Role: "reference"}}
		restored, applied, err := f.nodes.RestoreNodeConfigFieldsChecked(ctx, target.ID, node.NodeConfigPatch{
			ProviderID: &provider.ID, ModelID: strPtr("MiniMax-H3-Max"), InputMode: strPtr("omni-reference"),
			Prompt: &oldPrompt, ReplaceParams: true, Params: oldParams, References: &oldRefs,
		})
		if err != nil || !applied {
			t.Fatalf("disabled literal restore applied=%v err=%v", applied, err)
		}
		if restored.ProviderID != provider.ID || restored.ModelID != "MiniMax-H3-Max" ||
			restored.InputMode != "omni-reference" || promptText(restored.Prompt) != "旧提示词" ||
			!maps.Equal(restored.Params, oldParams) || len(restored.References) != 1 ||
			restored.References[0].ID != "old-slot" || restored.References[0].AssetID != image.ID {
			t.Fatalf("literal restored config = %#v", restored)
		}
		if restored.Evaluated.ModelStatus != node.ModelStatusDisabled ||
			!hasSubmitError(restored.Evaluated, "model_disabled", "model_id") || restored.Evaluated.CanSubmit {
			t.Fatalf("literal restored evaluated = %#v", restored.Evaluated)
		}
		_, err = f.nodes.SubmitNodeTask(ctx, target.ID)
		if err == nil {
			t.Fatal("submit with disabled restored model succeeded")
		}
		appErr := appErrorCode(t, err)
		if appErr.Code != "config_validation_failed" || !hasAppErrorIssue(appErr, "model_disabled") {
			t.Fatalf("disabled resubmit err = %v", err)
		}
	})

	t.Run("unavailable_provider_and_model_literal_restore", func(t *testing.T) {
		t.Parallel()
		f, provider := switchModelFixture(t)
		ctx := f.ctx
		target := f.createNode(t, "video")
		resolved := f.catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
		replaceNodeConfig(t, f.nodes, ctx, target.ID, func(config *node.NodeConfig) {
			config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "text-to-video"
			config.Prompt = promptTokens("当前提示词")
			config.Params = generation.DefaultParamValues(resolved.Capabilities, "text-to-video")
		})
		missingProvider := "missing-provider"
		oldPrompt := promptTokens("旧提示词")
		oldParams := map[string]string{"duration": "10", "resolution": "1080P"}
		restored, applied, err := f.nodes.RestoreNodeConfigFieldsChecked(ctx, target.ID, node.NodeConfigPatch{
			ProviderID: &missingProvider, ModelID: strPtr("MiniMax-H3-Max"), InputMode: strPtr("first-frame"),
			Prompt: &oldPrompt, ReplaceParams: true, Params: oldParams,
		})
		if err != nil || !applied {
			t.Fatalf("unavailable provider literal restore applied=%v err=%v", applied, err)
		}
		if restored.ProviderID != missingProvider || restored.ModelID != "MiniMax-H3-Max" ||
			restored.InputMode != "first-frame" || promptText(restored.Prompt) != "旧提示词" ||
			!maps.Equal(restored.Params, oldParams) {
			t.Fatalf("literal unavailable provider config = %#v", restored)
		}
		if restored.Evaluated.ModelStatus != node.ModelStatusUnavailable ||
			!hasSubmitError(restored.Evaluated, "provider_unavailable", "provider_id") || restored.Evaluated.CanSubmit {
			t.Fatalf("unavailable provider evaluated = %#v", restored.Evaluated)
		}

		missingModel := "retired-model"
		restoredModel, applied, err := f.nodes.RestoreNodeConfigFieldsChecked(ctx, target.ID, node.NodeConfigPatch{
			ProviderID: &provider.ID, ModelID: &missingModel, InputMode: strPtr("first-frame"),
			Prompt: &oldPrompt, ReplaceParams: true, Params: oldParams,
		})
		if err != nil || !applied {
			t.Fatalf("unavailable model literal restore applied=%v err=%v", applied, err)
		}
		if restoredModel.ProviderID != provider.ID || restoredModel.ModelID != missingModel ||
			restoredModel.InputMode != "first-frame" || !maps.Equal(restoredModel.Params, oldParams) {
			t.Fatalf("literal unavailable model config = %#v", restoredModel)
		}
		if restoredModel.Evaluated.ModelStatus != node.ModelStatusUnavailable ||
			!hasSubmitError(restoredModel.Evaluated, "model_unavailable", "model_id") || restoredModel.Evaluated.CanSubmit {
			t.Fatalf("unavailable model evaluated = %#v", restoredModel.Evaluated)
		}
		_, err = f.nodes.SubmitNodeTask(ctx, target.ID)
		if err == nil {
			t.Fatal("submit with unavailable restored model succeeded")
		}
		appErr := appErrorCode(t, err)
		if appErr.Code != "config_validation_failed" || !hasAppErrorIssue(appErr, "model_unavailable") {
			t.Fatalf("unavailable resubmit err = %v", err)
		}
	})

	t.Run("protected_mode_literal_restore_and_resubmit_block", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		dataDir := t.TempDir()
		catalog := generation.New(nil, nil, dataDir)
		registerNodeTestRegistry(t, catalog, dataDir)
		provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
			Name: "保护态恢复账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(), APIKey: "secret",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, assets, _, nodes, _ := newTestNodeStoreWithCatalog(t, catalog)
		target, err := nodes.CreateNode(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		resolved := catalog.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
		config, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "text-to-video"
		config.Prompt = promptTokens("当前提示词")
		config.Params = generation.DefaultParamValues(resolved.Capabilities, "text-to-video")
		if _, err := nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
			t.Fatal(err)
		}
		image, err := assets.ImportImageFile(ctx, "project", testkit.WritePNG(t, "", "restore-protected.png", 4, 4))
		if err != nil {
			t.Fatal(err)
		}
		corrupt := []byte(`{"schema_version": 1, "providers": [`)
		if err := os.WriteFile(filepath.Join(dataDir, "providers.json"), corrupt, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), corrupt, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := catalog.ReloadProviders(ctx); err != nil {
			t.Fatal(err)
		}

		oldPrompt := promptTokens("旧提示词")
		oldParams := map[string]string{"duration": "10", "resolution": "1080P"}
		oldRefs := []node.ReferenceSlot{{ID: "protected-slot", Kind: "independent_asset", AssetID: image.ID, Role: "reference"}}
		restored, applied, err := nodes.RestoreNodeConfigFieldsChecked(ctx, target.ID, node.NodeConfigPatch{
			ProviderID: &provider.ID, ModelID: strPtr("MiniMax-H3-Max"), InputMode: strPtr("first-frame"),
			Prompt: &oldPrompt, ReplaceParams: true, Params: oldParams, References: &oldRefs,
		})
		if err != nil || !applied {
			t.Fatalf("protected literal restore applied=%v err=%v", applied, err)
		}
		if restored.ProviderID != provider.ID || restored.ModelID != "MiniMax-H3-Max" ||
			restored.InputMode != "first-frame" || promptText(restored.Prompt) != "旧提示词" ||
			!maps.Equal(restored.Params, oldParams) || len(restored.References) != 1 ||
			restored.References[0].ID != "protected-slot" {
			t.Fatalf("literal protected config = %#v", restored)
		}
		if !restored.Evaluated.ProtectedMode || restored.Evaluated.ModelStatus != node.ModelStatusUnavailable ||
			!hasSubmitError(restored.Evaluated, "provider_store_protected", "provider_id") ||
			restored.Evaluated.CanSubmit {
			t.Fatalf("literal protected evaluated = %#v", restored.Evaluated)
		}
		_, err = nodes.SubmitNodeTask(ctx, target.ID)
		if err == nil {
			t.Fatal("submit under protected mode succeeded")
		}
		appErr := appErrorCode(t, err)
		if appErr.Code != "config_validation_failed" || !hasAppErrorIssue(appErr, "provider_store_protected") {
			t.Fatalf("protected resubmit err = %v", err)
		}
	})
}

func TestRestoreNodeConfigFieldsChecked_PreservesSafetyGuards(t *testing.T) {
	t.Parallel()

	t.Run("expected_node_type_and_revision", func(t *testing.T) {
		t.Parallel()
		f, provider := switchModelFixture(t)
		target := f.createNode(t, "image")
		saved := replaceNodeConfig(t, f.nodes, f.ctx, target.ID, func(config *node.NodeConfig) {
			config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
			config.Prompt = promptTokens("当前提示词")
		})
		prompt := promptTokens("被拒绝的提示词")
		if _, _, err := f.nodes.RestoreNodeConfigFieldsChecked(f.ctx, target.ID, node.NodeConfigPatch{
			ExpectedNodeType: "video", Prompt: &prompt,
		}); !errors.Is(err, node.ErrUndoTargetChanged) || appErrorCode(t, err).Code != "undo_target_type_changed" {
			t.Fatalf("expected node type guard err = %v", err)
		}
		staleRevision := saved.Revision - 1
		if _, _, err := f.nodes.RestoreNodeConfigFieldsChecked(f.ctx, target.ID, node.NodeConfigPatch{
			ExpectedRevision: &staleRevision, Prompt: &prompt,
		}); !errors.Is(err, node.ErrConfigRevisionConflict) {
			t.Fatalf("expected revision guard err = %v", err)
		}
		current, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || current.Revision != saved.Revision || promptText(current.Prompt) != "当前提示词" {
			t.Fatalf("guard rejection mutated config = %#v, err=%v", current, err)
		}
	})

	t.Run("prompt_overwrite_guard_and_node_kind_mismatch", func(t *testing.T) {
		t.Parallel()
		f, provider := switchModelFixture(t)
		target := f.createNode(t, "image")
		saved := replaceNodeConfig(t, f.nodes, f.ctx, target.ID, func(config *node.NodeConfig) {
			config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
			config.Prompt = promptTokens("当前提示词")
		})
		oldPrompt := promptTokens("旧提示词")
		expectedAfter := promptTokens("其他提示词")
		kept, applied, err := f.nodes.RestoreNodeConfigFieldsChecked(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: &oldPrompt, ExpectedPrompt: &expectedAfter,
		})
		if err != nil || applied || promptText(kept.Prompt) != "当前提示词" {
			t.Fatalf("stale prompt restore applied=%v prompt=%q err=%v", applied, promptText(kept.Prompt), err)
		}
		currentPrompt := promptTokens("当前提示词")
		restored, applied, err := f.nodes.RestoreNodeConfigFieldsChecked(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: &oldPrompt, ExpectedPrompt: &currentPrompt,
		})
		if err != nil || !applied || promptText(restored.Prompt) != "旧提示词" {
			t.Fatalf("guarded prompt restore applied=%v prompt=%q err=%v", applied, promptText(restored.Prompt), err)
		}
		if restored.Revision != saved.Revision+1 {
			t.Fatalf("restored revision = %d, want %d", restored.Revision, saved.Revision+1)
		}

		videoNode := f.createNode(t, "video")
		_, _, err = f.nodes.RestoreNodeConfigFieldsChecked(f.ctx, videoNode.ID, node.NodeConfigPatch{
			ProviderID: &provider.ID, ModelID: strPtr("image-01"),
		})
		if err == nil || appErrorCode(t, err).Code != "model_node_kind_mismatch" {
			t.Fatalf("expected kind mismatch guard err = %v", err)
		}
	})

	t.Run("node_locked_guard_preserved", func(t *testing.T) {
		t.Parallel()
		f, provider := switchModelFixture(t)
		target := f.createNode(t, "video")
		replaceNodeConfig(t, f.nodes, f.ctx, target.ID, func(config *node.NodeConfig) {
			config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "text-to-video"
			config.Prompt = promptTokens("当前提示词")
		})
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('restore-locked','project',?,'video','local_queued',?,'MiniMax-H3','text-to-video',1,1)`,
			Args: []any{target.ID, provider.ID},
		}}); err != nil {
			t.Fatal(err)
		}
		prompt := promptTokens("锁定期间恢复")
		if _, _, err := f.nodes.RestoreNodeConfigFieldsChecked(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: &prompt,
		}); !errors.Is(err, generation.ErrNodeLocked) || appErrorCode(t, err).Code != "node_locked" {
			t.Fatalf("expected node_locked guard err = %v", err)
		}
	})
}

func TestSwitchModel_DisabledTargetReportsModelDisabled(t *testing.T) {
	t.Parallel()
	f, provider := switchModelFixture(t)
	ctx := f.ctx
	if _, err := f.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: setModelEnabled(allMiniMaxTestModels(), "MiniMax-H3-Max", false),
	}); err != nil {
		t.Fatal(err)
	}
	target := f.createNode(t, "video")
	config, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	wantCode := "model_disabled"
	for _, tc := range []struct {
		name string
		call func() error
	}{
		{
			name: "plan",
			call: func() error {
				_, err := f.nodes.PlanNodeConfigEdit(ctx, target.ID, node.PlanNodeConfigEditRequest{
					Operation: node.ConfigEditSwitchModel, Config: config,
					ProviderID: provider.ID, ModelID: "MiniMax-H3-Max",
				})
				return err
			},
		},
		{
			name: "update",
			call: func() error {
				_, err := f.nodes.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
					ProviderID: &provider.ID, ModelID: strPtr("MiniMax-H3-Max"),
				})
				return err
			},
		},
	} {
		err := tc.call()
		if err == nil {
			t.Fatalf("%s switch to disabled model succeeded", tc.name)
		}
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != wantCode {
			t.Fatalf("%s switch to disabled model err = %v, want %q", tc.name, err, wantCode)
		}
	}
}
