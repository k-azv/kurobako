package app

import (
	"bytes"
	"context"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/project"
)

func TestResizePreservesRawAssetPixelsExportAndDuplicate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)

	proj := must(s.Projects.CreateProject(ctx, "缩放像素隔离"))(t)
	img := mustImportPNG(t, s, proj.ID, "hero.png", 32, 18, 60)
	created := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, img.ID, 40, 50))(t)

	// 放大节点显示尺寸至 640×360（20 倍像素尺寸）
	mustOK(t, s.Undo.UpdateNodeLayout(ctx, proj.ID, project.NodeLayoutUpdate{
		ID: created.Node.ID, X: 40, Y: 50, Width: 640, Height: 360,
	}))

	// 底层素材元数据保持原始 32×18 像素分辨率不变
	loadedAsset := must(s.Assets.GetAsset(ctx, img.ID))(t)
	if loadedAsset.Width != 32 || loadedAsset.Height != 18 {
		t.Fatalf("asset dimensions mutated: got %dx%d, want 32x18", loadedAsset.Width, loadedAsset.Height)
	}

	// 批量导出结果保持原始 32×18 PNG 像素尺寸不变
	targetDir := t.TempDir()
	res := must(s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID,
		JobID:     "resize-export-check",
		Source:    project.BatchExportSourceCanvasNodes,
		TargetDir: targetDir,
		Items: []project.BatchExportItemRequest{
			{ID: created.Node.ID, DisplayName: "hero", ExpectedAssetID: img.ID},
		},
	}, nil))(t)
	if res.ExportedCount != 1 {
		t.Fatalf("exported count = %d, want 1 (%#v)", res.ExportedCount, res)
	}
	raw, err := os.ReadFile(filepath.Join(targetDir, res.Items[0].FileName))
	mustOK(t, err)
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	mustOK(t, err)
	if cfg.Width != 32 || cfg.Height != 18 {
		t.Fatalf("exported PNG dimensions = %dx%d, want 32x18", cfg.Width, cfg.Height)
	}

	// 复制项目保留自定义显示尺寸
	dup := must(s.Projects.DuplicateProject(ctx, proj.ID, "副本"))(t)
	dupCanvas := must(s.Projects.GetCanvas(ctx, dup.ID))(t)
	if len(dupCanvas.Nodes) != 1 || dupCanvas.Nodes[0].Width != 640 || dupCanvas.Nodes[0].Height != 360 ||
		dupCanvas.Nodes[0].X != 40 || dupCanvas.Nodes[0].Y != 50 {
		t.Fatalf("duplicated canvas nodes = %#v, want 640x360 at (40,50)", dupCanvas.Nodes)
	}
}
