package undo_test

import (
	"bytes"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func intPtr(v int) *int { return &v }

func TestUndoConcurrentClearProjectDoesNotPanic(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "并发清栈")
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	cn, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, cn.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("text"),
		Params:     map[string]string{"aspect_ratio": "1:1"},
	}); err != nil {
		t.Fatal(err)
	}
	// 锁定节点使 Undo 每次执行均返回可保留错误 ErrNodeLocked，触发失败保留路径
	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('lock-clear-race',?,?,'image',?,'image-01','text','x','{}','running',?,?)`,
		Args: []any{proj.ID, cn.Node.ID, provider.ID, now, now},
	}}); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	for range 12 {
		if err := f.undo.ClearProject(f.ctx, proj.ID); err != nil {
			t.Fatal(err)
		}
		// 重新推入一条待撤销配置项（通过释放任务锁后修改配置，再加锁）
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: "UPDATE generation_tasks SET status='failed',finished_at=? WHERE id='lock-clear-race'", Args: []any{now},
		}}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateNodeConfig(f.ctx, cn.Node.ID, node.NodeConfigPatch{
			Params: map[string]string{"aspect_ratio": "4:3"},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: "UPDATE generation_tasks SET status='running',finished_at=0 WHERE id='lock-clear-race'",
		}}); err != nil {
			t.Fatal(err)
		}
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _ = f.undo.Undo(f.ctx, proj.ID)
		}()
		go func() {
			defer wg.Done()
			_ = f.undo.ClearProject(f.ctx, proj.ID)
		}()
		wg.Wait()
	}

	if err := f.undo.ClearProject(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || res.Applied {
		t.Fatalf("after ClearProject Undo = %#v, err=%v", res, err)
	}
}

func TestUndoNeverClobbersSubsequentAsyncGenerationOrDestroysHistory(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "保护异步成果")
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. 替换媒体后又产生了异步生成成果 V1，撤销替换必须跳过并保留 V1
	imgNode, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	file1 := testkit.WritePNG(t, "", "orig.png", 4, 4)
	file2 := testkit.WritePNG(t, "", "replaced.png", 5, 5)
	raw2, err := os.ReadFile(file2)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.SetNodeMediaFromFile(f.ctx, imgNode.Node.ID, file1); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.SetNodeMediaFromReader(f.ctx, imgNode.Node.ID, "r.png", "image/png", bytes.NewReader(raw2)); err != nil {
		t.Fatal(err)
	}
	genV1 := f.importPNG(t, proj.ID, "gen-v1.png", 1)
	f.seedVersion(t, proj.ID, imgNode.Node.ID, "ver-1", "task-v1", 1, genV1, provider.ID, "image-01", "text", "p1")

	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || res.Applied || res.NoticeCode != undo.NoticeContentChangedSkipped {
		t.Fatalf("undo replace after async generation = %#v, err=%v", res, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, imgNode.Node.ID); got.CurrentAssetID != genV1.ID || got.SelectedVersionID != "ver-1" {
		t.Fatalf("async generation clobbered by replace undo: %#v", got)
	}

	// 2. 栈顶回到空节点首填项，因异步生成成果已覆盖内容同样跳过；再撤销创建因已有生成版本必须跳过且保留节点与版本
	resFill, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || resFill.Applied || resFill.NoticeCode != undo.NoticeContentChangedSkipped {
		t.Fatalf("undo empty fill after async generation = %#v, err=%v", resFill, err)
	}
	resCreate, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || resCreate.Applied || resCreate.NoticeCode != undo.NoticeCreateSkippedHasOutputs {
		t.Fatalf("undo create with generation history = %#v, err=%v", resCreate, err)
	}
	if got, err := f.nodes.GetNode(f.ctx, imgNode.Node.ID); err != nil || got.VersionCount != 1 {
		t.Fatalf("node with generation history lost: %#v, err=%v", got, err)
	}

	// 3. 选用版本 V2 -> V1 后，又异步生成 V3，撤销版本切换必须跳过并保留 V3
	genV2 := f.importPNG(t, proj.ID, "gen-v2.png", 2)
	genV3 := f.importPNG(t, proj.ID, "gen-v3.png", 3)
	f.seedVersion(t, proj.ID, imgNode.Node.ID, "ver-2", "task-v2", 2, genV2, provider.ID, "image-01", "text", "p2")
	if _, err := f.undo.SelectNodeVersion(f.ctx, imgNode.Node.ID, "ver-1"); err != nil {
		t.Fatal(err)
	}
	f.seedVersion(t, proj.ID, imgNode.Node.ID, "ver-3", "task-v3", 3, genV3, provider.ID, "image-01", "text", "p3")
	resVer, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || resVer.Applied || resVer.NoticeCode != undo.NoticeVersionContentChangedSkipped {
		t.Fatalf("undo select version after newer generation = %#v, err=%v", resVer, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, imgNode.Node.ID); got.SelectedVersionID != "ver-3" || got.CurrentAssetID != genV3.ID {
		t.Fatalf("v3 clobbered by stale select version undo: %#v", got)
	}

	// 4. 文本节点原地编辑 A -> B 后，异步生成写入同一 asset_id 的正文 C，撤销必须识别正文变化并跳过
	txtNode, err := f.undo.CreateCanvasNodeWithText(f.ctx, proj.ID, "初始文本", 10, 10)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateTextNodeBody(f.ctx, txtNode.Node.ID, "手动编辑 B"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, txtNode.Node.ID, "异步生成正文 C"); err != nil {
		t.Fatal(err)
	}
	resTxt, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || resTxt.Applied || resTxt.NoticeCode != undo.NoticeTextChangedSkipped {
		t.Fatalf("undo text after async update = %#v, err=%v", resTxt, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, txtNode.Node.ID); got.TextBody != "异步生成正文 C" {
		t.Fatalf("async text body clobbered: %q", got.TextBody)
	}
}

func TestUndoTextBodyCoWRestoresPreviousAssetChain(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "文本写时分离连续撤销")
	mainNode, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	filled, err := f.undo.UpdateTextNodeBody(f.ctx, mainNode.Node.ID, "初稿")
	if err != nil {
		t.Fatal(err)
	}
	originalAssetID := filled.CurrentAssetID
	other, err := f.nodes.CreateNode(f.ctx, proj.ID, "text")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.SetNodeContent(f.ctx, other.ID, originalAssetID); err != nil {
		t.Fatal(err)
	}
	split, err := f.undo.UpdateTextNodeBody(f.ctx, mainNode.Node.ID, "写时分离稿")
	if err != nil {
		t.Fatal(err)
	}
	if split.CurrentAssetID == originalAssetID {
		t.Fatalf("expected copy-on-write asset split: split=%#v original=%s", split, originalAssetID)
	}

	undoSplit, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undoSplit.Applied || undoSplit.Kind != undo.KindTextBody {
		t.Fatalf("undo split = %#v, err=%v", undoSplit, err)
	}
	afterSplit, err := f.nodes.GetNode(f.ctx, mainNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterSplit.CurrentAssetID != originalAssetID || afterSplit.TextBody != "初稿" {
		t.Fatalf("after undo split = %#v, want asset %s body 初稿", afterSplit, originalAssetID)
	}
	undoFill, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undoFill.Applied || undoFill.Kind != undo.KindTextBody {
		t.Fatalf("undo fill = %#v, err=%v", undoFill, err)
	}
	afterFill, err := f.nodes.GetNode(f.ctx, mainNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterFill.CurrentAssetID != "" || afterFill.TextBody != "" {
		t.Fatalf("after undo fill = %#v", afterFill)
	}
	shared, err := f.nodes.GetNode(f.ctx, other.ID)
	if err != nil {
		t.Fatal(err)
	}
	if shared.CurrentAssetID != originalAssetID || shared.TextBody != "初稿" {
		t.Fatalf("shared text asset mutated: %#v", shared)
	}
}

func TestUndoConfigSlotIsolationPromptGuardAndNodeType(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "配置隔离与暂存")
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. 槽位级三路逆向合入：配置添加独立素材 -> 独立新增连线 -> 撤销配置，新连线必须保留
	wireSrc, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	indep := f.importPNG(t, proj.ID, "indep.png", 1)
	d0, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("reference"),
		Prompt:     promptTokensPtr("初始"),
	})
	if err != nil {
		t.Fatal(err)
	}
	refs := []node.ReferenceSlot{{Kind: "independent_asset", AssetID: indep.ID, Role: "reference"}}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
		ExpectedRevision: intPtr(d0.Revision),
		References:       &refs,
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, wireSrc.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
		t.Fatalf("undo config ref add = %#v, err=%v", res, err)
	} else if res.Kind != undo.KindEditConfig || res.TargetNodeID != target.Node.ID || !res.OpensConfig {
		t.Fatalf("undo config ref add result = %#v", res)
	}
	gotNode, err := f.nodes.GetNode(f.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(gotNode.NodeReferences) != 1 || gotNode.NodeReferences[0].SourceNodeID != wireSrc.Node.ID {
		t.Fatalf("subsequent canvas wire lost after config undo: %#v", gotNode.NodeReferences)
	}
	gotConfig, err := f.nodes.GetNodeConfig(f.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(gotConfig.References) != 1 || gotConfig.References[0].Kind != "node_reference" || gotConfig.References[0].SourceNodeID != wireSrc.Node.ID {
		t.Fatalf("config references after config undo = %#v", gotConfig.References)
	}

	// 2. 应用版本配置后手动修改提示词，撤销配置保留新提示词但恢复其他参数
	outAsset := f.importPNG(t, proj.ID, "ver-out.png", 2)
	f.seedVersion(t, proj.ID, target.Node.ID, "ver-cfg", "task-cfg", 1, outAsset, provider.ID, "image-01", "text", "历史提示词 B")
	beforeApply, err := f.nodes.GetNodeConfig(f.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	applied, err := f.undo.ApplyVersionConfig(f.ctx, target.Node.ID, "ver-cfg", int64(beforeApply.Revision), wireSignature(beforeApply.References), "")
	if err != nil || applied.UndoCommandID == "" {
		t.Fatalf("apply version config = %#v, err=%v", applied, err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
		Prompt: promptTokensPtr("后续手动编辑 C"),
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied {
		t.Fatalf("undo apply with edited prompt = %#v, err=%v", res, err)
	}
	afterPromptGuard, err := f.nodes.GetNodeConfig(f.ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if promptText(afterPromptGuard.Prompt) != "后续手动编辑 C" {
		t.Fatalf("manual prompt C overwritten by apply undo: %q", afterPromptGuard.Prompt)
	}
	if afterPromptGuard.InputMode != "reference" {
		t.Fatalf("input mode not restored: %q", afterPromptGuard.InputMode)
	}

	// 3. 模型切换换框重置与单步撤销；类型切换保留旧配置记录并可由撤销字面恢复
	vidNode, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "video", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, vidNode.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-H3"),
		InputMode:  strPtr("text-to-video"),
		Params:     map[string]string{"resolution": "768P"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, vidNode.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-Hailuo-2.3"),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, vidNode.Node.ID, node.NodeConfigPatch{
		Params: map[string]string{"resolution": "1080P"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, vidNode.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-Hailuo-02"),
	}); err != nil {
		t.Fatal(err)
	}
	// 撤销切到 02、撤销修改 2.3 参数、撤销切到 2.3 -> 回到 H3 原参数（不跨模型继承）
	for range 3 {
		if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindEditConfig {
			t.Fatalf("undo model switch chain = %#v, err=%v", res, err)
		}
	}
	restoredH3, err := f.nodes.GetNodeConfig(f.ctx, vidNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restoredH3.ModelID != "MiniMax-H3" || restoredH3.InputMode != "text-to-video" ||
		restoredH3.Params["resolution"] != "768P" || restoredH3.Params["duration"] != "5" ||
		restoredH3.Params["aspect_ratio"] != "16:9" {
		t.Fatalf("config after model switch undo = %#v", restoredH3)
	}

	// 再切一次模型，然后切换节点类型为 image：类型切换保留旧配置撤销记录，
	// 撤销类型切换按字面恢复切换后的模型配置，继续撤销仍可回退到 H3 配置
	if _, err := f.undo.UpdateNodeConfig(f.ctx, vidNode.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-Hailuo-2.3"),
	}); err != nil {
		t.Fatal(err)
	}
	beforeTypeChange, err := f.nodes.GetNodeConfig(f.ctx, vidNode.Node.ID)
	if err != nil || beforeTypeChange.ModelID != "MiniMax-Hailuo-2.3" ||
		beforeTypeChange.Params["resolution"] != "768P" || beforeTypeChange.Params["duration"] != "6" {
		t.Fatalf("config before type change = %#v, err=%v", beforeTypeChange, err)
	}
	if _, err := f.undo.ChangeNodeType(f.ctx, vidNode.Node.ID, "image"); err != nil {
		t.Fatal(err)
	}
	if state, err := f.undo.State(f.ctx, proj.ID); err != nil || state.NextKind != undo.KindChangeNodeType {
		t.Fatalf("type change should be stack top: %#v, err=%v", state, err)
	}
	// 即便绕过栈直接调用 RestoreNodeConfigFields，也绝不允许把视频模型写回图片节点
	if _, err := f.nodes.RestoreNodeConfigFields(f.ctx, vidNode.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-H3"),
	}); err == nil {
		t.Fatal("expected RestoreNodeConfigFields to reject video model on image node")
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindChangeNodeType {
		t.Fatalf("undo change node type = %#v, err=%v", res, err)
	} else if res.TargetNodeID != vidNode.Node.ID || !res.OpensConfig {
		t.Fatalf("undo change node type target = %q opensConfig=%v", res.TargetNodeID, res.OpensConfig)
	}
	restoredVid, err := f.nodes.GetNodeConfig(f.ctx, vidNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restoredVid.ModelID != "MiniMax-Hailuo-2.3" || restoredVid.InputMode != "text-to-video" ||
		restoredVid.Params["resolution"] != "768P" || restoredVid.Params["duration"] != "6" ||
		restoredVid.Params["prompt_optimizer"] != "false" {
		t.Fatalf("config after type undo = %#v", restoredVid)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindEditConfig {
		t.Fatalf("earlier config edit should remain reachable after type undo: %#v, err=%v", res, err)
	}
	afterPriorEditUndo, err := f.nodes.GetNodeConfig(f.ctx, vidNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterPriorEditUndo.ModelID != "MiniMax-H3" || afterPriorEditUndo.InputMode != "text-to-video" ||
		afterPriorEditUndo.Params["resolution"] != "768P" || afterPriorEditUndo.Params["duration"] != "5" {
		t.Fatalf("config after prior model switch undo = %#v", afterPriorEditUndo)
	}
}

func TestUndoRemoveReferenceRecalculatesDedicatedImageRoles(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "首尾帧连线撤销重排")
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	imgSrc, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	vidTarget, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "video", 200, 0)
	if err != nil {
		t.Fatal(err)
	}
	tailImg := f.importPNG(t, proj.ID, "tail.png", 1)
	if _, err := f.undo.UpdateNodeConfig(f.ctx, vidTarget.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("MiniMax-H3"),
		InputMode:  strPtr("first-last-frame"),
		Prompt:     promptTokensPtr("首尾帧"),
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(f.ctx, imgSrc.Node.ID, vidTarget.Node.ID); err != nil {
		t.Fatal(err)
	}
	curConfig, err := f.nodes.GetNodeConfig(f.ctx, vidTarget.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	refs := append(curConfig.References, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: tailImg.ID, Role: "last_frame",
	})
	if _, err := f.undo.UpdateNodeConfig(f.ctx, vidTarget.Node.ID, node.NodeConfigPatch{
		ExpectedRevision: intPtr(curConfig.Revision),
		References:       &refs,
	}); err != nil {
		t.Fatal(err)
	}

	// 移除首帧连线后独立尾帧提升为 first_frame；撤销移除后必须重排回 [first_frame, last_frame]
	if err := f.undo.RemoveNodeReference(f.ctx, imgSrc.Node.ID, vidTarget.Node.ID); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindRemoveReference {
		t.Fatalf("undo remove ref = %#v, err=%v", res, err)
	}
	after, err := f.nodes.GetNodeConfig(f.ctx, vidTarget.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(after.References) != 2 || after.References[0].Role != "first_frame" || after.References[1].Role != "last_frame" {
		t.Fatalf("dedicated roles after undo remove ref = %#v", after.References)
	}
}

func TestUndoVersionSwitchAtomicChainedAndTargetedCommand(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "组合版本原子与精准撤销")
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	cn, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	v1Asset := f.importPNG(t, proj.ID, "v1.png", 1)
	v2Asset := f.importPNG(t, proj.ID, "v2.png", 2)
	v3Asset := f.importPNG(t, proj.ID, "v3.png", 3)
	oldIndep := f.importPNG(t, proj.ID, "old-indep.png", 4)
	f.seedVersion(t, proj.ID, cn.Node.ID, "ver-1", "task-1", 1, v1Asset, provider.ID, "image-01", "text", "提示词一")
	f.seedVersion(t, proj.ID, cn.Node.ID, "ver-2", "task-2", 2, v2Asset, provider.ID, "image-01", "text", "提示词二")
	f.seedVersion(t, proj.ID, cn.Node.ID, "ver-3", "task-3", 3, v3Asset, provider.ID, "image-01", "text", "提示词三")

	d0, err := f.undo.UpdateNodeConfig(f.ctx, cn.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("reference"),
		Prompt:     promptTokensPtr("初始草稿"),
		Params:     map[string]string{"aspect_ratio": "1:1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	oldRefs := []node.ReferenceSlot{{Kind: "independent_asset", AssetID: oldIndep.ID, Role: "reference"}}
	d0, err = f.undo.UpdateNodeConfig(f.ctx, cn.Node.ID, node.NodeConfigPatch{
		ExpectedRevision: intPtr(d0.Revision),
		References:       &oldRefs,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. 过期的 expectedConfigRevision 必须返回 ErrConfigRevisionConflict，且版本指针与草稿均不写入
	if _, err := f.undo.SelectNodeVersionWithConfig(f.ctx, cn.Node.ID, "ver-1", true, int64(d0.Revision)-1, "[]"); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale revision err = %v, want ErrConfigRevisionConflict", err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.SelectedVersionID != "ver-3" {
		t.Fatalf("stale revision mutated selected version: %q", got.SelectedVersionID)
	}

	// 2. 连续两次组合切换 ver-3 -> ver-2 -> ver-1，使用 UndoCommand 精准撤销两次应完整链式回退到 ver-3 + 初始草稿
	sw1, err := f.undo.SelectNodeVersionWithConfig(f.ctx, cn.Node.ID, "ver-2", true, int64(d0.Revision), "[]")
	if err != nil || sw1.UndoCommandID == "" {
		t.Fatalf("sw1 = %#v, err=%v", sw1, err)
	}
	if state, err := f.undo.State(f.ctx, proj.ID); err != nil || state.HeadCommandID != sw1.UndoCommandID || state.NextKind != undo.KindSelectVersionWithConfig {
		t.Fatalf("state after sw1 = %#v, err=%v", state, err)
	}
	sw2, err := f.undo.SelectNodeVersionWithConfig(f.ctx, cn.Node.ID, "ver-1", true, int64(sw1.ApplyResult.Config.Revision), "[]")
	if err != nil || sw2.UndoCommandID == "" {
		t.Fatalf("sw2 = %#v, err=%v", sw2, err)
	}

	// 若尝试用 sw1 的旧命令 ID 撤销（已被 sw2 压在下方），必须拒绝且不误弹 sw2
	staleRes, err := f.undo.UndoCommand(f.ctx, proj.ID, sw1.UndoCommandID)
	if err != nil || staleRes.Applied || staleRes.NoticeCode != undo.NoticeSupersededByNewerEdit {
		t.Fatalf("stale UndoCommand = %#v, err=%v", staleRes, err)
	}
	if state, err := f.undo.State(f.ctx, proj.ID); err != nil || state.HeadCommandID != sw2.UndoCommandID {
		t.Fatalf("stale UndoCommand changed head: %#v, err=%v", state, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.SelectedVersionID != "ver-1" {
		t.Fatalf("stale UndoCommand mutated version: %q", got.SelectedVersionID)
	}

	// 精准撤销 sw2 -> 回到 ver-2 + 提示词二
	if res, err := f.undo.UndoCommand(f.ctx, proj.ID, sw2.UndoCommandID); err != nil || !res.Applied {
		t.Fatalf("undo sw2 = %#v, err=%v", res, err)
	} else if res.Kind != undo.KindSelectVersionWithConfig || res.TargetNodeID != cn.Node.ID || !res.OpensConfig {
		t.Fatalf("undo sw2 result = %#v", res)
	}
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.SelectedVersionID != "ver-2" {
		t.Fatalf("after undo sw2 version = %q, want ver-2", got.SelectedVersionID)
	}
	if config, _ := f.nodes.GetNodeConfig(f.ctx, cn.Node.ID); promptText(config.Prompt) != "提示词二" {
		t.Fatalf("after undo sw2 prompt = %q, want 提示词二", config.Prompt)
	}

	// 精准撤销 sw1 -> 链式回到 ver-3 + 初始草稿（即便 revision 已递增）
	if res, err := f.undo.UndoCommand(f.ctx, proj.ID, sw1.UndoCommandID); err != nil || !res.Applied {
		t.Fatalf("undo sw1 = %#v, err=%v", res, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.SelectedVersionID != "ver-3" {
		t.Fatalf("after undo sw1 version = %q, want ver-3", got.SelectedVersionID)
	}
	if config, _ := f.nodes.GetNodeConfig(f.ctx, cn.Node.ID); promptText(config.Prompt) != "初始草稿" || len(config.References) != 1 || config.References[0].AssetID != oldIndep.ID {
		t.Fatalf("after undo sw1 config = %#v", config)
	}

	// 3. 组合切换原子性：切换后删除旧草稿里的独立素材 oldIndep，再撤销必须整笔失败且版本指针不半提交回退
	curConfig, err := f.nodes.GetNodeConfig(f.ctx, cn.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	sw3, err := f.undo.SelectNodeVersionWithConfig(f.ctx, cn.Node.ID, "ver-1", true, int64(curConfig.Revision), "[]")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.assets.DeleteAsset(f.ctx, oldIndep.ID); err != nil {
		t.Fatal(err)
	}
	resAtom, err := f.undo.UndoCommand(f.ctx, proj.ID, sw3.UndoCommandID)
	if !errors.Is(err, asset.ErrAssetNotFound) || resAtom.Applied {
		t.Fatalf("atomic undo with deleted old asset = %#v, err=%v", resAtom, err)
	}
	// 版本指针必须保持在 ver-1，绝不能出现版本回退到 ver-3 而草稿仍是 ver-1 的半提交状态
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.SelectedVersionID != "ver-1" {
		t.Fatalf("half-committed version switch undo: selected=%q, want ver-1", got.SelectedVersionID)
	}
}
