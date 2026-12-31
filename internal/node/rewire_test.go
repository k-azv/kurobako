package node_test

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func insertProjectRow(t *testing.T, ctx context.Context, store *platform.Store, projectID string, updatedAt int64) {
	t.Helper()
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES(?,?,0,0,1,?,?)",
		Args: []any{projectID, "rewire-project", updatedAt, updatedAt},
	}}); err != nil {
		t.Fatal(err)
	}
}

func requireProjectUpdatedAt(t *testing.T, ctx context.Context, store *platform.Store, projectID string) int64 {
	t.Helper()
	rows, err := store.Query(ctx, "SELECT updated_at FROM projects WHERE id=?", projectID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 {
		t.Fatalf("project rows = %d, want 1", len(rows.Values))
	}
	updatedAt, ok := rows.Values[0][0].(int64)
	if !ok {
		t.Fatalf("updated_at type = %T", rows.Values[0][0])
	}
	return updatedAt
}

func insertActiveTaskLock(t *testing.T, ctx context.Context, store *platform.Store, projectID, nodeID, taskID string) {
	t.Helper()
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES(?,?,?,'video','running','p','m','text-to-video',1,1)`,
		Args: []any{taskID, projectID, nodeID},
	}}); err != nil {
		t.Fatal(err)
	}
}

func assertIDsEqual(t *testing.T, label string, got, want []string) {
	t.Helper()
	if got == nil {
		t.Fatalf("%s is nil, want non-nil slice %v", label, want)
	}
	gotSorted := slices.Clone(got)
	wantSorted := slices.Clone(want)
	slices.Sort(gotSorted)
	slices.Sort(wantSorted)
	if !slices.Equal(gotSorted, wantSorted) {
		t.Fatalf("%s = %v, want %v", label, gotSorted, wantSorted)
	}
}

func TestPreviewRewireNodeReferencesMatrixAndReadOnly(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	insertProjectRow(t, ctx, f.store, "project", 1234)

	// 缺失源节点返回 node_not_found
	if _, err := f.nodes.PreviewRewireNodeReferences(ctx, "missing-node"); appErrorCode(t, err).Code != "node_not_found" {
		t.Fatalf("missing source err = %v, want node_not_found", err)
	}

	// 无出边源节点返回非 nil 空切片与固定四键
	isolated := f.createNode(t, "image")
	emptyPreview, err := f.nodes.PreviewRewireNodeReferences(ctx, isolated.ID)
	if err != nil {
		t.Fatal(err)
	}
	if emptyPreview.FromSourceID != isolated.ID || emptyPreview.FromSourceType != "image" {
		t.Fatalf("empty preview header = %#v", emptyPreview)
	}
	if emptyPreview.OutgoingTargetIDs == nil || len(emptyPreview.OutgoingTargetIDs) != 0 {
		t.Fatalf("empty outgoing = %#v", emptyPreview.OutgoingTargetIDs)
	}
	for _, kind := range []string{"text", "image", "video", "audio"} {
		ids, ok := emptyPreview.CompatibleTargetIDsByKind[kind]
		if !ok || ids == nil || len(ids) != 0 {
			t.Fatalf("empty compatible[%s] = %#v (ok=%v)", kind, ids, ok)
		}
	}

	srcImage := f.createNode(t, "image")
	// 下游 1：omni-reference（空槽位外已占 3 个独立视频，移除原图后仍允许 text/image/audio，但不允许再加 video）
	dstOmniVideoFull := f.createNode(t, "video")
	// 下游 2：first-last-frame（已有 1 张独立图片与原图 srcImage 共 2 张，移除 srcImage 后仍可换 image 或 text，不可换 video/audio）
	dstFirstLast := f.createNode(t, "video")
	// 下游 3：text-to-video（原图通过自由连线挂载，移除原图后仅接受 text，同类 image 仍直通兼容）
	dstTextOnly := f.createNode(t, "video")
	// 下游 4：无可用模型（清空 provider/model，按自由连线契约四类均放行）
	dstNoModel := f.createNode(t, "video")

	// 配置下游 1：omni-reference + 3 条视频节点引用（模拟视频配额已满）
	vid1 := f.createNode(t, "video")
	vid2 := f.createNode(t, "video")
	vid3 := f.createNode(t, "video")
	cfg1, _ := f.nodes.GetNodeConfig(ctx, dstOmniVideoFull.ID)
	cfg1.InputMode = "omni-reference"
	if _, err := f.nodes.SaveNodeConfig(ctx, dstOmniVideoFull.ID, cfg1); err != nil {
		t.Fatal(err)
	}
	for _, vid := range []string{srcImage.ID, vid1.ID, vid2.ID, vid3.ID} {
		if err := f.nodes.AddNodeReference(ctx, vid, dstOmniVideoFull.ID); err != nil {
			t.Fatal(err)
		}
	}

	// 配置下游 2：first-last-frame + 1 张独立图片 + srcImage
	imgAsset := f.importImage(t, "frame.png")
	cfg2, _ := f.nodes.GetNodeConfig(ctx, dstFirstLast.ID)
	cfg2.InputMode = "first-last-frame"
	cfg2.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: imgAsset.ID, Role: "first_frame"}}
	if _, err := f.nodes.SaveNodeConfig(ctx, dstFirstLast.ID, cfg2); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcImage.ID, dstFirstLast.ID); err != nil {
		t.Fatal(err)
	}

	// 配置下游 3：text-to-video + 自由连线挂载 srcImage
	cfg3, _ := f.nodes.GetNodeConfig(ctx, dstTextOnly.ID)
	cfg3.InputMode = "text-to-video"
	if _, err := f.nodes.SaveNodeConfig(ctx, dstTextOnly.ID, cfg3); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcImage.ID, dstTextOnly.ID); err != nil {
		t.Fatal(err)
	}

	// 配置下游 4：未配置模型 + srcImage
	cfg4, _ := f.nodes.GetNodeConfig(ctx, dstNoModel.ID)
	cfg4.ProviderID = ""
	cfg4.ModelID = ""
	cfg4.InputMode = ""
	if _, err := f.nodes.SaveNodeConfig(ctx, dstNoModel.ID, cfg4); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcImage.ID, dstNoModel.ID); err != nil {
		t.Fatal(err)
	}

	// 源节点与下游节点均加活跃任务锁，验证预览不受锁阻断且不推进项目 updated_at
	updatedBefore := requireProjectUpdatedAt(t, ctx, f.store, "project")
	insertActiveTaskLock(t, ctx, f.store, "project", srcImage.ID, "task-src-lock")
	insertActiveTaskLock(t, ctx, f.store, "project", dstOmniVideoFull.ID, "task-dst-lock")

	preview, err := f.nodes.PreviewRewireNodeReferences(ctx, srcImage.ID)
	if err != nil {
		t.Fatal(err)
	}
	if preview.FromSourceID != srcImage.ID || preview.FromSourceType != "image" {
		t.Fatalf("preview header = %#v", preview)
	}
	wantAll := []string{dstOmniVideoFull.ID, dstFirstLast.ID, dstTextOnly.ID, dstNoModel.ID}
	assertIDsEqual(t, "OutgoingTargetIDs", preview.OutgoingTargetIDs, wantAll)
	// 同类 image 始终直通（包含 text-to-video 与无模型）
	assertIDsEqual(t, "compatible[image]", preview.CompatibleTargetIDsByKind["image"], wantAll)
	// text 被四个下游全部接受
	assertIDsEqual(t, "compatible[text]", preview.CompatibleTargetIDsByKind["text"], wantAll)
	// video 仅无模型下游自由放行（omni 已有 3 个视频满额，first-last-frame 与 text-to-video 不接受 video）
	assertIDsEqual(t, "compatible[video]", preview.CompatibleTargetIDsByKind["video"], []string{dstNoModel.ID})
	// audio 仅 omni 与无模型下游接受
	assertIDsEqual(t, "compatible[audio]", preview.CompatibleTargetIDsByKind["audio"], []string{dstOmniVideoFull.ID, dstNoModel.ID})

	// 只读不推进项目 updated_at
	if got := requireProjectUpdatedAt(t, ctx, f.store, "project"); got != updatedBefore {
		t.Fatalf("project updated_at changed from %d to %d during read-only preview", updatedBefore, got)
	}
}

func TestRewireSameKindPreservesSlotsRolesAndBypassesRestrictions(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	insertProjectRow(t, ctx, f.store, "project", 1000)

	imgAssetA := f.importImage(t, "sourceA.png")
	imgAssetB := f.importImage(t, "sourceB.png")
	srcA := f.createNode(t, "image")
	if _, err := f.nodes.FillEmptyNodeFromAsset(ctx, srcA.ID, imgAssetA.ID); err != nil {
		t.Fatal(err)
	}
	srcB := f.createNode(t, "image") // 空源节点，验证允许改接到空源

	// 错误边界：缺失节点与跨项目
	otherProjNode, err := f.nodes.CreateNodeForTest(ctx, "other-project", "image")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.RewireNodeReferences(ctx, "missing", srcB.ID); appErrorCode(t, err).Code != "node_not_found" {
		t.Fatalf("missing from err = %v", err)
	}
	if _, err := f.nodes.RewireNodeReferences(ctx, srcA.ID, "missing"); appErrorCode(t, err).Code != "node_not_found" {
		t.Fatalf("missing to err = %v", err)
	}
	if _, err := f.nodes.RewireNodeReferences(ctx, srcA.ID, otherProjNode.ID); appErrorCode(t, err).Code != "incompatible_node_reference" {
		t.Fatalf("cross project err = %v", err)
	}

	// 目标 1：first-last-frame，固定槽位 last_frame + 提示词 @srcA 引用
	dstFixed := f.createNode(t, "video")
	firstImg := f.importImage(t, "first.png")
	cfgFixed, _ := f.nodes.GetNodeConfig(ctx, dstFixed.ID)
	cfgFixed.InputMode = "first-last-frame"
	cfgFixed.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: firstImg.ID, Role: "first_frame"}}
	if _, err := f.nodes.SaveNodeConfig(ctx, dstFixed.ID, cfgFixed); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcA.ID, dstFixed.ID); err != nil {
		t.Fatal(err)
	}
	cfgFixed, _ = f.nodes.GetNodeConfig(ctx, dstFixed.ID)
	var srcASlotID string
	for _, slot := range cfgFixed.References {
		if slot.Kind == "node_reference" && slot.SourceNodeID == srcA.ID {
			srcASlotID = slot.ID
		}
	}
	if srcASlotID == "" {
		t.Fatalf("missing slotID for srcA in %#v", cfgFixed.References)
	}
	cfgFixed.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "镜头 "},
		{Type: generation.PromptTokenTypeRef, SlotID: srcASlotID},
	}
	cfgFixed, err = f.nodes.SaveNodeConfig(ctx, dstFixed.ID, cfgFixed)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfgFixed.PromptSlotIssues) != 0 || len(cfgFixed.Evaluated.SubmitErrors) != 0 {
		t.Fatalf("expected valid prompt ref before rewire, issues=%#v errs=%#v", cfgFixed.PromptSlotIssues, cfgFixed.Evaluated.SubmitErrors)
	}

	// 目标 2：text-to-video + 自由连线挂载 srcA（同类换源仍直通）
	dstTextOnly := f.createNode(t, "video")
	cfgText, _ := f.nodes.GetNodeConfig(ctx, dstTextOnly.ID)
	cfgText.InputMode = "text-to-video"
	if _, err := f.nodes.SaveNodeConfig(ctx, dstTextOnly.ID, cfgText); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcA.ID, dstTextOnly.ID); err != nil {
		t.Fatal(err)
	}

	// 目标 3：已超配额（first-frame 挂载 2 张图）+ 无可用模型目标
	dstOverQuota := f.createNode(t, "video")
	cfgOver, _ := f.nodes.GetNodeConfig(ctx, dstOverQuota.ID)
	cfgOver.InputMode = "first-frame"
	if _, err := f.nodes.SaveNodeConfig(ctx, dstOverQuota.ID, cfgOver); err != nil {
		t.Fatal(err)
	}
	extraImg := f.createNode(t, "image")
	if err := f.nodes.AddNodeReference(ctx, extraImg.ID, dstOverQuota.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcA.ID, dstOverQuota.ID); err != nil {
		t.Fatal(err)
	}

	// 目标 4：模型已停用/不可用 + 无模型目标
	dstUnavailable := f.createNode(t, "video")
	cfgUnavail, _ := f.nodes.GetNodeConfig(ctx, dstUnavailable.ID)
	cfgUnavail.ProviderID = "missing-provider"
	cfgUnavail.ModelID = "missing-model"
	cfgUnavail.InputMode = "text-to-video"
	if _, err := f.nodes.SaveNodeConfig(ctx, dstUnavailable.ID, cfgUnavail); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcA.ID, dstUnavailable.ID); err != nil {
		t.Fatal(err)
	}

	// 目标 5：历史边缺失配置槽位（补建新槽位）
	dstEdgeOnly := f.createNode(t, "image")
	if _, err := f.store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{srcA.ID, dstEdgeOnly.ID}},
	}); err != nil {
		t.Fatal(err)
	}

	// 跳过项：A -> B（self_target）与已同时连 A 和 B 的目标（already_connected）
	if err := f.nodes.AddNodeReference(ctx, srcA.ID, srcB.ID); err != nil {
		t.Fatal(err)
	}
	dstDup := f.createNode(t, "image")
	if err := f.nodes.AddNodeReference(ctx, srcA.ID, dstDup.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcB.ID, dstDup.ID); err != nil {
		t.Fatal(err)
	}

	// 活跃任务锁：A、B、dstFixed 均锁定
	insertActiveTaskLock(t, ctx, f.store, "project", srcA.ID, "lock-a")
	insertActiveTaskLock(t, ctx, f.store, "project", srcB.ID, "lock-b")
	insertActiveTaskLock(t, ctx, f.store, "project", dstFixed.ID, "lock-fixed")

	// 统计单次多目标改接推进 projects.updated_at 的真实次数
	if _, err := f.store.Transaction(ctx, []sqlite.Statement{
		{SQL: "CREATE TABLE project_touch_count (n INTEGER NOT NULL)"},
		{SQL: "INSERT INTO project_touch_count(n) VALUES(0)"},
		{SQL: `CREATE TRIGGER trg_count_project_touch AFTER UPDATE ON projects WHEN NEW.id = 'project'
			BEGIN UPDATE project_touch_count SET n = n + 1; END`},
	}); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := f.store.Transaction(ctx, []sqlite.Statement{
			{SQL: "DROP TRIGGER IF EXISTS trg_count_project_touch"},
			{SQL: "DROP TABLE IF EXISTS project_touch_count"},
		}); err != nil {
			t.Errorf("drop project touch counter: %v", err)
		}
	}()

	// 自改接零写库
	events := []string{}
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.NodeResource && change.Kind == "updated" {
			events = append(events, change.ID)
		}
	})
	defer unsub()
	updatedBeforeSelf := requireProjectUpdatedAt(t, ctx, f.store, "project")
	selfRes, err := f.nodes.RewireNodeReferences(ctx, srcA.ID, srcA.ID)
	if err != nil {
		t.Fatal(err)
	}
	if selfRes.RewiredTargetIDs == nil || len(selfRes.RewiredTargetIDs) != 0 ||
		selfRes.SkippedTargets == nil || len(selfRes.SkippedTargets) != 0 ||
		len(events) != 0 || requireProjectUpdatedAt(t, ctx, f.store, "project") != updatedBeforeSelf {
		t.Fatalf("self rewire should be zero-write no-op, got %#v events=%v", selfRes, events)
	}

	// 执行正式批量改接
	revFixedBefore := requireConfigRevision(t, ctx, f.nodes, dstFixed.ID)
	revDupBefore := requireConfigRevision(t, ctx, f.nodes, dstDup.ID)
	revSelfBefore := requireConfigRevision(t, ctx, f.nodes, srcB.ID)

	projectID, res, records, err := f.nodes.RewireNodeReferencesCaptured(ctx, srcA.ID, srcB.ID)
	if err != nil {
		t.Fatal(err)
	}
	if projectID != "project" || res.FromSourceID != srcA.ID || res.ToSourceID != srcB.ID {
		t.Fatalf("rewire header = %q %#v", projectID, res)
	}
	wantRewired := []string{dstFixed.ID, dstTextOnly.ID, dstOverQuota.ID, dstUnavailable.ID, dstEdgeOnly.ID}
	assertIDsEqual(t, "RewiredTargetIDs", res.RewiredTargetIDs, wantRewired)
	assertIDsEqual(t, "updated events", events, wantRewired)
	touchRows, err := f.store.Query(ctx, "SELECT n FROM project_touch_count")
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := touchRows.Values[0][0].(int64); !ok || got != 1 {
		t.Fatalf("projects.updated_at update count = %#v, want 1", touchRows.Values[0][0])
	}
	if _, err := f.store.Transaction(ctx, []sqlite.Statement{
		{SQL: "DROP TRIGGER trg_count_project_touch"},
	}); err != nil {
		t.Fatal(err)
	}
	if len(records) != len(wantRewired) {
		t.Fatalf("records = %#v, want %d", records, len(wantRewired))
	}
	if len(res.SkippedTargets) != 2 {
		t.Fatalf("skipped = %#v, want 2", res.SkippedTargets)
	}
	skipReasons := map[string]string{}
	for _, s := range res.SkippedTargets {
		skipReasons[s.TargetNodeID] = s.Reason
	}
	if skipReasons[srcB.ID] != node.RewireSkipSelfTarget || skipReasons[dstDup.ID] != node.RewireSkipAlreadyConnected {
		t.Fatalf("skip reasons = %#v", skipReasons)
	}
	// 跳过项配置 revision 不变且原边保留
	if requireConfigRevision(t, ctx, f.nodes, srcB.ID) != revSelfBefore || requireConfigRevision(t, ctx, f.nodes, dstDup.ID) != revDupBefore {
		t.Fatalf("skipped targets revision mutated")
	}
	requireNodeReferenceOrder(t, ctx, f.nodes, srcB.ID, []string{srcA.ID})
	requireNodeReferenceOrder(t, ctx, f.nodes, dstDup.ID, []string{srcA.ID, srcB.ID})

	// dstFixed 原地保留 SlotID、SlotIndex=1、Role=last_frame，revision + 1
	cfgFixedAfter, err := f.nodes.GetNodeConfig(ctx, dstFixed.ID)
	if err != nil {
		t.Fatal(err)
	}
	if cfgFixedAfter.Revision != revFixedBefore+1 || cfgFixedAfter.InputMode != "first-last-frame" {
		t.Fatalf("cfgFixedAfter rev/mode = %d/%s", cfgFixedAfter.Revision, cfgFixedAfter.InputMode)
	}
	if len(cfgFixedAfter.References) != 2 ||
		cfgFixedAfter.References[1].ID != srcASlotID ||
		cfgFixedAfter.References[1].SourceNodeID != srcB.ID ||
		cfgFixedAfter.References[1].Role != "last_frame" {
		t.Fatalf("dstFixed refs after rewire to empty B = %#v", cfgFixedAfter.References)
	}
	// 空源节点 B 下绑定保留且校验呈失效红态阻断提交
	if issue, ok := cfgFixedAfter.PromptSlotIssues[srcASlotID]; !ok || issue.Code != "prompt_ref_invalid" || issue.Params["reason"] != "empty" {
		t.Fatalf("expected empty prompt ref issue for slot %s, got %#v", srcASlotID, cfgFixedAfter.PromptSlotIssues)
	}
	if len(cfgFixedAfter.Evaluated.SubmitErrors) == 0 {
		t.Fatalf("expected submit error for empty rewired source B")
	}
	// 给 B 补齐图片内容（先解除 B 的模拟任务锁）后自动恢复可提交有效态
	if _, err := f.store.Transaction(ctx, []sqlite.Statement{{SQL: "DELETE FROM generation_tasks WHERE id='lock-b'"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.FillEmptyNodeFromAsset(ctx, srcB.ID, imgAssetB.ID); err != nil {
		t.Fatal(err)
	}
	cfgFixedFilled, err := f.nodes.GetNodeConfig(ctx, dstFixed.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfgFixedFilled.PromptSlotIssues) != 0 || len(cfgFixedFilled.Evaluated.SubmitErrors) != 0 {
		t.Fatalf("expected valid prompt ref after filling B, issues=%#v errs=%#v", cfgFixedFilled.PromptSlotIssues, cfgFixedFilled.Evaluated.SubmitErrors)
	}

	// 历史边缺失配置槽位已补建新 SlotID 并标记 CreatedSlot
	var edgeOnlyRec node.RewiredReferenceRecord
	for _, rec := range records {
		if rec.TargetNodeID == dstEdgeOnly.ID {
			edgeOnlyRec = rec
		}
	}
	if !edgeOnlyRec.CreatedSlot || edgeOnlyRec.BeforeSlotIndex != -1 || edgeOnlyRec.SlotID == "" {
		t.Fatalf("edge-only record = %#v", edgeOnlyRec)
	}
}

func TestRewireCrossKindAdmissionRoleRemapAndDedicatedImageOrder(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	insertProjectRow(t, ctx, f.store, "project", 2000)

	srcImage := f.createNode(t, "image")
	srcText := f.createNode(t, "text")
	srcVideo := f.createNode(t, "video")

	// 下游 1：first-last-frame，[srcImage (first_frame), independentImage (last_frame)]
	dstOrdered := f.createNode(t, "video")
	imgAsset := f.importImage(t, "independent.png")
	if err := f.nodes.AddNodeReference(ctx, srcImage.ID, dstOrdered.ID); err != nil {
		t.Fatal(err)
	}
	cfgOrd, _ := f.nodes.GetNodeConfig(ctx, dstOrdered.ID)
	cfgOrd.InputMode = "first-last-frame"
	cfgOrd.Params["duration"] = "6"
	cfgOrd.References = append(cfgOrd.References, node.ReferenceSlot{Kind: "independent_asset", AssetID: imgAsset.ID, Role: "last_frame"})
	cfgOrd, err := f.nodes.SaveNodeConfig(ctx, dstOrdered.ID, cfgOrd)
	if err != nil {
		t.Fatal(err)
	}
	origSlotID := cfgOrd.References[0].ID

	// 跨类型 image -> text：槽位原地换为 text（role=reference），独立图片规范化升为 first_frame，InputMode 与 Params 不变
	_, resText, records, err := f.nodes.RewireNodeReferencesCaptured(ctx, srcImage.ID, srcText.ID)
	if err != nil {
		t.Fatal(err)
	}
	assertIDsEqual(t, "rewired to text", resText.RewiredTargetIDs, []string{dstOrdered.ID})
	cfgOrdAfter, _ := f.nodes.GetNodeConfig(ctx, dstOrdered.ID)
	if cfgOrdAfter.InputMode != "first-last-frame" || cfgOrdAfter.Params["duration"] != "6" {
		t.Fatalf("mode/params mutated: mode=%s params=%#v", cfgOrdAfter.InputMode, cfgOrdAfter.Params)
	}
	if cfgOrdAfter.References[0].ID != origSlotID ||
		cfgOrdAfter.References[0].SourceNodeID != srcText.ID ||
		cfgOrdAfter.References[0].Role != "reference" ||
		cfgOrdAfter.References[1].Kind != "independent_asset" ||
		cfgOrdAfter.References[1].Role != "first_frame" {
		t.Fatalf("ordered refs after cross-kind rewire = %#v", cfgOrdAfter.References)
	}
	if records[0].BeforeRole != "first_frame" || records[0].AfterRole != "reference" || records[0].BeforeSlotIndex != 0 {
		t.Fatalf("cross-kind record = %#v", records[0])
	}

	// 零改接零写库：text -> video 对 first-last-frame 不兼容
	revBeforeZero := requireConfigRevision(t, ctx, f.nodes, dstOrdered.ID)
	updatedBeforeZero := requireProjectUpdatedAt(t, ctx, f.store, "project")
	zeroEvents := 0
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.NodeResource {
			zeroEvents++
		}
	})
	defer unsub()
	zeroRes, err := f.nodes.RewireNodeReferences(ctx, srcText.ID, srcVideo.ID)
	if err != nil {
		t.Fatal(err)
	}
	if zeroRes.RewiredTargetIDs == nil || len(zeroRes.RewiredTargetIDs) != 0 ||
		len(zeroRes.SkippedTargets) != 1 || zeroRes.SkippedTargets[0].TargetNodeID != dstOrdered.ID ||
		zeroRes.SkippedTargets[0].Reason != node.RewireSkipIncompatibleSlot ||
		requireConfigRevision(t, ctx, f.nodes, dstOrdered.ID) != revBeforeZero ||
		requireProjectUpdatedAt(t, ctx, f.store, "project") != updatedBeforeZero ||
		zeroEvents != 0 {
		t.Fatalf("expected zero-write skip, got %#v events=%d", zeroRes, zeroEvents)
	}
	// 原边完好保留
	requireNodeReferenceOrder(t, ctx, f.nodes, dstOrdered.ID, []string{srcText.ID})
}

func TestRestoreRewiredNodeReferencesGuardsIncompatibleSourceAndOrderedImages(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	insertProjectRow(t, ctx, f.store, "project", 3000)

	srcImage := f.createNode(t, "image")
	srcText := f.createNode(t, "text")

	// 目标 1：text-to-video 自由连线挂 imageA，跨类型改接到 textB 后再无损回放回 imageA
	dstFree := f.createNode(t, "video")
	cfgFree, _ := f.nodes.GetNodeConfig(ctx, dstFree.ID)
	cfgFree.InputMode = "text-to-video"
	if _, err := f.nodes.SaveNodeConfig(ctx, dstFree.ID, cfgFree); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcImage.ID, dstFree.ID); err != nil {
		t.Fatal(err)
	}
	cfgFree, _ = f.nodes.GetNodeConfig(ctx, dstFree.ID)
	freeSlotID := cfgFree.References[0].ID

	// 目标 2：first-last-frame 混排 [imageA, independentImg]，改接到 textB 后人工调换顺序，再回放检查无重复 first_frame
	dstOrdered := f.createNode(t, "video")
	indImg := f.importImage(t, "keep.png")
	if err := f.nodes.AddNodeReference(ctx, srcImage.ID, dstOrdered.ID); err != nil {
		t.Fatal(err)
	}
	cfgOrd, _ := f.nodes.GetNodeConfig(ctx, dstOrdered.ID)
	cfgOrd.InputMode = "first-last-frame"
	cfgOrd.References = append(cfgOrd.References, node.ReferenceSlot{Kind: "independent_asset", AssetID: indImg.ID, Role: "last_frame"})
	cfgOrd, err := f.nodes.SaveNodeConfig(ctx, dstOrdered.ID, cfgOrd)
	if err != nil {
		t.Fatal(err)
	}
	ordSlotID := cfgOrd.References[0].ID

	// 目标 3（将删除）、目标 4（SlotID 漂移）、目标 5（已存在反向重复边）
	dstDeleted := f.createNode(t, "video")
	dstSlotDrifted := f.createNode(t, "video")
	dstReverseDup := f.createNode(t, "video")
	for _, dst := range []string{dstDeleted.ID, dstSlotDrifted.ID, dstReverseDup.ID} {
		cfg, _ := f.nodes.GetNodeConfig(ctx, dst)
		cfg.InputMode = "omni-reference"
		if _, err := f.nodes.SaveNodeConfig(ctx, dst, cfg); err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(ctx, srcImage.ID, dst); err != nil {
			t.Fatal(err)
		}
	}

	// 前向跨类型改接 imageA -> textB
	_, resFwd, records, err := f.nodes.RewireNodeReferencesCaptured(ctx, srcImage.ID, srcText.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(resFwd.RewiredTargetIDs) != 5 || len(records) != 5 {
		t.Fatalf("forward rewire = %#v records=%d", resFwd, len(records))
	}

	// 接收源已删：返回 SourceUnavailable 且零写库
	missingRes, err := f.nodes.RestoreRewiredNodeReferences(ctx, node.RestoreRewiredNodeReferencesRequest{
		CurrentSourceID: srcText.ID,
		RestoreSourceID: "deleted-source",
		Records:         records,
	})
	if err != nil || !missingRes.SourceUnavailable || len(missingRes.AppliedRecords) != 0 || missingRes.SkippedCount != 5 {
		t.Fatalf("missing restore source = %#v err=%v", missingRes, err)
	}

	// 全部目标已删：返回 AllTargetsGone
	goneRes, err := f.nodes.RestoreRewiredNodeReferences(ctx, node.RestoreRewiredNodeReferencesRequest{
		CurrentSourceID: srcText.ID,
		RestoreSourceID: srcImage.ID,
		Records:         []node.RewiredReferenceRecord{{TargetNodeID: "gone-1", SlotID: "s1", BeforeRole: "reference"}},
	})
	if err != nil || !goneRes.AllTargetsGone || len(goneRes.AppliedRecords) != 0 || goneRes.SkippedCount != 1 {
		t.Fatalf("all targets gone = %#v err=%v", goneRes, err)
	}

	// 对 dstOrdered 重排槽位：[independentImg, textB]
	cfgOrdNow, _ := f.nodes.GetNodeConfig(ctx, dstOrdered.ID)
	reordered := []node.ReferenceSlot{cfgOrdNow.References[1], cfgOrdNow.References[0]}
	revOrd := cfgOrdNow.Revision
	if _, err := f.nodes.UpdateNodeConfig(ctx, dstOrdered.ID, node.NodeConfigPatch{
		ExpectedRevision: &revOrd,
		References:       &reordered,
	}); err != nil {
		t.Fatal(err)
	}

	// 制造 3 种漂移
	if err := f.nodes.DeleteNodeForTest(ctx, dstDeleted.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.RemoveNodeReference(ctx, srcText.ID, dstSlotDrifted.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcText.ID, dstSlotDrifted.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcImage.ID, dstReverseDup.ID); err != nil {
		t.Fatal(err)
	}

	// 活跃任务锁下回放
	insertActiveTaskLock(t, ctx, f.store, "project", srcImage.ID, "lock-restore-a")
	insertActiveTaskLock(t, ctx, f.store, "project", dstFree.ID, "lock-restore-free")

	events := []string{}
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.NodeResource && change.Kind == "updated" {
			events = append(events, change.ID)
		}
	})
	defer unsub()

	restored, err := f.nodes.RestoreRewiredNodeReferences(ctx, node.RestoreRewiredNodeReferencesRequest{
		CurrentSourceID: srcText.ID,
		RestoreSourceID: srcImage.ID,
		Records:         records,
	})
	if err != nil {
		t.Fatal(err)
	}
	if restored.SourceUnavailable || restored.AllTargetsGone || restored.SkippedCount != 3 || len(restored.AppliedRecords) != 2 {
		t.Fatalf("restore result = %#v", restored)
	}
	assertIDsEqual(t, "restored events", events, []string{dstFree.ID, dstOrdered.ID})

	// dstFree 无损恢复不兼容旧源 imageA 与原 SlotID
	cfgFreeRestored, _ := f.nodes.GetNodeConfig(ctx, dstFree.ID)
	if len(cfgFreeRestored.References) != 1 ||
		cfgFreeRestored.References[0].ID != freeSlotID ||
		cfgFreeRestored.References[0].SourceNodeID != srcImage.ID {
		t.Fatalf("dstFree after restore = %#v", cfgFreeRestored.References)
	}
	// dstOrdered 在重排后恢复：保留原 ordSlotID 在索引 1，专职有序图片角色规范化为 [first_frame, last_frame]
	cfgOrdRestored, _ := f.nodes.GetNodeConfig(ctx, dstOrdered.ID)
	if len(cfgOrdRestored.References) != 2 ||
		cfgOrdRestored.References[0].Kind != "independent_asset" ||
		cfgOrdRestored.References[0].Role != "first_frame" ||
		cfgOrdRestored.References[1].ID != ordSlotID ||
		cfgOrdRestored.References[1].SourceNodeID != srcImage.ID ||
		cfgOrdRestored.References[1].Role != "last_frame" {
		t.Fatalf("dstOrdered after restore = %#v", cfgOrdRestored.References)
	}
	// 漂移目标原边均未受损
	requireNodeReferenceOrder(t, ctx, f.nodes, dstSlotDrifted.ID, []string{srcText.ID})
	requireNodeReferenceOrder(t, ctx, f.nodes, dstReverseDup.ID, []string{srcText.ID, srcImage.ID})
}

func TestRewireMultiTargetRollsBackAtomicallyOnConfigUpdateFailure(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	insertProjectRow(t, ctx, f.store, "project", 4000)

	srcA := f.createNode(t, "image")
	srcB := f.createNode(t, "image")
	dst1 := f.createNode(t, "image")
	dst2 := f.createNode(t, "image")
	for _, dstID := range []string{dst1.ID, dst2.ID} {
		if err := f.nodes.AddNodeReference(ctx, srcA.ID, dstID); err != nil {
			t.Fatal(err)
		}
	}
	// loadRewireSnapshot 按 t.id 升序排列，对字典序靠后的第二个目标注入配置更新失败
	ordered := []string{dst1.ID, dst2.ID}
	slices.Sort(ordered)
	firstID, secondID := ordered[0], ordered[1]

	revFirstBefore := requireConfigRevision(t, ctx, f.nodes, firstID)
	revSecondBefore := requireConfigRevision(t, ctx, f.nodes, secondID)
	updatedBefore := requireProjectUpdatedAt(t, ctx, f.store, "project")

	if _, err := f.store.Transaction(ctx, []sqlite.Statement{{
		SQL: `CREATE TRIGGER trg_fail_second_rewire_config
			BEFORE UPDATE ON node_config
			WHEN NEW.node_id = '` + secondID + `'
			BEGIN SELECT RAISE(ABORT, 'injected rewire config failure'); END`,
	}}); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := f.store.Transaction(ctx, []sqlite.Statement{
			{SQL: "DROP TRIGGER IF EXISTS trg_fail_second_rewire_config"},
		}); err != nil {
			t.Errorf("drop rewire failure trigger: %v", err)
		}
	}()

	events := []string{}
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.NodeResource && change.Kind == "updated" {
			events = append(events, change.ID)
		}
	})
	defer unsub()

	_, err := f.nodes.RewireNodeReferences(ctx, srcA.ID, srcB.ID)
	if err == nil || !strings.Contains(err.Error(), "injected rewire config failure") {
		t.Fatalf("rewire err = %v, want injected trigger failure", err)
	}

	requireNodeReferenceOrder(t, ctx, f.nodes, firstID, []string{srcA.ID})
	requireNodeReferenceOrder(t, ctx, f.nodes, secondID, []string{srcA.ID})
	if requireConfigRevision(t, ctx, f.nodes, firstID) != revFirstBefore ||
		requireConfigRevision(t, ctx, f.nodes, secondID) != revSecondBefore {
		t.Fatalf("config revision mutated after rollback")
	}
	if got := requireProjectUpdatedAt(t, ctx, f.store, "project"); got != updatedBefore {
		t.Fatalf("project updated_at changed from %d to %d after rollback", updatedBefore, got)
	}
	if len(events) != 0 {
		t.Fatalf("unexpected updated events after rollback: %v", events)
	}
}

func TestRewireCrossKindCountsDesignSheetQuota(t *testing.T) {
	t.Parallel()
	f, sheets := newDesignSheetFixture(t)
	ctx := f.ctx
	insertProjectRow(t, ctx, f.store, "project", 5000)

	items := make([]node.DesignSheetMediaItem, 16)
	for index := range items {
		id := fmt.Sprintf("img-%d", index)
		items[index] = makeDesignSheetMediaItem(id, index, "image", id+".png", "blob-"+id, "image/png")
	}
	sheets.put(node.DesignSheetData{
		ID: "ds-16-images", Scope: "project", ProjectID: "project", Name: "满额图卡", Items: items,
	})

	srcText := f.createNode(t, "text")
	srcImage := f.createNode(t, "image")
	dstOmni := f.createNode(t, "video")

	cfg, err := f.nodes.GetNodeConfig(ctx, dstOmni.ID)
	if err != nil {
		t.Fatal(err)
	}
	cfg.InputMode = "omni-reference"
	cfg.References = []node.ReferenceSlot{{Kind: "design_sheet", DesignSheetID: "ds-16-images", Role: "reference"}}
	if _, err := f.nodes.SaveNodeConfig(ctx, dstOmni.ID, cfg); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, srcText.ID, dstOmni.ID); err != nil {
		t.Fatal(err)
	}

	preview, err := f.nodes.PreviewRewireNodeReferences(ctx, srcText.ID)
	if err != nil {
		t.Fatal(err)
	}
	assertIDsEqual(t, "compatible[text]", preview.CompatibleTargetIDsByKind["text"], []string{dstOmni.ID})
	assertIDsEqual(t, "compatible[image]", preview.CompatibleTargetIDsByKind["image"], []string{})

	rewireRes, err := f.nodes.RewireNodeReferences(ctx, srcText.ID, srcImage.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rewireRes.RewiredTargetIDs) != 0 ||
		len(rewireRes.SkippedTargets) != 1 ||
		rewireRes.SkippedTargets[0].TargetNodeID != dstOmni.ID ||
		rewireRes.SkippedTargets[0].Reason != node.RewireSkipIncompatibleSlot {
		t.Fatalf("expected incompatible_slot skip when design sheet fills image quota, got %#v", rewireRes)
	}
	requireNodeReferenceOrder(t, ctx, f.nodes, dstOmni.ID, []string{srcText.ID})
}
