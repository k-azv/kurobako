package undo_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

type undoLibraryMediaAdapter struct {
	library *library.Service
}

func (adapter undoLibraryMediaAdapter) GetLibraryMediaItem(ctx context.Context, id, targetProjectID string) (node.LibraryItemMedia, error) {
	item, err := adapter.library.GetAuthorizedMediaItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryItemMedia{}, err
	}
	return node.LibraryItemMedia{
		ID:        item.ID,
		Scope:     item.Scope,
		ProjectID: item.ProjectID,
		Kind:      item.Kind,
		Name:      item.Name,
		BlobID:    item.BlobID,
	}, nil
}

func (adapter undoLibraryMediaAdapter) GetLibraryTextItem(ctx context.Context, id, targetProjectID string) (node.LibraryTextItem, error) {
	item, err := adapter.library.GetAuthorizedTextItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryTextItem{}, err
	}
	return node.LibraryTextItem{
		ID:        item.ID,
		Scope:     item.Scope,
		ProjectID: item.ProjectID,
		Kind:      item.Kind,
		Name:      item.Name,
		TextBody:  item.TextBody,
	}, nil
}

func writeUndoMediaFile(t *testing.T, name string, data []byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func undoTestMP4(t *testing.T) []byte {
	t.Helper()
	path := filepath.Join(t.TempDir(), "sample.mp4")
	if out, err := exec.Command(
		"ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=16x16:rate=10",
		"-t", "0.2", "-c", "mpeg4", path,
	).CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg sample mp4: %v %s", err, out)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func assertEmptyNodeRestored(t *testing.T, f *undoFixture, nodeID string, wantName string, wantAuto, wantLocked bool) {
	t.Helper()
	restored, err := f.nodes.GetNode(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.CurrentAssetID != "" || restored.SelectedVersionID != "" ||
		restored.TextBody != "" || restored.Media != nil ||
		restored.Name != wantName || restored.NameIsAuto != wantAuto || restored.TypeLocked != wantLocked {
		t.Fatalf("restored node = %#v, want empty name=%q auto=%v locked=%v", restored, wantName, wantAuto, wantLocked)
	}
}

func TestUndoEmptyMediaNodeFillFromAssetRestoresEmptyAndKeepsCreateUndo(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "空节点素材首填")
	created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	original := created.Node
	if original.TypeLocked || !original.NameIsAuto {
		t.Fatalf("initial canvas node = %#v", original)
	}
	assetRecord := f.importPNG(t, proj.ID, "海报.png", 1)

	filled, err := f.undo.FillEmptyNodeFromAsset(f.ctx, original.ID, assetRecord.ID)
	if err != nil {
		t.Fatal(err)
	}
	if filled.CurrentAssetID != assetRecord.ID || filled.Name != "海报" || !filled.NameIsAuto || !filled.TypeLocked {
		t.Fatalf("filled = %#v", filled)
	}
	st, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || st.Depth != 2 || st.NextKind != undo.KindNodeContent {
		t.Fatalf("state after fill = %#v, err=%v", st, err)
	}

	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindNodeContent ||
		res.TargetNodeID != original.ID || res.OpensConfig {
		t.Fatalf("undo fill = %#v, err=%v", res, err)
	}
	assertEmptyNodeRestored(t, f, original.ID, original.Name, true, false)

	deleteRes, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !deleteRes.Applied || deleteRes.Kind != undo.KindCreateNode || deleteRes.TargetNodeID != "" {
		t.Fatalf("second undo = %#v, err=%v", deleteRes, err)
	}
	canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil || len(canvas.Nodes) != 0 {
		t.Fatalf("canvas after second undo = %#v, err=%v", canvas, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, original.ID); err == nil {
		t.Fatalf("node still exists after second undo")
	}
}

func TestUndoEmptyMediaNodeFillFromLibraryItemRestoresEmpty(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	f.nodes.AttachLibraryItems(undoLibraryMediaAdapter{library: f.libraries})
	proj := f.createProject(t, "空节点资源库首填")
	source := f.importPNG(t, proj.ID, "library-source.png", 2)
	item, err := f.libraries.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, AssetID: source.ID, Name: "镜头参考.png",
	})
	if err != nil {
		t.Fatal(err)
	}
	created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	original := created.Node

	filled, err := f.undo.FillEmptyNodeFromLibraryItem(f.ctx, original.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if filled.CurrentAssetID == "" || filled.Name != "镜头参考" || !filled.NameIsAuto || !filled.TypeLocked {
		t.Fatalf("filled = %#v", filled)
	}
	st, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || st.Depth != 2 || st.NextKind != undo.KindNodeContent {
		t.Fatalf("state after fill = %#v, err=%v", st, err)
	}

	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindNodeContent ||
		res.TargetNodeID != original.ID || res.OpensConfig {
		t.Fatalf("undo fill = %#v, err=%v", res, err)
	}
	assertEmptyNodeRestored(t, f, original.ID, original.Name, true, false)
}

func TestUndoEmptyMediaNodeFillFromMediaFileRestoresEmptyAudioNode(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "空节点音频文件首填")
	path := writeUndoMediaFile(t, "配音.wav", testkit.MinimalWAV())
	created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "audio", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	original := created.Node

	filled, err := f.undo.FillEmptyNodeFromMediaFile(f.ctx, original.ID, path)
	if err != nil {
		t.Fatal(err)
	}
	if filled.CurrentAssetID == "" || filled.Name != "配音" || !filled.NameIsAuto || !filled.TypeLocked {
		t.Fatalf("filled = %#v", filled)
	}
	st, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || st.Depth != 2 || st.NextKind != undo.KindNodeContent {
		t.Fatalf("state after fill = %#v, err=%v", st, err)
	}

	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindNodeContent ||
		res.TargetNodeID != original.ID || res.OpensConfig {
		t.Fatalf("undo fill = %#v, err=%v", res, err)
	}
	assertEmptyNodeRestored(t, f, original.ID, original.Name, true, false)
}

func TestUndoEmptyMediaNodeFillFromMediaReaderRestoresEmptyVideoNode(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "空节点视频上传首填")
	mp4 := undoTestMP4(t)
	created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "video", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	original := created.Node

	filled, err := f.undo.FillEmptyNodeFromMediaReader(
		f.ctx, original.ID, "clip.mp4", "video/mp4", bytes.NewReader(mp4))
	if err != nil {
		t.Fatal(err)
	}
	if filled.CurrentAssetID == "" || filled.Name != "clip" || !filled.NameIsAuto || !filled.TypeLocked {
		t.Fatalf("filled = %#v", filled)
	}
	st, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || st.Depth != 2 || st.NextKind != undo.KindNodeContent {
		t.Fatalf("state after fill = %#v, err=%v", st, err)
	}

	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindNodeContent ||
		res.TargetNodeID != original.ID || res.OpensConfig {
		t.Fatalf("undo fill = %#v, err=%v", res, err)
	}
	assertEmptyNodeRestored(t, f, original.ID, original.Name, true, false)
}

func TestUndoSetNodeContentAndMediaOnEmptyNodeRecordUndoableStep(t *testing.T) {
	t.Parallel()

	t.Run("set_node_content", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "空节点SetNodeContent")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		original := created.Node
		assetRecord := f.importPNG(t, proj.ID, "素材.png", 1)
		filled, err := f.undo.SetNodeContent(f.ctx, original.ID, assetRecord.ID)
		if err != nil {
			t.Fatal(err)
		}
		if filled.CurrentAssetID != assetRecord.ID || !filled.TypeLocked ||
			filled.Name != original.Name || filled.NameIsAuto != original.NameIsAuto {
			t.Fatalf("filled = %#v", filled)
		}
		st, err := f.undo.State(f.ctx, proj.ID)
		if err != nil || st.Depth != 2 || st.NextKind != undo.KindNodeContent {
			t.Fatalf("state after set content = %#v, err=%v", st, err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent || res.TargetNodeID != original.ID {
			t.Fatalf("undo set content = %#v, err=%v", res, err)
		}
		assertEmptyNodeRestored(t, f, original.ID, original.Name, original.NameIsAuto, false)
	})

	t.Run("set_node_media_from_file", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "空节点SetNodeMediaFromFile")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		original := created.Node
		path := writeUndoMediaFile(t, "替换前.png", testkit.PNG(4, 4))
		filled, err := f.undo.SetNodeMediaFromFile(f.ctx, original.ID, path)
		if err != nil {
			t.Fatal(err)
		}
		if filled.PreviousAssetID != "" || filled.Node.Name != "替换前" || !filled.Node.NameIsAuto {
			t.Fatalf("filled = %#v", filled)
		}
		st, err := f.undo.State(f.ctx, proj.ID)
		if err != nil || st.Depth != 2 || st.NextKind != undo.KindNodeContent {
			t.Fatalf("state after set media file = %#v, err=%v", st, err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
			t.Fatalf("undo set media file = %#v, err=%v", res, err)
		}
		assertEmptyNodeRestored(t, f, original.ID, original.Name, true, false)
	})

	t.Run("set_node_media_from_reader", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "空节点SetNodeMediaFromReader")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		original := created.Node
		filled, err := f.undo.SetNodeMediaFromReader(
			f.ctx, original.ID, "粘贴.png", "image/png", bytes.NewReader(testkit.PNG(4, 4)))
		if err != nil {
			t.Fatal(err)
		}
		if filled.PreviousAssetID != "" || filled.Node.Name != "粘贴" || !filled.Node.NameIsAuto {
			t.Fatalf("filled = %#v", filled)
		}
		st, err := f.undo.State(f.ctx, proj.ID)
		if err != nil || st.Depth != 2 || st.NextKind != undo.KindNodeContent {
			t.Fatalf("state after set media reader = %#v, err=%v", st, err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
			t.Fatalf("undo set media reader = %#v, err=%v", res, err)
		}
		assertEmptyNodeRestored(t, f, original.ID, original.Name, true, false)
	})

	t.Run("explicit_replacement_restores_previous_content", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "显式替换恢复先前内容")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		first := f.importPNG(t, proj.ID, "first.png", 1)
		second := f.importPNG(t, proj.ID, "second.png", 2)
		if _, err := f.undo.SetNodeContent(f.ctx, created.Node.ID, first.ID); err != nil {
			t.Fatal(err)
		}
		replaced, err := f.undo.SetNodeContent(f.ctx, created.Node.ID, second.ID)
		if err != nil {
			t.Fatal(err)
		}
		if replaced.CurrentAssetID != second.ID {
			t.Fatalf("replaced = %#v", replaced)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent || res.TargetNodeID != created.Node.ID {
			t.Fatalf("undo replacement = %#v, err=%v", res, err)
		}
		restored, err := f.nodes.GetNode(f.ctx, created.Node.ID)
		if err != nil || restored.CurrentAssetID != first.ID || !restored.TypeLocked {
			t.Fatalf("restored after replacement undo = %#v, err=%v", restored, err)
		}
	})
}

func TestUndoEmptyNodeFillPreservesCustomNameAndTypeLockRules(t *testing.T) {
	t.Parallel()

	t.Run("custom_name_preserved", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "空节点自定义名首填")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.RenameNode(f.ctx, created.Node.ID, "主图"); err != nil {
			t.Fatal(err)
		}
		assetRecord := f.importPNG(t, proj.ID, "poster.png", 1)
		filled, err := f.undo.FillEmptyNodeFromAsset(f.ctx, created.Node.ID, assetRecord.ID)
		if err != nil {
			t.Fatal(err)
		}
		if filled.Name != "主图" || filled.NameIsAuto {
			t.Fatalf("filled name = %q auto=%v, want custom 主图", filled.Name, filled.NameIsAuto)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
			t.Fatalf("undo fill = %#v, err=%v", res, err)
		}
		assertEmptyNodeRestored(t, f, created.Node.ID, "主图", false, false)
	})

	t.Run("existing_type_lock_kept", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "空节点已有类型锁")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL:  "UPDATE nodes SET type_locked=1 WHERE id=?",
			Args: []any{created.Node.ID},
		}}); err != nil {
			t.Fatal(err)
		}
		assetRecord := f.importPNG(t, proj.ID, "locked.png", 1)
		if _, err := f.undo.FillEmptyNodeFromAsset(f.ctx, created.Node.ID, assetRecord.ID); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
			t.Fatalf("undo fill = %#v, err=%v", res, err)
		}
		assertEmptyNodeRestored(t, f, created.Node.ID, created.Node.Name, true, true)
	})

	t.Run("generation_version_keeps_type_lock", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "空节点已存在版本")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		assetRecord := f.importPNG(t, proj.ID, "filled.png", 1)
		if _, err := f.undo.FillEmptyNodeFromAsset(f.ctx, created.Node.ID, assetRecord.ID); err != nil {
			t.Fatal(err)
		}
		output := f.importPNG(t, proj.ID, "output.png", 2)
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `INSERT INTO generation_versions(
				id,project_id,node_id,task_id,version_number,output_asset_id,created_at
			) VALUES('ver-lock-only',?,?,NULL,1,?,1)`,
			Args: []any{proj.ID, created.Node.ID, output.ID},
		}}); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
			t.Fatalf("undo fill with version = %#v, err=%v", res, err)
		}
		assertEmptyNodeRestored(t, f, created.Node.ID, created.Node.Name, true, true)
	})

	t.Run("async_generation_output_skips_restore", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "空节点异步成果保护")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		assetRecord := f.importPNG(t, proj.ID, "filled.png", 1)
		if _, err := f.undo.FillEmptyNodeFromAsset(f.ctx, created.Node.ID, assetRecord.ID); err != nil {
			t.Fatal(err)
		}
		generated := f.importPNG(t, proj.ID, "generated.png", 2)
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
			{
				SQL: `INSERT INTO generation_versions(
					id,project_id,node_id,task_id,version_number,output_asset_id,created_at
				) VALUES('ver-async',?,?,NULL,1,?,1)`,
				Args: []any{proj.ID, created.Node.ID, generated.ID},
			},
			{
				SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id='ver-async',type_locked=1 WHERE id=?",
				Args: []any{generated.ID, created.Node.ID},
			},
		}); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || res.Applied || res.NoticeCode != undo.NoticeContentChangedSkipped ||
			res.Kind != undo.KindNodeContent || res.TargetNodeID != created.Node.ID {
			t.Fatalf("undo fill after async generation = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNode(f.ctx, created.Node.ID)
		if err != nil || got.CurrentAssetID != generated.ID || got.SelectedVersionID != "ver-async" ||
			!got.TypeLocked || got.VersionCount != 1 {
			t.Fatalf("async output clobbered by empty fill undo = %#v, err=%v", got, err)
		}
	})
}

func TestUndoEmptyNodeFillFailureLeavesStackTopUnchanged(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "空节点填图失败")
	created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	before, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || before.Depth != 1 || before.NextKind != undo.KindCreateNode || before.HeadCommandID == "" {
		t.Fatalf("initial state = %#v, err=%v", before, err)
	}

	if _, err := f.undo.FillEmptyNodeFromAsset(f.ctx, created.Node.ID, "missing-asset"); err == nil {
		t.Fatal("FillEmptyNodeFromAsset with missing asset succeeded")
	}
	if after, err := f.undo.State(f.ctx, proj.ID); err != nil || after != before {
		t.Fatalf("state after failed asset fill = %#v, want %#v, err=%v", after, before, err)
	}
	broken := writeUndoMediaFile(t, "broken.png", []byte("not an image"))
	if _, err := f.undo.FillEmptyNodeFromMediaFile(f.ctx, created.Node.ID, broken); err == nil {
		t.Fatal("FillEmptyNodeFromMediaFile with corrupt media succeeded")
	}
	if after, err := f.undo.State(f.ctx, proj.ID); err != nil || after != before {
		t.Fatalf("state after failed media fill = %#v, want %#v, err=%v", after, before, err)
	}
	if _, err := f.undo.SetNodeMediaFromFile(f.ctx, created.Node.ID, broken); err == nil {
		t.Fatal("SetNodeMediaFromFile with corrupt media succeeded")
	}
	if after, err := f.undo.State(f.ctx, proj.ID); err != nil || after != before {
		t.Fatalf("state after failed set media = %#v, want %#v, err=%v", after, before, err)
	}

	assetRecord := f.importPNG(t, proj.ID, "valid.png", 1)
	if _, err := f.undo.FillEmptyNodeFromAsset(f.ctx, created.Node.ID, assetRecord.ID); err != nil {
		t.Fatal(err)
	}
	filledState, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || filledState.Depth != 2 || filledState.NextKind != undo.KindNodeContent {
		t.Fatalf("state after successful fill = %#v, err=%v", filledState, err)
	}
	if _, err := f.undo.FillEmptyNodeFromAsset(f.ctx, created.Node.ID, assetRecord.ID); !errors.Is(err, node.ErrNodeNotEmpty) {
		t.Fatalf("second fill err = %v, want ErrNodeNotEmpty", err)
	}
	if after, err := f.undo.State(f.ctx, proj.ID); err != nil || after != filledState {
		t.Fatalf("state after rejected non-empty fill = %#v, want %#v, err=%v", after, filledState, err)
	}
}

func TestUndoAtomicCanvasNodeCreationRemainsSingleStep(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	f.nodes.AttachLibraryItems(undoLibraryMediaAdapter{library: f.libraries})

	assertAtomicCreateUndo := func(t *testing.T, projectID, nodeID string) {
		t.Helper()
		st, err := f.undo.State(f.ctx, projectID)
		if err != nil || st.Depth != 1 || st.NextKind != undo.KindCreateNode {
			t.Fatalf("state = %#v, err=%v", st, err)
		}
		res, err := f.undo.Undo(f.ctx, projectID)
		if err != nil || !res.Applied || res.Kind != undo.KindCreateNode || res.TargetNodeID != "" {
			t.Fatalf("undo = %#v, err=%v", res, err)
		}
		canvas, err := f.projects.GetCanvas(f.ctx, projectID)
		if err != nil || len(canvas.Nodes) != 0 {
			t.Fatalf("canvas = %#v, err=%v", canvas, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, nodeID); err == nil {
			t.Fatalf("node %s survived single-step create undo", nodeID)
		}
	}

	t.Run("from_asset", func(t *testing.T) {
		proj := f.createProject(t, "原子创建素材")
		assetRecord := f.importPNG(t, proj.ID, "atomic-asset.png", 1)
		created, err := f.undo.CreateCanvasNodeFromAsset(f.ctx, proj.ID, assetRecord.ID, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		assertAtomicCreateUndo(t, proj.ID, created.Node.ID)
	})

	t.Run("from_library_item", func(t *testing.T) {
		proj := f.createProject(t, "原子创建资源库条目")
		source := f.importPNG(t, proj.ID, "atomic-source.png", 2)
		item, err := f.libraries.SaveProjectAssetToLibrary(f.ctx, library.SaveAssetToLibraryInput{
			Scope: library.ScopeProject, ProjectID: proj.ID, AssetID: source.ID, Name: "条目.png",
		})
		if err != nil {
			t.Fatal(err)
		}
		created, err := f.undo.CreateCanvasNodeFromLibraryItem(f.ctx, proj.ID, item.ID, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		assertAtomicCreateUndo(t, proj.ID, created.Node.ID)
	})

	t.Run("from_media_file", func(t *testing.T) {
		proj := f.createProject(t, "原子创建本地文件")
		path := writeUndoMediaFile(t, "atomic-file.png", testkit.PNG(4, 4))
		created, err := f.undo.CreateCanvasNodeFromMediaFile(f.ctx, proj.ID, path, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		assertAtomicCreateUndo(t, proj.ID, created.Node.ID)
	})

	t.Run("from_media_reader", func(t *testing.T) {
		proj := f.createProject(t, "原子创建上传流")
		created, err := f.undo.CreateCanvasNodeFromMediaReader(
			f.ctx, proj.ID, "atomic-reader.png", "image/png", bytes.NewReader(testkit.PNG(4, 4)), 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		assertAtomicCreateUndo(t, proj.ID, created.Node.ID)
	})
}

func TestUndoEmptyTextNodeFillRestoresEmptyAndName(t *testing.T) {
	t.Parallel()

	t.Run("fill_empty_text_node", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "空文本首填撤销")
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		original := created.Node
		filled, err := f.undo.FillEmptyTextNode(f.ctx, original.ID, "第一场正文")
		if err != nil {
			t.Fatal(err)
		}
		if filled.TextBody != "第一场正文" || filled.CurrentAssetID == "" || !filled.TypeLocked {
			t.Fatalf("filled = %#v", filled)
		}
		st, err := f.undo.State(f.ctx, proj.ID)
		if err != nil || st.Depth != 2 || st.NextKind != undo.KindTextBody {
			t.Fatalf("state after text fill = %#v, err=%v", st, err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindTextBody || res.TargetNodeID != original.ID {
			t.Fatalf("undo text fill = %#v, err=%v", res, err)
		}
		assertEmptyNodeRestored(t, f, original.ID, original.Name, true, false)
	})

	t.Run("fill_empty_text_node_from_library_item", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		f.nodes.AttachLibraryTextItems(undoLibraryMediaAdapter{library: f.libraries})
		proj := f.createProject(t, "空文本资源库首填撤销")
		item, err := f.libraries.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{
			Scope: library.ScopeProject, ProjectID: proj.ID, Name: "分镜", TextBody: "场景正文",
		})
		if err != nil {
			t.Fatal(err)
		}
		created, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		original := created.Node
		filled, err := f.undo.FillEmptyTextNodeFromLibraryItem(f.ctx, original.ID, item.ID)
		if err != nil {
			t.Fatal(err)
		}
		if filled.TextBody != "场景正文" || filled.Name != "分镜" || !filled.NameIsAuto || !filled.TypeLocked {
			t.Fatalf("filled = %#v", filled)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent || res.TargetNodeID != original.ID {
			t.Fatalf("undo library text fill = %#v, err=%v", res, err)
		}
		assertEmptyNodeRestored(t, f, original.ID, original.Name, true, false)
	})
}
