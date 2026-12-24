package app

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestAppDesignSheetProjectCloneDeletionAndBlobReclaim(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	fake := testkit.NewMiniMaxFakeServer(t)
	provider := must(s.Catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "App DS", PresetID: "minimax", BaseURL: fake.URL(), APIKey: "app-ds-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	}))(t)

	srcProj := must(s.Projects.CreateProject(ctx, "源项目"))(t)
	srcImg := must(s.Assets.ImportImageFile(ctx, srcProj.ID, testkit.WritePNG(t, "", "char.png", 4, 3)))(t)
	globImg := must(s.Assets.ImportImageFile(ctx, srcProj.ID, testkit.WritePNG(t, "", "global.png", 4, 3)))(t)

	projSheet := must(s.Libraries.CreateDesignSheet(ctx, library.CreateDesignSheetInput{
		Scope: library.ScopeProject, ProjectID: srcProj.ID,
		Name: "项目角色", Description: "短发夹克",
		Items: []library.DesignSheetItemInput{{ProjectAssetID: srcImg.ID, Name: "char.png"}},
	}))(t)
	globSheet := must(s.Libraries.CreateDesignSheet(ctx, library.CreateDesignSheetInput{
		Scope: library.ScopeGlobal,
		Name:  "全局角色", Description: "银发披风",
		Items: []library.DesignSheetItemInput{{ProjectAssetID: globImg.ID, Name: "global.png"}},
	}))(t)

	exclusiveImgPath := testkit.WritePNG(t, "", "exclusive.png", 4, 3)
	exclusiveSheet := must(s.Libraries.CreateDesignSheet(ctx, library.CreateDesignSheetInput{
		Scope: library.ScopeGlobal,
		Name:  "独占全局卡", Description: "可删除回收",
		Items: []library.DesignSheetItemInput{{SourcePath: exclusiveImgPath, Name: "exclusive.png"}},
	}))(t)
	exclusiveBlobID := exclusiveSheet.Items[0].BlobID

	canvasNode := must(s.Projects.CreateCanvasNode(ctx, srcProj.ID, "image", 0, 0))(t)
	cfg := must(s.Nodes.GetNodeConfig(ctx, canvasNode.Node.ID))(t)
	cfg.ProviderID = provider.ID
	cfg.ModelID = "MiniMax-H3-Image"
	cfg.InputMode = "reference"
	cfg.Params = map[string]string{}
	saved := must(s.Nodes.SaveNodeConfig(ctx, canvasNode.Node.ID, cfg))(t)

	att1 := must(s.Undo.AddConfigDesignSheetReference(ctx, canvasNode.Node.ID, projSheet.ID, saved.Revision))(t)
	att2 := must(s.Undo.AddConfigDesignSheetReference(ctx, canvasNode.Node.ID, globSheet.ID, att1.Config.Revision))(t)
	att3 := must(s.Undo.AddConfigDesignSheetReference(ctx, canvasNode.Node.ID, exclusiveSheet.ID, att2.Config.Revision))(t)

	// 1. Project duplication clones project-scoped sheet and remaps node binding, leaving global sheet shared.
	cloned := must(s.Projects.DuplicateProject(ctx, srcProj.ID, "副本"))(t)
	clonedSheets := must(s.Libraries.ListLibrary(ctx, library.ScopeProject, cloned.ID))(t).DesignSheets
	if len(clonedSheets) != 1 || clonedSheets[0].ID == projSheet.ID || clonedSheets[0].Name != "项目角色" {
		t.Fatalf("cloned project sheets = %+v", clonedSheets)
	}
	clonedCanvas := must(s.Projects.GetCanvas(ctx, cloned.ID))(t)
	if len(clonedCanvas.Nodes) != 1 {
		t.Fatalf("cloned nodes = %+v", clonedCanvas.Nodes)
	}
	clonedCfg := must(s.Nodes.GetNodeConfig(ctx, clonedCanvas.Nodes[0].Node.ID))(t)
	if len(clonedCfg.References) != 3 {
		t.Fatalf("cloned references = %+v", clonedCfg.References)
	}
	if clonedCfg.References[0].DesignSheetID != clonedSheets[0].ID {
		t.Fatalf("project design sheet not remapped: got %s, want %s", clonedCfg.References[0].DesignSheetID, clonedSheets[0].ID)
	}
	if clonedCfg.References[1].DesignSheetID != globSheet.ID {
		t.Fatalf("global design sheet must stay shared: got %s, want %s", clonedCfg.References[1].DesignSheetID, globSheet.ID)
	}
	// Editing cloned project sheet does not affect source project sheet.
	must(s.Libraries.RenameDesignSheet(ctx, clonedSheets[0].ID, "副本角色"))(t)
	srcCfgCheck := must(s.Nodes.GetNodeConfig(ctx, canvasNode.Node.ID))(t)
	if srcCfgCheck.References[0].DesignSheet.Name != "项目角色" {
		t.Fatalf("editing clone leaked to source node: %+v", srcCfgCheck.References[0].DesignSheet)
	}

	// 2. Deleting a referenced design sheet is never hard-blocked, reclaims its exclusive blob, and degrades node to missing.
	if err := s.Libraries.DeleteDesignSheet(ctx, exclusiveSheet.ID); err != nil {
		t.Fatalf("deleting referenced design sheet must not be blocked: %v", err)
	}
	if _, err := s.Assets.GetBlob(ctx, exclusiveBlobID); !errors.Is(err, asset.ErrBlobNotFound) {
		t.Fatalf("exclusive blob should be reclaimed after sheet deletion, err=%v", err)
	}
	degraded := must(s.Nodes.GetNodeConfig(ctx, canvasNode.Node.ID))(t)
	if degraded.References[2].DesignSheet == nil || !degraded.References[2].DesignSheet.Missing {
		t.Fatalf("deleted sheet slot should be marked missing: %+v", degraded.References[2])
	}
	if degraded.Evaluated.CanSubmit || degraded.PromptSlotIssues[att3.SlotID].Params["reason"] != "missing_design_sheet" {
		t.Fatalf("expected missing_design_sheet diagnostic, got canSubmit=%v issues=%+v", degraded.Evaluated.CanSubmit, degraded.PromptSlotIssues)
	}

	// 3. Remove the missing slot and submit in a fresh project referencing only the global sheet (zero orphan files).
	dstProj := must(s.Projects.CreateProject(ctx, "跨项目提交"))(t)
	dstNode := must(s.Projects.CreateCanvasNode(ctx, dstProj.ID, "image", 0, 0))(t)
	dcfg := must(s.Nodes.GetNodeConfig(ctx, dstNode.Node.ID))(t)
	dcfg.ProviderID = provider.ID
	dcfg.ModelID = "MiniMax-H3-Image"
	dcfg.InputMode = "reference"
	dcfg.Params = map[string]string{}
	dsaved := must(s.Nodes.SaveNodeConfig(ctx, dstNode.Node.ID, dcfg))(t)
	datt := must(s.Undo.AddConfigDesignSheetReference(ctx, dstNode.Node.ID, globSheet.ID, dsaved.Revision))(t)
	dprompt := []generation.PromptToken{{Type: generation.PromptTokenTypeRef, SlotID: datt.SlotID, FallbackLabel: "全局角色"}}
	must(s.Undo.CommitPromptEdit(ctx, dstNode.Node.ID, datt.Config.Revision, []generation.PromptToken{}, dprompt))(t)

	if got := testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM project_assets WHERE project_id=?", dstProj.ID); got != 0 {
		t.Fatalf("expected 0 project assets before submit, got %d", got)
	}
	task := must(s.Nodes.SubmitNodeTask(ctx, dstNode.Node.ID))(t)
	var finished generation.TaskSummary
	testkit.Eventually(t, 10*time.Second, "task succeeded", func() bool {
		cur, err := s.Catalog.GetTask(ctx, task.ID)
		if err != nil {
			return false
		}
		finished = cur
		return cur.Status == generation.TaskStatusSucceeded
	})
	if finished.OutputAssetID == "" {
		t.Fatalf("finished task missing output asset: %+v", finished)
	}
	// Delete the global sheet; historical metadata remains intact.
	if err := s.Libraries.DeleteDesignSheet(ctx, globSheet.ID); err != nil {
		t.Fatal(err)
	}
	meta := must(s.Assets.GetAssetMetadata(ctx, finished.OutputAssetID))(t)
	if meta == nil || len(meta.Inputs) != 1 {
		t.Fatalf("metadata after deleting global sheet = %+v", meta)
	}
	if got := testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id=?", dstProj.ID, globImg.BlobID); got != 1 {
		t.Fatalf("expected reused blob asset in dstProj, got %d", got)
	}
}
