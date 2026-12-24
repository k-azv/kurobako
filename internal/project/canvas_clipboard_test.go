package project_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func assertProjectAppError(t *testing.T, err error, want string) {
	t.Helper()
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != want {
		t.Fatalf("err = %v, want AppError code %q", err, want)
	}
}

func TestCanvasClipboardCopyPasteSnapshotSemanticsAndEdges(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)

	// 节点：extSrc (选区外公共上游) -> srcA (选区内图片，有任务锁与历史版本) -> srcB (选区内视频) -> extDst (选区外下游，不应被改写)
	// 以及 srcText (选区内非空文本) 与 srcEmpty (选区内空节点)
	extSrc := rf.createNode(t, "image", -200, 0)
	extSrcAsset := rf.importPNG(t, rf.projectID, "ext.png", 8, 8)
	if _, err := rf.nodes.SetNodeContent(rf.ctx, extSrc.Node.ID, extSrcAsset.ID); err != nil {
		t.Fatal(err)
	}

	srcA := rf.createNode(t, "image", 10, 20)
	srcAAsset := rf.importPNG(t, rf.projectID, "hero.png", 10, 20) // 1:2 竖图，测试 SQLite displaySize aspect ratio
	if _, err := rf.nodes.SetNodeContent(rf.ctx, srcA.Node.ID, srcAAsset.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := rf.nodes.RenameNode(rf.ctx, srcA.Node.ID, "主镜头"); err != nil {
		t.Fatal(err)
	}
	if err := rf.projects.UpdateNodeLayout(rf.ctx, rf.projectID, project.NodeLayoutUpdate{
		ID: srcA.Node.ID, X: 10, Y: 20, Width: 320, Height: 640,
	}); err != nil {
		t.Fatal(err)
	}
	// 写入历史版本与选用版本，副本必须归零
	rf.insertVersion(t, srcA.Node.ID, "ver-a-1", 1, srcAAsset.ID, "")
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL:  "UPDATE nodes SET selected_version_id='ver-a-1', next_version_number=2 WHERE id=?",
		Args: []any{srcA.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	// 写入未终结任务锁，复制必须放行
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('copy-lock',?,?,'image','running','p','m','reference',1,1)`,
		Args: []any{rf.projectID, srcA.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	srcB := rf.createNode(t, "video", 400, 100)
	if _, err := rf.nodes.RenameNode(rf.ctx, srcB.Node.ID, "合成"); err != nil {
		t.Fatal(err)
	}
	extDst := rf.createNode(t, "video", 800, 100)
	srcText := rf.createNode(t, "text", 10, 800)
	if _, err := rf.nodes.UpdateTextNodeBody(rf.ctx, srcText.Node.ID, "冻结剧本"); err != nil {
		t.Fatal(err)
	}
	srcEmpty := rf.createNode(t, "audio", 400, 800)

	// 调整 z_index 确保相对顺序为 srcB < srcA < srcText < srcEmpty
	if err := rf.projects.UpdateNodePositions(rf.ctx, rf.projectID, []project.Position{
		{ID: srcB.Node.ID, X: 400, Y: 100, ZIndex: 5},
		{ID: srcA.Node.ID, X: 10, Y: 20, ZIndex: 10},
		{ID: srcText.Node.ID, X: 10, Y: 800, ZIndex: 20},
		{ID: srcEmpty.Node.ID, X: 400, Y: 800, ZIndex: 30},
	}); err != nil {
		t.Fatal(err)
	}

	if err := rf.nodes.AddNodeReference(rf.ctx, extSrc.Node.ID, srcA.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := rf.nodes.AddNodeReference(rf.ctx, srcA.Node.ID, srcB.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := rf.nodes.AddNodeReference(rf.ctx, srcB.Node.ID, extDst.Node.ID); err != nil {
		t.Fatal(err)
	}
	extDstBefore, err := rf.nodes.GetNode(rf.ctx, extDst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}

	copied, err := rf.projects.CopyCanvasSelection(rf.ctx, rf.projectID, []string{
		srcEmpty.Node.ID, srcA.Node.ID, srcB.Node.ID, srcText.Node.ID, srcA.Node.ID,
	})
	if err != nil {
		t.Fatalf("CopyCanvasSelection: %v", err)
	}
	if copied.Token == "" || copied.NodeCount != 4 || copied.PrimaryNodeName != "合成" {
		t.Fatalf("copied metadata = %+v, want 4 nodes ordered by z_index (primary=合成)", copied)
	}
	if copied.Bounds.X != 10 || copied.Bounds.Y != 20 {
		t.Fatalf("copied bounds origin = %+v, want (10,20)", copied.Bounds)
	}

	// 复制后修改源文本与源节点位置，不应影响冻结快照
	if _, err := rf.nodes.UpdateTextNodeBody(rf.ctx, srcText.Node.ID, "修改后源剧本"); err != nil {
		t.Fatal(err)
	}
	if err := rf.projects.UpdateNodePositions(rf.ctx, rf.projectID, []project.Position{
		{ID: srcA.Node.ID, X: 999, Y: 999, ZIndex: 99},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='succeeded' WHERE id='copy-lock'",
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := rf.nodes.RenameNode(rf.ctx, srcA.Node.ID, "改名后源镜头"); err != nil {
		t.Fatal(err)
	}

	chg := testkit.NewChangeRecorder(t, rf.changes)
	pasted, err := rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 36, OffsetY: 36,
	})
	if err != nil {
		t.Fatalf("PasteCanvasClipboard: %v", err)
	}
	if len(pasted.Nodes) != 4 || pasted.SkippedNodeCount != 0 || pasted.SkippedAssetCount != 0 || pasted.SkippedReferenceCount != 0 {
		t.Fatalf("pasted = %+v", pasted)
	}

	// 验证 z_index 顺序与顶层递增，且源节点持久化宽高保持
	if pasted.Nodes[0].Node.Name != "合成 副本" ||
		pasted.Nodes[1].Node.Name != "主镜头 副本" ||
		pasted.Nodes[2].Node.Type != "text" ||
		pasted.Nodes[3].Node.Type != "audio" {
		t.Fatalf("pasted order/names = %+v", []string{
			pasted.Nodes[0].Node.Name, pasted.Nodes[1].Node.Name, pasted.Nodes[2].Node.Name, pasted.Nodes[3].Node.Name,
		})
	}
	for i := 1; i < len(pasted.Nodes); i++ {
		if pasted.Nodes[i].ZIndex <= pasted.Nodes[i-1].ZIndex {
			t.Fatalf("z_index not strictly ascending: %+v", pasted.Nodes)
		}
	}
	copyB, copyA, copyText, copyEmpty := pasted.Nodes[0], pasted.Nodes[1], pasted.Nodes[2], pasted.Nodes[3]
	if copyA.ZIndex <= 99 {
		t.Fatalf("pasted nodes should sit above current max z_index 99, got %d", copyA.ZIndex)
	}
	if copyA.X != 46 || copyA.Y != 56 || copyA.Width != 320 || copyA.Height != 640 {
		t.Fatalf("copyA layout = %+v", copyA)
	}
	if copyA.Node.CurrentAssetID != srcAAsset.ID || copyA.Node.SelectedVersionID != "" ||
		copyA.Node.NextVersionNumber != 1 || copyA.Node.VersionCount != 0 || !copyA.Node.TypeLocked {
		t.Fatalf("copyA node baseline = %+v", copyA.Node)
	}
	if copyText.Node.TextBody != "冻结剧本" || copyText.Node.CurrentAssetID == srcText.Node.CurrentAssetID {
		t.Fatalf("copyText did not preserve frozen independent body: %+v", copyText.Node)
	}
	if copyEmpty.Node.CurrentAssetID != "" || copyEmpty.Node.TypeLocked {
		t.Fatalf("copyEmpty should remain empty unlocked: %+v", copyEmpty.Node)
	}

	// 验证跨界入边保留、内部边重映射、跨界出边未篡改下游
	loadedCopyA, err := rf.nodes.GetNode(rf.ctx, copyA.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(loadedCopyA.NodeReferences) != 1 || loadedCopyA.NodeReferences[0].SourceNodeID != extSrc.Node.ID {
		t.Fatalf("copyA refs = %+v, want cross-boundary edge from extSrc", loadedCopyA.NodeReferences)
	}
	loadedCopyB, err := rf.nodes.GetNode(rf.ctx, copyB.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(loadedCopyB.NodeReferences) != 1 || loadedCopyB.NodeReferences[0].SourceNodeID != copyA.Node.ID {
		t.Fatalf("copyB refs = %+v, want internal edge from copyA", loadedCopyB.NodeReferences)
	}
	extDstAfter, err := rf.nodes.GetNode(rf.ctx, extDst.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(extDstAfter.NodeReferences) != len(extDstBefore.NodeReferences) ||
		extDstAfter.Config.Revision != extDstBefore.Config.Revision {
		t.Fatalf("external downstream node mutated: before=%+v after=%+v", extDstBefore, extDstAfter)
	}

	// 事件不得包含未改动的源节点
	for _, ev := range chg.Snapshot() {
		if ev.Resource == platform.NodeResource && (ev.ID == srcA.Node.ID || ev.ID == srcB.Node.ID || ev.ID == extDst.Node.ID) {
			t.Fatalf("unexpected change event for untouched source node: %+v", ev)
		}
	}

	// 再次粘贴同快照应基于原名递增，不叠套副本后缀
	pasted2, err := rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 72, OffsetY: 72,
	})
	if err != nil {
		t.Fatalf("second paste: %v", err)
	}
	if pasted2.Nodes[1].Node.Name != "主镜头 副本 2" {
		t.Fatalf("second paste copyA name = %q, want %q", pasted2.Nodes[1].Node.Name, "主镜头 副本 2")
	}

	// 副本立即可编辑，不受源节点旧任务影响
	if _, err := rf.nodes.RenameNode(rf.ctx, copyA.Node.ID, "独立重命名"); err != nil {
		t.Fatalf("rename copied node: %v", err)
	}

	testkit.AssertForeignKeys(t, rf.store)
}

func TestCanvasClipboardCenterAnchorAfterPartialSkipAndAllSkippedGuard(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)

	// 两个节点相距很远：live 在 (0,0) 200x100，dead 在 (1000,0) 200x100
	live := rf.createNode(t, "image", 0, 0)
	liveAsset := rf.importPNG(t, rf.projectID, "live.png", 200, 100)
	if _, err := rf.nodes.SetNodeContent(rf.ctx, live.Node.ID, liveAsset.ID); err != nil {
		t.Fatal(err)
	}
	if err := rf.projects.UpdateNodeLayout(rf.ctx, rf.projectID, project.NodeLayoutUpdate{
		ID: live.Node.ID, X: 0, Y: 0, Width: 200, Height: 100,
	}); err != nil {
		t.Fatal(err)
	}
	dead := rf.createNode(t, "image", 1000, 0)
	deadAsset := rf.importPNG(t, rf.projectID, "dead.png", 200, 100)
	if _, err := rf.nodes.SetNodeContent(rf.ctx, dead.Node.ID, deadAsset.ID); err != nil {
		t.Fatal(err)
	}
	if err := rf.projects.UpdateNodeLayout(rf.ctx, rf.projectID, project.NodeLayoutUpdate{
		ID: dead.Node.ID, X: 1000, Y: 0, Width: 200, Height: 100,
	}); err != nil {
		t.Fatal(err)
	}
	if err := rf.nodes.AddNodeReference(rf.ctx, dead.Node.ID, live.Node.ID); err != nil {
		t.Fatal(err)
	}

	copied, err := rf.projects.CopyCanvasSelection(rf.ctx, rf.projectID, []string{live.Node.ID, dead.Node.ID})
	if err != nil {
		t.Fatal(err)
	}

	// 删除 dead 节点后永久删除 deadAsset，模拟复制后主素材消失
	if err := rf.projects.DeleteCanvasNodes(rf.ctx, rf.projectID, []string{dead.Node.ID}); err != nil {
		t.Fatal(err)
	}
	rf.deleteAsset(t, deadAsset.ID)

	// 中心锚定到 (500, 300) 并传前端 DisplaySizes，live 渲染高度设为 300 => 中心应落在 (500,300)，左上角为 (400,150)
	pasted, err := rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, copied.Token, "Copy", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementCenter, AnchorX: 500, AnchorY: 300, OffsetX: 0, OffsetY: 0,
		DisplaySizes: map[string]project.CanvasNodeSize{
			live.Node.ID: {Width: 200, Height: 300},
			dead.Node.ID: {Width: 200, Height: 100},
		},
	})
	if err != nil {
		t.Fatalf("partial center paste: %v", err)
	}
	if len(pasted.Nodes) != 1 || pasted.SkippedNodeCount != 1 || pasted.SkippedAssetCount != 1 || pasted.SkippedReferenceCount != 1 {
		t.Fatalf("partial center paste result = %+v", pasted)
	}
	got := pasted.Nodes[0]
	if math.Abs(got.X-400) > 0.01 || math.Abs(got.Y-150) > 0.01 {
		t.Fatalf("surviving node not centered at (500,300): got (%v,%v), want (400,150)", got.X, got.Y)
	}

	// 再删除 liveAsset（先移除所有引用节点）后再次粘贴 => 全跳过返回 ErrRestoreMediaDeleted 且零写库零事件
	if err := rf.projects.DeleteCanvasNodes(rf.ctx, rf.projectID, []string{live.Node.ID, got.Node.ID}); err != nil {
		t.Fatal(err)
	}
	rf.deleteAsset(t, liveAsset.ID)

	beforeProj, _ := rf.projects.GetProject(rf.ctx, rf.projectID)
	chg := testkit.NewChangeRecorder(t, rf.changes)
	_, err = rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, copied.Token, "Copy", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 36, OffsetY: 36,
	})
	if !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("all-skipped paste err = %v, want ErrRestoreMediaDeleted", err)
	}
	afterProj, _ := rf.projects.GetProject(rf.ctx, rf.projectID)
	if afterProj.UpdatedAt != beforeProj.UpdatedAt || len(chg.Snapshot()) != 0 {
		t.Fatalf("all-skipped paste mutated updated_at or emitted events: %v -> %v, events=%+v",
			beforeProj.UpdatedAt, afterProj.UpdatedAt, chg.Snapshot())
	}
}

func TestCanvasClipboardValidationDuplicateAndDeletionCleanup(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)
	otherProj, err := rf.projects.CreateProject(rf.ctx, "其他项目")
	if err != nil {
		t.Fatal(err)
	}
	n := rf.createNode(t, "image", 10, 20)
	copied, err := rf.projects.CopyCanvasSelection(rf.ctx, rf.projectID, []string{n.Node.ID})
	if err != nil {
		t.Fatal(err)
	}

	// 跨项目与无效/空令牌拒绝
	_, err = rf.projects.PasteCanvasClipboard(rf.ctx, otherProj.ID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 10, OffsetY: 10,
	})
	assertProjectAppError(t, err, "clipboard_empty_or_expired")
	_, err = rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, "wrong-token", "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 10, OffsetY: 10,
	})
	assertProjectAppError(t, err, "clipboard_empty_or_expired")

	// 非有限参数与非法尺寸拒绝
	_, err = rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementCenter, AnchorX: math.NaN(), AnchorY: 0,
	})
	assertProjectAppError(t, err, "invalid_canvas_position")
	_, err = rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 0, OffsetY: 0,
		DisplaySizes: map[string]project.CanvasNodeSize{n.Node.ID: {Width: -10, Height: 100}},
	})
	assertProjectAppError(t, err, "invalid_canvas_layout")

	// DuplicateCanvasSelection 不覆写内存剪贴板
	dup, err := rf.projects.DuplicateCanvasSelection(rf.ctx, rf.projectID, []string{n.Node.ID}, "副本", 36, 36)
	if err != nil || len(dup.Nodes) != 1 || dup.Nodes[0].X != 46 || dup.Nodes[0].Y != 56 {
		t.Fatalf("DuplicateCanvasSelection = %+v, err=%v", dup, err)
	}
	stillValid, err := rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 12, OffsetY: 12,
	})
	if err != nil || len(stillValid.Nodes) != 1 || stillValid.Nodes[0].X != 22 {
		t.Fatalf("original clipboard token was corrupted by duplicate: %+v, err=%v", stillValid, err)
	}

	// ClearCanvasClipboard 清空指定项目且不影响其他项目
	otherNode, err := rf.projects.CreateCanvasNode(rf.ctx, otherProj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	otherCopy, err := rf.projects.CopyCanvasSelection(rf.ctx, otherProj.ID, []string{otherNode.Node.ID})
	if err != nil {
		t.Fatal(err)
	}
	rf.projects.ClearCanvasClipboard(rf.projectID)
	_, err = rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset,
	})
	assertProjectAppError(t, err, "clipboard_empty_or_expired")
	if _, err := rf.projects.PasteCanvasClipboard(rf.ctx, otherProj.ID, otherCopy.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset,
	}); err != nil {
		t.Fatalf("clearing one project cleared another: %v", err)
	}

	// DeleteProject 即使在回收失败 (ErrProjectReclaimFailed) 路径也必须清空该项目剪贴板
	reclaimErr := errors.New("reclaim boom")
	delProjSvc := project.New(rf.store, rf.changes, project.Dependencies{
		Nodes:    rf.nodes,
		Deletion: stubReclaimFailDeletion{err: reclaimErr},
	})
	delProj, err := delProjSvc.CreateProject(rf.ctx, "待删项目")
	if err != nil {
		t.Fatal(err)
	}
	dn, err := delProjSvc.CreateCanvasNode(rf.ctx, delProj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dc, err := delProjSvc.CopyCanvasSelection(rf.ctx, delProj.ID, []string{dn.Node.ID})
	if err != nil {
		t.Fatal(err)
	}
	if err := delProjSvc.DeleteProject(rf.ctx, delProj.ID); !errors.Is(err, project.ErrProjectReclaimFailed) {
		t.Fatalf("DeleteProject err = %v, want ErrProjectReclaimFailed", err)
	}
	_, err = delProjSvc.PasteCanvasClipboard(rf.ctx, delProj.ID, dc.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset,
	})
	assertProjectAppError(t, err, "clipboard_empty_or_expired")
}

type stubReclaimFailDeletion struct{ err error }

func (stubReclaimFailDeletion) HasNonTerminalTasks(context.Context, string) (bool, error) {
	return false, nil
}
func (stubReclaimFailDeletion) PrepareCleanup(context.Context, string) (project.CleanupPlan, error) {
	return project.CleanupPlan{}, nil
}
func (d stubReclaimFailDeletion) ReclaimBlobs(context.Context, string, []string, []string) error {
	return d.err
}

// 验证单条 UNION ALL 快照读在并发跨表写入下无撕裂读（节点名、配置 prompt 与引用源必须始终属于同一代际）
func TestCopyCanvasSelectionSingleSQLSnapshotConsistency(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)
	src1 := rf.createNode(t, "image", 0, 0)
	src2 := rf.createNode(t, "image", 200, 0)
	dst := rf.createNode(t, "video", 400, 0)

	stop := make(chan struct{})
	writerErrCh := make(chan error, 1)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for gen := 1; gen <= 60; gen++ {
			select {
			case <-stop:
				return
			default:
			}
			activeSrc := src1.Node.ID
			if gen%2 == 0 {
				activeSrc = src2.Node.ID
			}
			label := fmt.Sprintf("gen-%d", gen)
			rawCfg, _ := json.Marshal(map[string]any{
				"provider_id": "p", "model_id": "m", "input_mode": "reference",
				"prompt": []generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: label}},
				"params": map[string]string{},
				"references": []node.ReferenceSlot{{
					ID: "slot-" + label, Kind: "node_reference", SourceNodeID: activeSrc, Role: "reference",
				}},
			})
			if err := rf.store.WithWrite(rf.ctx, func(ctx context.Context) error {
				_, err := rf.store.Transaction(ctx, []sqlite.Statement{
					{SQL: "UPDATE nodes SET name=? WHERE id=?", Args: []any{label, dst.Node.ID}},
					{SQL: "INSERT INTO node_config(node_id,config,revision) VALUES(?,?,?) ON CONFLICT(node_id) DO UPDATE SET config=excluded.config,revision=excluded.revision", Args: []any{dst.Node.ID, string(rawCfg), gen}},
					{SQL: "DELETE FROM node_references WHERE target_node_id=?", Args: []any{dst.Node.ID}},
					{SQL: "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)", Args: []any{activeSrc, dst.Node.ID}},
				})
				return err
			}); err != nil {
				writerErrCh <- err
				return
			}
		}
	}()

	for i := 0; i < 40; i++ {
		copied, err := rf.projects.CopyCanvasSelection(rf.ctx, rf.projectID, []string{dst.Node.ID})
		if err != nil {
			close(stop)
			wg.Wait()
			t.Fatalf("concurrent copy %d: %v", i, err)
		}
		if copied.PrimaryNodeName == "" {
			continue
		}
		pasted, err := rf.projects.PasteCanvasClipboard(rf.ctx, rf.projectID, copied.Token, "副本", project.CanvasPastePlacement{
			Mode: project.CanvasPastePlacementOffset, OffsetX: float64(i * 4), OffsetY: 0,
		})
		if err != nil {
			close(stop)
			wg.Wait()
			t.Fatalf("concurrent paste %d: %v", i, err)
		}
		loaded, err := rf.nodes.GetNode(rf.ctx, pasted.Nodes[0].Node.ID)
		if err != nil {
			close(stop)
			wg.Wait()
			t.Fatal(err)
		}
		if loaded.Config != nil && len(loaded.Config.Prompt) == 1 {
			genLabel := loaded.Config.Prompt[0].Text
			var genNum int
			if _, scanErr := fmt.Sscanf(genLabel, "gen-%d", &genNum); scanErr == nil {
				wantSrc := src1.Node.ID
				if genNum%2 == 0 {
					wantSrc = src2.Node.ID
				}
				if !strings.HasPrefix(loaded.Name, genLabel+" 副本") ||
					len(loaded.NodeReferences) != 1 || loaded.NodeReferences[0].SourceNodeID != wantSrc {
					close(stop)
					wg.Wait()
					t.Fatalf("torn snapshot detected: name=%q prompt=%q refs=%+v wantSrc=%s", loaded.Name, genLabel, loaded.NodeReferences, wantSrc)
				}
			}
		}
	}
	close(stop)
	wg.Wait()
	select {
	case err := <-writerErrCh:
		t.Fatalf("concurrent writer failed: %v", err)
	default:
	}
}

func TestDeleteCreatedCanvasNodesGuardsAndAtomicDeletion(t *testing.T) {
	t.Parallel()
	rf := newRestoreFixture(t)
	n1 := rf.createNode(t, "image", 0, 0)
	n2 := rf.createNode(t, "image", 240, 0)
	if err := rf.nodes.AddNodeReference(rf.ctx, n1.Node.ID, n2.Node.ID); err != nil {
		t.Fatal(err)
	}

	// 全空 => targets_unavailable
	_, reason, err := rf.projects.DeleteCreatedCanvasNodes(rf.ctx, rf.projectID, []string{"missing-1"})
	if err != nil || reason != project.RedoDeleteSkipTargetsUnavailable {
		t.Fatalf("missing targets = (%q, %v)", reason, err)
	}

	// 任一节点锁定 => ErrNodeLocked 且零删除
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('del-lock',?,?,'image','queued','p','m','reference',1,1)`,
		Args: []any{rf.projectID, n2.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	_, reason, err = rf.projects.DeleteCreatedCanvasNodes(rf.ctx, rf.projectID, []string{n1.Node.ID, n2.Node.ID})
	if !errors.Is(err, generation.ErrNodeLocked) || reason != "" {
		t.Fatalf("locked delete = (%q, %v), want ErrNodeLocked", reason, err)
	}
	if _, err := rf.nodes.GetNode(rf.ctx, n1.Node.ID); err != nil {
		t.Fatalf("n1 was deleted despite n2 lock: %v", err)
	}

	// 解锁后 n2 已有成功任务 => has_outputs 整批跳过且零删除
	if _, err := rf.store.Transaction(rf.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='succeeded' WHERE id='del-lock'",
	}}); err != nil {
		t.Fatal(err)
	}
	_, reason, err = rf.projects.DeleteCreatedCanvasNodes(rf.ctx, rf.projectID, []string{n1.Node.ID, n2.Node.ID})
	if err != nil || reason != project.RedoDeleteSkipNewOutputs {
		t.Fatalf("has_outputs delete = (%q, %v), want has_outputs", reason, err)
	}
	if _, err := rf.nodes.GetNode(rf.ctx, n1.Node.ID); err != nil {
		t.Fatalf("n1 was deleted despite n2 output: %v", err)
	}

	// 无锁无成果批次 => 原子删除并返回完整快照
	a := rf.createNode(t, "image", 0, 300)
	b := rf.createNode(t, "image", 240, 300)
	if err := rf.nodes.AddNodeReference(rf.ctx, a.Node.ID, b.Node.ID); err != nil {
		t.Fatal(err)
	}
	chg := testkit.NewChangeRecorder(t, rf.changes)
	snap, reason, err := rf.projects.DeleteCreatedCanvasNodes(rf.ctx, rf.projectID, []string{a.Node.ID, b.Node.ID})
	if err != nil || reason != "" || len(snap.Nodes) != 2 || len(snap.References) != 1 {
		t.Fatalf("delete created batch = (%+v, %q, %v)", snap, reason, err)
	}
	if len(chg.Snapshot()) == 0 {
		t.Fatal("expected change events after batch delete")
	}
	if _, err := rf.nodes.GetNode(rf.ctx, a.Node.ID); err == nil {
		t.Fatal("a survived batch delete")
	}
}
