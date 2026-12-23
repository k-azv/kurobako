package node_test

import (
	"context"
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestRestoreNodeConfigFieldsWithTransitionPromptSlotSourceGuard(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "提示词槽位来源守卫账号")
	target := f.createNode(t, "image")
	imageA := f.importImage(t, "source-a.png")
	imageB := f.importImage(t, "source-b.png")

	baseline := []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "旧 "},
		{Type: generation.PromptTokenTypeRef, SlotID: "slot-s", FallbackLabel: "参考"},
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
	config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
	config.References = []node.ReferenceSlot{{ID: "slot-s", Kind: "independent_asset", AssetID: imageA.ID, Role: "reference"}}
	config.Prompt = baseline
	saved, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}

	newPrompt := promptTokens("新提示词")
	updated, transition, err := f.nodes.UpdateNodeConfigWithTransition(f.ctx, target.ID, node.NodeConfigPatch{
		Prompt: &newPrompt, ExpectedPrompt: &baseline,
	})
	if err != nil || updated.Revision != saved.Revision+1 || transition.NodeType != "image" ||
		!generation.PromptTokensEqual(transition.Before.Prompt, baseline) ||
		!generation.PromptTokensEqual(transition.After.Prompt, newPrompt) ||
		len(transition.Before.References) != 1 || transition.Before.References[0].ID != "slot-s" {
		t.Fatalf("prompt transition = %#v, err=%v", transition, err)
	}
	expectedSources := node.ExtractPromptSlotSources(baseline, transition.Before.References)
	if len(expectedSources) != 1 || expectedSources["slot-s"].Kind != "independent_asset" ||
		expectedSources["slot-s"].AssetID != imageA.ID {
		t.Fatalf("expected prompt sources = %#v", expectedSources)
	}

	// 槽位来源一致时字面恢复提示词并返回实际前后快照
	restored, restoreTransition, applied, err := f.nodes.RestoreNodeConfigFieldsWithTransition(f.ctx, target.ID, node.NodeConfigPatch{
		ExpectedNodeType:          transition.NodeType,
		Prompt:                    &baseline,
		ExpectedPrompt:            &newPrompt,
		ExpectedPromptSlotSources: expectedSources,
	})
	if err != nil || !applied || !generation.PromptTokensEqual(restored.Prompt, baseline) ||
		restoreTransition.NodeType != "image" ||
		!generation.PromptTokensEqual(restoreTransition.Before.Prompt, newPrompt) ||
		!generation.PromptTokensEqual(restoreTransition.After.Prompt, baseline) {
		t.Fatalf("restored prompt = %#v transition=%#v applied=%v err=%v", restored.Prompt, restoreTransition, applied, err)
	}

	// 外部将同一槽位身份改绑到另一素材后，回放旧提示词不得静默绑定到错误来源
	rebound, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	rebound.References = []node.ReferenceSlot{{ID: "slot-s", Kind: "independent_asset", AssetID: imageB.ID, Role: "reference"}}
	rebound.Prompt = generation.ClonePromptTokens(newPrompt)
	rebound, err = f.nodes.SaveNodeConfig(f.ctx, target.ID, rebound)
	if err != nil {
		t.Fatal(err)
	}
	reboundBefore := generation.ClonePromptTokens(baseline)
	reboundPrompt := generation.ClonePromptTokens(newPrompt)
	kept, _, applied, err := f.nodes.RestoreNodeConfigFieldsWithTransition(f.ctx, target.ID, node.NodeConfigPatch{
		ExpectedNodeType:          transition.NodeType,
		Prompt:                    &reboundBefore,
		ExpectedPrompt:            &reboundPrompt,
		ExpectedPromptSlotSources: expectedSources,
	})
	if err != nil || applied || !generation.PromptTokensEqual(kept.Prompt, newPrompt) {
		t.Fatalf("conflicting slot prompt restore = applied=%v prompt=%#v err=%v", applied, kept.Prompt, err)
	}
	got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || got.Revision != rebound.Revision || !generation.PromptTokensEqual(got.Prompt, newPrompt) {
		t.Fatalf("conflicting slot restore mutated config: %#v err=%v", got, err)
	}

	// 混合补丁跳过冲突提示词但仍恢复其他字段，返回实际快照
	restoredOther, mixedTransition, applied, err := f.nodes.RestoreNodeConfigFieldsWithTransition(f.ctx, target.ID, node.NodeConfigPatch{
		ExpectedNodeType:          transition.NodeType,
		Prompt:                    &reboundBefore,
		ExpectedPrompt:            &reboundPrompt,
		ExpectedPromptSlotSources: expectedSources,
		Params:                    map[string]string{"aspect_ratio": "1:1"},
	})
	if err != nil || !applied || !generation.PromptTokensEqual(restoredOther.Prompt, newPrompt) ||
		restoredOther.Params["aspect_ratio"] != "1:1" ||
		!generation.PromptTokensEqual(mixedTransition.After.Prompt, newPrompt) {
		t.Fatalf("mixed prompt restore = applied=%v config=%#v transition=%#v err=%v", applied, restoredOther, mixedTransition, err)
	}
}

func TestRestoreNodeVersionAndConfigReportsAppliedAndTransition(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "版本配置恢复账号")
	target := f.createNode(t, "image")
	a1 := f.importImage(t, "version-a1.png")
	a2 := f.importImage(t, "version-a2.png")
	insertVersion(t, f.store, target.ID, "version-1", 1, a1.ID, 100)
	insertVersion(t, f.store, target.ID, "version-2", 2, a2.ID, 200)

	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "text"
	config.Params = generation.DefaultParamValues(model.Capabilities, "text")
	config.Prompt = promptTokens("旧提示词")
	saved, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SelectNodeVersion(f.ctx, target.ID, "version-1"); err != nil {
		t.Fatal(err)
	}

	restored, err := f.nodes.RestoreNodeVersionAndConfig(f.ctx, target.ID, node.RestoreVersionAndConfigRequest{
		Content: node.NodeContentRestore{
			AssetID:                   a2.ID,
			SelectedVersionID:         "version-2",
			TypeLocked:                true,
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           a1.ID,
			ExpectedSelectedVersionID: "version-1",
		},
	})
	if err != nil || !restored.Applied || restored.ConfigTransition != nil ||
		restored.BeforeContent.AssetID != a1.ID || restored.BeforeContent.SelectedVersionID != "version-1" ||
		restored.Node.CurrentAssetID != a2.ID || restored.Node.SelectedVersionID != "version-2" {
		t.Fatalf("version restore result = %#v err=%v", restored, err)
	}

	// 内容未变且配置因漂移跳过时不写库、不发布节点事件
	recorder := testkit.NewChangeRecorder(t, f.changes)
	drifted := node.NodeConfig{ProviderID: "drifted-provider"}
	skipped, err := f.nodes.RestoreNodeVersionAndConfig(f.ctx, target.ID, node.RestoreVersionAndConfigRequest{
		Content: node.NodeContentRestore{
			AssetID:                   a2.ID,
			SelectedVersionID:         "version-2",
			TypeLocked:                true,
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           a2.ID,
			ExpectedSelectedVersionID: "version-2",
		},
		ExpectedAfterConfig: &drifted,
	})
	if err != nil || skipped.Applied || !skipped.ConfigSkipped || skipped.Node.SelectedVersionID != "version-2" {
		t.Fatalf("no-op version restore = %#v err=%v", skipped, err)
	}
	if events := recorder.Snapshot(); len(events) != 0 {
		t.Fatalf("no-op version restore published events: %#v", events)
	}

	// 仅配置变化时返回实际提交的配置前后快照
	oldPrompt := generation.ClonePromptTokens(saved.Prompt)
	newPrompt := promptTokens("新提示词")
	expectedConfig := saved
	transitionResult, err := f.nodes.RestoreNodeVersionAndConfig(f.ctx, target.ID, node.RestoreVersionAndConfigRequest{
		Content: node.NodeContentRestore{
			AssetID:                   a2.ID,
			SelectedVersionID:         "version-2",
			TypeLocked:                true,
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           a2.ID,
			ExpectedSelectedVersionID: "version-2",
		},
		InverseConfig: &node.NodeConfigPatch{
			Prompt:                    &newPrompt,
			ExpectedPrompt:            &oldPrompt,
			ExpectedPromptSlotSources: node.ExtractPromptSlotSources(newPrompt, saved.References),
			Params:                    map[string]string{"aspect_ratio": "1:1"},
		},
		ExpectedAfterConfig: &expectedConfig,
	})
	if err != nil || !transitionResult.Applied || !transitionResult.ConfigRestored ||
		transitionResult.ConfigTransition == nil ||
		!generation.PromptTokensEqual(transitionResult.ConfigTransition.Before.Prompt, oldPrompt) ||
		!generation.PromptTokensEqual(transitionResult.ConfigTransition.After.Prompt, newPrompt) ||
		transitionResult.ConfigTransition.After.Params["aspect_ratio"] != "1:1" {
		t.Fatalf("config-only restore result = %#v err=%v", transitionResult, err)
	}
}

func TestRestoreNodeTypeCheckedGuardsAndTransition(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "类型恢复守卫账号")
	target := f.createNode(t, "image")
	image := f.importImage(t, "type-restore.png")

	// ExpectedType 先于 TypeLocked 校验
	if _, err := f.nodes.SetNodeContent(f.ctx, target.ID, image.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := f.nodes.RestoreNodeTypeChecked(f.ctx, target.ID, node.RestoreNodeTypeRequest{
		Type: "video", ExpectedType: "video",
	}); !errors.Is(err, node.ErrUndoTargetChanged) {
		t.Fatalf("expected type guard err = %v, want ErrUndoTargetChanged", err)
	}
	if _, _, _, err := f.nodes.RestoreNodeTypeChecked(f.ctx, target.ID, node.RestoreNodeTypeRequest{
		Type: "video", ExpectedType: "image",
	}); err == nil || appErrorCode(t, err).Code != "node_type_locked" {
		t.Fatalf("type locked guard err = %v, want node_type_locked", err)
	}

	// 任务锁返回可重试 ErrNodeLocked
	unlocked := f.createNode(t, "image")
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('type-restore-lock','project',?,'image',?,'image-01','text','x','{}','running',1,1)`,
		Args: []any{unlocked.ID, provider.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := f.nodes.RestoreNodeTypeChecked(f.ctx, unlocked.ID, node.RestoreNodeTypeRequest{
		Type: "video", ExpectedType: "image",
	}); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("task lock guard err = %v, want ErrNodeLocked", err)
	}

	// 正常恢复类型、名称、配置与三路合并后的槽位身份，并返回实际前后快照
	wireSource := f.createNode(t, "image")
	// 重置为可切换类型的空节点以测试完整配置恢复
	emptyTarget := f.createNode(t, "image")
	if err := f.nodes.AddNodeReference(f.ctx, wireSource.ID, emptyTarget.ID); err != nil {
		t.Fatal(err)
	}
	baseConfig, err := f.nodes.GetNodeConfig(f.ctx, emptyTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	baseConfig.ProviderID, baseConfig.ModelID, baseConfig.InputMode = provider.ID, "image-01", "reference"
	baseConfig.Params = generation.DefaultParamValues(model.Capabilities, "reference")
	baseConfig.Params["aspect_ratio"] = "1:1"
	baseConfig.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "旧提示词 "},
		{Type: generation.PromptTokenTypeRef, SlotID: baseConfig.References[0].ID, FallbackLabel: "来源"},
	}
	baseConfig, err = f.nodes.SaveNodeConfig(f.ctx, emptyTarget.ID, baseConfig)
	if err != nil {
		t.Fatal(err)
	}
	oldSlotID := baseConfig.References[0].ID
	beforeChange, err := f.nodes.GetNode(f.ctx, emptyTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := f.nodes.ChangeNodeTypeCaptured(f.ctx, emptyTarget.ID, "video"); err != nil {
		t.Fatal(err)
	}
	switchedConfig, err := f.nodes.GetNodeConfig(f.ctx, emptyTarget.ID)
	if err != nil || len(switchedConfig.References) != 1 || switchedConfig.References[0].ID == oldSlotID {
		t.Fatalf("switched config = %#v err=%v", switchedConfig, err)
	}
	oldPrompt := generation.ClonePromptTokens(baseConfig.Prompt)
	expectedPrompt := generation.ClonePromptTokens(switchedConfig.Prompt)
	restored, before, transition, err := f.nodes.RestoreNodeTypeChecked(f.ctx, emptyTarget.ID, node.RestoreNodeTypeRequest{
		Type:         "image",
		Name:         beforeChange.Name,
		NameIsAuto:   beforeChange.NameIsAuto,
		ExpectedType: "video",
		Config: &node.NodeConfigPatch{
			ExpectedNodeType:          "image",
			ProviderID:                &baseConfig.ProviderID,
			ModelID:                   &baseConfig.ModelID,
			InputMode:                 &baseConfig.InputMode,
			Prompt:                    &oldPrompt,
			ExpectedPrompt:            &expectedPrompt,
			ExpectedPromptSlotSources: node.ExtractPromptSlotSources(oldPrompt, baseConfig.References),
			ReplaceParams:             true,
			Params:                    baseConfig.Params,
			ReferenceRestore: &node.ReferenceRestorePatch{
				Before: baseConfig.References,
				After:  switchedConfig.References,
			},
		},
	})
	if err != nil || restored.Type != "image" || restored.Name != beforeChange.Name ||
		before.NodeType != "video" || transition == nil || transition.NodeType != "video" ||
		!generation.PromptTokensEqual(transition.After.Prompt, baseConfig.Prompt) {
		t.Fatalf("restored type = %#v before=%#v transition=%#v err=%v", restored, before, transition, err)
	}
	restoredConfig, err := f.nodes.GetNodeConfig(f.ctx, emptyTarget.ID)
	if err != nil || restoredConfig.ModelID != "image-01" || restoredConfig.InputMode != "reference" ||
		restoredConfig.Params["aspect_ratio"] != "1:1" ||
		!generation.PromptTokensEqual(restoredConfig.Prompt, baseConfig.Prompt) ||
		len(restoredConfig.References) != 1 || restoredConfig.References[0].ID != oldSlotID {
		t.Fatalf("restored config = %#v err=%v", restoredConfig, err)
	}
}

func TestRestoreNodeContentCapturedTextBodyBaseline(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	assets.RegisterUsageChecker(nodes)

	target, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	emptyAsset, err := assets.CreateText(ctx, "project", "")
	if err != nil {
		t.Fatal(err)
	}
	replacement, err := assets.CreateText(ctx, "project", "替换正文")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, target.ID, emptyAsset.ID); err != nil {
		t.Fatal(err)
	}

	after, before, err := nodes.RestoreNodeContentCaptured(ctx, target.ID, node.NodeContentRestore{
		AssetID:                   replacement.ID,
		TypeLocked:                true,
		CheckExpectedCurrent:      true,
		ExpectedAssetID:           emptyAsset.ID,
		ExpectedSelectedVersionID: "",
		CheckExpectedTextBody:     true,
		ExpectedTextBody:          "",
	})
	if err != nil {
		t.Fatal(err)
	}
	if before.AssetID != emptyAsset.ID || before.TextBody != "" ||
		after.CurrentAssetID != replacement.ID || after.TextBody != "替换正文" {
		t.Fatalf("captured restore after=%#v before=%#v", after, before)
	}

	updated, err := nodes.UpdateTextNodeBody(ctx, target.ID, "异步生成正文")
	if err != nil {
		t.Fatal(err)
	}
	if updated.CurrentAssetID != replacement.ID || updated.TextBody != "异步生成正文" {
		t.Fatalf("in-place update = %#v", updated)
	}
	if _, _, err := nodes.RestoreNodeContentCaptured(ctx, target.ID, node.NodeContentRestore{
		AssetID:                   emptyAsset.ID,
		TypeLocked:                true,
		CheckExpectedCurrent:      true,
		ExpectedAssetID:           replacement.ID,
		ExpectedSelectedVersionID: "",
		CheckExpectedTextBody:     true,
		ExpectedTextBody:          "替换正文",
	}); !errors.Is(err, node.ErrUndoTargetChanged) {
		t.Fatalf("stale text body guard err = %v, want ErrUndoTargetChanged", err)
	}
	current, err := nodes.GetNode(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.CurrentAssetID != replacement.ID || current.TextBody != "异步生成正文" {
		t.Fatalf("guarded node = %#v", current)
	}
}

func TestRestoreTextNodeBodyCapturedGuardsAndCoWFork(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("in_place_copy_on_write_forks_exclusive_asset", func(t *testing.T) {
		t.Parallel()
		_, assets, _, nodes, _ := newTestNodeStore(t)
		assets.RegisterUsageChecker(nodes)

		target, err := nodes.CreateNode(ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		holder, err := nodes.CreateNode(ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		updated, err := nodes.UpdateTextNodeBody(ctx, target.ID, "改后")
		if err != nil {
			t.Fatal(err)
		}
		sharedAssetID := updated.CurrentAssetID
		if _, err := nodes.SetNodeContent(ctx, holder.ID, sharedAssetID); err != nil {
			t.Fatal(err)
		}

		after, before, cowForked, err := nodes.RestoreTextNodeBodyCaptured(ctx, target.ID, node.TextBodyRestore{
			PrevAssetID:               sharedAssetID,
			PrevSelectedVersionID:     "",
			PrevTypeLocked:            true,
			PrevTextBody:              "改前",
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           sharedAssetID,
			ExpectedSelectedVersionID: "",
			ExpectedTextBody:          "改后",
		})
		if err != nil {
			t.Fatal(err)
		}
		if !cowForked || before.AssetID != sharedAssetID || before.TextBody != "改后" ||
			after.CurrentAssetID == sharedAssetID || after.TextBody != "改前" {
			t.Fatalf("cow restore cowForked=%v after=%#v before=%#v", cowForked, after, before)
		}
		sharedAsset, err := assets.GetAsset(ctx, sharedAssetID)
		if err != nil {
			t.Fatal(err)
		}
		held, err := nodes.GetNode(ctx, holder.ID)
		if err != nil {
			t.Fatal(err)
		}
		if sharedAsset.TextBody != "改后" || held.CurrentAssetID != sharedAssetID || held.TextBody != "改后" {
			t.Fatalf("shared asset mutated: asset=%#v holder=%#v", sharedAsset, held)
		}
	})

	t.Run("pointer_switch_requires_target_asset_body", func(t *testing.T) {
		t.Parallel()
		_, assets, _, nodes, _ := newTestNodeStore(t)
		assets.RegisterUsageChecker(nodes)

		target, err := nodes.CreateNode(ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		oldAsset, err := assets.CreateText(ctx, "project", "旧稿")
		if err != nil {
			t.Fatal(err)
		}
		currentAsset, err := assets.CreateText(ctx, "project", "当前稿")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := nodes.SetNodeContent(ctx, target.ID, currentAsset.ID); err != nil {
			t.Fatal(err)
		}

		if _, _, _, err := nodes.RestoreTextNodeBodyCaptured(ctx, target.ID, node.TextBodyRestore{
			PrevAssetID:               oldAsset.ID,
			PrevSelectedVersionID:     "",
			PrevTypeLocked:            true,
			PrevTextBody:              "期望旧稿",
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           currentAsset.ID,
			ExpectedSelectedVersionID: "",
			ExpectedTextBody:          "当前稿",
		}); !errors.Is(err, node.ErrUndoTargetChanged) {
			t.Fatalf("target asset body guard err = %v, want ErrUndoTargetChanged", err)
		}
		guarded, err := nodes.GetNode(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if guarded.CurrentAssetID != currentAsset.ID || guarded.TextBody != "当前稿" {
			t.Fatalf("guarded node = %#v", guarded)
		}

		after, before, cowForked, err := nodes.RestoreTextNodeBodyCaptured(ctx, target.ID, node.TextBodyRestore{
			PrevAssetID:               oldAsset.ID,
			PrevSelectedVersionID:     "",
			PrevTypeLocked:            true,
			PrevTextBody:              "旧稿",
			CheckExpectedCurrent:      true,
			ExpectedAssetID:           currentAsset.ID,
			ExpectedSelectedVersionID: "",
			ExpectedTextBody:          "当前稿",
		})
		if err != nil {
			t.Fatal(err)
		}
		if cowForked || before.AssetID != currentAsset.ID || before.TextBody != "当前稿" ||
			after.CurrentAssetID != oldAsset.ID || after.TextBody != "旧稿" || !after.TypeLocked {
			t.Fatalf("pointer restore cowForked=%v after=%#v before=%#v", cowForked, after, before)
		}
	})
}
