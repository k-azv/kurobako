package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func writeDesktopTwoFrameVideo(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "two-frames.mp4")
	command := exec.Command("ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
		"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=2:d=0.5",
		"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
		"-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
	if out, err := command.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
	return path
}

func desktopFrameColor(t *testing.T, img image.Image) string {
	t.Helper()
	bounds := img.Bounds()
	r, g, b, _ := img.At(bounds.Min.X+bounds.Dx()/2, bounds.Min.Y+bounds.Dy()/2).RGBA()
	r8, g8, b8 := uint8(r>>8), uint8(g>>8), uint8(b>>8)
	switch {
	case r8 > 180 && g8 < 90 && b8 < 90:
		return "red"
	case b8 > 180 && r8 < 90 && g8 < 90:
		return "blue"
	default:
		t.Fatalf("unexpected center pixel rgb(%d,%d,%d)", r8, g8, b8)
		return ""
	}
}

func assertDesktopExtractionEvents(t *testing.T, changes []platform.Change, projectID, assetID, nodeID, sourceNodeID string) {
	t.Helper()
	keys := make([][3]string, 0, len(changes))
	for _, change := range changes {
		if change.Resource == platform.NodeResource && change.ID == sourceNodeID {
			t.Fatalf("source node received unexpected change event: %#v", change)
		}
		keys = append(keys, [3]string{change.Resource, change.ID, change.Kind})
	}
	want := [][3]string{
		{platform.AssetResource, assetID, "created"},
		{platform.ProjectResource, projectID, "canvas-updated"},
		{platform.NodeResource, nodeID, "created"},
		{platform.UndoResource, projectID, "updated"},
	}
	if !reflect.DeepEqual(keys, want) {
		t.Fatalf("extraction events = %#v, want %#v", keys, want)
	}
}

func TestProjectsAPIExtractVideoFrameNodeLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openDesktopServices(t)
	projAPI := projectsAPI{service: s.Projects, undo: s.Undo}
	undoBinding := undoAPI{service: s.Undo}
	assetsBinding := assetsAPI{service: s.Assets}

	proj := must(projAPI.CreateProject(ctx, "视频抽帧绑定"))(t)
	video := must(assetsBinding.ImportMediaFile(ctx, proj.ID, writeDesktopTwoFrameVideo(t)))(t)
	if video.Kind != "video" || video.DurationMS != 1000 || video.Width != 64 || video.Height != 48 {
		t.Fatalf("imported video = %#v", video)
	}
	source := must(projAPI.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 10, 20))(t)
	sourceNodeID := source.Node.ID
	if _, err := s.Nodes.RenameNode(ctx, sourceNodeID, "Clip:01/Shot"); err != nil {
		t.Fatal(err)
	}
	sourceBefore := must(s.Nodes.GetNode(ctx, sourceNodeID))(t)
	baseState := must(undoBinding.State(ctx, proj.ID))(t)
	if baseState.CanRedo {
		t.Fatalf("base undo state = %#v", baseState)
	}
	baseDepth := baseState.Depth

	recorder := testkit.NewChangeRecorder(t, s.Changes)
	type frameCase struct {
		mode          string
		timestampMS   int64
		x, y          float64
		wantName      string
		wantMediaName string
		wantColor     string
		wantTimestamp int64
	}
	cases := []frameCase{
		{"first", 0, 100, 60, "Clip:01/Shot · First Frame", "Clip-01-Shot-frame-first.png", "red", 0},
		{"current", 250, 400, 60, "Clip:01/Shot · Frame", "Clip-01-Shot-frame-00m00s000ms.png", "red", 0},
		{"last", 0, 700, 60, "Clip:01/Shot · Last Frame", "Clip-01-Shot-frame-last.png", "blue", 500},
	}
	created := make([]project.CreateDerivedImageNodeResult, 0, len(cases))
	fullNodes := make([]node.Node, 0, len(cases))
	slotIDs := make([]string, 0, len(cases))
	storedAssets := make([]asset.Asset, 0, len(cases))
	frameBytes := make([][]byte, 0, len(cases))
	for _, tc := range cases {
		recorder.Reset()
		result := must(projAPI.ExtractVideoFrameNode(ctx, project.ExtractVideoFrameNodeRequest{
			ProjectID: proj.ID, SourceNodeID: sourceNodeID, SourceAssetID: video.ID,
			Mode: tc.mode, TimestampMS: tc.timestampMS, PositionX: tc.x, PositionY: tc.y,
		}))(t)
		item := result.Node
		if result.SourceNodeID != sourceNodeID || item.Node.Type != "image" ||
			item.Node.Name != tc.wantName || !item.Node.NameIsAuto || !item.Node.TypeLocked ||
			item.Node.SelectedVersionID != "" || item.Node.NextVersionNumber != 1 ||
			item.Node.Media == nil || item.Node.Media.MIMEType != "image/png" ||
			item.Node.Media.Name != tc.wantMediaName || item.Node.Media.Width != 64 || item.Node.Media.Height != 48 ||
			!item.Node.Media.HasDerivation || item.Node.Media.HasMetadata {
			t.Fatalf("%s result = %#v media=%#v", tc.mode, item, item.Node.Media)
		}
		if item.X != tc.x || item.Y != tc.y || item.Width != 224 || item.Height != 126 ||
			item.ZIndex <= source.ZIndex {
			t.Fatalf("%s layout = %#v", tc.mode, item)
		}
		if item.Node.Config == nil || len(item.Node.Config.References) != 1 ||
			item.Node.Config.References[0].Kind != "node_reference" ||
			item.Node.Config.References[0].SourceNodeID != sourceNodeID ||
			item.Node.Config.References[0].ID == "" {
			t.Fatalf("%s config = %#v", tc.mode, item.Node.Config)
		}
		assertDesktopExtractionEvents(t, recorder.Snapshot(), proj.ID, item.Node.CurrentAssetID, item.Node.ID, sourceNodeID)

		full := must(s.Nodes.GetNode(ctx, item.Node.ID))(t)
		if len(full.NodeReferences) != 1 ||
			full.NodeReferences[0].SourceNodeID != sourceNodeID ||
			full.NodeReferences[0].SourceType != "video" ||
			full.NodeReferences[0].CurrentAssetID != video.ID {
			t.Fatalf("%s node references = %#v", tc.mode, full.NodeReferences)
		}
		stored := must(assetsBinding.GetAsset(ctx, item.Node.CurrentAssetID))(t)
		if stored.Kind != "image" || stored.MIMEType != "image/png" ||
			stored.HasMetadata || !stored.HasDerivation {
			t.Fatalf("%s stored asset = %#v", tc.mode, stored)
		}
		raw := must(os.ReadFile(filepath.Join(s.Media.Root(), filepath.FromSlash(stored.RelativePath))))(t)
		decoded, err := png.Decode(bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("%s png decode: %v", tc.mode, err)
		}
		if color := desktopFrameColor(t, decoded); color != tc.wantColor {
			t.Fatalf("%s frame color = %s, want %s", tc.mode, color, tc.wantColor)
		}
		derivation := must(assetsBinding.GetAssetDerivation(ctx, stored.ID))(t)
		if derivation == nil || derivation.Operation != node.DerivationOpVideoExtractFrame ||
			len(derivation.Inputs) != 1 || derivation.Inputs[0].Kind != "video" ||
			derivation.Inputs[0].Role != "source" || derivation.Inputs[0].InputAssetID != video.ID ||
			derivation.Inputs[0].InputBlobID != video.BlobID || derivation.Inputs[0].Removed {
			t.Fatalf("%s derivation = %#v", tc.mode, derivation)
		}
		var params node.VideoExtractFrameParams
		if err := json.Unmarshal([]byte(derivation.ParamsJSON), &params); err != nil ||
			params.Mode != tc.mode || params.TimestampMS != tc.wantTimestamp ||
			params.DurationMS != video.DurationMS || params.SourceWidth != 64 || params.SourceHeight != 48 ||
			params.OutputWidth != 64 || params.OutputHeight != 48 {
			t.Fatalf("%s derivation params = %#v (json %s) err=%v", tc.mode, params, derivation.ParamsJSON, err)
		}
		created = append(created, result)
		fullNodes = append(fullNodes, full)
		slotIDs = append(slotIDs, item.Node.Config.References[0].ID)
		storedAssets = append(storedAssets, stored)
		frameBytes = append(frameBytes, raw)
	}

	if got := testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID); got != 0 {
		t.Fatalf("video frame extraction created %d generation_tasks rows", got)
	}
	if after := must(s.Nodes.GetNode(ctx, sourceNodeID))(t); !reflect.DeepEqual(sourceBefore, after) {
		t.Fatalf("source node mutated:\nbefore=%#v\nafter=%#v", sourceBefore, after)
	}
	if state := must(undoBinding.State(ctx, proj.ID))(t); state.Depth != baseDepth+len(cases) ||
		state.NextKind != undo.KindCreateNode || state.CanRedo {
		t.Fatalf("undo state after extraction = %#v", state)
	}

	// 非法参数经绑定层返回结构化错误码且不改变栈或项目内容
	if _, err := projAPI.ExtractVideoFrameNode(ctx, project.ExtractVideoFrameNodeRequest{
		ProjectID: proj.ID, SourceNodeID: sourceNodeID, SourceAssetID: video.ID,
		Mode: "middle", PositionX: 900, PositionY: 60,
	}); err == nil {
		t.Fatal("invalid mode extraction succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_video_frame_mode" {
		t.Fatalf("invalid mode err = %v", err)
	}
	if _, err := projAPI.ExtractVideoFrameNode(ctx, project.ExtractVideoFrameNodeRequest{
		ProjectID: proj.ID, SourceNodeID: sourceNodeID, SourceAssetID: video.ID,
		Mode: "current", TimestampMS: -1, PositionX: 900, PositionY: 60,
	}); err == nil {
		t.Fatal("negative timestamp extraction succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_video_frame_timestamp" {
		t.Fatalf("negative timestamp err = %v", err)
	}
	if state := must(undoBinding.State(ctx, proj.ID))(t); state.Depth != baseDepth+len(cases) || state.CanRedo {
		t.Fatalf("undo state after rejected extraction = %#v", state)
	}

	// 单步双向撤销/重做：后进先出删除并精确复活
	for index := len(cases) - 1; index >= 0; index-- {
		result := must(undoBinding.Undo(ctx, proj.ID))(t)
		if !result.Applied || result.Kind != undo.KindCreateNode || result.OpensConfig {
			t.Fatalf("undo %s = %#v", cases[index].mode, result)
		}
		if _, err := s.Nodes.GetNode(ctx, created[index].Node.Node.ID); err == nil {
			t.Fatalf("%s node survived undo", cases[index].mode)
		}
		if testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM node_references WHERE target_node_id=?", created[index].Node.Node.ID) != 0 {
			t.Fatalf("%s reference edge survived undo", cases[index].mode)
		}
	}
	if after := must(s.Nodes.GetNode(ctx, sourceNodeID))(t); !reflect.DeepEqual(sourceBefore, after) {
		t.Fatalf("source node mutated by undo:\nbefore=%#v\nafter=%#v", sourceBefore, after)
	}
	if state := must(undoBinding.State(ctx, proj.ID))(t); state.Depth != baseDepth || !state.CanRedo || state.RedoDepth != len(cases) {
		t.Fatalf("undo state after all undos = %#v", state)
	}
	for index := 0; index < len(cases); index++ {
		result := must(undoBinding.Redo(ctx, proj.ID))(t)
		if !result.Applied || result.Kind != undo.KindCreateNode ||
			result.TargetNodeID != created[index].Node.Node.ID || result.NoticeCode != "" || result.OpensConfig {
			t.Fatalf("redo %s = %#v", cases[index].mode, result)
		}
		restored := must(s.Nodes.GetNode(ctx, created[index].Node.Node.ID))(t)
		if restored.ID != fullNodes[index].ID || restored.Name != fullNodes[index].Name ||
			restored.NameIsAuto != fullNodes[index].NameIsAuto || restored.TypeLocked != fullNodes[index].TypeLocked ||
			restored.CurrentAssetID != fullNodes[index].CurrentAssetID ||
			restored.SelectedVersionID != fullNodes[index].SelectedVersionID ||
			restored.NextVersionNumber != fullNodes[index].NextVersionNumber {
			t.Fatalf("restored %s node = %#v, want %#v", cases[index].mode, restored, fullNodes[index])
		}
		if restored.Config == nil || len(restored.Config.References) != 1 ||
			restored.Config.References[0].ID != slotIDs[index] ||
			!reflect.DeepEqual(restored.Config.References[0], fullNodes[index].Config.References[0]) {
			t.Fatalf("restored %s config = %#v, want slot %s", cases[index].mode, restored.Config, slotIDs[index])
		}
		if len(restored.NodeReferences) != 1 ||
			restored.NodeReferences[0].SourceNodeID != sourceNodeID ||
			restored.NodeReferences[0].CurrentAssetID != video.ID {
			t.Fatalf("restored %s references = %#v", cases[index].mode, restored.NodeReferences)
		}
		restoredBytes := must(os.ReadFile(filepath.Join(s.Media.Root(), filepath.FromSlash(storedAssets[index].RelativePath))))(t)
		if !bytes.Equal(restoredBytes, frameBytes[index]) {
			t.Fatalf("%s frame bytes changed after redo", cases[index].mode)
		}
		derivation := must(assetsBinding.GetAssetDerivation(ctx, restored.CurrentAssetID))(t)
		if derivation == nil || derivation.Operation != node.DerivationOpVideoExtractFrame ||
			len(derivation.Inputs) != 1 || derivation.Inputs[0].InputAssetID != video.ID || derivation.Inputs[0].Removed {
			t.Fatalf("%s derivation after redo = %#v", cases[index].mode, derivation)
		}
	}
}
