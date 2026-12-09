package node_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func strPtr(value string) *string { return &value }

func TestUpdateAndValidateNodeConfig(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, service, catalog := newTestNodeStore(t)
	_ = store

	provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := service.CreateNode(ctx, "project-1", "image")
	if err != nil {
		t.Fatal(err)
	}

	// 空 patch 校验持久化默认配置（缺少提示词应返回提交校验错误且不修改 DB）
	beforeDraft, err := service.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	validation, err := service.ValidateNodeConfig(ctx, target.ID, node.NodeConfigPatch{})
	if err != nil {
		t.Fatal(err)
	}
	if validation.Valid || len(validation.Errors) == 0 {
		t.Fatalf("empty prompt validation = %#v, want invalid", validation)
	}

	// 纯规则干跑校验带提示词的 patch：有效且不落盘
	dryRun, err := service.ValidateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("text"),
		Prompt:     strPtr("清晨雨后的街道"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !dryRun.Valid {
		t.Fatalf("dryRun validation = %#v, want valid", dryRun)
	}
	afterDryRun, err := service.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterDryRun.Revision != beforeDraft.Revision || afterDryRun.Prompt != beforeDraft.Prompt {
		t.Fatalf("ValidateNodeConfig mutated stored draft: before=%#v after=%#v", beforeDraft, afterDryRun)
	}

	// 直接提交配置（无需 ExpectedRevision 往返），验证参数合并与删除键
	updated, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("text"),
		Prompt:     strPtr("雪山日出"),
		Params:     map[string]string{"aspect_ratio": "16:9"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Revision != 1 || updated.Prompt != "雪山日出" || updated.Params["aspect_ratio"] != "16:9" {
		t.Fatalf("updated draft = %#v", updated)
	}

	updated2, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{
		Prompt: strPtr("雪山黄昏"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated2.Revision != 2 || updated2.Prompt != "雪山黄昏" || updated2.Params["aspect_ratio"] != "16:9" {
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
	if _, err := service.UpdateNodeConfig(ctx, target.ID, node.NodeConfigPatch{References: &refs}); err == nil {
		t.Fatal("expected UpdateNodeConfig to reject pending asset reference")
	}
}

func TestRestoreHelpersAreFieldScoped(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, service, catalog := newTestNodeStore(t)

	provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "secret",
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
		Prompt:     strPtr("新提示词"),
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
		Prompt: strPtr("旧提示词"),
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
	draft, err := service.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if draft.Prompt != "旧提示词" || draft.Params["aspect_ratio"] != "1:1" {
		t.Fatalf("draft = %#v", draft)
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
	if _, err := service.RestoreNodeName(ctx, target.ID, "自定义名", false); err != nil {
		t.Fatal(err)
	}
	gotNode, err = service.GetNode(ctx, target.ID)
	if err != nil || gotNode.Name != "自定义名" || gotNode.NameIsAuto {
		t.Fatalf("RestoreNodeName = %#v, err=%v", gotNode, err)
	}

	_ = asset.StatusReady
}
