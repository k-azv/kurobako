package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestPreviewConfigOverwriteVersionAndSavedPrompt(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, catalog := newTestNodeStore(t)
	providerState, err := catalog.GetProvidersState(ctx)
	if err != nil || len(providerState.Providers) != 1 {
		t.Fatalf("providers = %#v, err=%v", providerState, err)
	}
	pid := providerState.Providers[0].ID
	model := catalog.ResolveModelForNode(ctx, pid, "MiniMax-H3-Image", generation.NodeKindImage)

	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	source, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	wireImg := importTestImage(t, assets, "project", "wire.png", 4, 4)
	if _, err := nodes.SetNodeContent(ctx, source.ID, wireImg.ID); err != nil {
		t.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	oldIndep := importTestImage(t, assets, "project", "old-indep.png", 4, 4)
	config, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = pid, "MiniMax-H3-Image", "reference"
	config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
	config.Prompt = promptTokens("当前草稿")
	config.References = append(config.References, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: oldIndep.ID, Role: "reference",
	})
	savedConfig, err := nodes.SaveNodeConfig(ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	wantSignature := testWireSignature([]node.ReferenceSlot{{
		Kind: "node_reference", SourceNodeID: source.ID, AssetID: wireImg.ID, Role: "reference",
	}})

	newImg := importTestImage(t, assets, "project", "新增图.png", 5, 4)
	textAsset, err := assets.CreateText(ctx, "project", "脚本文本")
	if err != nil {
		t.Fatal(err)
	}
	output := importTestImage(t, assets, "project", "version-out.png", 4, 4)
	paramsJSON, _ := json.Marshal(map[string]string{
		"aspect_ratio": "1:1", "resolution": "2K",
	})
	slot0, slot1, slot2, slot3 := 0, 1, 2, 3
	if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: "project", ProviderID: pid, ModelID: "MiniMax-H3-Image",
		InputMode: "reference",
		Prompt: []asset.ArchivedPromptToken{
			asset.NewArchivedTextToken("生成 "),
			asset.NewArchivedRefToken(slot0, "旧名"),
			asset.NewArchivedTextToken(" 与 "),
			asset.NewArchivedRefToken(slot1, "新图"),
			asset.NewArchivedTextToken(" 与 "),
			asset.NewArchivedRefToken(slot2, "未连线"),
			asset.NewArchivedTextToken(" 与 "),
			asset.NewArchivedRefToken(slot3, "已删除"),
		},
		ParamsJSON: string(paramsJSON),
		Inputs: []asset.AssetMetadataInput{
			{SlotIndex: 1, Role: "reference", Kind: "image", Name: "新增图.png", InputAssetID: newImg.ID, InputBlobID: newImg.BlobID},
			{SlotIndex: 0, Role: "reference", Kind: "image", Name: "wire.png", InputAssetID: wireImg.ID, InputBlobID: wireImg.BlobID},
			{SlotIndex: 2, Role: "reference", Kind: "text", Name: "未连线.txt", InputAssetID: textAsset.ID},
			{SlotIndex: 3, Role: "reference", Kind: "image", Name: "已删除.png", InputAssetID: wireImg.ID, InputBlobID: wireImg.BlobID, Removed: true},
		},
	}); err != nil {
		t.Fatal(err)
	}
	insertVersion(t, store, target.ID, "version-1", 1, output.ID, 100)

	configCount := testkit.RowCount(t, store, "SELECT COUNT(*) FROM node_config")
	assetCount := testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets")
	versionPreview, err := nodes.PreviewConfigOverwrite(ctx, target.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetVersion, VersionID: "version-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if testkit.RowCount(t, store, "SELECT COUNT(*) FROM node_config") != configCount ||
		testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets") != assetCount {
		t.Fatal("preview mutated storage")
	}
	if !versionPreview.NeedsConfirm || versionPreview.SourceKind != node.ConfigOverwriteTargetVersion ||
		versionPreview.VersionNumber != 1 ||
		versionPreview.Basis.Revision != int64(savedConfig.Revision) ||
		versionPreview.Basis.WireSignature != wantSignature {
		t.Fatalf("version preview header = %#v, want signature %s", versionPreview, wantSignature)
	}
	if versionPreview.BeforeModel.ProviderID != pid ||
		versionPreview.BeforeModel.ModelStatus != generation.ResolvedModelStatusAvailable ||
		versionPreview.AfterModel.ModelStatus != generation.ResolvedModelStatusAvailable ||
		versionPreview.BeforeModel.ModelDisplayName == "" || versionPreview.ModelChanged {
		t.Fatalf("version preview models = %#v -> %#v", versionPreview.BeforeModel, versionPreview.AfterModel)
	}
	if versionPreview.PreservedWireCount != 1 || len(versionPreview.Replaced) != 1 ||
		versionPreview.Replaced[0].AssetID != oldIndep.ID || versionPreview.Replaced[0].Name != oldIndep.Name ||
		versionPreview.Replaced[0].Key != "independent:0:"+oldIndep.ID {
		t.Fatalf("version preview replaced = %#v", versionPreview.Replaced)
	}
	if len(versionPreview.Added) != 1 || versionPreview.Added[0].AssetID != newImg.ID ||
		versionPreview.Added[0].Name != "新增图.png" || versionPreview.Added[0].Key != "metadata:1" ||
		len(versionPreview.Skipped) != 2 ||
		versionPreview.Skipped[0].Name != "未连线.txt" || versionPreview.Skipped[0].Reason != "unwired_text" ||
		versionPreview.Skipped[1].Name != "已删除.png" || versionPreview.Skipped[1].Reason != "removed" {
		t.Fatalf("version preview refs added=%#v skipped=%#v", versionPreview.Added, versionPreview.Skipped)
	}
	if !versionPreview.PromptChanged || !reflect.DeepEqual(versionPreview.ChangedParameterKeys, []string{"aspect_ratio"}) ||
		len(versionPreview.PromptAfter) != 8 || versionPreview.PromptAfter[1].FallbackLabel != "wire" ||
		versionPreview.PromptAfter[3].FallbackLabel != "新增图" || versionPreview.PromptAfter[5].FallbackLabel != "未连线" ||
		versionPreview.PromptAfter[7].FallbackLabel != "已删除" {
		t.Fatalf("version preview prompt=%#v params=%#v", versionPreview.PromptAfter, versionPreview.ChangedParameterKeys)
	}

	applied, err := nodes.ApplyVersionConfig(
		ctx, target.ID, "version-1", versionPreview.Basis.Revision, versionPreview.Basis.WireSignature, "",
	)
	if err != nil {
		t.Fatal(err)
	}
	if applied.Config.Revision != savedConfig.Revision+1 ||
		applied.SkippedRemovedCount != 1 || !reflect.DeepEqual(applied.SkippedRemovedNames, []string{"已删除.png"}) ||
		applied.SkippedUnwiredTextCount != 1 || !reflect.DeepEqual(applied.SkippedUnwiredTextNames, []string{"未连线.txt"}) ||
		len(applied.Config.References) != 2 ||
		applied.Config.References[0].SourceNodeID != source.ID ||
		applied.Config.References[1].Kind != "independent_asset" || applied.Config.References[1].AssetID != newImg.ID {
		t.Fatalf("applied version = %#v", applied)
	}

	attached := importTestImage(t, assets, "source-project", "新附件.png", 4, 4)
	nodes.AttachSavedPrompts(savedPromptReaderFunc(func(_ context.Context, id, _ string) (node.SavedPromptRecipe, error) {
		if id != "prompt-1" {
			return node.SavedPromptRecipe{}, errors.New("unexpected saved prompt")
		}
		return node.SavedPromptRecipe{
			ID: "prompt-1", Name: "参考配置", Scope: "global", NodeKind: "image",
			ProviderID: pid, ModelID: "MiniMax-H3-Image", InputMode: "reference",
			Prompt: []asset.ArchivedPromptToken{
				asset.NewArchivedTextToken("保存 "),
				asset.NewArchivedRefToken(0, "旧名"),
				asset.NewArchivedTextToken(" 与 "),
				asset.NewArchivedRefToken(1, "新附件"),
			},
			ParamsJSON: `{"aspect_ratio":"9:16","resolution":"2K"}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{ID: "att-0", SlotIndex: 0, Role: "reference", Kind: "image", Name: "wire.png", BlobID: wireImg.BlobID},
				{ID: "att-1", SlotIndex: 1, Role: "reference", Kind: "image", Name: "新附件.png", BlobID: attached.BlobID},
			},
		}, nil
	}))
	assetCount = testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets")
	savedPreview, err := nodes.PreviewConfigOverwrite(ctx, target.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: "prompt-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets") != assetCount {
		t.Fatal("saved prompt preview materialized assets")
	}
	if savedPreview.SourceKind != node.ConfigOverwriteTargetSavedPrompt ||
		savedPreview.SourceName != "参考配置" || !savedPreview.NeedsConfirm ||
		savedPreview.PreservedWireCount != 1 || len(savedPreview.Replaced) != 1 ||
		savedPreview.Replaced[0].AssetID != newImg.ID || len(savedPreview.Added) != 1 ||
		savedPreview.Added[0].Key != "attachment:att-1" || savedPreview.Added[0].AssetID != "" ||
		savedPreview.Added[0].Name != "新附件.png" || len(savedPreview.Skipped) != 0 {
		t.Fatalf("saved preview = %#v", savedPreview)
	}
	if !reflect.DeepEqual(savedPreview.ChangedParameterKeys, []string{"aspect_ratio"}) ||
		len(savedPreview.PromptAfter) != 4 || savedPreview.PromptAfter[1].FallbackLabel != "wire" ||
		savedPreview.PromptAfter[3].FallbackLabel != "新附件" {
		t.Fatalf("saved preview prompt/params = %#v / %#v", savedPreview.PromptAfter, savedPreview.ChangedParameterKeys)
	}
	savedApplied, err := nodes.ApplySavedPrompt(
		ctx, target.ID, savedPreview.Basis.Revision, savedPreview.Basis.WireSignature, "prompt-1",
	)
	if err != nil {
		t.Fatal(err)
	}
	if int64(savedApplied.Revision) != savedPreview.Basis.Revision+1 {
		t.Fatalf("saved applied revision = %d, want %d", savedApplied.Revision, savedPreview.Basis.Revision+1)
	}
	if len(savedApplied.References) != 2 ||
		savedApplied.References[0].SourceNodeID != source.ID ||
		savedApplied.References[1].Kind != "independent_asset" ||
		savedApplied.References[1].AssetID == "" || savedApplied.References[1].AssetID == newImg.ID {
		t.Fatalf("saved applied = %#v", savedApplied)
	}
	createdAsset, err := assets.GetAsset(ctx, savedApplied.References[1].AssetID)
	if err != nil || createdAsset.ProjectID != "project" || createdAsset.BlobID != attached.BlobID {
		t.Fatalf("materialized attachment = %#v, err=%v", createdAsset, err)
	}
	if testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets WHERE project_id='project' AND blob_id=?", attached.BlobID) != 1 {
		t.Fatal("attachment not materialized atomically")
	}
}

func TestPreviewConfigOverwriteModelStatusTriState(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, _, nodes, catalog := newTestNodeStore(t)
	providerState, err := catalog.GetProvidersState(ctx)
	if err != nil || len(providerState.Providers) != 1 {
		t.Fatalf("providers = %#v, err=%v", providerState, err)
	}
	summary := providerState.Providers[0]
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	nodes.AttachSavedPrompts(savedPromptReaderFunc(func(_ context.Context, id, _ string) (node.SavedPromptRecipe, error) {
		recipe := node.SavedPromptRecipe{
			ID: id, Name: "模型状态", Scope: "global", NodeKind: "image",
			ProviderID: summary.ID, ModelID: "MiniMax-H3-Image", InputMode: "reference",
			ParamsJSON: "{}",
		}
		switch id {
		case "disabled":
			recipe.ModelID = "image-01"
		case "missing":
			recipe.ModelID = "missing-model"
		}
		return recipe, nil
	}))

	available, err := nodes.PreviewConfigOverwrite(ctx, target.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: "available",
	})
	if err != nil || available.AfterModel.ModelStatus != generation.ResolvedModelStatusAvailable ||
		available.AfterModel.ProviderName != summary.Name || available.AfterModel.ModelDisplayName == "" {
		t.Fatalf("available preview = %#v, err=%v", available, err)
	}
	missing, err := nodes.PreviewConfigOverwrite(ctx, target.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: "missing",
	})
	if err != nil || missing.AfterModel.ModelStatus != generation.ResolvedModelStatusUnavailable ||
		missing.AfterModel.ModelDisplayName != "missing-model" || missing.AfterModel.ProviderName != summary.Name {
		t.Fatalf("missing preview = %#v, err=%v", missing, err)
	}

	inputs := make([]generation.ProviderModelInput, 0, len(summary.Models))
	for _, view := range summary.Models {
		enabled := view.Enabled
		if view.ModelID == "image-01" {
			enabled = false
		}
		var textInput *generation.TextModelInput
		if view.NodeKind == generation.NodeKindText && view.Configured && view.Text != nil {
			textInput = &generation.TextModelInput{SameAs: view.Text.SameAs, Overrides: view.Text.Overrides}
		}
		inputs = append(inputs, generation.ProviderModelInput{
			ModelID: view.ModelID, NodeKind: view.NodeKind, Source: view.Source, Enabled: enabled,
			Alias: view.Alias, Binding: view.Binding, Text: textInput,
		})
	}
	if _, err := catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: summary.Name, SiteID: summary.SiteID, BaseURL: summary.BaseURL,
		APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: inputs,
	}); err != nil {
		t.Fatal(err)
	}
	disabled, err := nodes.PreviewConfigOverwrite(ctx, target.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: "disabled",
	})
	if err != nil || disabled.AfterModel.ModelStatus != generation.ResolvedModelStatusDisabled ||
		disabled.AfterModel.ModelDisplayName == "" || disabled.AfterModel.ProviderName != summary.Name {
		t.Fatalf("disabled preview = %#v, err=%v", disabled, err)
	}
	if _, err := nodes.ApplySavedPrompt(ctx, target.ID, disabled.Basis.Revision, disabled.Basis.WireSignature, "disabled"); err != nil {
		t.Fatalf("disabled model replay must still apply: %v", err)
	}

	if err := catalog.DeleteProvider(ctx, summary.ID); err != nil {
		t.Fatal(err)
	}
	deleted, err := nodes.PreviewConfigOverwrite(ctx, target.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: "available",
	})
	if err != nil || deleted.AfterModel.ModelStatus != generation.ResolvedModelStatusUnavailable ||
		deleted.AfterModel.ProviderName != "" || deleted.AfterModel.ModelDisplayName != "MiniMax-H3-Image" {
		t.Fatalf("deleted provider preview = %#v, err=%v", deleted, err)
	}
}

func TestApplyEntriesRejectStaleWireSignatureAndEmptySignature(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, catalog := newTestNodeStore(t)
	providerState, err := catalog.GetProvidersState(ctx)
	if err != nil || len(providerState.Providers) != 1 {
		t.Fatalf("providers = %#v, err=%v", providerState, err)
	}
	pid := providerState.Providers[0].ID
	model := catalog.ResolveModelForNode(ctx, pid, "MiniMax-H3-Image", generation.NodeKindImage)
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	source, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	first := importTestImage(t, assets, "project", "first.png", 4, 4)
	second := importTestImage(t, assets, "project", "second.png", 4, 4)
	if _, err := nodes.SetNodeContent(ctx, source.ID, first.ID); err != nil {
		t.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	config, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = pid, "MiniMax-H3-Image", "reference"
	config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
	config.Prompt = promptTokens("当前提示词")
	savedConfig, err := nodes.SaveNodeConfig(ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	output := importTestImage(t, assets, "project", "version-out.png", 4, 4)
	paramsJSON, _ := json.Marshal(generation.DefaultParamValues(model.Capabilities, "reference"))
	if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: "project", ProviderID: pid, ModelID: "MiniMax-H3-Image",
		InputMode: "reference", Prompt: asset.ArchivedPromptTokensFromText("版本提示词"),
		ParamsJSON: string(paramsJSON), Inputs: []asset.AssetMetadataInput{},
	}); err != nil {
		t.Fatal(err)
	}
	insertVersion(t, store, target.ID, "version-1", 1, output.ID, 100)
	insertVersion(t, store, target.ID, "version-2", 2, output.ID, 200)
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id='version-1' WHERE id=?",
		Args: []any{output.ID, target.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	attached := importTestImage(t, assets, "source-project", "prompt-attach.png", 4, 4)
	nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt-1", Name: "提示词", Scope: "global", NodeKind: "image",
			ProviderID: pid, ModelID: "MiniMax-H3-Image", InputMode: "reference",
			ParamsJSON: "{}",
			Attachments: []node.SavedPromptAttachmentRecipe{{
				ID: "att-1", SlotIndex: 0, Role: "reference", Kind: "image", Name: "附件.png", BlobID: attached.BlobID,
			}},
		}, nil
	}))

	preview, err := nodes.PreviewConfigOverwrite(ctx, target.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetVersion, VersionID: "version-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	// 上游源节点替换内容后目标配置 revision 不变，但实时水合后的 wire_signature 已过期
	if _, err := nodes.SetNodeContent(ctx, source.ID, second.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := nodes.ApplySavedPrompt(ctx, target.ID, preview.Basis.Revision, preview.Basis.WireSignature, "prompt-1"); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale saved prompt err = %v", err)
	}
	if _, err := nodes.ApplyVersionConfig(ctx, target.ID, "version-1", preview.Basis.Revision, preview.Basis.WireSignature, ""); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale version apply err = %v", err)
	}
	if _, err := nodes.SelectNodeVersionWithConfig(ctx, target.ID, "version-2", true, preview.Basis.Revision, preview.Basis.WireSignature); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale version switch err = %v", err)
	}
	gotNode, _ := nodes.GetNode(ctx, target.ID)
	gotConfig, _ := nodes.GetNodeConfig(ctx, target.ID)
	if gotNode.SelectedVersionID != "version-1" || gotNode.CurrentAssetID != output.ID ||
		gotConfig.Revision != savedConfig.Revision || promptText(gotConfig.Prompt) != "当前提示词" ||
		testkit.RowCount(t, store, "SELECT COUNT(*) FROM project_assets WHERE project_id='project' AND blob_id=?", attached.BlobID) != 0 {
		t.Fatalf("rejected applies mutated state: node=%#v config=%#v", gotNode, gotConfig)
	}
	noCfg, err := nodes.SelectNodeVersionWithConfig(ctx, target.ID, "version-2", false, preview.Basis.Revision, preview.Basis.WireSignature)
	if err != nil || noCfg.AppliedConfig || noCfg.Node.SelectedVersionID != "version-2" {
		t.Fatalf("applyConfig=false = %#v, err=%v", noCfg, err)
	}

	freshPreview, err := nodes.PreviewConfigOverwrite(ctx, target.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetVersion, VersionID: "version-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if freshPreview.Basis.WireSignature == preview.Basis.WireSignature {
		t.Fatal("wire signature did not change after source content replacement")
	}
	if _, err := nodes.ApplySavedPrompt(ctx, target.ID, freshPreview.Basis.Revision, "", "prompt-1"); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("empty saved prompt signature err = %v", err)
	}
	if _, err := nodes.ApplyVersionConfig(ctx, target.ID, "version-1", freshPreview.Basis.Revision, "", ""); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("empty version signature err = %v", err)
	}
	if _, err := nodes.SelectNodeVersionWithConfig(ctx, target.ID, "version-1", true, freshPreview.Basis.Revision, ""); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("empty version switch signature err = %v", err)
	}
	if _, err := nodes.SelectNodeVersionWithConfig(ctx, target.ID, "version-1", false, 0, ""); err != nil {
		t.Fatalf("applyConfig=false must skip basis verification: %v", err)
	}

	// 槽位角色变化即使 revision 不变也必须使旧 wire_signature 失效
	roleTarget, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, roleTarget.ID); err != nil {
		t.Fatal(err)
	}
	insertVersion(t, store, roleTarget.ID, "role-version", 1, output.ID, 300)
	rolePreview, err := nodes.PreviewConfigOverwrite(ctx, roleTarget.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetVersion, VersionID: "role-version",
	})
	if err != nil {
		t.Fatal(err)
	}
	rows, err := store.Query(ctx, "SELECT config FROM node_config WHERE node_id=?", roleTarget.ID)
	if err != nil || len(rows.Values) == 0 {
		t.Fatalf("role target config rows = %#v, err=%v", rows, err)
	}
	raw, _ := rows.Values[0][0].(string)
	updated := strings.Replace(raw, `"role":"reference"`, `"role":"first_frame"`, 1)
	if updated == raw {
		t.Fatalf("failed to rewrite slot role: %s", raw)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: "UPDATE node_config SET config=? WHERE node_id=?", Args: []any{updated, roleTarget.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	afterRolePreview, err := nodes.PreviewConfigOverwrite(ctx, roleTarget.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetVersion, VersionID: "role-version",
	})
	if err != nil || afterRolePreview.Basis.WireSignature == rolePreview.Basis.WireSignature ||
		!strings.Contains(afterRolePreview.Basis.WireSignature, `"role":"first_frame"`) {
		t.Fatalf("role signature = %s -> %s, err=%v", rolePreview.Basis.WireSignature, afterRolePreview.Basis.WireSignature, err)
	}
	if _, err := nodes.ApplyVersionConfig(ctx, roleTarget.ID, "role-version", rolePreview.Basis.Revision, rolePreview.Basis.WireSignature, ""); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("role change stale signature err = %v", err)
	}
}
