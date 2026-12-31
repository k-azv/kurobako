package undo_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

var (
	undoTwoFrameVideoOnce  sync.Once
	undoTwoFrameVideoBytes []byte
	undoTwoFrameVideoErr   error
)

func writeUndoTwoFrameVideo(t *testing.T) string {
	t.Helper()
	undoTwoFrameVideoOnce.Do(func() {
		tmpDir, err := os.MkdirTemp("", "kurobako-undo-video-*")
		if err != nil {
			undoTwoFrameVideoErr = err
			return
		}
		defer func() { _ = os.RemoveAll(tmpDir) }()
		samplePath := filepath.Join(tmpDir, "clip.mp4")
		args := []string{
			"-v", "error", "-y", "-threads", "1",
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
			"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=2:d=0.5",
			"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", samplePath,
		}
		if out, err := exec.Command("ffmpeg", args...).CombinedOutput(); err != nil {
			undoTwoFrameVideoErr = errors.New("ffmpeg: " + err.Error() + " " + string(out))
			return
		}
		undoTwoFrameVideoBytes, undoTwoFrameVideoErr = os.ReadFile(samplePath)
	})
	if undoTwoFrameVideoErr != nil {
		t.Fatalf("cached undo two-frame video: %v", undoTwoFrameVideoErr)
	}
	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, undoTwoFrameVideoBytes, 0o600); err != nil {
		t.Fatalf("write undo two-frame video: %v", err)
	}
	return path
}

func setupUndoVideoSource(t *testing.T, f *undoFixture, projectID, name string) (project.CanvasNode, asset.Asset) {
	t.Helper()
	video, err := f.assets.ImportMediaFile(f.ctx, projectID, writeUndoTwoFrameVideo(t))
	if err != nil {
		t.Fatal(err)
	}
	source, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, projectID, video.ID, 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.RenameNode(f.ctx, source.Node.ID, name); err != nil {
		t.Fatal(err)
	}
	canvas, err := f.projects.GetCanvas(f.ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	for _, layout := range canvas.Nodes {
		if layout.Node.ID == source.Node.ID {
			return layout, video
		}
	}
	t.Fatalf("source node %q missing from canvas", source.Node.ID)
	return project.CanvasNode{}, asset.Asset{}
}

func TestExtractVideoFrameNodeUndoRedoRoundTripPreservesSlotAndContent(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "视频抽帧撤重")
	source, video := setupUndoVideoSource(t, f, proj.ID, "Clip:01")
	downstream, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 600, 20)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, source.Node.ID, downstream.Node.ID); err != nil {
		t.Fatal(err)
	}
	sourceBefore, err := f.nodes.GetNode(f.ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	canvasBefore, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}

	created, err := f.undo.ExtractVideoFrameNode(f.ctx, project.ExtractVideoFrameNodeRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Mode: "first", TimestampMS: 0, PositionX: 320, PositionY: 80,
	})
	if err != nil {
		t.Fatal(err)
	}
	createdID := created.Node.Node.ID
	full, err := f.nodes.GetNode(f.ctx, createdID)
	if err != nil {
		t.Fatal(err)
	}
	if full.Name != "Clip:01 · First Frame" || !full.NameIsAuto || !full.TypeLocked ||
		full.Config == nil || len(full.Config.References) != 1 {
		t.Fatalf("created node = %#v", full)
	}
	slot := full.Config.References[0]
	if slot.Kind != "node_reference" || slot.SourceNodeID != source.Node.ID || slot.ID == "" {
		t.Fatalf("created config slot = %#v", slot)
	}
	if len(full.NodeReferences) != 1 || full.NodeReferences[0].SourceNodeID != source.Node.ID ||
		full.NodeReferences[0].CurrentAssetID != video.ID {
		t.Fatalf("created node references = %#v", full.NodeReferences)
	}
	storedAsset, err := f.assets.GetAsset(f.ctx, created.Node.Node.CurrentAssetID)
	if err != nil {
		t.Fatal(err)
	}
	frameBytes, err := os.ReadFile(filepath.Join(f.media.Root(), filepath.FromSlash(storedAsset.RelativePath)))
	if err != nil {
		t.Fatal(err)
	}
	if state, err := f.undo.State(f.ctx, proj.ID); err != nil || !state.CanUndo || state.Depth != 1 || state.NextKind != undo.KindCreateNode || state.CanRedo {
		t.Fatalf("state after extract = %#v err=%v", state, err)
	}

	undone, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !undone.Applied || undone.Kind != undo.KindCreateNode ||
		undone.OpensConfig || undone.NoticeCode != "" ||
		!undone.State.CanRedo || undone.State.RedoDepth != 1 || undone.State.NextRedoKind != undo.KindCreateNode {
		t.Fatalf("undo extract = %#v err=%v", undone, err)
	}
	if _, err := f.nodes.GetNode(f.ctx, createdID); err == nil {
		t.Fatal("created node survived undo")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "node_not_found" {
		t.Fatalf("missing created node err = %v", err)
	}
	canvasAfterUndo, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canvasAfterUndo.Nodes) != len(canvasBefore.Nodes) {
		t.Fatalf("canvas after undo = %#v", canvasAfterUndo.Nodes)
	}
	sourceAfterUndo, err := f.nodes.GetNode(f.ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(sourceBefore, sourceAfterUndo) {
		t.Fatalf("source mutated by undo:\nbefore=%#v\nafter=%#v", sourceBefore, sourceAfterUndo)
	}

	redone, err := f.undo.Redo(f.ctx, proj.ID)
	if err != nil || !redone.Applied || redone.Kind != undo.KindCreateNode ||
		redone.TargetNodeID != createdID || redone.OpensConfig || redone.NoticeCode != "" {
		t.Fatalf("redo extract = %#v err=%v", redone, err)
	}
	restoredFull, err := f.nodes.GetNode(f.ctx, createdID)
	if err != nil {
		t.Fatal(err)
	}
	if restoredFull.ID != full.ID || restoredFull.Name != full.Name || restoredFull.NameIsAuto != full.NameIsAuto ||
		restoredFull.Type != full.Type || restoredFull.TypeLocked != full.TypeLocked ||
		restoredFull.CurrentAssetID != full.CurrentAssetID ||
		restoredFull.SelectedVersionID != full.SelectedVersionID ||
		restoredFull.NextVersionNumber != full.NextVersionNumber {
		t.Fatalf("restored node mismatch:\nbefore=%#v\nafter=%#v", full, restoredFull)
	}
	if restoredFull.Config == nil || len(restoredFull.Config.References) != 1 ||
		restoredFull.Config.References[0] != slot {
		t.Fatalf("restored config = %#v, want slot %#v", restoredFull.Config, slot)
	}
	if len(restoredFull.NodeReferences) != 1 ||
		restoredFull.NodeReferences[0].SourceNodeID != full.NodeReferences[0].SourceNodeID ||
		restoredFull.NodeReferences[0].SourceType != full.NodeReferences[0].SourceType ||
		restoredFull.NodeReferences[0].CurrentAssetID != full.NodeReferences[0].CurrentAssetID ||
		restoredFull.NodeReferences[0].SourceMedia == nil || full.NodeReferences[0].SourceMedia == nil ||
		*restoredFull.NodeReferences[0].SourceMedia != *full.NodeReferences[0].SourceMedia {
		t.Fatalf("restored references = %#v (media %#v), want %#v (media %#v)",
			restoredFull.NodeReferences, restoredFull.NodeReferences[0].SourceMedia,
			full.NodeReferences, full.NodeReferences[0].SourceMedia)
	}
	canvasAfterRedo, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	var restoredLayout *project.CanvasNode
	for index := range canvasAfterRedo.Nodes {
		if canvasAfterRedo.Nodes[index].Node.ID == createdID {
			restoredLayout = &canvasAfterRedo.Nodes[index]
			break
		}
	}
	if restoredLayout == nil || restoredLayout.X != 320 || restoredLayout.Y != 80 ||
		restoredLayout.Width != created.Node.Width || restoredLayout.Height != created.Node.Height ||
		restoredLayout.ZIndex != created.Node.ZIndex {
		t.Fatalf("restored layout = %#v, want %#v", restoredLayout, created.Node)
	}
	restoredAsset, err := f.assets.GetAsset(f.ctx, restoredFull.CurrentAssetID)
	if err != nil || restoredAsset.RelativePath != storedAsset.RelativePath || restoredAsset.Name != storedAsset.Name {
		t.Fatalf("restored asset = %#v err=%v, want %#v", restoredAsset, err, storedAsset)
	}
	restoredBytes, err := os.ReadFile(filepath.Join(f.media.Root(), filepath.FromSlash(restoredAsset.RelativePath)))
	if err != nil || !bytes.Equal(restoredBytes, frameBytes) {
		t.Fatalf("restored frame bytes changed: err=%v", err)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, restoredFull.CurrentAssetID)
	if err != nil || deriv == nil || deriv.Operation != node.DerivationOpVideoExtractFrame ||
		len(deriv.Inputs) != 1 || deriv.Inputs[0].InputAssetID != video.ID {
		t.Fatalf("restored derivation = %#v err=%v", deriv, err)
	}

	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
		t.Fatalf("second undo = %#v err=%v", res, err)
	}
	if res, err := f.undo.Redo(f.ctx, proj.ID); err != nil || !res.Applied ||
		res.TargetNodeID != createdID || res.Kind != undo.KindCreateNode {
		t.Fatalf("second redo = %#v err=%v", res, err)
	}
}

func TestExtractVideoFrameNodeUndoGuards(t *testing.T) {
	t.Parallel()

	t.Run("has_outputs_guard_keeps_node", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "视频抽帧成果守卫")
		source, video := setupUndoVideoSource(t, f, proj.ID, "Source")
		created, err := f.undo.ExtractVideoFrameNode(f.ctx, project.ExtractVideoFrameNodeRequest{
			ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
			Mode: "first", PositionX: 20, PositionY: 20,
		})
		if err != nil {
			t.Fatal(err)
		}
		insertSucceededTaskForTest(t, f, proj.ID, created.Node.Node.ID, "image", "frame-output-task")
		guarded, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || guarded.Applied || guarded.Kind != undo.KindCreateNode ||
			guarded.NoticeCode != undo.NoticeCreateSkippedHasOutputs || guarded.State.CanRedo {
			t.Fatalf("guarded undo = %#v err=%v", guarded, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, created.Node.Node.ID); err != nil {
			t.Fatalf("guarded node missing: %v", err)
		}
	})

	t.Run("primary_asset_deleted", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "视频抽帧主图已删")
		source, video := setupUndoVideoSource(t, f, proj.ID, "Source")
		created, err := f.undo.ExtractVideoFrameNode(f.ctx, project.ExtractVideoFrameNodeRequest{
			ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
			Mode: "first", PositionX: 20, PositionY: 20,
		})
		if err != nil {
			t.Fatal(err)
		}
		assetID := created.Node.Node.CurrentAssetID
		if undone, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !undone.Applied {
			t.Fatalf("undo = %#v err=%v", undone, err)
		}
		deleteUnusedAssetForTest(t, f, assetID)
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if !errors.Is(err, node.ErrRestoreMediaDeleted) || redone.Applied {
			t.Fatalf("redo with deleted frame asset = %#v err=%v", redone, err)
		}
		if _, err := f.nodes.GetNode(f.ctx, created.Node.Node.ID); err == nil {
			t.Fatal("node restored despite deleted primary asset")
		}
		if state, err := f.undo.State(f.ctx, proj.ID); err != nil || state.CanRedo || state.RedoDepth != 0 {
			t.Fatalf("state after failed redo = %#v err=%v", state, err)
		}
	})

	t.Run("source_deleted_restores_with_skipped_edge", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "视频抽帧源节点已删")
		source, video := setupUndoVideoSource(t, f, proj.ID, "Source")
		created, err := f.undo.ExtractVideoFrameNode(f.ctx, project.ExtractVideoFrameNodeRequest{
			ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
			Mode: "first", PositionX: 20, PositionY: 20,
		})
		if err != nil {
			t.Fatal(err)
		}
		full, err := f.nodes.GetNode(f.ctx, created.Node.Node.ID)
		if err != nil {
			t.Fatal(err)
		}
		if undone, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !undone.Applied {
			t.Fatalf("undo = %#v err=%v", undone, err)
		}
		// 绕过撤销服务直接删除上游源节点，模拟历史栈外删除
		if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{source.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		redone, err := f.undo.Redo(f.ctx, proj.ID)
		if err != nil || !redone.Applied || redone.Kind != undo.KindCreateNode ||
			redone.TargetNodeID != full.ID || redone.OpensConfig ||
			redone.NoticeCode != undo.NoticeRestoredWithSkipped || redone.NoticeParams == nil ||
			*redone.NoticeParams != (undo.UndoNoticeParams{SkippedEdges: 1}) {
			t.Fatalf("redo with deleted source = %#v err=%v", redone, err)
		}
		restored, err := f.nodes.GetNode(f.ctx, full.ID)
		if err != nil {
			t.Fatal(err)
		}
		if restored.Name != full.Name || restored.CurrentAssetID != full.CurrentAssetID ||
			len(restored.NodeReferences) != 0 ||
			(restored.Config != nil && len(restored.Config.References) != 0) {
			t.Fatalf("restored node with missing source = %#v", restored)
		}
	})

	t.Run("failed_extract_keeps_redo_stack", func(t *testing.T) {
		t.Parallel()
		f := newUndoFixture(t)
		proj := f.createProject(t, "视频抽帧失败保重做")
		source, video := setupUndoVideoSource(t, f, proj.ID, "Source")
		request := project.ExtractVideoFrameNodeRequest{
			ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
			Mode: "first", PositionX: 20, PositionY: 20,
		}
		created, err := f.undo.ExtractVideoFrameNode(f.ctx, request)
		if err != nil {
			t.Fatal(err)
		}
		if undone, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !undone.Applied {
			t.Fatalf("undo = %#v err=%v", undone, err)
		}
		invalid := request
		invalid.Mode = "middle"
		if _, err := f.undo.ExtractVideoFrameNode(f.ctx, invalid); err == nil {
			t.Fatal("invalid mode extract succeeded")
		}
		if state, err := f.undo.State(f.ctx, proj.ID); err != nil ||
			!state.CanRedo || state.RedoDepth != 1 || state.NextRedoKind != undo.KindCreateNode {
			t.Fatalf("redo stack cleared by failed extract: %#v err=%v", state, err)
		}
		second, err := f.undo.ExtractVideoFrameNode(f.ctx, request)
		if err != nil {
			t.Fatal(err)
		}
		if second.Node.Node.ID == created.Node.Node.ID {
			t.Fatal("new extraction reused prior node id")
		}
		if state, err := f.undo.State(f.ctx, proj.ID); err != nil ||
			!state.CanUndo || state.Depth != 1 || state.CanRedo || state.RedoDepth != 0 {
			t.Fatalf("state after new extract = %#v err=%v", state, err)
		}
	})
}

func TestExtractVideoFrameNodeRejectsMissingProjectWithoutPush(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	if _, err := f.undo.ExtractVideoFrameNode(context.Background(), project.ExtractVideoFrameNodeRequest{
		ProjectID: "", SourceNodeID: "n", SourceAssetID: "a", Mode: "first",
	}); err == nil {
		t.Fatal("empty project extract succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "project_id_required" {
		t.Fatalf("empty project extract err = %v", err)
	}
	if _, err := f.undo.State(f.ctx, ""); err == nil {
		t.Fatal("state for empty project succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "project_id_required" {
		t.Fatalf("state for empty project err = %v", err)
	}
}
