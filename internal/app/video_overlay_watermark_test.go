package app

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestSubmitVideoOverlayWatermarkDerivationEdgesUndoCloneAndDeletion(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)

	proj := must(s.Projects.CreateProject(ctx, "水印衍生与复制"))(t)
	currentVideo := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	historicalVideo := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	wmImage := must(s.Assets.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "logo.png", 32, 32)))(t)
	source := must(s.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, currentVideo.ID, 10, 20))(t)
	wmNode := must(s.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, wmImage.ID, 10, 260))(t)
	must(s.Undo.RenameNode(ctx, source.Node.ID, "WatermarkSource"))(t)
	mustOK(t, s.Undo.UpdateNodePositions(ctx, proj.ID, []project.Position{
		{ID: source.Node.ID, X: 40, Y: 60, ZIndex: source.ZIndex},
	}))
	undone := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || !undone.State.CanRedo || undone.State.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo before watermark = %#v", undone)
	}
	// Running cloud generation task on source node must not block watermark submission.
	mustExec(t, s.Store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('wm-src-lock',?,?,'video','running','provider','MiniMax-H3','text-to-video',1,1)`,
		Args: []any{proj.ID, source.Node.ID},
	})

	// SourceBounds.Valid=false must auto-resolve live bounds from canvas.
	queued := must(s.SubmitVideoOverlayWatermark(ctx, SubmitVideoOverlayWatermarkRequest{
		ProjectID:         proj.ID,
		SourceNodeID:      source.Node.ID,
		SourceAssetID:     historicalVideo.ID,
		WatermarkAssetID:  wmImage.ID,
		ScalePct:          20,
		OpacityPct:        80,
		PositionXPermille: 960,
		PositionYPermille: 960,
		SourceBounds:      mediajob.SourceBounds{Valid: false},
	}))(t)
	if queued.Status != generation.TaskStatusPending || queued.Operation != mediajob.OperationVideoOverlayWatermark {
		t.Fatalf("queued watermark job = %#v", queued)
	}

	terminal := waitTaskWithTimeout(t, s.Catalog, queued.ID, localMediaTaskTimeout, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if terminal.Status != generation.TaskStatusSucceeded || terminal.OutputNodeID == "" || terminal.OutputAssetID == "" {
		t.Fatalf("terminal watermark job = %#v", terminal)
	}

	canvas := must(s.Projects.GetCanvas(ctx, proj.ID))(t)
	var outCanvasNode project.CanvasNode
	for _, cn := range canvas.Nodes {
		if cn.Node.ID == terminal.OutputNodeID {
			outCanvasNode = cn
		}
	}
	if outCanvasNode.Node.ID == "" || outCanvasNode.X <= 10+source.Width || outCanvasNode.Y != 20 {
		t.Fatalf("watermark canvas node placement = %#v (source width=%v)", outCanvasNode, source.Width)
	}
	outNode := must(s.Nodes.GetNode(ctx, terminal.OutputNodeID))(t)
	if outNode.Media == nil || !outNode.Media.HasDerivation || outNode.Media.HasMetadata {
		t.Fatalf("watermark node media flags = %#v", outNode.Media)
	}
	if !strings.Contains(outNode.Name, "WatermarkSource") {
		t.Fatalf("watermark node name = %q, want containing WatermarkSource", outNode.Name)
	}
	if len(outNode.NodeReferences) != 1 || outNode.NodeReferences[0].SourceNodeID != source.Node.ID {
		t.Fatalf("watermark node references = %#v, want single edge from %s (not %s)", outNode.NodeReferences, source.Node.ID, wmNode.Node.ID)
	}
	if _, err := s.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, SourceNodeID: outNode.ID,
		SourceAssetID: terminal.OutputAssetID, Name: "reject watermark", NodeKind: "video",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}

	deriv := must(s.Assets.GetAssetDerivation(ctx, terminal.OutputAssetID))(t)
	if deriv == nil || deriv.Operation != mediajob.OperationVideoOverlayWatermark || len(deriv.Inputs) != 2 ||
		deriv.Inputs[0].SlotIndex != 0 || deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Kind != "video" || deriv.Inputs[0].InputAssetID != historicalVideo.ID ||
		deriv.Inputs[1].SlotIndex != 1 || deriv.Inputs[1].Role != "watermark" || deriv.Inputs[1].Kind != "image" || deriv.Inputs[1].InputAssetID != wmImage.ID {
		t.Fatalf("watermark derivation = %#v", deriv)
	}

	// Async watermark output must not clear redo stack.
	undoState := must(s.Undo.State(ctx, proj.ID))(t)
	if !undoState.CanRedo || undoState.RedoDepth != 1 || undoState.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo state after async watermark = %#v", undoState)
	}

	// Project duplication preserves dual-input derivation and remaps both asset IDs.
	cloned := must(s.Projects.DuplicateProject(ctx, proj.ID, " 副本"))(t)
	_, assetMap := pairedReadyAssets(t, s, proj.ID, cloned.ID)
	cloneDeriv := must(s.Assets.GetAssetDerivation(ctx, assetMap[terminal.OutputAssetID]))(t)
	if cloneDeriv == nil || cloneDeriv.Operation != mediajob.OperationVideoOverlayWatermark ||
		cloneDeriv.ProjectID != cloned.ID || len(cloneDeriv.Inputs) != 2 ||
		cloneDeriv.Inputs[0].SlotIndex != 0 || cloneDeriv.Inputs[0].Role != "source" || cloneDeriv.Inputs[0].Kind != "video" || cloneDeriv.Inputs[0].InputAssetID != assetMap[historicalVideo.ID] ||
		cloneDeriv.Inputs[1].SlotIndex != 1 || cloneDeriv.Inputs[1].Role != "watermark" || cloneDeriv.Inputs[1].Kind != "image" || cloneDeriv.Inputs[1].InputAssetID != assetMap[wmImage.ID] {
		t.Fatalf("cloned watermark derivation = %#v", cloneDeriv)
	}

	// Clear cloud lock so canvas source deletion can proceed for Tier 2 check.
	mustExec(t, s.Store, sqlite.Statement{SQL: `DELETE FROM generation_tasks WHERE id='wm-src-lock'`})
	must(s.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{source.Node.ID, wmNode.Node.ID}, nil))(t)
	vidTier2 := must(s.Assets.DeleteProjectAsset(ctx, historicalVideo.ID, nil, false))(t)
	if vidTier2.Deleted || vidTier2.BlockedTier != asset.UsageTierDetachable ||
		!slices.ContainsFunc(vidTier2.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == "derivation_input" && u.Location == "derivation_input:0:source" && u.OutputAssetID == terminal.OutputAssetID
		}) {
		t.Fatalf("source video Tier 2 delete = %#v", vidTier2)
	}
	wmTier2 := must(s.Assets.DeleteProjectAsset(ctx, wmImage.ID, nil, false))(t)
	if wmTier2.Deleted || wmTier2.BlockedTier != asset.UsageTierDetachable ||
		!slices.ContainsFunc(wmTier2.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == "derivation_input" && u.Location == "derivation_input:1:watermark" && u.OutputAssetID == terminal.OutputAssetID
		}) {
		t.Fatalf("watermark image Tier 2 delete = %#v", wmTier2)
	}
	if confirmed := must(s.Assets.DeleteProjectAsset(ctx, wmImage.ID, []string{terminal.OutputAssetID}, true))(t); !confirmed.Deleted {
		t.Fatalf("confirmed watermark image Tier 2 delete = %#v", confirmed)
	}
	if confirmed := must(s.Assets.DeleteProjectAsset(ctx, historicalVideo.ID, []string{terminal.OutputAssetID}, true))(t); !confirmed.Deleted {
		t.Fatalf("confirmed source video Tier 2 delete = %#v", confirmed)
	}
}

func TestSubmitVideoOverlayWatermarkLibraryReuseAtomicityGuardsAndDeletedSource(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	s := openAppServices(t, func(opts *Options) {
		opts.LocalMedia.FFmpegPath = writeGatedRealFFmpeg(t, startedFile, releaseFile)
		opts.Engine.LocalSlotLimit = 1
		opts.LocalMedia.TermGrace = 200 * time.Millisecond
	})

	var (
		mu          sync.Mutex
		assetEvents []platform.Change
	)
	unsub := s.Changes.Subscribe(func(ch platform.Change) {
		if ch.Resource == platform.AssetResource {
			mu.Lock()
			assetEvents = append(assetEvents, ch)
			mu.Unlock()
		}
	})
	defer unsub()
	createdCountFor := func(assetID string) int {
		mu.Lock()
		defer mu.Unlock()
		n := 0
		for _, ch := range assetEvents {
			if ch.Kind == "created" && (assetID == "" || ch.ID == assetID) {
				n++
			}
		}
		return n
	}

	proj := must(s.Projects.CreateProject(ctx, "水印库图片复用原子性"))(t)
	other := must(s.Projects.CreateProject(ctx, "越权源项目"))(t)
	video := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	source := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 30, 40))(t)
	otherImage := must(s.Assets.ImportImageFile(ctx, other.ID, testkit.WritePNG(t, "", "other.png", 8, 8)))(t)
	otherLibImage := must(s.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: other.ID, Name: "他处水印", SourcePath: testkit.WritePNG(t, "", "other-lib.png", 8, 8),
	}))(t)
	globalLibAudio := must(s.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "全局音频", SourcePath: writeAppAudioWAV(t, "0.5"),
	}))(t)
	globalLibImage := must(s.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "全局水印", SourcePath: testkit.WritePNG(t, "", "brand.png", 24, 24),
	}))(t)

	testkit.Eventually(t, 3*time.Second, "initial asset events drained", func() bool {
		return createdCountFor("") >= 1
	})
	mu.Lock()
	assetEvents = nil
	mu.Unlock()

	var appErr *platform.AppError
	for _, tc := range []struct {
		name string
		req  SubmitVideoOverlayWatermarkRequest
		code string
		err  error
	}{
		{
			name: "invalid_explicit_bounds_zero_width",
			req: SubmitVideoOverlayWatermarkRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				WatermarkLibraryItemID: globalLibImage.ID,
				ScalePct:               20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
				SourceBounds: mediajob.SourceBounds{X: 10, Y: 20, Width: 0, Height: 100, Valid: true},
			},
			code: "invalid_canvas_position",
		},
		{
			name: "invalid_explicit_bounds_nan",
			req: SubmitVideoOverlayWatermarkRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				WatermarkLibraryItemID: globalLibImage.ID,
				ScalePct:               20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
				SourceBounds: mediajob.SourceBounds{X: math.NaN(), Y: 20, Width: 100, Height: 100, Valid: true},
			},
			code: "invalid_canvas_position",
		},
		{
			name: "neither_watermark_source",
			req: SubmitVideoOverlayWatermarkRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				ScalePct: 20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
			},
			code: mediajob.CodeVideoWatermarkInvalidParams,
		},
		{
			name: "both_watermark_sources",
			req: SubmitVideoOverlayWatermarkRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				WatermarkAssetID: otherImage.ID, WatermarkLibraryItemID: globalLibImage.ID,
				ScalePct: 20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
			},
			code: mediajob.CodeVideoWatermarkInvalidParams,
		},
		{
			name: "cross_project_watermark_asset",
			req: SubmitVideoOverlayWatermarkRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				WatermarkAssetID: otherImage.ID,
				ScalePct:         20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
			},
			err: asset.ErrAssetNotFound,
		},
		{
			name: "cross_project_library_image",
			req: SubmitVideoOverlayWatermarkRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				WatermarkLibraryItemID: otherLibImage.ID,
				ScalePct:               20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
			},
			code: "library_scope_mismatch",
		},
		{
			name: "non_image_library_item",
			req: SubmitVideoOverlayWatermarkRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				WatermarkLibraryItemID: globalLibAudio.ID,
				ScalePct:               20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
			},
			code: "invalid_media_kind",
		},
	} {
		_, err := s.SubmitVideoOverlayWatermark(ctx, tc.req)
		if tc.err != nil && !errors.Is(err, tc.err) {
			t.Fatalf("%s err = %v, want %v", tc.name, err, tc.err)
		}
		if tc.code != "" && (!errors.As(err, &appErr) || appErr.Code != tc.code) {
			t.Fatalf("%s err = %v, want code %s", tc.name, err, tc.code)
		}
	}

	baseUpdatedAt := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt
	time.Sleep(5 * time.Millisecond)

	// Invalid business params must not leak project asset or update updated_at.
	_, err := s.SubmitVideoOverlayWatermark(ctx, SubmitVideoOverlayWatermarkRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		WatermarkLibraryItemID: globalLibImage.ID,
		ScalePct:               3, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
	})
	if !errors.As(err, &appErr) || appErr.Code != mediajob.CodeVideoWatermarkInvalidParams {
		t.Fatalf("invalid scale err = %v, want %s", err, mediajob.CodeVideoWatermarkInvalidParams)
	}
	if assets := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t); len(assets) != 1 {
		t.Fatalf("assets leaked on invalid scale: %#v", assets)
	}
	if got := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt; got != baseUpdatedAt {
		t.Fatalf("updated_at changed on invalid scale: got=%d want=%d", got, baseUpdatedAt)
	}

	// PauseForQuit rejection must not leak project asset or update updated_at.
	mustOK(t, s.Catalog.PauseForQuit(ctx, time.Second))
	_, err = s.SubmitVideoOverlayWatermark(ctx, SubmitVideoOverlayWatermarkRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		WatermarkLibraryItemID: globalLibImage.ID,
		ScalePct:               20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
	})
	if !errors.Is(err, generation.ErrTaskEnginePaused) {
		t.Fatalf("paused submit err = %v, want ErrTaskEnginePaused", err)
	}
	if assets := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t); len(assets) != 1 {
		t.Fatalf("assets leaked on paused submit: %#v", assets)
	}
	if got := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt; got != baseUpdatedAt {
		t.Fatalf("updated_at changed on paused submit: got=%d want=%d", got, baseUpdatedAt)
	}
	s.Catalog.ResumeFromQuit()
	time.Sleep(5 * time.Millisecond)

	// Simulated reuse transaction failure leaves zero asset, zero task, unchanged updated_at, and zero events.
	mustExec(t, s.Store, sqlite.Statement{
		SQL: `CREATE TRIGGER fail_wm_image_reuse BEFORE INSERT ON project_assets WHEN NEW.kind='image' BEGIN SELECT RAISE(ABORT, 'simulated commit failure'); END`,
	})
	_, err = s.SubmitVideoOverlayWatermark(ctx, SubmitVideoOverlayWatermarkRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		WatermarkLibraryItemID: globalLibImage.ID,
		ScalePct:               20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
	})
	mustExec(t, s.Store, sqlite.Statement{SQL: `DROP TRIGGER fail_wm_image_reuse`})
	if err == nil || !strings.Contains(err.Error(), "simulated commit failure") {
		t.Fatalf("commit failure err = %v, want simulated commit failure", err)
	}
	if assets := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t); len(assets) != 1 {
		t.Fatalf("assets leaked on commit failure: %#v", assets)
	}
	if snap := must(s.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10))(t); len(snap.ListTasks) != 0 {
		t.Fatalf("tasks leaked on commit failure: %#v", snap.ListTasks)
	}
	if got := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt; got != baseUpdatedAt {
		t.Fatalf("updated_at changed on commitFn failure: got=%d want=%d", got, baseUpdatedAt)
	}
	if got := createdCountFor(""); got != 0 {
		t.Fatalf("created events leaked before successful reuse: %d", got)
	}

	// First reuse creates 1 project asset, advances updated_at, emits 1 created event, and enforces Tier 1 locks.
	job1 := must(s.SubmitVideoOverlayWatermark(ctx, SubmitVideoOverlayWatermarkRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		WatermarkLibraryItemID: globalLibImage.ID,
		ScalePct:               20, OpacityPct: 80, PositionXPermille: 960, PositionYPermille: 960,
		SourceBounds: mediajob.SourceBounds{X: 30, Y: 40, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	testkit.Eventually(t, 5*time.Second, "gated ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})
	assetsAfterFirst := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t)
	if len(assetsAfterFirst) != 2 {
		t.Fatalf("assets after first reuse = %#v, want 2", assetsAfterFirst)
	}
	var reusedImage asset.Asset
	for _, a := range assetsAfterFirst {
		if a.Kind == "image" {
			reusedImage = a
		}
	}
	if reusedImage.ID == "" || reusedImage.BlobID != globalLibImage.BlobID {
		t.Fatalf("reusedImage = %#v, want blob %s", reusedImage, globalLibImage.BlobID)
	}
	updatedAfterFirst := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt
	if updatedAfterFirst <= baseUpdatedAt {
		t.Fatalf("updated_at did not advance on first reuse: before=%d after=%d", baseUpdatedAt, updatedAfterFirst)
	}
	testkit.Eventually(t, 3*time.Second, "reused image created event", func() bool {
		return createdCountFor(reusedImage.ID) == 1
	})

	// Tier 1 active job blocking on source video, watermark image, and project deletion.
	blockedVid := must(s.Assets.DeleteProjectAsset(ctx, video.ID, nil, true))(t)
	if blockedVid.Deleted || blockedVid.BlockedTier != asset.UsageTierBlocking ||
		!slices.ContainsFunc(blockedVid.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == "generation_task_input" && u.Location == fmt.Sprintf("task:%s:0:source", job1.ID)
		}) {
		t.Fatalf("blocked video during active watermark = %#v", blockedVid)
	}
	blockedImg := must(s.Assets.DeleteProjectAsset(ctx, reusedImage.ID, nil, true))(t)
	if blockedImg.Deleted || blockedImg.BlockedTier != asset.UsageTierBlocking ||
		!slices.ContainsFunc(blockedImg.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == "generation_task_input" && u.Location == fmt.Sprintf("task:%s:1:watermark", job1.ID)
		}) {
		t.Fatalf("blocked watermark image during active job = %#v", blockedImg)
	}
	if err := s.Projects.DeleteProject(ctx, proj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("DeleteProject during active watermark err = %v, want ErrProjectHasActiveTasks", err)
	}

	// Second reuse emits zero extra asset, zero updated_at bump, zero extra created event.
	time.Sleep(5 * time.Millisecond)
	job2 := must(s.SubmitVideoOverlayWatermark(ctx, SubmitVideoOverlayWatermarkRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		WatermarkLibraryItemID: globalLibImage.ID,
		ScalePct:               30, OpacityPct: 70, PositionXPermille: 500, PositionYPermille: 500,
		SourceBounds: mediajob.SourceBounds{X: 30, Y: 40, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	if assetsAfterSecond := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t); len(assetsAfterSecond) != 2 {
		t.Fatalf("assets duplicated on second reuse: %#v", assetsAfterSecond)
	}
	if updatedAfterSecond := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt; updatedAfterSecond != updatedAfterFirst {
		t.Fatalf("updated_at changed on repeated reuse: first=%d second=%d", updatedAfterFirst, updatedAfterSecond)
	}

	// Delete source node mid-job, withdraw job2, release ffmpeg -> job1 lands at frozen bounds without dangling edge.
	must(s.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{source.Node.ID}, nil))(t)
	must(s.Catalog.WithdrawTask(ctx, job2.ID))(t)
	mustOK(t, os.WriteFile(releaseFile, []byte("go"), 0o600))

	finished := waitTaskWithTimeout(t, s.Catalog, job1.ID, localMediaTaskTimeout, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.OutputNodeID == "" {
		t.Fatalf("finished job1 = %#v", finished)
	}
	outNode := must(s.Nodes.GetNode(ctx, finished.OutputNodeID))(t)
	if len(outNode.NodeReferences) != 0 {
		t.Fatalf("dangling node references after source deleted mid-job: %#v", outNode.NodeReferences)
	}
	canvas := must(s.Projects.GetCanvas(ctx, proj.ID))(t)
	var outCN project.CanvasNode
	for _, cn := range canvas.Nodes {
		if cn.Node.ID == finished.OutputNodeID {
			outCN = cn
		}
	}
	if outCN.X <= 30+source.Width || outCN.Y != 40 {
		t.Fatalf("deleted-source fallback placement = %#v (frozen x=30 y=40 w=%v)", outCN, source.Width)
	}
	if got := createdCountFor(reusedImage.ID); got != 1 {
		t.Fatalf("created events for reusedImage = %d, want exactly 1", got)
	}
}

func TestVideoOverlayWatermarkDuplicateAfterDeletingOneSourcePreviewable(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)

	proj := must(s.Projects.CreateProject(ctx, "双源删一复制可预览"))(t)
	sourceVideo := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	wmImage := must(s.Assets.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "logo.png", 32, 32)))(t)
	sourceNode := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, sourceVideo.ID, 20, 30))(t)

	queued := must(s.SubmitVideoOverlayWatermark(ctx, SubmitVideoOverlayWatermarkRequest{
		ProjectID:         proj.ID,
		SourceNodeID:      sourceNode.Node.ID,
		SourceAssetID:     sourceVideo.ID,
		WatermarkAssetID:  wmImage.ID,
		ScalePct:          20,
		OpacityPct:        80,
		PositionXPermille: 920,
		PositionYPermille: 920,
	}))(t)
	terminal := waitTaskWithTimeout(t, s.Catalog, queued.ID, localMediaTaskTimeout, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if terminal.Status != generation.TaskStatusSucceeded || terminal.OutputAssetID == "" {
		t.Fatalf("terminal watermark job = %#v", terminal)
	}

	deleted := must(s.Assets.DeleteProjectAsset(ctx, wmImage.ID, []string{terminal.OutputAssetID}, true))(t)
	if !deleted.Deleted {
		t.Fatalf("delete watermark image = %#v", deleted)
	}

	cloned := must(s.Projects.DuplicateProject(ctx, proj.ID, " 副本"))(t)
	_, assetMap := pairedReadyAssets(t, s, proj.ID, cloned.ID)
	cloneOutID := assetMap[terminal.OutputAssetID]
	cloneVideoID := assetMap[sourceVideo.ID]

	cloneDeriv := must(s.Assets.GetAssetDerivation(ctx, cloneOutID))(t)
	if cloneDeriv == nil || cloneDeriv.Operation != mediajob.OperationVideoOverlayWatermark ||
		cloneDeriv.ProjectID != cloned.ID || len(cloneDeriv.Inputs) != 2 {
		t.Fatalf("cloned derivation = %#v", cloneDeriv)
	}
	srcIn, wmIn := cloneDeriv.Inputs[0], cloneDeriv.Inputs[1]
	if srcIn.SlotIndex != 0 || srcIn.Role != "source" || srcIn.Removed ||
		srcIn.InputAssetID != cloneVideoID || srcIn.InputBlobID != sourceVideo.BlobID {
		t.Fatalf("surviving source input = %#v, want remapped %s/%s", srcIn, cloneVideoID, sourceVideo.BlobID)
	}
	if wmIn.SlotIndex != 1 || wmIn.Role != "watermark" || !wmIn.Removed ||
		wmIn.InputAssetID != "" || wmIn.InputBlobID != "" {
		t.Fatalf("deleted watermark input = %#v, want removed tombstone", wmIn)
	}

	surviving := must(s.Assets.GetAsset(ctx, srcIn.InputAssetID))(t)
	if surviving.ProjectID != cloned.ID || surviving.BlobID != sourceVideo.BlobID {
		t.Fatalf("cloned surviving asset = %#v", surviving)
	}
	previews := must(s.Assets.GetMediaPreviews(ctx, []string{cloneOutID, srcIn.InputAssetID}))(t)
	srcPreview, ok := previews[srcIn.InputAssetID]
	if !ok || srcPreview.MediaURL == "" || srcPreview.Width <= 0 || srcPreview.DurationMS <= 0 {
		t.Fatalf("cloned surviving source preview = %#v (ok=%v)", srcPreview, ok)
	}
	if outPreview, hasOut := previews[cloneOutID]; !hasOut || !outPreview.HasDerivation || outPreview.MediaURL == "" {
		t.Fatalf("cloned derived output preview = %#v (ok=%v)", outPreview, hasOut)
	}
	blobPath := must(s.Assets.ResolveBlobPath(ctx, surviving.BlobID))(t)
	info, err := os.Stat(blobPath)
	mustOK(t, err)
	if info.Size() == 0 {
		t.Fatalf("surviving source blob is empty: %s", blobPath)
	}
}
