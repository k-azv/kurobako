package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func assertBatchAppError(t *testing.T, err error, wantCode string) {
	t.Helper()
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != wantCode {
		t.Fatalf("err = %v, want AppError code %q", err, wantCode)
	}
}

func sha256HexString(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func mustImportSampleMP4(t *testing.T, services *Services, projectID, name string) asset.Asset {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	mustOK(t, os.WriteFile(path, cachedAssemblyMP4(t), 0o600))
	return must(services.Assets.ImportMediaFile(context.Background(), projectID, path))(t)
}

func TestAssembledBatchExportCandidates(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)

	_, err := s.Projects.GetBatchExportCandidates(ctx, "missing-project")
	assertBatchAppError(t, err, "project_not_found")
	_, err = s.Projects.GetBatchExportCandidates(ctx, "")
	assertBatchAppError(t, err, "project_id_required")

	proj := must(s.Projects.CreateProject(ctx, "批量导出候选"))(t)
	other := must(s.Projects.CreateProject(ctx, "其他项目"))(t)
	mustImportPNG(t, s, other.ID, "other.png", 4, 4, 90)

	// 1. 图片节点（上传，无 metadata）+ 复用同一 Blob 的第二个图片节点（有 metadata 模拟生成成果）
	img := mustImportPNG(t, s, proj.ID, "hero.png", 8, 6, 40)
	imgNode1 := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, img.ID, 10, 20))(t)
	must(s.Nodes.RenameNode(ctx, imgNode1.Node.ID, "定稿镜头/01"))(t)

	// 创建同 Blob 的独立素材（模拟历史生成版本 / AI 成果），并挂载至新节点且记录元数据
	genImg := must(s.Assets.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "gen-v2.png", 8, 6)))(t)
	mustOK(t, s.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID:   genImg.ID,
		ProjectID: proj.ID,
		ModelID:   "image-01",
		InputMode: "text-to-image",
		Prompt:    asset.ArchivedPromptTokensFromText("hero"),
	}))
	imgNode2 := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, genImg.ID, 200, 20))(t)
	// 空节点名称场景：强制清空 node.name 测试回退去扩展名素材名
	mustExec(t, s.Store, nodeNameClearStatement(imgNode2.Node.ID))

	// 同 Blob 第二个节点（共享 img.BlobID）
	imgNodeShared := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, img.ID, 400, 20))(t)
	must(s.Nodes.RenameNode(ctx, imgNodeShared.Node.ID, "引用同图"))(t)

	// 2. 视频节点 + 空媒体节点（须排除）
	vid := mustImportSampleMP4(t, s, proj.ID, "clip.mp4")
	vidNode := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, vid.ID, 10, 200))(t)
	must(s.Nodes.RenameNode(ctx, vidNode.Node.ID, "开场视频"))(t)
	_ = must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 500, 200))(t)

	// 3. 文本节点（非空 + 仅空白字符须排除）
	textBody := "\n  第一幕\n详细分镜描述"
	textNode := must(s.Projects.CreateCanvasNodeWithText(ctx, proj.ID, textBody, 10, 400))(t)
	must(s.Nodes.RenameNode(ctx, textNode.Node.ID, "分镜剧本"))(t)
	_ = must(s.Projects.CreateCanvasNodeWithText(ctx, proj.ID, " \t\n\u3000 ", 200, 400))(t)

	// 4. 游离项目素材（模拟已删节点遗留历史版本）
	orphan := mustImportPNG(t, s, proj.ID, "orphan-V1.png", 5, 5, 120)
	// pending 素材不应出现在候选里
	_ = must(s.Assets.BeginPendingUpload(ctx, proj.ID, "image", "uploading.png"))(t)

	// 5. 多版本节点选用版本校验
	verID := "ver-1"
	mustExec(t, s.Store,
		nodeVersionInsertStatement(verID, proj.ID, imgNode2.Node.ID, genImg.ID, 2, 1000),
		nodeSelectVersionStatement(imgNode2.Node.ID, verID),
	)

	// 只读校验：候选查询不得改动数据库、revision 或项目 updated_at
	dbBefore := snapshotDB(t, s.Store)
	revBefore := s.Changes.CurrentRevision()

	candidates := must(s.Projects.GetBatchExportCandidates(ctx, proj.ID))(t)

	if gotDB := snapshotDB(t, s.Store); !equalSnapshots(gotDB, dbBefore) {
		t.Fatal("GetBatchExportCandidates mutated database")
	}
	if s.Changes.CurrentRevision() != revBefore {
		t.Fatalf("GetBatchExportCandidates bumped revision %d -> %d", revBefore, s.Changes.CurrentRevision())
	}

	if candidates.ProjectID != proj.ID {
		t.Fatalf("ProjectID = %q, want %q", candidates.ProjectID, proj.ID)
	}
	if len(candidates.CanvasNodes) != 5 {
		t.Fatalf("len(CanvasNodes) = %d, want 5 (%#v)", len(candidates.CanvasNodes), candidates.CanvasNodes)
	}
	byNode := make(map[string]project.BatchExportCanvasNodeCandidate, len(candidates.CanvasNodes))
	for _, item := range candidates.CanvasNodes {
		byNode[item.NodeID] = item
	}
	n1 := byNode[imgNode1.Node.ID]
	if n1.Kind != "image" || n1.AssetID != img.ID || n1.BlobID != img.BlobID ||
		n1.DedupKey != "blob:"+img.BlobID || n1.HasMetadata || n1.Extension != ".png" ||
		n1.SuggestedFileName != "定稿镜头-01.png" || n1.MediaURL == "" || n1.WidthPx != 8 || n1.HeightPx != 6 {
		t.Fatalf("imgNode1 candidate = %#v", n1)
	}
	if byNode[imgNodeShared.Node.ID].DedupKey != n1.DedupKey {
		t.Fatalf("shared node dedup key = %q, want %q", byNode[imgNodeShared.Node.ID].DedupKey, n1.DedupKey)
	}
	n2 := byNode[imgNode2.Node.ID]
	if !n2.HasMetadata || n2.VersionNumber != 2 || n2.VersionCount != 1 || n2.SuggestedFileName != "gen-v2.png" {
		t.Fatalf("imgNode2 candidate = %#v", n2)
	}
	nv := byNode[vidNode.Node.ID]
	if nv.Kind != "video" || nv.Extension != ".mp4" || nv.SuggestedFileName != "开场视频.mp4" || nv.DurationMS <= 0 {
		t.Fatalf("vidNode candidate = %#v", nv)
	}
	nt := byNode[textNode.Node.ID]
	if nt.Kind != "text" || nt.Extension != ".md" || nt.SuggestedFileName != "分镜剧本.md" ||
		nt.DedupKey != "text:"+textNode.Node.CurrentAssetID ||
		nt.TextHash != sha256HexString(textBody) || nt.TextPreview != "第一幕" {
		t.Fatalf("textNode candidate = %#v", nt)
	}

	// 项目素材清单含 4 个就绪媒体素材（img, genImg, vid, orphan），不含文本、不含 pending、不含其他项目素材
	if len(candidates.ProjectAssets) != 4 {
		t.Fatalf("len(ProjectAssets) = %d, want 4 (%#v)", len(candidates.ProjectAssets), candidates.ProjectAssets)
	}
	byAsset := make(map[string]project.BatchExportAssetCandidate, len(candidates.ProjectAssets))
	for _, item := range candidates.ProjectAssets {
		if item.Kind == "text" {
			t.Fatalf("ProjectAssets must exclude text assets: %#v", item)
		}
		byAsset[item.AssetID] = item
	}
	if got := byAsset[orphan.ID]; got.SuggestedFileName != "orphan-V1.png" || got.DedupKey != "blob:"+orphan.BlobID {
		t.Fatalf("orphan asset candidate = %#v", got)
	}
	if got := byAsset[genImg.ID]; !got.HasMetadata || got.VersionNumber != 2 || got.SuggestedFileName != "gen-v2.png" {
		t.Fatalf("genImg asset candidate = %#v", got)
	}
}

func nodeNameClearStatement(nodeID string) sqlite.Statement {
	return sqlite.Statement{SQL: "UPDATE nodes SET name='' WHERE id=?", Args: []any{nodeID}}
}

func nodeVersionInsertStatement(id, projectID, nodeID, assetID string, number int, createdAt int64) sqlite.Statement {
	return sqlite.Statement{
		SQL:  "INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES(?,?,?,NULL,?,?,?)",
		Args: []any{id, projectID, nodeID, number, assetID, createdAt},
	}
}

func nodeSelectVersionStatement(nodeID, versionID string) sqlite.Statement {
	return sqlite.Statement{SQL: "UPDATE nodes SET selected_version_id=? WHERE id=?", Args: []any{versionID, nodeID}}
}

func TestAssembledBatchExportExecutionDedupDriftAndReadOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.Projects.CreateProject(ctx, "执行与防漂移"))(t)
	other := must(s.Projects.CreateProject(ctx, "跨项目"))(t)

	// 请求级参数校验
	_, err := s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID, JobID: "", Source: project.BatchExportSourceCanvasNodes,
		TargetDir: t.TempDir(), Items: []project.BatchExportItemRequest{{ID: "a"}},
	}, nil)
	assertBatchAppError(t, err, "export_job_id_required")
	_, err = s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID, JobID: "job-bad-src", Source: "unknown",
		TargetDir: t.TempDir(), Items: []project.BatchExportItemRequest{{ID: "a"}},
	}, nil)
	assertBatchAppError(t, err, "export_invalid_source")
	_, err = s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID, JobID: "job-empty-items", Source: project.BatchExportSourceCanvasNodes,
		TargetDir: t.TempDir(),
	}, nil)
	assertBatchAppError(t, err, "export_items_required")

	// 准备画布节点：共享 Blob 的两节点、同名冲突节点、文本节点、将被删除的源节点、跨项目节点、待漂移媒体与文本节点
	imgA := mustImportPNG(t, s, proj.ID, "a.png", 6, 4, 15)
	imgA2 := mustImportPNG(t, s, proj.ID, "a2.png", 6, 4, 80)
	imgMissing := mustImportPNG(t, s, proj.ID, "missing.png", 4, 4, 30)
	otherImg := mustImportPNG(t, s, other.ID, "foreign.png", 4, 4, 50)
	otherNode := must(s.Projects.CreateCanvasNodeFromAsset(ctx, other.ID, otherImg.ID, 0, 0))(t)

	n1 := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, imgA.ID, 10, 10))(t)
	must(s.Nodes.RenameNode(ctx, n1.Node.ID, "镜头"))(t)
	n1Dup := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, imgA.ID, 20, 10))(t)
	must(s.Nodes.RenameNode(ctx, n1Dup.Node.ID, "镜头副本"))(t)
	nCollide := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, imgA2.ID, 30, 10))(t)
	must(s.Nodes.RenameNode(ctx, nCollide.Node.ID, "镜头"))(t)
	nText := must(s.Projects.CreateCanvasNodeWithText(ctx, proj.ID, "剧本 V1", 40, 10))(t)
	must(s.Nodes.RenameNode(ctx, nText.Node.ID, "剧本"))(t)
	nMissingFile := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, imgMissing.ID, 50, 10))(t)
	must(s.Nodes.RenameNode(ctx, nMissingFile.Node.ID, "缺文件"))(t)
	nDriftMedia := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, imgA.ID, 60, 10))(t)
	must(s.Nodes.RenameNode(ctx, nDriftMedia.Node.ID, "漂移图"))(t)
	nDriftText := must(s.Projects.CreateCanvasNodeWithText(ctx, proj.ID, "旧文本", 70, 10))(t)
	must(s.Nodes.RenameNode(ctx, nDriftText.Node.ID, "漂移文"))(t)

	// 记下预期快照后制造：物理文件缺失、媒体替换（内容漂移）、文本原地更新（正文漂移）
	missingDiskPath := filepath.Join(s.Media.Root(), filepath.FromSlash(imgMissing.RelativePath))
	mustOK(t, os.Remove(missingDiskPath))
	oldTextHash := sha256HexString("旧文本")
	must(s.Nodes.SetNodeMediaFromReader(ctx, nDriftMedia.Node.ID, "drift-new.png", "image/png", bytes.NewReader(testkit.PNG(5, 5))))(t)
	must(s.Nodes.UpdateTextNodeBody(ctx, nDriftText.Node.ID, "新文本"))(t)

	// 先通过 undo 记录一条命令，随后验证批量导出零影响 undo 栈、updated_at、数据库与 changes
	_ = must(s.Undo.RenameNode(ctx, n1.Node.ID, "镜头"))(t)
	undoBefore := must(s.Undo.State(ctx, proj.ID))(t)
	projectBefore := must(s.Projects.GetProject(ctx, proj.ID))(t)
	dbBefore := snapshotDB(t, s.Store)
	revBefore := s.Changes.CurrentRevision()

	// 目录级错误（受管媒体目录）直接返结构化错误且不写文件
	_, err = s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID, JobID: "job-managed", Source: project.BatchExportSourceCanvasNodes,
		TargetDir: s.Media.Root(),
		Items:     []project.BatchExportItemRequest{{ID: n1.Node.ID, ExpectedAssetID: imgA.ID}},
	}, nil)
	assertBatchAppError(t, err, "export_target_invalid")

	targetDir := t.TempDir()
	existingBytes := []byte("keep-external")
	mustOK(t, os.WriteFile(filepath.Join(targetDir, "镜头.png"), existingBytes, 0o600))

	var events []project.BatchExportProgress
	req := project.BatchExportRequest{
		ProjectID: proj.ID,
		JobID:     "job-main",
		Source:    project.BatchExportSourceCanvasNodes,
		TargetDir: targetDir,
		Items: []project.BatchExportItemRequest{
			{ID: nDriftMedia.Node.ID, DisplayName: "漂移图", ExpectedAssetID: imgA.ID},
			{ID: n1.Node.ID, DisplayName: "镜头", ExpectedAssetID: imgA.ID},
			{ID: n1Dup.Node.ID, DisplayName: "镜头副本", ExpectedAssetID: imgA.ID},
			{ID: nCollide.Node.ID, DisplayName: "镜头", ExpectedAssetID: imgA2.ID},
			{ID: nText.Node.ID, DisplayName: "剧本", ExpectedAssetID: nText.Node.CurrentAssetID, ExpectedTextHash: sha256HexString("剧本 V1")},
			{ID: nMissingFile.Node.ID, DisplayName: "缺文件", ExpectedAssetID: imgMissing.ID},
			{ID: nDriftText.Node.ID, DisplayName: "漂移文", ExpectedAssetID: nDriftText.Node.CurrentAssetID, ExpectedTextHash: oldTextHash},
			{ID: otherNode.Node.ID, DisplayName: "跨项目", ExpectedAssetID: otherImg.ID},
			{ID: "no-such-node", DisplayName: "缺失节点", ExpectedAssetID: "asset-x"},
			// 缺失预期指纹必须拒绝（不得放行）
			{ID: n1.Node.ID, DisplayName: "无指纹"},
		},
	}
	res := must(s.Projects.ExportProjectBatch(ctx, req, func(p project.BatchExportProgress) {
		events = append(events, p)
	}))(t)

	// 严格只读验证
	if !equalSnapshots(snapshotDB(t, s.Store), dbBefore) {
		t.Fatal("ExportProjectBatch mutated database")
	}
	if afterProj := must(s.Projects.GetProject(ctx, proj.ID))(t); afterProj.UpdatedAt != projectBefore.UpdatedAt {
		t.Fatalf("updated_at changed %d -> %d", projectBefore.UpdatedAt, afterProj.UpdatedAt)
	}
	if afterUndo := must(s.Undo.State(ctx, proj.ID))(t); afterUndo != undoBefore {
		t.Fatalf("undo state changed %#v -> %#v", undoBefore, afterUndo)
	}
	if s.Changes.CurrentRevision() != revBefore {
		t.Fatalf("changes revision changed %d -> %d", revBefore, s.Changes.CurrentRevision())
	}

	// 验证逐项结果与去重：漂移项在去重前失败，因此 n1 仍作为首个有效 imgA 导出，n1Dup 去重指向 n1
	if res.TotalSelected != 10 || res.PlannedFiles != 4 ||
		res.ExportedCount != 3 || res.DedupedCount != 1 || res.FailedCount != 6 || res.CancelledCount != 0 {
		t.Fatalf("summary mismatch: %#v", res)
	}
	checkItem := func(idx int, status project.BatchExportItemStatus, errCode, dedupOf string) project.BatchExportItemResult {
		t.Helper()
		item := res.Items[idx]
		if item.Status != status || item.ErrorCode != errCode || item.DedupOfID != dedupOf {
			t.Fatalf("item[%d] = %#v, want status=%s err=%q dedupOf=%q", idx, item, status, errCode, dedupOf)
		}
		return item
	}
	checkItem(0, project.BatchExportItemFailed, "export_source_changed", "")
	it1 := checkItem(1, project.BatchExportItemExported, "", "")
	checkItem(2, project.BatchExportItemDeduped, "", n1.Node.ID)
	it3 := checkItem(3, project.BatchExportItemExported, "", "")
	it4 := checkItem(4, project.BatchExportItemExported, "", "")
	checkItem(5, project.BatchExportItemFailed, "export_source_missing", "")
	checkItem(6, project.BatchExportItemFailed, "export_source_changed", "")
	checkItem(7, project.BatchExportItemFailed, "node_not_found", "")
	checkItem(8, project.BatchExportItemFailed, "node_not_found", "")
	checkItem(9, project.BatchExportItemFailed, "export_source_changed", "")

	if it1.FileName != "镜头 (2).png" || it3.FileName != "镜头 (3).png" || it4.FileName != "剧本.md" {
		t.Fatalf("filenames = (%q, %q, %q)", it1.FileName, it3.FileName, it4.FileName)
	}
	if got, _ := os.ReadFile(filepath.Join(targetDir, "镜头.png")); !bytes.Equal(got, existingBytes) {
		t.Fatalf("external file modified: %q", got)
	}
	if got, _ := os.ReadFile(it4.FilePath); string(got) != "剧本 V1" {
		t.Fatalf("exported text = %q", got)
	}

	// 验证单调递增 seq 进度事件且 current_name 为清洗后的目标文件名
	if len(events) < 2 || events[0].Seq != 1 || events[0].Phase != project.BatchExportPhaseRunning ||
		events[0].CurrentName != "镜头.png" ||
		events[len(events)-1].Phase != project.BatchExportPhaseCompleted ||
		events[len(events)-1].Exported != 3 || events[len(events)-1].Failed != 6 ||
		events[len(events)-1].Deduped != 1 || events[len(events)-1].Completed != res.PlannedFiles {
		t.Fatalf("progress events = %#v", events)
	}
	var prevSeq uint64
	seenNames := make(map[string]bool)
	for _, ev := range events {
		if ev.JobID != "job-main" || ev.Seq <= prevSeq {
			t.Fatalf("non-monotonic progress event: %#v (prev=%d)", ev, prevSeq)
		}
		prevSeq = ev.Seq
		if ev.CurrentName != "" {
			seenNames[ev.CurrentName] = true
		}
	}
	if !seenNames["镜头.png"] || !seenNames["剧本.md"] {
		t.Fatalf("progress current_name missing sanitized filenames: %#v", seenNames)
	}

	// 恢复缺失文件后仅重试失败子集，应补齐缺失文件且不覆盖既有导出文件
	mustOK(t, os.WriteFile(missingDiskPath, testkit.PNGShade(4, 4, 30), 0o600))
	retryRes := must(s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID,
		JobID:     "job-retry",
		Source:    project.BatchExportSourceCanvasNodes,
		TargetDir: targetDir,
		Items: []project.BatchExportItemRequest{
			{ID: nMissingFile.Node.ID, DisplayName: "缺文件", ExpectedAssetID: imgMissing.ID},
			{ID: nDriftText.Node.ID, DisplayName: "漂移文", ExpectedAssetID: nDriftText.Node.CurrentAssetID, ExpectedTextHash: oldTextHash},
		},
	}, nil))(t)
	if retryRes.ExportedCount != 1 || retryRes.FailedCount != 1 || retryRes.Items[0].Status != project.BatchExportItemExported ||
		retryRes.Items[1].ErrorCode != "export_source_changed" {
		t.Fatalf("retryRes = %#v", retryRes)
	}

	// 验证 project_assets 来源导出（含同一 Blob 去重）及非法文件名字符清洗后的进度 current_name
	dupAsset := must(s.Assets.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "asset-dup.png", 4, 4)))(t)
	reused := must(s.Assets.ReuseBlobInProject(ctx, proj.ID, dupAsset.BlobID, "reused"))(t)
	colonNode := must(s.Projects.CreateCanvasNodeWithText(ctx, proj.ID, "colon body", 80, 10))(t)
	must(s.Nodes.RenameNode(ctx, colonNode.Node.ID, "镜头:01"))(t)
	colonDir := t.TempDir()
	var colonEvents []project.BatchExportProgress
	colonRes := must(s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID,
		JobID:     "job-sanitized-name",
		Source:    project.BatchExportSourceCanvasNodes,
		TargetDir: colonDir,
		Items: []project.BatchExportItemRequest{{
			ID:               colonNode.Node.ID,
			DisplayName:      "镜头:01",
			ExpectedAssetID:  colonNode.Node.CurrentAssetID,
			ExpectedTextHash: sha256HexString("colon body"),
		}},
	}, func(p project.BatchExportProgress) {
		colonEvents = append(colonEvents, p)
	}))(t)
	if colonRes.ExportedCount != 1 || colonRes.Items[0].FileName != "镜头-01.md" ||
		len(colonEvents) == 0 || colonEvents[0].CurrentName != "镜头-01.md" {
		t.Fatalf("sanitized progress mismatch: res=%#v events=%#v", colonRes, colonEvents)
	}
	assetTarget := t.TempDir()
	assetRes := must(s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID,
		JobID:     "job-assets",
		Source:    project.BatchExportSourceProjectAssets,
		TargetDir: assetTarget,
		Items: []project.BatchExportItemRequest{
			{ID: dupAsset.ID},
			{ID: reused.ID},
			{ID: nText.Node.CurrentAssetID}, // project_assets 不含文本
		},
	}, nil))(t)
	if assetRes.ExportedCount != 1 || assetRes.DedupedCount != 1 || assetRes.FailedCount != 1 ||
		assetRes.Items[2].ErrorCode != "asset_not_found" {
		t.Fatalf("assetRes = %#v", assetRes)
	}
	entries := must(os.ReadDir(assetTarget))(t)
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	if !slices.Equal(names, []string{"asset-dup.png"}) {
		t.Fatalf("assetTarget files = %v", names)
	}
}

func TestAssembledBatchExportCancelBusyAndShutdownCleanup(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.Projects.CreateProject(ctx, "取消与关闭"))(t)

	img1 := mustImportPNG(t, s, proj.ID, "one.png", 6, 6, 20)
	img2 := mustImportPNG(t, s, proj.ID, "two.png", 6, 6, 60)
	n1 := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, img1.ID, 0, 0))(t)
	n2 := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, img2.ID, 100, 0))(t)
	must(s.Nodes.RenameNode(ctx, n1.Node.ID, "一"))(t)
	must(s.Nodes.RenameNode(ctx, n2.Node.ID, "二"))(t)

	items := []project.BatchExportItemRequest{
		{ID: n1.Node.ID, DisplayName: "一", ExpectedAssetID: img1.ID},
		{ID: n2.Node.ID, DisplayName: "二", ExpectedAssetID: img2.ID},
	}

	// 1. 启动前提前取消（earlyCancels）须返回 false 并在作业启动时立即生效
	if cancelled := s.Projects.CancelBatchExport(ctx, "job-early"); cancelled {
		t.Fatal("CancelBatchExport before start = true, want false")
	}
	earlyDir := t.TempDir()
	var earlyEvents []project.BatchExportProgress
	earlyRes := must(s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID, JobID: "job-early", Source: project.BatchExportSourceCanvasNodes,
		TargetDir: earlyDir, Items: items,
	}, func(p project.BatchExportProgress) {
		earlyEvents = append(earlyEvents, p)
	}))(t)
	if earlyRes.ExportedCount != 0 || earlyRes.CancelledCount != 2 ||
		earlyRes.Items[0].ErrorCode != "export_cancelled" || earlyRes.Items[1].ErrorCode != "export_cancelled" {
		t.Fatalf("earlyRes = %#v", earlyRes)
	}
	if len(earlyEvents) == 0 || earlyEvents[len(earlyEvents)-1].Phase != project.BatchExportPhaseCancelled {
		t.Fatalf("earlyEvents = %#v", earlyEvents)
	}
	if entries := must(os.ReadDir(earlyDir))(t); len(entries) != 0 {
		t.Fatalf("early-cancelled export wrote files: %v", entries)
	}

	// 2. 运行中并发冲突返回 batch_export_busy，取消后保留已完成文件并清理未完成项；不计入 ActiveLocalTaskCount
	midDir := t.TempDir()
	var midBusyErr error
	var midCancelHit bool
	midRes := must(s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID, JobID: "job-mid", Source: project.BatchExportSourceCanvasNodes,
		TargetDir: midDir, Items: items,
	}, func(p project.BatchExportProgress) {
		if p.Seq == 2 && p.Exported == 1 {
			if count := must(s.Catalog.ActiveLocalTaskCount(ctx))(t); count != 0 {
				t.Errorf("ActiveLocalTaskCount during batch export = %d, want 0", count)
			}
			_, midBusyErr = s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
				ProjectID: proj.ID, JobID: "job-second", Source: project.BatchExportSourceCanvasNodes,
				TargetDir: midDir, Items: items[:1],
			}, nil)
			midCancelHit = s.Projects.CancelBatchExport(ctx, "job-mid")
		}
	}))(t)
	assertBatchAppError(t, midBusyErr, "batch_export_busy")
	if !midCancelHit {
		t.Fatal("CancelBatchExport on active job = false, want true")
	}
	if midRes.ExportedCount != 1 || midRes.CancelledCount != 1 ||
		midRes.Items[0].Status != project.BatchExportItemExported ||
		midRes.Items[1].Status != project.BatchExportItemCancelled {
		t.Fatalf("midRes = %#v", midRes)
	}
	for _, entry := range must(os.ReadDir(midDir))(t) {
		if strings.HasSuffix(entry.Name(), ".tmp") {
			t.Fatalf("mid-cancel left tmp file: %s", entry.Name())
		}
	}
	if entries := must(os.ReadDir(midDir))(t); len(entries) != 1 || entries[0].Name() != "一.png" {
		t.Fatalf("midDir files = %v, want [一.png]", entries)
	}

	// 3. 服务关闭（Services.Close / CloseBatchExports）须在第 2 个文件真实写入 .kurobako-export-*.tmp 期间取消并等待残片清理完成
	firstBody := "first-completed-export"
	largeBody := strings.Repeat("kurobako-mid-write-chunk-", 8000) // ~200 KiB > 64 KiB 分块大小
	firstText := must(s.Projects.CreateCanvasNodeWithText(ctx, proj.ID, firstBody, 0, 120))(t)
	largeText := must(s.Projects.CreateCanvasNodeWithText(ctx, proj.ID, largeBody, 100, 120))(t)
	must(s.Nodes.RenameNode(ctx, firstText.Node.ID, "已完成"))(t)
	must(s.Nodes.RenameNode(ctx, largeText.Node.ID, "大文件"))(t)
	closeItems := []project.BatchExportItemRequest{
		{ID: firstText.Node.ID, DisplayName: "已完成", ExpectedAssetID: firstText.Node.CurrentAssetID, ExpectedTextHash: sha256HexString(firstBody)},
		{ID: largeText.Node.ID, DisplayName: "大文件", ExpectedAssetID: largeText.Node.CurrentAssetID, ExpectedTextHash: sha256HexString(largeBody)},
	}

	closeDir := t.TempDir()
	var firstCompleted atomic.Bool
	var readyOnce sync.Once
	tmpReady := make(chan struct{})
	release := make(chan struct{})
	s.Assets.SetBatchExportChunkHook(func(tmpPath string, written int64) {
		if !firstCompleted.Load() {
			return
		}
		if !strings.HasPrefix(filepath.Base(tmpPath), ".kurobako-export-") {
			return
		}
		info, statErr := os.Stat(tmpPath)
		if statErr != nil || info.Size() != written || written <= 0 || written >= int64(len(largeBody)) {
			t.Errorf("unexpected partial tmp state: path=%s written=%d err=%v info=%v", tmpPath, written, statErr, info)
		}
		readyOnce.Do(func() {
			close(tmpReady)
			<-release
		})
	})
	t.Cleanup(func() { s.Assets.SetBatchExportChunkHook(nil) })

	exportDone := make(chan project.BatchExportResult, 1)
	exportErrCh := make(chan error, 1)
	go func() {
		res, err := s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
			ProjectID: proj.ID, JobID: "job-close", Source: project.BatchExportSourceCanvasNodes,
			TargetDir: closeDir, Items: closeItems,
		}, func(p project.BatchExportProgress) {
			if p.Exported == 1 {
				firstCompleted.Store(true)
			}
		})
		exportDone <- res
		exportErrCh <- err
	}()
	select {
	case <-tmpReady:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for second file partial .tmp write")
	}

	closeDone := make(chan error, 1)
	go func() { closeDone <- s.Close() }()
	select {
	case err := <-closeDone:
		t.Fatalf("Services.Close returned before active batch export finished: %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	select {
	case err := <-closeDone:
		if err != nil {
			t.Fatalf("Services.Close err = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Services.Close deadlocked")
	}
	if err := <-exportErrCh; err != nil {
		t.Fatalf("export during close err = %v", err)
	}
	closedRes := <-exportDone
	if closedRes.ExportedCount != 1 || closedRes.CancelledCount != 1 ||
		closedRes.Items[0].Status != project.BatchExportItemExported ||
		closedRes.Items[1].Status != project.BatchExportItemCancelled {
		t.Fatalf("closedRes = %#v, want 1 exported / 1 cancelled", closedRes)
	}
	closeEntries := must(os.ReadDir(closeDir))(t)
	if len(closeEntries) != 1 || closeEntries[0].Name() != "已完成.md" {
		t.Fatalf("closeDir entries = %v, want [已完成.md] with zero .tmp residues", closeEntries)
	}
	if got := must(os.ReadFile(filepath.Join(closeDir, "已完成.md")))(t); string(got) != firstBody {
		t.Fatalf("first exported file bytes mismatch: %q", got)
	}
	// 幂等重复调用
	if err := s.Projects.CloseBatchExports(); err != nil {
		t.Fatalf("repeated CloseBatchExports err = %v", err)
	}
	if err := s.Projects.BatchExportCloser().Close(); err != nil {
		t.Fatalf("BatchExportCloser.Close err = %v", err)
	}
}

func equalSnapshots(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}
