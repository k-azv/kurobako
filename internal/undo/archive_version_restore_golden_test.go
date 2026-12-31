package undo_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type goldenSavedPromptAdapter struct {
	lib *library.Service
}

func (a goldenSavedPromptAdapter) GetSavedPromptRecipe(ctx context.Context, id, targetProjectID string) (node.SavedPromptRecipe, error) {
	saved, err := a.lib.GetAuthorizedSavedPrompt(ctx, id, targetProjectID)
	if err != nil {
		return node.SavedPromptRecipe{}, err
	}
	attachments := make([]node.SavedPromptAttachmentRecipe, len(saved.Attachments))
	for i, att := range saved.Attachments {
		attachments[i] = node.SavedPromptAttachmentRecipe{
			ID:        att.ID,
			SlotIndex: att.SlotIndex,
			Role:      att.Role,
			Kind:      att.Kind,
			Name:      att.Name,
			BlobID:    att.BlobID,
		}
	}
	return node.SavedPromptRecipe{
		ID:          saved.ID,
		Name:        saved.Name,
		Scope:       saved.Scope,
		ProjectID:   saved.ProjectID,
		NodeKind:    saved.NodeKind,
		ProviderID:  saved.ProviderID,
		ModelID:     saved.ModelID,
		InputMode:   saved.InputMode,
		Prompt:      saved.Prompt,
		ParamsJSON:  saved.ParamsJSON,
		Attachments: attachments,
	}, nil
}

func TestGoldenArchiveAndVersionRestoreRoundTrip(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	f.catalog.AttachAssets(f.assets)
	outcomeBuilder := node.NewOutcomeStatementBuilder(f.nodes)
	f.catalog.AttachOutcomeStatementBuilder(outcomeBuilder)
	f.catalog.AttachRetryNodeVerifier(outcomeBuilder)
	f.catalog.AttachLiveNodeLister(outcomeBuilder)
	if err := f.catalog.Start(f.ctx, generation.EngineOptions{
		GlobalSlotLimit:      2,
		PerProviderSlotLimit: 2,
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.catalog.Close() })

	outPNG := testkit.PNG(12, 8)
	outB64 := base64.StdEncoding.EncodeToString(outPNG)
	requestEntered := make(chan struct{})
	releaseResponse := make(chan struct{})
	var enterOnce, releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseResponse) }) }

	var (
		capturedMu      sync.Mutex
		capturedPayload map[string]any
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/images/edits" {
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err == nil {
				capturedMu.Lock()
				capturedPayload = body
				capturedMu.Unlock()
			}
			enterOnce.Do(func() { close(requestEntered) })
			<-releaseResponse
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{{"b64_json": outB64}},
			})
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(func() {
		release()
		srv.Close()
	})

	prov, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "黄金联调账号", PresetID: "minimax", Models: allMiniMaxUndoModels(),
		BaseURL: srv.URL, APIKey: "golden-key",
	})
	if err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, prov.ID, "MiniMax-H3-Image", generation.NodeKindImage)

	proj := f.createProject(t, "黄金归档恢复")
	target, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.RenameNode(f.ctx, target.ID, "初始镜头"); err != nil {
		t.Fatal(err)
	}

	emptyNode, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	txtUnwired, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "text")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.RenameNode(f.ctx, txtUnwired.ID, "氛围脚本"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, txtUnwired.ID, "霓虹雨夜"); err != nil {
		t.Fatal(err)
	}

	txtCOW, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "text")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.RenameNode(f.ctx, txtCOW.ID, "台词约束"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, txtCOW.ID, "原版台词"); err != nil {
		t.Fatal(err)
	}

	imgDual := f.importPNG(t, proj.ID, "角色原画.png", 40)
	imgSoftDeletePath := testkit.WritePNG(t, "", "待删素材.png", 6, 4)
	imgSoftDelete, err := f.assets.ImportImageFile(f.ctx, proj.ID, imgSoftDeletePath)
	if err != nil {
		t.Fatal(err)
	}

	for _, srcID := range []string{emptyNode.ID, txtUnwired.ID, txtCOW.ID} {
		if err := f.nodes.AddNodeReference(f.ctx, srcID, target.ID); err != nil {
			t.Fatal(err)
		}
	}

	// 保存初始槽位顺序，再执行一次重排，确保重排后 slot_id 映射准确
	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID = prov.ID
	config.ModelID = "MiniMax-H3-Image"
	config.InputMode = "reference"
	config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
	config.References = append(config.References,
		node.ReferenceSlot{Kind: "independent_asset", AssetID: imgDual.ID, Role: "reference"},
		node.ReferenceSlot{Kind: "independent_asset", AssetID: imgDual.ID, Role: "reference"},
		node.ReferenceSlot{Kind: "independent_asset", AssetID: imgSoftDelete.ID, Role: "reference"},
	)
	savedSlots, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}

	findSlot := func(refs []node.ReferenceSlot, match func(node.ReferenceSlot) bool) node.ReferenceSlot {
		for _, slot := range refs {
			if match(slot) {
				return slot
			}
		}
		t.Fatalf("slot not found in %#v", refs)
		return node.ReferenceSlot{}
	}
	slotEmpty := findSlot(savedSlots.References, func(s node.ReferenceSlot) bool { return s.SourceNodeID == emptyNode.ID })
	slotTxtUnwired := findSlot(savedSlots.References, func(s node.ReferenceSlot) bool { return s.SourceNodeID == txtUnwired.ID })
	slotTxtCOW := findSlot(savedSlots.References, func(s node.ReferenceSlot) bool { return s.SourceNodeID == txtCOW.ID })
	slotSoftDel := findSlot(savedSlots.References, func(s node.ReferenceSlot) bool { return s.AssetID == imgSoftDelete.ID })
	var dualSlots []node.ReferenceSlot
	for _, s := range savedSlots.References {
		if s.Kind == "independent_asset" && s.AssetID == imgDual.ID {
			dualSlots = append(dualSlots, s)
		}
	}
	if len(dualSlots) != 2 || dualSlots[0].ID == dualSlots[1].ID {
		t.Fatalf("dual slots = %#v", dualSlots)
	}

	// 重排：空槽置顶，双槽互换顺序后引用第二条（dualSlots[0] 排到第 2 个位置），确保不靠数组位猜测
	savedSlots.References = []node.ReferenceSlot{
		slotEmpty,
		dualSlots[1],
		dualSlots[0],
		slotSoftDel,
		slotTxtUnwired,
		slotTxtCOW,
	}
	savedSlots.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "主角用 "},
		{Type: generation.PromptTokenTypeRef, SlotID: dualSlots[0].ID, FallbackLabel: "角色原画"},
		{Type: generation.PromptTokenTypeText, Text: " 辅以 "},
		{Type: generation.PromptTokenTypeRef, SlotID: slotSoftDel.ID, FallbackLabel: "待删素材"},
		{Type: generation.PromptTokenTypeText, Text: " 氛围 "},
		{Type: generation.PromptTokenTypeRef, SlotID: slotTxtUnwired.ID, FallbackLabel: ""},
		{Type: generation.PromptTokenTypeText, Text: " 台词 "},
		{Type: generation.PromptTokenTypeRef, SlotID: slotTxtCOW.ID, FallbackLabel: "旧台词名"},
	}
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, savedSlots); err != nil {
		t.Fatal(err)
	}

	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatalf("submit failed: %v", err)
	}
	select {
	case <-requestEntered:
	case <-time.After(5 * time.Second):
		cur, _ := f.catalog.GetTask(f.ctx, task.ID)
		t.Fatalf("timed out waiting for HTTP request; task=%#v", cur)
	}

	// 任务运行中重命名目标节点（含非法路径字符），验证归档按完成事务中的最新清洗名命名
	if _, err := f.nodes.RenameNode(f.ctx, target.ID, "终稿镜头/01"); err != nil {
		t.Fatal(err)
	}
	release()

	var finished generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, "task succeeded", func() bool {
		cur, err := f.catalog.GetTask(f.ctx, task.ID)
		if err != nil {
			return false
		}
		if cur.Status == generation.TaskStatusSucceeded || cur.Status == generation.TaskStatusFailed {
			finished = cur
			return true
		}
		return false
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("task failed: %#v", finished)
	}

	// 断言 Fake HTTP Server 实际收到的出站编译提示词与图片顺序
	capturedMu.Lock()
	outbound := capturedPayload
	capturedMu.Unlock()
	wantCompiledPrompt := "主角用 <Picture 2> 辅以 <Picture 3> 氛围 <Text 1> 台词 <Text 2>\n\n<Text 1>\n霓虹雨夜\n\n<Text 2>\n原版台词"
	if gotPrompt, _ := outbound["prompt"].(string); gotPrompt != wantCompiledPrompt {
		t.Fatalf("outbound compiled prompt = %q, want %q", gotPrompt, wantCompiledPrompt)
	}
	outboundImages, ok := outbound["images"].([]any)
	if !ok || len(outboundImages) != 3 {
		t.Fatalf("outbound images = %#v, want 3 images in order [imgDual, imgDual, imgSoftDelete]", outbound["images"])
	}
	imgURL := func(idx int) string {
		entry, _ := outboundImages[idx].(map[string]any)
		val, _ := entry["image_url"].(string)
		return val
	}
	if imgURL(0) == "" || imgURL(0) != imgURL(1) || imgURL(2) == "" || imgURL(2) == imgURL(0) {
		t.Fatalf("outbound image order unexpected: len=%d same01=%v same02=%v",
			len(outboundImages), imgURL(0) == imgURL(1), imgURL(0) == imgURL(2))
	}

	outAsset, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if outAsset.Name != "终稿镜头-01-V1.png" {
		t.Fatalf("archived output asset name = %q, want %q", outAsset.Name, "终稿镜头-01-V1.png")
	}

	meta, err := f.assets.GetAssetMetadata(f.ctx, finished.OutputAssetID)
	if err != nil || meta == nil {
		t.Fatalf("metadata = %#v, err=%v", meta, err)
	}
	// 空槽被跳过，5 条有效冻结输入按 0..4 连续编号；文本节点资产名为空时保留源节点名
	if len(meta.Inputs) != 5 {
		t.Fatalf("meta inputs len = %d, want 5: %#v", len(meta.Inputs), meta.Inputs)
	}
	if meta.Inputs[0].InputAssetID != imgDual.ID || meta.Inputs[1].InputAssetID != imgDual.ID ||
		meta.Inputs[2].InputAssetID != imgSoftDelete.ID || meta.Inputs[3].Kind != "text" ||
		meta.Inputs[3].Name != "氛围脚本" || meta.Inputs[4].Kind != "text" || meta.Inputs[4].Name != "台词约束" {
		t.Fatalf("meta inputs = %#v", meta.Inputs)
	}
	wantArchivedPrompt := []asset.ArchivedPromptToken{
		asset.NewArchivedTextToken("主角用 "),
		asset.NewArchivedRefToken(1, "角色原画"),
		asset.NewArchivedTextToken(" 辅以 "),
		asset.NewArchivedRefToken(2, "待删素材"),
		asset.NewArchivedTextToken(" 氛围 "),
		asset.NewArchivedRefToken(3, "氛围脚本"),
		asset.NewArchivedTextToken(" 台词 "),
		asset.NewArchivedRefToken(4, "台词约束"),
	}
	if !reflect.DeepEqual(meta.Prompt, wantArchivedPrompt) {
		t.Fatalf("archived prompt = %#v, want %#v", meta.Prompt, wantArchivedPrompt)
	}

	// 归档后再次重命名目标节点与源节点，已归档产物名与元数据均不被回改
	if _, err := f.nodes.RenameNode(f.ctx, target.ID, "归档后再改名"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.RenameNode(f.ctx, txtUnwired.ID, "改名后的脚本"); err != nil {
		t.Fatal(err)
	}
	outAfterRename, _ := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
	metaAfterRename, _ := f.assets.GetAssetMetadata(f.ctx, finished.OutputAssetID)
	if outAfterRename.Name != "终稿镜头-01-V1.png" || !reflect.DeepEqual(metaAfterRename.Prompt, wantArchivedPrompt) {
		t.Fatalf("post-archive rename polluted archive: asset=%#v meta=%#v", outAfterRename, metaAfterRename)
	}

	// 链式验证 SavePromptFromAsset（部分选中图片槽位 1，未选槽位 2 与非图片文本槽位 3/4 转为 detached）
	// -> ApplySavedPrompt -> PrepareNodeFromSavedPromptStatements
	f.nodes.AttachSavedPrompts(goldenSavedPromptAdapter{lib: f.libraries})
	savedPrompt, err := f.libraries.SavePromptFromAsset(f.ctx, library.SavePromptFromAssetInput{
		Scope:               library.ScopeProject,
		ProjectID:           proj.ID,
		Name:                "黄金保存提示词",
		NodeKind:            "image",
		SourceNodeID:        target.ID,
		SourceAssetID:       finished.OutputAssetID,
		SelectedSlotIndices: []int{1},
	})
	if err != nil {
		t.Fatalf("SavePromptFromAsset failed: %v", err)
	}
	if len(savedPrompt.Attachments) != 1 || savedPrompt.Attachments[0].SlotIndex != 0 || savedPrompt.Attachments[0].BlobID != imgDual.BlobID {
		t.Fatalf("saved prompt attachments = %#v", savedPrompt.Attachments)
	}
	wantSavedPromptTokens := []asset.ArchivedPromptToken{
		asset.NewArchivedTextToken("主角用 "),
		asset.NewArchivedRefToken(0, "角色原画"),
		asset.NewArchivedTextToken(" 辅以 "),
		asset.NewArchivedRefToken(-1, "待删素材"),
		asset.NewArchivedTextToken(" 氛围 "),
		asset.NewArchivedRefToken(-1, "氛围脚本"),
		asset.NewArchivedTextToken(" 台词 "),
		asset.NewArchivedRefToken(-1, "台词约束"),
	}
	if !reflect.DeepEqual(savedPrompt.Prompt, wantSavedPromptTokens) {
		t.Fatalf("saved prompt tokens = %#v, want %#v", savedPrompt.Prompt, wantSavedPromptTokens)
	}

	applyTarget, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	appliedPromptConfig, err := f.nodes.ApplySavedPrompt(f.ctx, applyTarget.ID, 0, "[]", savedPrompt.ID)
	if err != nil {
		t.Fatalf("ApplySavedPrompt failed: %v", err)
	}
	if len(appliedPromptConfig.References) != 1 || appliedPromptConfig.References[0].Kind != "independent_asset" {
		t.Fatalf("applied saved prompt refs = %#v", appliedPromptConfig.References)
	}
	if appliedPromptConfig.Prompt[1].SlotID != appliedPromptConfig.References[0].ID {
		t.Fatalf("applied saved prompt remapped ref = %#v, want slot %q", appliedPromptConfig.Prompt[1], appliedPromptConfig.References[0].ID)
	}
	if appliedPromptConfig.Prompt[3].SlotID == appliedPromptConfig.References[0].ID ||
		appliedPromptConfig.Prompt[5].SlotID == appliedPromptConfig.References[0].ID ||
		appliedPromptConfig.Prompt[7].SlotID == appliedPromptConfig.References[0].ID {
		t.Fatalf("detached refs unexpectedly bound to live slot: %#v", appliedPromptConfig.Prompt)
	}
	if _, err := f.nodes.SubmitNodeTask(f.ctx, applyTarget.ID); err == nil {
		t.Fatalf("expected detached saved prompt ref to block submit on applyTarget, got err=%v", err)
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "config_validation_failed" ||
		len(appErr.Issues) == 0 || appErr.Issues[0].Code != "prompt_ref_invalid" {
		t.Fatalf("expected detached saved prompt ref to block submit on applyTarget, got err=%v", err)
	}

	createdNode, createStmts, _, err := f.nodes.PrepareNodeFromSavedPromptStatements(f.ctx, proj.ID, savedPrompt.ID)
	if err != nil {
		t.Fatalf("PrepareNodeFromSavedPromptStatements failed: %v", err)
	}
	if _, err := f.store.Transaction(f.ctx, createStmts); err != nil {
		t.Fatal(err)
	}
	createdConfig, err := f.nodes.GetNodeConfig(f.ctx, createdNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(createdConfig.References) != 1 || createdConfig.Prompt[1].SlotID != createdConfig.References[0].ID {
		t.Fatalf("created node config = %#v", createdConfig)
	}
	if _, err := f.nodes.SubmitNodeTask(f.ctx, createdNode.ID); err == nil {
		t.Fatalf("expected detached saved prompt ref to block submit on createdNode, got err=%v", err)
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "config_validation_failed" ||
		len(appErr.Issues) == 0 || appErr.Issues[0].Code != "prompt_ref_invalid" {
		t.Fatalf("expected detached saved prompt ref to block submit on createdNode, got err=%v", err)
	}

	// 准备恢复现场：断开空槽与 txtUnwired；挂载一条持有 imgDual 的画布连线（测试同素材一对一消费不折叠）；
	// 对 txtCOW 执行写时分离编辑；清空独立槽后对 imgSoftDelete 执行二级软删除
	if err := f.nodes.RemoveNodeReference(f.ctx, emptyNode.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.RemoveNodeReference(f.ctx, txtUnwired.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	wireDualNode, err := f.createCanvasNodeRecord(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, wireDualNode.ID, imgDual.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, wireDualNode.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, txtCOW.ID, "写时分离新台词"); err != nil {
		t.Fatal(err)
	}

	beforeApplyConfig, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	// 清掉独立槽，留作应用前基线并解除对 imgSoftDelete 的草稿一级引用
	wireOnlyRefs := []node.ReferenceSlot{}
	for _, slot := range beforeApplyConfig.References {
		if slot.Kind == "node_reference" {
			wireOnlyRefs = append(wireOnlyRefs, slot)
		}
	}
	beforeApplyConfig.Prompt = generation.PromptTokensFromText("应用前草稿")
	beforeApplyConfig.References = wireOnlyRefs
	beforeApplyConfig, err = f.nodes.SaveNodeConfig(f.ctx, target.ID, beforeApplyConfig)
	if err != nil {
		t.Fatal(err)
	}

	delRes, err := f.assets.DeleteProjectAsset(f.ctx, imgSoftDelete.ID, []string{finished.OutputAssetID}, true)
	if err != nil || !delRes.Deleted {
		t.Fatalf("tier-2 delete imgSoftDelete = %#v, err=%v", delRes, err)
	}

	versions, err := f.nodes.ListNodeVersions(f.ctx, target.ID)
	if err != nil || len(versions) != 1 {
		t.Fatalf("versions = %#v, err=%v", versions, err)
	}
	applied, err := f.undo.ApplyVersionConfig(f.ctx, target.ID, versions[0].ID, int64(beforeApplyConfig.Revision), wireSignature(beforeApplyConfig.References), versions[0].ID)
	if err != nil {
		t.Fatalf("apply version config failed: %v", err)
	}
	if applied.SkippedRemovedCount != 1 ||
		!reflect.DeepEqual(applied.SkippedRemovedNames, []string{"待删素材.png"}) ||
		applied.SkippedUnwiredTextCount != 2 ||
		!reflect.DeepEqual(applied.SkippedUnwiredTextNames, []string{"氛围脚本", "台词约束"}) {
		t.Fatalf("skipped = removed:%d(%#v) unwiredText:%d(%#v)",
			applied.SkippedRemovedCount, applied.SkippedRemovedNames,
			applied.SkippedUnwiredTextCount, applied.SkippedUnwiredTextNames)
	}

	// 验证一对一连线复用：slot_index=0 消费 wireDualNode 连线，slot_index=1 新建独立槽，绝不折叠错绑
	var wireDualSlot, newDualSlot node.ReferenceSlot
	for _, slot := range applied.Config.References {
		if slot.Kind == "node_reference" && slot.SourceNodeID == wireDualNode.ID {
			wireDualSlot = slot
		}
		if slot.Kind == "independent_asset" && slot.AssetID == imgDual.ID {
			newDualSlot = slot
		}
	}
	if wireDualSlot.ID == "" || newDualSlot.ID == "" || wireDualSlot.ID == newDualSlot.ID {
		t.Fatalf("expected distinct wire & independent slots for dual asset, got refs=%#v", applied.Config.References)
	}
	refIDs := map[string]bool{}
	for _, slot := range applied.Config.References {
		refIDs[slot.ID] = true
	}

	// 验证提示词引用精确重建：
	// [1] slot_index=1 -> newDualSlot.ID（有效且精确指向第二槽，未错绑到 wireDualSlot.ID）
	// [3] slot_index=2 (Tier-2 删除) -> 孤立占位 ID + 保留 "待删素材"
	// [5] slot_index=3 (未连线文本) -> 孤立占位 ID + 保留 "氛围脚本"
	// [7] slot_index=4 (COW 改内容文本) -> 孤立占位 ID + 保留 "台词约束"
	if len(applied.Config.Prompt) != 8 {
		t.Fatalf("restored prompt len = %d: %#v", len(applied.Config.Prompt), applied.Config.Prompt)
	}
	if applied.Config.Prompt[1].SlotID != newDualSlot.ID || applied.Config.Prompt[1].FallbackLabel != "角色原画" {
		t.Fatalf("dual ref misbound = %#v, want slot %q", applied.Config.Prompt[1], newDualSlot.ID)
	}
	for _, tc := range []struct {
		idx   int
		label string
	}{
		{3, "待删素材"},
		{5, "氛围脚本"},
		{7, "台词约束"},
	} {
		tok := applied.Config.Prompt[tc.idx]
		if tok.Type != generation.PromptTokenTypeRef || tok.SlotID == "" || refIDs[tok.SlotID] || tok.FallbackLabel != tc.label {
			t.Fatalf("orphan ref[%d] = %#v (known refs=%v), want orphan with label %q", tc.idx, tok, refIDs, tc.label)
		}
	}

	// 带失效引用的恢复草稿可继续保存，但拦截生成提交
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, applied.Config); err != nil {
		t.Fatalf("config with orphan refs should remain saveable: %v", err)
	}
	validation, err := validateNodeConfigStored(t, f.ctx, f.nodes, target.ID)
	if err != nil || validation.Valid {
		t.Fatalf("expected invalid validation for orphan refs: %#v, err=%v", validation, err)
	}
	hasPromptRefInvalid := false
	for _, issue := range validation.Errors {
		if issue.Code == "prompt_ref_invalid" {
			hasPromptRefInvalid = true
		}
	}
	if !hasPromptRefInvalid {
		t.Fatalf("expected prompt_ref_invalid error, got %#v", validation.Errors)
	}
	if _, err := f.nodes.SubmitNodeTask(f.ctx, target.ID); err == nil {
		t.Fatalf("expected submit blocked by invalid ref, got err=%v", err)
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "config_validation_failed" ||
		len(appErr.Issues) == 0 || appErr.Issues[0].Code != "prompt_ref_invalid" {
		t.Fatalf("expected submit blocked by invalid ref, got err=%v", err)
	}

	// 撤销整次应用：恢复至应用前草稿
	// 注意刚才做了一次 SaveNodeConfig，但那是直接调 nodes.SaveNodeConfig（未入 undo 栈），
	// 为验证 undo.ApplyVersionConfig 的完整撤销，先回退 revision 冲突检查需在未另存前撤销；
	// 这里直接通过重新应用一次并立即撤销来验证完整的撤销闭环
	latestConfig, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	latestConfig.Prompt = generation.PromptTokensFromText("撤销前基线草稿")
	latestConfig.References = wireOnlyRefs
	baselineConfig, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, latestConfig)
	if err != nil {
		t.Fatal(err)
	}
	applied2, err := f.undo.ApplyVersionConfig(f.ctx, target.ID, versions[0].ID, int64(baselineConfig.Revision), wireSignature(baselineConfig.References), versions[0].ID)
	if err != nil || applied2.UndoCommandID == "" {
		t.Fatalf("second apply = %#v, err=%v", applied2, err)
	}
	if _, err := f.undo.Undo(f.ctx, proj.ID); err != nil {
		t.Fatalf("undo apply failed: %v", err)
	}
	afterUndo, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if promptText(afterUndo.Prompt) != "撤销前基线草稿" || len(afterUndo.References) != len(wireOnlyRefs) {
		t.Fatalf("after undo config = %#v", afterUndo)
	}
}
