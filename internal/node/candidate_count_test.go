package node_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func intPtr(value int) *int {
	return &value
}

func TestCandidateCountIsolationPersistenceAndSwitchCopyOverwriteBranch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f := newMiniMaxEnv(t, defaultEngineOptions())
	store, assets, nodes := f.store, f.assets, f.nodes
	provider := createMiniMaxProvider(t, f, "配置账号", "https://api.example.test", "test-key")

	imgNode, err := nodes.CreateNodeForTest(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := nodes.GetNodeConfig(ctx, imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.CandidateCount != 1 {
		t.Fatalf("default image CandidateCount = %d, want 1", cfg.CandidateCount)
	}

	// 媒体节点 clamp 到 1..4，文本节点强制为 1
	updated, err := nodes.UpdateNodeConfig(ctx, imgNode.ID, node.NodeConfigPatch{
		CandidateCount: intPtr(9),
		Prompt:         &[]generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: "sunset"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.CandidateCount != 4 {
		t.Fatalf("clamped image CandidateCount = %d, want 4", updated.CandidateCount)
	}
	if _, exists := updated.Params["candidate_count"]; exists {
		t.Fatalf("candidate_count leaked into Params: %#v", updated.Params)
	}

	// 跨模型切换保留 CandidateCount
	nextModel := "MiniMax-H3-Image"
	if updated.ModelID == nextModel {
		nextModel = "image-01"
	}
	switched, err := nodes.UpdateNodeConfig(ctx, imgNode.ID, node.NodeConfigPatch{
		ProviderID: &provider.ID,
		ModelID:    &nextModel,
	})
	if err != nil {
		t.Fatal(err)
	}
	if switched.CandidateCount != 4 {
		t.Fatalf("model switch lost CandidateCount: got %d, want 4", switched.CandidateCount)
	}

	// 复制节点保留 CandidateCount
	rawCfg, err := json.Marshal(map[string]any{
		"provider_id":     switched.ProviderID,
		"model_id":        switched.ModelID,
		"input_mode":      switched.InputMode,
		"prompt":          switched.Prompt,
		"params":          switched.Params,
		"references":      []node.ReferenceSlot{},
		"candidate_count": switched.CandidateCount,
	})
	if err != nil {
		t.Fatal(err)
	}
	copied := insertCopiedNodes(t, store, nodes, "project", []node.CopyNodeInput{{
		SourceNodeID: imgNode.ID, Type: "image", Name: imgNode.Name,
		HasConfig: true, RawConfig: string(rawCfg),
	}}, "Copy")
	copiedCfg, err := nodes.GetNodeConfig(ctx, copied.Nodes[0].Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if copiedCfg.CandidateCount != 4 {
		t.Fatalf("copied node CandidateCount = %d, want 4", copiedCfg.CandidateCount)
	}

	// 应用历史版本配置保留目标节点 CandidateCount 且不出现在 ChangedParameterKeys
	out := importTestImage(t, assets, "project", "hist.png", 6, 4)
	histAssetMeta := asset.AssetMetadata{
		AssetID: out.ID, ProjectID: "project", ProviderID: provider.ID, ModelID: "image-01",
		InputMode: "text-to-image", Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("old prompt")},
		ParamsJSON: `{"aspect_ratio":"1:1","prompt_optimizer":"false"}`, CreatedAt: 10,
	}
	if err := store.WithWrite(ctx, func(writeCtx context.Context) error {
		stmts, err := assets.PreparedAssetMetadataStatements(writeCtx, out, histAssetMeta)
		if err != nil {
			return err
		}
		_, err = store.Transaction(writeCtx, stmts)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	insertVersion(t, store, imgNode.ID, "hist-v1", 1, out.ID, 10)

	preview, err := nodes.PreviewConfigOverwrite(ctx, imgNode.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetVersion, VersionID: "hist-v1",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range preview.ChangedParameterKeys {
		if key == "candidate_count" {
			t.Fatalf("candidate_count appeared in ChangedParameterKeys: %v", preview.ChangedParameterKeys)
		}
	}
	applied, err := nodes.ApplyVersionConfig(ctx, imgNode.ID, "hist-v1", preview.Basis.Revision, preview.Basis.WireSignature, "")
	if err != nil {
		t.Fatal(err)
	}
	if applied.Config.CandidateCount != 4 {
		t.Fatalf("version overwrite changed CandidateCount: got %d, want 4", applied.Config.CandidateCount)
	}

	// 应用已保存提示词保留目标节点 CandidateCount 且不出现在 ChangedParameterKeys
	nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "saved-prompt-1", Scope: "global", NodeKind: "image",
			ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
			Prompt: asset.ArchivedPromptTokensFromText("saved prompt text"), ParamsJSON: `{"aspect_ratio":"16:9"}`,
		}, nil
	}))
	spPreview, err := nodes.PreviewConfigOverwrite(ctx, imgNode.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: "saved-prompt-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range spPreview.ChangedParameterKeys {
		if key == "candidate_count" {
			t.Fatalf("candidate_count leaked into saved prompt ChangedParameterKeys: %v", spPreview.ChangedParameterKeys)
		}
	}
	spApplied, err := nodes.ApplySavedPrompt(ctx, imgNode.ID, spPreview.Basis.Revision, spPreview.Basis.WireSignature, "saved-prompt-1")
	if err != nil {
		t.Fatal(err)
	}
	if spApplied.CandidateCount != 4 {
		t.Fatalf("saved prompt overwrite changed CandidateCount: got %d, want 4", spApplied.CandidateCount)
	}

	// 拉出独立节点重置 CandidateCount 为 1
	var branched node.PreparedNodeFromVersion
	if err := store.WithWrite(ctx, func(writeCtx context.Context) error {
		var prepErr error
		branched, prepErr = nodes.PrepareNodeFromVersionStatements(writeCtx, "project", imgNode.ID, "hist-v1")
		if prepErr != nil {
			return prepErr
		}
		_, prepErr = store.Transaction(writeCtx, branched.Statements)
		return prepErr
	}); err != nil {
		t.Fatal(err)
	}
	if branched.Node.Config == nil || branched.Node.Config.CandidateCount != 1 {
		t.Fatalf("branched node Config = %#v, want CandidateCount=1", branched.Node.Config)
	}
	reloadedBranch, err := nodes.GetNodeConfig(ctx, branched.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reloadedBranch.CandidateCount != 1 {
		t.Fatalf("reloaded branched CandidateCount = %d, want 1", reloadedBranch.CandidateCount)
	}

	// 文本节点强制为 1
	textNode, err := nodes.CreateNodeForTest(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	textCfg, err := nodes.UpdateNodeConfig(ctx, textNode.ID, node.NodeConfigPatch{
		CandidateCount: intPtr(4),
	})
	if err != nil {
		t.Fatal(err)
	}
	if textCfg.CandidateCount != 1 {
		t.Fatalf("text node CandidateCount = %d, want 1", textCfg.CandidateCount)
	}
}

func TestSubmitNodeNativeBatchImageEndToEndAndFirstAdoptionOnly(t *testing.T) {
	t.Parallel()
	png0 := testkit.PNG(6, 4)
	png1 := testkit.PNG(7, 5)
	png2 := testkit.PNG(8, 6)
	var submitCount atomic.Int64
	var seenN atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/images/generations":
			submitCount.Add(1)
			var payload struct {
				N int `json:"n"`
			}
			_ = json.NewDecoder(request.Body).Decode(&payload)
			seenN.Store(int64(payload.N))
			writer.Header().Set("Content-Type", "application/json")
			_, _ = writer.Write([]byte(`{"data":[
				{"url":"http://` + request.Host + `/out-0.png"},
				{"url":"http://` + request.Host + `/out-1.png"},
				{"url":"http://` + request.Host + `/out-2.png"}
			]}`))
		case "/out-0.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png0)
		case "/out-1.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png1)
		case "/out-2.png":
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png2)
		default:
			http.NotFound(writer, request)
		}
	}))
	t.Cleanup(server.Close)

	f := newMiniMaxEnv(t, defaultEngineOptions())
	provider := createMiniMaxProvider(t, f, "批量出图账号", server.URL, "batch-key")
	imgNode, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	modelID := "MiniMax-H3-Image"
	modeID := "text-to-image"
	prompt := []generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: "neon lantern"}}
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, imgNode.ID, node.NodeConfigPatch{
		ProviderID:     &provider.ID,
		ModelID:        &modelID,
		InputMode:      &modeID,
		Prompt:         &prompt,
		CandidateCount: intPtr(3),
	}); err != nil {
		t.Fatal(err)
	}

	task, err := f.nodes.SubmitNodeTask(f.ctx, imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if task.BatchID == "" || task.BatchIndex != 0 {
		t.Fatalf("submitted task = %#v", task)
	}
	var batchRows []generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, "batch succeeded", func() bool {
		rows, err := f.catalog.ListBatchTasks(f.ctx, task.BatchID)
		if err != nil || len(rows) != 3 {
			return false
		}
		for _, r := range rows {
			if r.Status != generation.TaskStatusSucceeded {
				return false
			}
		}
		batchRows = rows
		return true
	})
	if submitCount.Load() != 1 || seenN.Load() != 3 {
		t.Fatalf("submitCount=%d seenN=%d rows=%#v", submitCount.Load(), seenN.Load(), batchRows)
	}
	versions, err := f.nodes.ListNodeVersions(f.ctx, imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(versions) != 3 {
		t.Fatalf("versions = %#v, want 3", versions)
	}
	detail, err := f.nodes.GetNode(f.ctx, imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	firstAdoptedVersionID := ""
	firstAssetID := ""
	for _, r := range batchRows {
		if r.VersionNumber == 1 {
			firstAdoptedVersionID = r.VersionID
			firstAssetID = r.OutputAssetID
			break
		}
	}
	if firstAdoptedVersionID == "" || detail.SelectedVersionID != firstAdoptedVersionID || detail.NextVersionNumber != 4 {
		t.Fatalf("detail = %#v, adopted=%s", detail, firstAdoptedVersionID)
	}
	rowByTask := map[string]generation.TaskSummary{}
	for _, r := range batchRows {
		rowByTask[r.ID] = r
	}
	for _, v := range versions {
		meta, err := f.assets.GetAssetMetadata(f.ctx, v.OutputAssetID)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(meta.ParamsJSON, "candidate_count") {
			t.Fatalf("candidate_count leaked into AssetMetadata.ParamsJSON: %s", meta.ParamsJSON)
		}
		if _, ok := rowByTask[v.TaskID]; !ok || v.BatchID != task.BatchID {
			t.Fatalf("version %s task_id=%q batch_id=%q unexpected", v.ID, v.TaskID, v.BatchID)
		}
	}

	// 切换至非首采版本后删除首采版本及其素材不得被阻断
	otherVersionID := ""
	for _, v := range versions {
		if v.ID != firstAdoptedVersionID {
			otherVersionID = v.ID
			break
		}
	}
	if _, err := f.nodes.SelectNodeVersion(f.ctx, imgNode.ID, otherVersionID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.DeleteGenerationVersion(f.ctx, imgNode.ID, firstAdoptedVersionID); err != nil {
		t.Fatalf("delete first-adopted version failed: %v", err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "DELETE FROM project_assets WHERE id=?", Args: []any{firstAssetID},
	}}); err != nil {
		t.Fatalf("delete unreferenced first-adopted asset failed: %v", err)
	}

	// 节点 CandidateCount 提交后仍保留为 3
	reloadedCfg, err := f.nodes.GetNodeConfig(f.ctx, imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reloadedCfg.CandidateCount != 3 {
		t.Fatalf("CandidateCount after submit = %d, want 3", reloadedCfg.CandidateCount)
	}
}
