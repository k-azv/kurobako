package app

import (
	"context"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestAssembledCanvasClipboardEventsUpdatedAtAndDeleteCleanup(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.Projects.CreateProject(ctx, "装配复制粘贴"))(t)
	img := mustImportPNG(t, s, proj.ID, "frame.png", 10, 6, 42)
	srcMedia := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, img.ID, 0, 0))(t)
	srcText := must(s.Projects.CreateCanvasNodeWithText(ctx, proj.ID, "台词原文", 260, 0))(t)
	mustOK(t, s.Nodes.AddNodeReference(ctx, srcText.Node.ID, srcMedia.Node.ID))

	const baseUpdatedAt int64 = 1_700_000_000_000
	mustExec(t, s.Store, sqlite.Statement{
		SQL: "UPDATE projects SET updated_at=? WHERE id=?", Args: []any{baseUpdatedAt, proj.ID},
	})

	// CopyCanvasSelection 零写库、零事件、不推进 updated_at
	copyRec := testkit.NewChangeRecorder(t, s.Changes)
	copied := must(s.Projects.CopyCanvasSelection(ctx, proj.ID, []string{srcMedia.Node.ID, srcText.Node.ID}))(t)
	if len(copyRec.Snapshot()) != 0 {
		t.Fatalf("CopyCanvasSelection emitted events: %+v", copyRec.Snapshot())
	}
	if p := must(s.Projects.GetProject(ctx, proj.ID))(t); p.UpdatedAt != baseUpdatedAt {
		t.Fatalf("CopyCanvasSelection changed updated_at: %d -> %d", baseUpdatedAt, p.UpdatedAt)
	}

	// PasteCanvasClipboard 推进 updated_at，发布新文本素材 created、canvas-updated、新节点 created 与 undo updated
	pasteRec := testkit.NewChangeRecorder(t, s.Changes)
	pasted := must(s.Undo.PasteCanvasClipboard(ctx, proj.ID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 36, OffsetY: 36,
	}))(t)
	if len(pasted.Nodes) != 2 {
		t.Fatalf("pasted nodes = %+v", pasted.Nodes)
	}
	if p := must(s.Projects.GetProject(ctx, proj.ID))(t); p.UpdatedAt <= baseUpdatedAt {
		t.Fatalf("PasteCanvasClipboard did not advance updated_at: %d", p.UpdatedAt)
	}
	newMedia, newText := pasted.Nodes[0], pasted.Nodes[1]
	assertChanges(t, pasteRec.Snapshot(), []platform.Change{
		{Resource: platform.AssetResource, ID: newText.Node.CurrentAssetID, Kind: "created"},
		{Resource: platform.ProjectResource, ID: proj.ID, Kind: "canvas-updated"},
		{Resource: platform.NodeResource, ID: newMedia.Node.ID, Kind: "created"},
		{Resource: platform.NodeResource, ID: newText.Node.ID, Kind: "created"},
		{Resource: platform.UndoResource, ID: proj.ID, Kind: "updated"},
	})

	// DuplicateCanvasSelection 推进 updated_at 且不覆写内存剪贴板
	const afterPasteUpdatedAt int64 = 1_700_000_001_000
	mustExec(t, s.Store, sqlite.Statement{
		SQL: "UPDATE projects SET updated_at=? WHERE id=?", Args: []any{afterPasteUpdatedAt, proj.ID},
	})
	dupRec := testkit.NewChangeRecorder(t, s.Changes)
	duped := must(s.Undo.DuplicateCanvasSelection(ctx, proj.ID, []string{srcMedia.Node.ID}, "副本", 36, 36))(t)
	if p := must(s.Projects.GetProject(ctx, proj.ID))(t); p.UpdatedAt <= afterPasteUpdatedAt {
		t.Fatalf("DuplicateCanvasSelection did not advance updated_at: %d", p.UpdatedAt)
	}
	assertChanges(t, dupRec.Snapshot(), []platform.Change{
		{Resource: platform.ProjectResource, ID: proj.ID, Kind: "canvas-updated"},
		{Resource: platform.NodeResource, ID: duped.Nodes[0].Node.ID, Kind: "created"},
		{Resource: platform.UndoResource, ID: proj.ID, Kind: "updated"},
	})
	if st := must(s.Undo.State(ctx, proj.ID))(t); st.Depth != 2 || st.NextKind != undo.KindPasteNodes {
		t.Fatalf("unexpected undo state = %+v", st)
	}
	// 原令牌仍有效
	must(s.Undo.PasteCanvasClipboard(ctx, proj.ID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 72, OffsetY: 72,
	}))(t)

	// DeleteProject 清理内存剪贴板，后续 Paste 返回 clipboard_empty_or_expired
	mustOK(t, s.Projects.DeleteProject(ctx, proj.ID))
	_, err := s.Projects.PasteCanvasClipboard(ctx, proj.ID, copied.Token, "副本", project.CanvasPastePlacement{
		Mode: project.CanvasPastePlacementOffset, OffsetX: 0, OffsetY: 0,
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "clipboard_empty_or_expired" {
		t.Fatalf("paste after DeleteProject err = %v, want clipboard_empty_or_expired", err)
	}
}
