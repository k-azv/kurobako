package project_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

var (
	projectTwoFrameVideoOnce  sync.Once
	projectTwoFrameVideoBytes []byte
	projectTwoFrameVideoErr   error
)

func runProjectFFmpeg(t *testing.T, args ...string) {
	t.Helper()
	if out, err := exec.Command("ffmpeg", append([]string{"-v", "error", "-threads", "1"}, args...)...).CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
}

func writeProjectTwoFrameVideo(t *testing.T, dir, name string) string {
	t.Helper()
	projectTwoFrameVideoOnce.Do(func() {
		tmpDir, err := os.MkdirTemp("", "kurobako-project-video-*")
		if err != nil {
			projectTwoFrameVideoErr = err
			return
		}
		defer func() { _ = os.RemoveAll(tmpDir) }()
		samplePath := filepath.Join(tmpDir, "two-frame.mp4")
		if out, err := exec.Command("ffmpeg", "-v", "error", "-y", "-threads", "1",
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
			"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=2:d=0.5",
			"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", samplePath).CombinedOutput(); err != nil {
			projectTwoFrameVideoErr = errors.New("ffmpeg: " + err.Error() + " " + string(out))
			return
		}
		projectTwoFrameVideoBytes, projectTwoFrameVideoErr = os.ReadFile(samplePath)
	})
	if projectTwoFrameVideoErr != nil {
		t.Fatalf("cached two-frame video: %v", projectTwoFrameVideoErr)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, projectTwoFrameVideoBytes, 0o600); err != nil {
		t.Fatalf("write two-frame video: %v", err)
	}
	return path
}

func decodeProjectVideoFrame(t *testing.T, f *projectFixture, relativePath string) image.Image {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(f.media.Root(), filepath.FromSlash(relativePath)))
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

func assertFrameColorName(t *testing.T, img image.Image, want string) {
	t.Helper()
	bounds := img.Bounds()
	r, g, b, _ := img.At(bounds.Min.X+bounds.Dx()/2, bounds.Min.Y+bounds.Dy()/2).RGBA()
	r8, g8, b8 := uint8(r>>8), uint8(g>>8), uint8(b>>8)
	got := "other"
	switch {
	case r8 > 180 && g8 < 90 && b8 < 90:
		got = "red"
	case b8 > 180 && r8 < 90 && g8 < 90:
		got = "blue"
	}
	if got != want {
		t.Fatalf("frame color rgb(%d,%d,%d) = %s, want %s", r8, g8, b8, got, want)
	}
}

func TestExtractVideoFrameNodeSingleTransactionAndSourceIsolation(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "视频抽帧")
	if err != nil {
		t.Fatal(err)
	}
	videoPath := writeProjectTwoFrameVideo(t, t.TempDir(), "clip.mp4")
	video, err := f.assets.ImportMediaFile(f.ctx, proj.ID, videoPath)
	if err != nil {
		t.Fatal(err)
	}
	source, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, video.ID, 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	sourceNode, err := f.nodes.RenameNode(f.ctx, source.Node.ID, "Clip:01/Shot")
	if err != nil {
		t.Fatal(err)
	}
	downstream, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 500, 20)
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
	downstreamBefore, err := f.nodes.GetNode(f.ctx, downstream.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	canvasBefore, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}

	recorder := testkit.NewChangeRecorder(t, f.changes)
	first, err := f.projects.ExtractVideoFrameNode(f.ctx, project.ExtractVideoFrameNodeRequest{
		ProjectID: proj.ID, SourceNodeID: sourceNode.ID, SourceAssetID: video.ID,
		Mode: "first", TimestampMS: 0, PositionX: 100, PositionY: 60,
	})
	if err != nil {
		t.Fatal(err)
	}
	changes := recorder.Snapshot()
	changeKey := func(change platform.Change) [3]string {
		return [3]string{change.Resource, change.ID, change.Kind}
	}
	if len(changes) != 3 ||
		changeKey(changes[0]) != [3]string{platform.AssetResource, first.Node.Node.CurrentAssetID, "created"} ||
		changeKey(changes[1]) != [3]string{platform.ProjectResource, proj.ID, "canvas-updated"} ||
		changeKey(changes[2]) != [3]string{platform.NodeResource, first.Node.Node.ID, "created"} {
		t.Fatalf("extraction changes = %#v", changes)
	}
	if first.SourceNodeID != source.Node.ID {
		t.Fatalf("source_node_id = %q, want %q", first.SourceNodeID, source.Node.ID)
	}
	created := first.Node
	if created.Node.Type != "image" || created.Node.Name != "Clip:01/Shot · First Frame" ||
		!created.Node.NameIsAuto || !created.Node.TypeLocked ||
		created.Node.SelectedVersionID != "" || created.Node.NextVersionNumber != 1 ||
		created.Node.Media == nil || created.Node.Media.MIMEType != "image/png" ||
		created.Node.Media.Name != "Clip-01-Shot-frame-first.png" ||
		created.Node.Media.Width != 64 || created.Node.Media.Height != 48 ||
		!created.Node.Media.HasDerivation || created.Node.Media.HasMetadata {
		t.Fatalf("created node = %#v media=%#v", created.Node, created.Node.Media)
	}
	if created.X != 100 || created.Y != 60 || created.Width != 224 || created.Height != 126 ||
		created.ZIndex <= max(source.ZIndex, downstream.ZIndex) {
		t.Fatalf("created layout = %#v", created)
	}
	if created.Node.Config == nil || len(created.Node.Config.References) != 1 ||
		created.Node.Config.References[0].Kind != "node_reference" ||
		created.Node.Config.References[0].SourceNodeID != source.Node.ID {
		t.Fatalf("created config = %#v", created.Node.Config)
	}
	storedNode, err := f.nodes.GetNode(f.ctx, created.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(storedNode.NodeReferences) != 1 ||
		storedNode.NodeReferences[0].SourceNodeID != source.Node.ID ||
		storedNode.NodeReferences[0].SourceType != "video" ||
		storedNode.NodeReferences[0].CurrentAssetID != video.ID {
		t.Fatalf("stored node references = %#v", storedNode.NodeReferences)
	}
	storedAsset, err := f.assets.GetAsset(f.ctx, created.Node.CurrentAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if storedAsset.Kind != "image" || storedAsset.MIMEType != "image/png" ||
		!storedAsset.HasDerivation || storedAsset.HasMetadata ||
		storedAsset.Name != "Clip-01-Shot-frame-first.png" {
		t.Fatalf("stored asset = %#v", storedAsset)
	}
	assertFrameColorName(t, decodeProjectVideoFrame(t, f, storedAsset.RelativePath), "red")
	deriv, err := f.assets.GetAssetDerivation(f.ctx, storedAsset.ID)
	if err != nil || deriv == nil {
		t.Fatalf("derivation = %#v err=%v", deriv, err)
	}
	expectedParams, _ := json.Marshal(node.VideoExtractFrameParams{
		Mode: "first", TimestampMS: 0, DurationMS: video.DurationMS,
		SourceWidth: video.Width, SourceHeight: video.Height,
		OutputWidth: video.Width, OutputHeight: video.Height,
	})
	if deriv.Operation != node.DerivationOpVideoExtractFrame ||
		deriv.ParamsJSON != string(expectedParams) ||
		len(deriv.Inputs) != 1 || deriv.Inputs[0].SlotIndex != 0 ||
		deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Kind != "video" ||
		deriv.Inputs[0].Name != video.Name ||
		deriv.Inputs[0].InputAssetID != video.ID || deriv.Inputs[0].InputBlobID != video.BlobID ||
		deriv.Inputs[0].Removed {
		t.Fatalf("derivation = %#v want params %s", deriv, expectedParams)
	}

	// 追加当前帧与尾帧：归档名按模式区分
	currentPrepared, err := f.projects.ExtractVideoFrameNode(f.ctx, project.ExtractVideoFrameNodeRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Mode: "current", TimestampMS: 250, PositionX: 400, PositionY: 35,
	})
	if err != nil {
		t.Fatal(err)
	}
	if currentPrepared.Node.Node.Name != "Clip:01/Shot · Frame" ||
		currentPrepared.Node.Node.Media.Name != "Clip-01-Shot-frame-00m00s000ms.png" {
		t.Fatalf("current node = %#v media=%#v", currentPrepared.Node.Node, currentPrepared.Node.Node.Media)
	}
	currentAsset, err := f.assets.GetAsset(f.ctx, currentPrepared.Node.Node.CurrentAssetID)
	if err != nil {
		t.Fatal(err)
	}
	assertFrameColorName(t, decodeProjectVideoFrame(t, f, currentAsset.RelativePath), "red")
	last, err := f.projects.ExtractVideoFrameNode(f.ctx, project.ExtractVideoFrameNodeRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Mode: "last", TimestampMS: 0, PositionX: 700, PositionY: 45,
	})
	if err != nil {
		t.Fatal(err)
	}
	if last.Node.Node.Name != "Clip:01/Shot · Last Frame" ||
		last.Node.Node.Media.Name != "Clip-01-Shot-frame-last.png" {
		t.Fatalf("last node = %#v media=%#v", last.Node.Node, last.Node.Node.Media)
	}
	lastAsset, err := f.assets.GetAsset(f.ctx, last.Node.Node.CurrentAssetID)
	if err != nil {
		t.Fatal(err)
	}
	assertFrameColorName(t, decodeProjectVideoFrame(t, f, lastAsset.RelativePath), "blue")
	lastDeriv, err := f.assets.GetAssetDerivation(f.ctx, lastAsset.ID)
	if err != nil || lastDeriv == nil {
		t.Fatalf("last derivation = %#v err=%v", lastDeriv, err)
	}
	var lastParams node.VideoExtractFrameParams
	if err := json.Unmarshal([]byte(lastDeriv.ParamsJSON), &lastParams); err != nil ||
		lastParams.Mode != "last" || lastParams.TimestampMS != 500 {
		t.Fatalf("last params = %#v err=%v", lastParams, err)
	}

	// 源视频节点、下游节点及既有连线与布局完全不变，零 generation_tasks
	sourceAfter, err := f.nodes.GetNode(f.ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(sourceBefore, sourceAfter) {
		t.Fatalf("source node mutated:\nbefore=%#v\nafter=%#v", sourceBefore, sourceAfter)
	}
	downstreamAfter, err := f.nodes.GetNode(f.ctx, downstream.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(downstreamBefore, downstreamAfter) {
		t.Fatalf("downstream node mutated:\nbefore=%#v\nafter=%#v", downstreamBefore, downstreamAfter)
	}
	if sourceAfter.Name != sourceNode.Name || sourceAfter.CurrentAssetID != video.ID {
		t.Fatalf("source node identity changed = %#v", sourceAfter)
	}
	canvasAfter, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canvasAfter.Nodes) != len(canvasBefore.Nodes)+3 {
		t.Fatalf("canvas nodes = %d, want %d", len(canvasAfter.Nodes), len(canvasBefore.Nodes)+3)
	}
	layouts := map[string]project.CanvasNode{}
	for _, layout := range canvasAfter.Nodes {
		layouts[layout.Node.ID] = layout
	}
	for _, before := range canvasBefore.Nodes {
		after := layouts[before.Node.ID]
		if after.X != before.X || after.Y != before.Y || after.Width != before.Width ||
			after.Height != before.Height || after.ZIndex != before.ZIndex {
			t.Fatalf("existing layout %s mutated: before=%#v after=%#v", before.Node.ID, before, after)
		}
	}
	if count := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks"); count != 0 {
		t.Fatalf("generation_tasks rows = %d, want 0", count)
	}
}

func insertProjectActiveTask(t *testing.T, f *projectFixture, projectID, nodeID, taskID string) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES(?,?,?,'video','queued','provider','MiniMax-H3','text-to-video',1,1)`,
		Args: []any{taskID, projectID, nodeID},
	}}); err != nil {
		t.Fatal(err)
	}
}

func TestExtractVideoFrameNodeAllowsLockedSourceAndHistoricalAsset(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "视频历史帧")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	currentAsset, err := f.assets.ImportMediaFile(f.ctx, proj.ID, writeProjectTwoFrameVideo(t, dir, "current.mp4"))
	if err != nil {
		t.Fatal(err)
	}
	historicalAsset, err := f.assets.ImportMediaFile(f.ctx, proj.ID, writeProjectTwoFrameVideo(t, dir, "historical.mp4"))
	if err != nil {
		t.Fatal(err)
	}
	source, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, currentAsset.ID, 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	insertProjectActiveTask(t, f, proj.ID, source.Node.ID, "project-frame-lock")
	sourceBefore, err := f.nodes.GetNode(f.ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	canvasBefore, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}

	result, err := f.projects.ExtractVideoFrameNode(f.ctx, project.ExtractVideoFrameNodeRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: historicalAsset.ID,
		Mode: "current", TimestampMS: 750, PositionX: 300, PositionY: 20,
	})
	if err != nil {
		t.Fatalf("locked source historical extraction failed: %v", err)
	}
	if result.Node.Node.Media == nil || result.Node.Node.Media.Name != "current-frame-00m00s500ms.png" {
		t.Fatalf("created media = %#v", result.Node.Node.Media)
	}
	storedNode, err := f.nodes.GetNode(f.ctx, result.Node.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(storedNode.NodeReferences) != 1 ||
		storedNode.NodeReferences[0].SourceNodeID != source.Node.ID ||
		storedNode.NodeReferences[0].CurrentAssetID != currentAsset.ID ||
		storedNode.NodeReferences[0].SourceType != "video" {
		t.Fatalf("created references must follow source current asset: %#v", storedNode.NodeReferences)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, result.Node.Node.CurrentAssetID)
	if err != nil || deriv == nil || len(deriv.Inputs) != 1 ||
		deriv.Inputs[0].InputAssetID != historicalAsset.ID ||
		deriv.Inputs[0].InputBlobID != historicalAsset.BlobID ||
		deriv.Inputs[0].Kind != "video" {
		t.Fatalf("historical derivation = %#v err=%v", deriv, err)
	}
	var params node.VideoExtractFrameParams
	if err := json.Unmarshal([]byte(deriv.ParamsJSON), &params); err != nil ||
		params.Mode != "current" || params.TimestampMS != 500 ||
		params.DurationMS != historicalAsset.DurationMS {
		t.Fatalf("historical params = %#v err=%v", params, err)
	}
	storedAsset, err := f.assets.GetAsset(f.ctx, result.Node.Node.CurrentAssetID)
	if err != nil {
		t.Fatal(err)
	}
	assertFrameColorName(t, decodeProjectVideoFrame(t, f, storedAsset.RelativePath), "blue")

	sourceAfter, err := f.nodes.GetNode(f.ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(sourceBefore, sourceAfter) {
		t.Fatalf("locked source node mutated:\nbefore=%#v\nafter=%#v", sourceBefore, sourceAfter)
	}
	canvasAfter, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canvasAfter.Nodes) != len(canvasBefore.Nodes)+1 {
		t.Fatalf("canvas nodes = %#v", canvasAfter.Nodes)
	}
	if count := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks"); count != 1 {
		t.Fatalf("generation_tasks rows = %d, want only source lock", count)
	}
}

func TestExtractVideoFrameNodeRejectionsAndFailureResidue(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "视频抽帧拒绝")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	video, err := f.assets.ImportMediaFile(f.ctx, proj.ID, writeProjectTwoFrameVideo(t, dir, "clip.mp4"))
	if err != nil {
		t.Fatal(err)
	}
	source, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, video.ID, 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	imageAsset := f.importPNG(t, proj.ID, "still.png", 4, 4)
	imageNode, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, imageAsset.ID, 30, 40)
	if err != nil {
		t.Fatal(err)
	}
	validReq := project.ExtractVideoFrameNodeRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Mode: "first", TimestampMS: 0, PositionX: 200, PositionY: 60,
	}
	for _, tc := range []struct {
		name     string
		mutate   func(*project.ExtractVideoFrameNodeRequest)
		wantCode string
	}{
		{"project id", func(r *project.ExtractVideoFrameNodeRequest) { r.ProjectID = "" }, "project_id_required"},
		{"source node id", func(r *project.ExtractVideoFrameNodeRequest) { r.SourceNodeID = "" }, "source_node_id_required"},
		{"source asset id", func(r *project.ExtractVideoFrameNodeRequest) { r.SourceAssetID = "" }, "asset_id_required"},
		{"invalid x", func(r *project.ExtractVideoFrameNodeRequest) { r.PositionX = math.NaN() }, "invalid_canvas_position"},
		{"invalid y", func(r *project.ExtractVideoFrameNodeRequest) { r.PositionY = math.Inf(1) }, "invalid_canvas_position"},
		{"invalid mode", func(r *project.ExtractVideoFrameNodeRequest) { r.Mode = "middle" }, "invalid_video_frame_mode"},
		{"negative timestamp", func(r *project.ExtractVideoFrameNodeRequest) { r.TimestampMS = -1 }, "invalid_video_frame_timestamp"},
		{"missing project", func(r *project.ExtractVideoFrameNodeRequest) { r.ProjectID = "missing-project" }, "project_not_found"},
		{"node kind mismatch", func(r *project.ExtractVideoFrameNodeRequest) {
			r.SourceNodeID = imageNode.Node.ID
			r.SourceAssetID = imageAsset.ID
		}, "source_node_kind_mismatch"},
		{"asset kind mismatch", func(r *project.ExtractVideoFrameNodeRequest) { r.SourceAssetID = imageAsset.ID }, "node_asset_kind_incompatible"},
	} {
		req := validReq
		tc.mutate(&req)
		_, err := f.projects.ExtractVideoFrameNode(f.ctx, req)
		if err == nil {
			t.Fatalf("%s: succeeded", tc.name)
		}
		assertAppErrorCode(t, err, tc.wantCode)
	}

	// 失败请求不留任何数据库记录或磁盘文件
	blobsBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs")
	assetsBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets")
	nodesBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes")
	canvasBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes")
	mediaBefore := listProjectMediaFiles(t, f.media.Root())
	managedVideo := filepath.Join(f.media.Root(), filepath.FromSlash(video.RelativePath))
	if err := os.WriteFile(managedVideo, []byte("corrupt video bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.projects.ExtractVideoFrameNode(f.ctx, validReq); err == nil || !errors.Is(err, asset.ErrInvalidMedia) {
		t.Fatalf("corrupt extraction err = %v, want ErrInvalidMedia", err)
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != blobsBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != assetsBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != nodesBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != canvasBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
		t.Fatal("failed extraction left database records")
	}
	if mediaAfter := listProjectMediaFiles(t, f.media.Root()); !reflect.DeepEqual(mediaBefore, mediaAfter) {
		t.Fatalf("failed extraction left media files: before=%v after=%v", mediaBefore, mediaAfter)
	}
}

func listProjectMediaFiles(t *testing.T, root string) []string {
	t.Helper()
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && !strings.HasSuffix(entry.Name(), ".tmp") {
			names = append(names, entry.Name())
		}
	}
	return names
}
