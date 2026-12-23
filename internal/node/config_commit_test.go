package node_test

import (
	"context"
	"errors"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func strPtr(value string) *string { return &value }

func TestUpdateNodeConfigAndEvaluatedView(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, service, catalog := newTestNodeStore(t)
	_ = store

	provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := service.CreateNode(ctx, "project-1", "image")
	if err != nil {
		t.Fatal(err)
	}

	// 空 patch 校验持久化默认配置（缺少提示词应返回提交校验错误且不修改 DB）
	beforeConfig, err := service.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	validation, err := validateNodeConfigStored(t, ctx, service, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if validation.Valid || len(validation.Errors) == 0 {
		t.Fatalf("empty prompt validation = %#v, want invalid", validation)
	}

	// 纯规划视图校验候选配置：有效且不落盘
	candidate := beforeConfig
	candidate.ProviderID = provider.ID
	candidate.ModelID = "image-01"
	candidate.InputMode = "text-to-image"
	candidate.Prompt = promptTokens("清晨雨后的街道")
	dryRun, err := service.PlanNodeConfigEdit(ctx, target.ID, node.PlanNodeConfigEditRequest{
		Operation: node.ConfigEditRefreshView,
		Config:    candidate,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !dryRun.Evaluated.CanSubmit {
		t.Fatalf("planned validation = %#v, want submittable", dryRun.Evaluated)
	}
	afterDryRun, err := service.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterDryRun.Revision != beforeConfig.Revision || !generation.PromptTokensEqual(afterDryRun.Prompt, beforeConfig.Prompt) {
		t.Fatalf("PlanNodeConfigEdit mutated stored config: before=%#v after=%#v", beforeConfig, afterDryRun)
	}

	// 直接提交配置（无需 ExpectedRevision 往返），验证参数合并与删除键
	updated, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("text"),
		Prompt:     promptTokensPtr("雪山日出"),
		Params:     map[string]string{"aspect_ratio": "16:9"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Revision != 1 || promptText(updated.Prompt) != "雪山日出" || updated.Params["aspect_ratio"] != "16:9" {
		t.Fatalf("updated config = %#v", updated)
	}

	updated2, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		Prompt: promptTokensPtr("雪山黄昏"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated2.Revision != 2 || promptText(updated2.Prompt) != "雪山黄昏" || updated2.Params["aspect_ratio"] != "16:9" {
		t.Fatalf("prompt-only patch clobbered params: %#v", updated2)
	}

	// 校验 pending 素材不能被绑定为节点内容或参考素材
	pending, err := assets.BeginPendingUpload(ctx, "project-1", "image", "uploading.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.SetNodeContent(ctx, target.ID, pending.ID); err == nil {
		t.Fatal("expected SetNodeContent to reject pending asset")
	}
	refs := []node.ReferenceSlot{{Kind: "independent_asset", AssetID: pending.ID, Role: "reference"}}
	rev := updated2.Revision
	if _, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{ExpectedRevision: &rev, References: &refs}); err == nil {
		t.Fatal("expected UpdateNodeConfig to reject pending asset reference")
	}
}

func TestRestoreHelpersAreFieldScoped(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, service, catalog := newTestNodeStore(t)

	provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	firstAsset, err := assets.ImportImageFile(ctx, "project-1", testkit.WritePNG(t, "", "a.png", 4, 4))
	if err != nil {
		t.Fatal(err)
	}
	secondAsset, err := assets.ImportImageFile(ctx, "project-1", testkit.WritePNG(t, "", "b.png", 5, 5))
	if err != nil {
		t.Fatal(err)
	}
	source, err := service.CreateNode(ctx, "project-1", "image")
	if err != nil {
		t.Fatal(err)
	}
	target, err := service.CreateNode(ctx, "project-1", "image")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.SetNodeContent(ctx, target.ID, firstAsset.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("reference"),
		Prompt:     promptTokensPtr("新提示词"),
		Params:     map[string]string{"aspect_ratio": "1:1"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := service.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	if err := service.RemoveNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	// 恢复连线不触碰其他配置或节点当前素材
	if err := service.RestoreNodeReference(ctx, node.DeletedReferenceSnapshot{
		SourceNodeID: source.ID, TargetNodeID: target.ID, Role: "reference", SlotIndex: 0,
	}); err != nil {
		t.Fatal(err)
	}
	// 模拟异步生成更新了当前素材为 secondAsset，随后仅恢复 prompt 字段不应覆盖 secondAsset
	if _, err := service.SetNodeContent(ctx, target.ID, secondAsset.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := service.RestoreNodeConfigFields(ctx, target.ID, node.NodeConfigPatch{
		Prompt: promptTokensPtr("旧提示词"),
	}); err != nil {
		t.Fatal(err)
	}
	gotNode, err := service.GetNode(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotNode.CurrentAssetID != secondAsset.ID {
		t.Fatalf("RestoreNodeConfigFields clobbered current asset: got %q want %q", gotNode.CurrentAssetID, secondAsset.ID)
	}
	if len(gotNode.NodeReferences) != 1 || gotNode.NodeReferences[0].SourceNodeID != source.ID {
		t.Fatalf("restored references = %#v", gotNode.NodeReferences)
	}
	config, err := service.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if promptText(config.Prompt) != "旧提示词" || config.Params["aspect_ratio"] != "1:1" {
		t.Fatalf("config = %#v", config)
	}
	if _, err := service.RestoreNodeContent(ctx, target.ID, node.NodeContentRestore{
		AssetID: firstAsset.ID, TypeLocked: true,
	}); err != nil {
		t.Fatal(err)
	}
	gotNode, err = service.GetNode(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotNode.CurrentAssetID != firstAsset.ID {
		t.Fatalf("RestoreNodeContent asset = %q, want %q", gotNode.CurrentAssetID, firstAsset.ID)
	}
	if _, _, err := service.RestoreNodeName(ctx, target.ID, "自定义名", false); err != nil {
		t.Fatal(err)
	}
	gotNode, err = service.GetNode(ctx, target.ID)
	if err != nil || gotNode.Name != "自定义名" || gotNode.NameIsAuto {
		t.Fatalf("RestoreNodeName = %#v, err=%v", gotNode, err)
	}

	_ = asset.StatusReady
}

func TestConfigCommitGuardsModeValidationAndRestoreConflicts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, service, catalog := newTestNodeStore(t)

	provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. UpdateNodeConfig 整表替换 References 必须校验 ExpectedRevision，拒绝缺失或过期修订号
	n1, err := service.CreateNode(ctx, "project-1", "video")
	if err != nil {
		t.Fatal(err)
	}
	imgSrc, err := service.CreateNode(ctx, "project-1", "image")
	if err != nil {
		t.Fatal(err)
	}
	d1, err := service.UpdateNodeConfig(ctx, n1.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-H3"),
		InputMode:  strPtr("first-frame"),
		Prompt:     promptTokensPtr("首帧视频"),
	})
	if err != nil {
		t.Fatal(err)
	}
	emptyRefs := []node.ReferenceSlot{}
	if _, err := service.UpdateNodeConfig(ctx, n1.ID, node.NodeConfigPatch{References: &emptyRefs}); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("missing ExpectedRevision err = %v, want ErrConfigRevisionConflict", err)
	}
	staleRev := d1.Revision - 1
	if _, err := service.UpdateNodeConfig(ctx, n1.ID, node.NodeConfigPatch{ExpectedRevision: &staleRev, References: &emptyRefs}); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale ExpectedRevision err = %v, want ErrConfigRevisionConflict", err)
	}

	// 2. 写锁内校验请求的 InputMode 属于当前模型，拒绝已切换模型不支持的旧模式
	if _, err := service.UpdateNodeConfig(ctx, n1.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-Hailuo-2.3"),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := service.UpdateNodeConfig(ctx, n1.ID, node.NodeConfigPatch{
		InputMode: strPtr("first-last-frame"),
	}); err == nil {
		t.Fatal("expected UpdateNodeConfig to reject unsupported input_mode for MiniMax-Hailuo-2.3")
	}

	// 3. 模式/模型切换前合入缺槽位的实时连线（如 ChangeNodeType 保留连线后切到 first-frame）
	wireTarget, err := service.CreateNode(ctx, "project-1", "image")
	if err != nil {
		t.Fatal(err)
	}
	if err := service.AddNodeReference(ctx, imgSrc.ID, wireTarget.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ChangeNodeType(ctx, wireTarget.ID, "video"); err != nil {
		t.Fatal(err)
	}
	switchedMode, err := service.UpdateNodeConfig(ctx, wireTarget.ID, node.NodeConfigPatch{
		InputMode: strPtr("first-frame"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(switchedMode.References) != 1 || switchedMode.References[0].SourceNodeID != imgSrc.ID || switchedMode.References[0].Role != "first_frame" {
		t.Fatalf("unslotted wire not merged before mode remap: %#v", switchedMode.References)
	}

	// 4. 配置求值与 SubmitNodeTask 共用真实源节点素材，不回退到过期的 slot.AssetID
	imgAsset, err := assets.ImportImageFile(ctx, "project-1", testkit.WritePNG(t, "", "frame.png", 4, 4))
	if err != nil {
		t.Fatal(err)
	}
	staleSlot := []node.ReferenceSlot{{
		Kind: "node_reference", SourceNodeID: imgSrc.ID, AssetID: imgAsset.ID, Role: "first_frame",
	}}
	valCandidate, err := service.GetNodeConfig(ctx, wireTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	valCandidate.Prompt = promptTokens("测试")
	valCandidate.References = staleSlot
	valEmpty, err := service.PlanNodeConfigEdit(ctx, wireTarget.ID, node.PlanNodeConfigEditRequest{
		Operation: node.ConfigEditRefreshView,
		Config:    valCandidate,
	})
	if err != nil {
		t.Fatal(err)
	}
	if valEmpty.Evaluated.CanSubmit {
		t.Fatalf("planned evaluation should reject empty upstream node despite stale slot.AssetID: %#v", valEmpty.Evaluated)
	}

	// 5. DeleteSelectionStatements 过滤不存在的 extraEdges；RestoreNodesStatements 跳过角色容量冲突连线
	planNoop, err := service.DeleteSelectionStatements(ctx, nil, []node.DeletedReferenceSnapshot{{
		SourceNodeID: imgSrc.ID, TargetNodeID: n1.ID, Role: "reference", SlotIndex: 0,
	}})
	if err != nil || len(planNoop.References) != 0 {
		t.Fatalf("non-existent extraEdge should be filtered: %#v, err=%v", planNoop.References, err)
	}
	// 在 wireTarget（first-frame 模式，最多 1 张图）删除连线后，配置加入独立首帧图，再恢复旧连线应计入 SkippedReferenceCount
	delPlan, err := service.DeleteSelectionStatements(ctx, nil, []node.DeletedReferenceSnapshot{{
		SourceNodeID: imgSrc.ID, TargetNodeID: wireTarget.ID,
	}})
	if err != nil || len(delPlan.References) != 1 {
		t.Fatalf("delete edge plan = %#v, err=%v", delPlan.References, err)
	}
	if err := service.RemoveNodeReference(ctx, imgSrc.ID, wireTarget.ID); err != nil {
		t.Fatal(err)
	}
	curWireConfig, err := service.GetNodeConfig(ctx, wireTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	indepFirst := []node.ReferenceSlot{{Kind: "independent_asset", AssetID: imgAsset.ID, Role: "first_frame"}}
	if _, err := service.UpdateNodeConfig(ctx, wireTarget.ID, node.NodeConfigPatch{
		ExpectedRevision: &curWireConfig.Revision,
		References:       &indepFirst,
	}); err != nil {
		t.Fatal(err)
	}
	_, restoreRes, err := service.RestoreNodesStatements(ctx, "project-1", nil, delPlan.References, node.RestoreNodesOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if restoreRes.SkippedReferenceCount != 1 {
		t.Fatalf("conflicting restored reference SkippedReferenceCount = %d, want 1", restoreRes.SkippedReferenceCount)
	}
}

func TestConfigCommitExpectedProviderAndModelIdentity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, _, service, catalog := newTestNodeStore(t)

	provider1, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax-A", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(), APIKey: "secret-a",
	})
	if err != nil {
		t.Fatal(err)
	}
	provider2, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax-B", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(), APIKey: "secret-b",
	})
	if err != nil {
		t.Fatal(err)
	}

	target, err := service.CreateNode(ctx, "project-1", "video")
	if err != nil {
		t.Fatal(err)
	}
	initial, err := service.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}

	// 1. 首次未落盘配置也必须对照 defaultNodeConfig 的供应商与模型身份
	if _, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ExpectedProviderID: strPtr(provider2.ID),
		ExpectedModelID:    strPtr(initial.ModelID),
		Prompt:             promptTokensPtr("错供应商写入"),
	}); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("mismatched initial ExpectedProviderID err = %v, want ErrConfigRevisionConflict", err)
	}
	if _, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ExpectedProviderID: strPtr(initial.ProviderID),
		ExpectedModelID:    strPtr("MiniMax-Hailuo-02"),
		Prompt:             promptTokensPtr("错模型写入"),
	}); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("mismatched initial ExpectedModelID err = %v, want ErrConfigRevisionConflict", err)
	}

	// 2. 匹配默认身份的切换成功，随后使用旧模型身份提交参数或模式必须被拒绝
	switched, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ExpectedProviderID: strPtr(initial.ProviderID),
		ExpectedModelID:    strPtr(initial.ModelID),
		ProviderID:         strPtr(provider1.ID),
		ModelID:            strPtr("MiniMax-Hailuo-2.3"),
		InputMode:          strPtr("text-to-video"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ExpectedProviderID: strPtr(provider1.ID),
		ExpectedModelID:    strPtr("MiniMax-H3"),
		Params:             map[string]string{"resolution": "768P"},
	}); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale ExpectedModelID err = %v, want ErrConfigRevisionConflict", err)
	}
	if _, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ExpectedProviderID: strPtr(provider2.ID),
		ExpectedModelID:    strPtr(switched.ModelID),
		Params:             map[string]string{"resolution": "768P"},
	}); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale ExpectedProviderID err = %v, want ErrConfigRevisionConflict", err)
	}

	// 匹配当前供应商与模型身份时正常落盘
	updated, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ExpectedProviderID: strPtr(provider1.ID),
		ExpectedModelID:    strPtr("MiniMax-Hailuo-2.3"),
		Params:             map[string]string{"resolution": "1080P"},
	})
	if err != nil || updated.Params["resolution"] != "1080P" {
		t.Fatalf("matching identity patch = %#v, err=%v", updated, err)
	}
}
