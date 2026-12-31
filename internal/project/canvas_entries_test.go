package project_test

import (
	"errors"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestCreateCanvasNodeFromLibraryAndText(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	srcProj, _ := f.projects.CreateProject(f.ctx, "来源项目")
	dstProj, _ := f.projects.CreateProject(f.ctx, "目标项目")
	src := f.importPNG(t, srcProj.ID, "library.png", 11, 6)

	globItem, _ := f.libraries.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{Scope: library.ScopeGlobal, AssetID: src.ID, Name: "共享图片"})
	projItem, _ := f.libraries.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{Scope: library.ScopeProject, ProjectID: srcProj.ID, AssetID: src.ID, Name: "来源项目图片"})
	textItem, _ := f.libraries.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{Scope: library.ScopeGlobal, Name: "全局文本", TextBody: "不能作为媒体节点"})

	if _, err := f.projects.CreateCanvasNodeFromLibraryItem(f.ctx, dstProj.ID, globItem.ID, 12, 34); err == nil {
		t.Fatal("succeeded without LibraryItemReader")
	}
	f.attachLibraryReaders()

	if _, err := f.projects.CreateCanvasNodeFromLibraryItem(f.ctx, dstProj.ID, projItem.ID, 12, 34); !errors.Is(err, library.ErrScopeMismatch) {
		t.Fatalf("cross-project item = %v, want ErrScopeMismatch", err)
	}
	for _, id := range []string{src.BlobID, "missing-item"} {
		if _, err := f.projects.CreateCanvasNodeFromLibraryItem(f.ctx, dstProj.ID, id, 12, 34); !errors.Is(err, library.ErrItemNotFound) {
			t.Fatalf("id %s err = %v, want ErrItemNotFound", id, err)
		}
	}
	if _, err := f.projects.CreateCanvasNodeFromLibraryItem(f.ctx, dstProj.ID, textItem.ID, 12, 34); err == nil {
		t.Fatal("text library item accepted as media node")
	}

	owned, err := f.projects.CreateCanvasNodeFromLibraryItem(f.ctx, srcProj.ID, projItem.ID, 10, 20)
	if err != nil || owned.Node.CurrentAssetID != src.ID || owned.Node.Name != "来源项目图片" || owned.Node.Media.Width != 11 {
		t.Fatalf("owned node = %#v, err=%v", owned, err)
	}
	first, _ := f.projects.CreateCanvasNodeFromLibraryItem(f.ctx, dstProj.ID, globItem.ID, 12, 34)
	second, _ := f.projects.CreateCanvasNodeFromLibraryItem(f.ctx, dstProj.ID, globItem.ID, 56, 78)
	if first.Node.Name != "共享图片" || second.Node.Name != "共享图片 2" ||
		first.Node.CurrentAssetID != second.Node.CurrentAssetID || second.ZIndex != first.ZIndex+1 {
		t.Fatalf("shared nodes = %#v / %#v", first, second)
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != 1 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id=?", dstProj.ID, src.BlobID) != 1 {
		t.Fatal("blob sharing created duplicate blob or project_asset")
	}

	createdText, err := f.projects.CreateCanvasNodeWithText(f.ctx, dstProj.ID, "第一段正文", 21, 43)
	if err != nil || createdText.Node.Type != "text" || createdText.Node.TextBody != "第一段正文" || createdText.X != 21 {
		t.Fatalf("CreateCanvasNodeWithText = %#v, err=%v", createdText, err)
	}
	if a, err := f.assets.GetAsset(f.ctx, createdText.Node.CurrentAssetID); err != nil || a.TextBody != "第一段正文" {
		t.Fatalf("text asset = %#v, err=%v", a, err)
	}
}

func TestCanvasNamingEntrypointsAndDeletionUndo(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	f.attachLibraryReaders()
	proj, _ := f.projects.CreateProject(f.ctx, "命名画布")

	local := f.importPNG(t, proj.ID, "画面.png", 8, 5)
	first, _ := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, local.ID, 10, 20)
	second, _ := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, local.ID, 30, 40)
	if first.Node.Name != "画面" || second.Node.Name != "画面 2" || first.X != 10 || second.X != 30 {
		t.Fatalf("asset canvas nodes = %#v, %#v", first, second)
	}

	generated := f.importPNG(t, proj.ID, "provider-random.png", 6, 4)
	_ = f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID: generated.ID, ProjectID: proj.ID, ModelID: "image-model", InputMode: "text-to-image", Inputs: []asset.AssetMetadataInput{},
	})
	if genNode, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, generated.ID, 50, 60); err != nil || genNode.Node.Name != "Image 1" {
		t.Fatalf("generated node = %#v, err=%v", genNode, err)
	}

	textItem, _ := f.libraries.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{Scope: library.ScopeGlobal, Name: "第一场对白", TextBody: "雨落在灯上"})
	if tn, err := f.projects.CreateCanvasNodeFromLibraryTextItem(f.ctx, proj.ID, textItem.ID, 70, 80); err != nil || tn.Node.Name != "第一场对白" || tn.Node.TextBody != "雨落在灯上" {
		t.Fatalf("library text node = %#v, err=%v", tn, err)
	}

	_, _ = f.nodes.RenameNode(f.ctx, first.Node.ID, "主镜头")
	snap, _ := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{first.Node.ID, second.Node.ID}, nil)
	_, _ = f.projects.RestoreCanvasNodesWithOptions(f.ctx, proj.ID, snap, node.RestoreNodesOptions{})

	if r1, _ := f.nodes.GetNode(f.ctx, first.Node.ID); r1.Name != "主镜头" || r1.NameIsAuto {
		t.Fatalf("restored manual name = %#v", r1)
	}
	if r2, _ := f.nodes.GetNode(f.ctx, second.Node.ID); r2.Name != "画面 2" || !r2.NameIsAuto {
		t.Fatalf("restored auto name = %#v", r2)
	}

	t.Run("undo_after_automatic_name_reuse", func(t *testing.T) {
		t.Parallel()
		fx := newProjectFixture(t)
		p, _ := fx.projects.CreateProject(fx.ctx, "重名撤销")
		orig, _ := fx.projects.CreateCanvasNode(fx.ctx, p.ID, "image", 10, 20)
		s, _ := fx.projects.DeleteCanvasSelection(fx.ctx, p.ID, []string{orig.Node.ID}, nil)
		rep, _ := fx.projects.CreateCanvasNode(fx.ctx, p.ID, "image", 30, 40)
		if rep.Node.Name != "Image 1" {
			t.Fatalf("reused auto name = %#v", rep.Node)
		}
		if _, err := fx.projects.RestoreCanvasNodesWithOptions(fx.ctx, p.ID, s, node.RestoreNodesOptions{}); err != nil {
			t.Fatal(err)
		}
		if got, _ := fx.nodes.GetNode(fx.ctx, orig.Node.ID); got.Name != "Image 1" || !got.NameIsAuto {
			t.Fatalf("restored duplicate auto name = %#v", got)
		}
	})
}
