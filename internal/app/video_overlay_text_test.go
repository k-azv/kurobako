package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func sampleOverlayTextItems(durationMS int64, text string) []mediajob.VideoOverlayTextItem {
	endMS := durationMS
	if endMS > 800 {
		endMS = 800
	}
	return []mediajob.VideoOverlayTextItem{
		{
			Text:        text,
			StartMS:     0,
			EndMS:       endMS,
			Position:    mediajob.OverlayPosBottomCenter,
			FontFamily:  "",
			FontSizePct: 6,
			FontWeight:  mediajob.OverlayWeightNormal,
			Color:       mediajob.OverlayColorWhite,
			Backdrop:    mediajob.OverlayBackdropOutline,
			OpacityPct:  100,
		},
	}
}

// 仅拦截实际写入 output.mp4 的烧录/裁剪命令，放行字幕滤镜 -f null 探测，以便验证取消时清理 overlay.ass 与半成品
func writeGatedOverlayFFmpeg(t *testing.T, startLog, releaseFile string) string {
	t.Helper()
	realFFmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatalf("lookpath ffmpeg: %v", err)
	}
	quote := func(v string) string {
		return "'" + strings.ReplaceAll(v, "'", "'\\''") + "'"
	}
	script := filepath.Join(t.TempDir(), "gated-overlay-ffmpeg.sh")
	body := fmt.Sprintf(`#!/bin/sh
set -eu
out=""
for arg in "$@"; do
  out="$arg"
done
case "$out" in
  *.mp4)
    printf '%%s\n' "$out" >> %s
    while [ ! -f %s ]; do
      sleep 0.02
    done
    ;;
esac
exec %s "$@"
`, quote(startLog), quote(releaseFile), quote(realFFmpeg))
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatalf("write gated overlay ffmpeg: %v", err)
	}
	return script
}

func TestOverlayFontsAndSubmitVideoOverlayTextEndToEnd(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	tempRoot := filepath.Join(dataDir, "tmp", "media-jobs")

	var (
		mu     sync.Mutex
		events []mediajob.JobSummary
	)
	s := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), func(opts *Options) {
		opts.MediaJobs.OnEvent = func(summary mediajob.JobSummary) {
			mu.Lock()
			events = append(events, summary)
			mu.Unlock()
		}
	})

	catalog := must(s.ListOverlayFonts(ctx))(t)
	if catalog.Fonts == nil {
		t.Fatal("ListOverlayFonts returned nil Fonts slice, want non-nil slice")
	}

	proj := must(s.Projects.CreateProject(ctx, "叠加字幕集成"))(t)
	currentVideo := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	historicalVideo := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppSilentVideo(t)))(t)
	source := must(s.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, currentVideo.ID, 10, 20))(t)
	mustOK(t, s.Projects.UpdateNodeLayout(ctx, proj.ID, project.NodeLayoutUpdate{
		ID: source.Node.ID, X: 10, Y: 20, Width: 320, Height: 180,
	}))
	must(s.Undo.RenameNode(ctx, source.Node.ID, "OverlaySource"))(t)
	// 在右侧首个默认空位放置障碍节点，验证异步落盘避让到更右侧无重叠位置
	obstacle := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "text", 366, 20))(t)
	mustOK(t, s.Undo.UpdateNodePositions(ctx, proj.ID, []project.Position{
		{ID: source.Node.ID, X: 40, Y: 60, ZIndex: source.ZIndex},
	}))
	undone := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || !undone.State.CanRedo || undone.State.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo before overlay = %#v", undone)
	}

	// 源节点存在云端运行中任务时，本地视频叠加字幕必须豁免任务锁并支持历史版本素材
	mustExec(t, s.Store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('overlay-cloud-lock',?,?,'video','running','provider','MiniMax-H3','text-to-video',1,1)`,
		Args: []any{proj.ID, source.Node.ID},
	})

	items := append(
		sampleOverlayTextItems(historicalVideo.DurationMS, "片头标题"),
		mediajob.VideoOverlayTextItem{
			Text:        "第二行字幕",
			StartMS:     100,
			EndMS:       historicalVideo.DurationMS,
			Position:    mediajob.OverlayPosTopCenter,
			FontFamily:  "",
			FontSizePct: 5,
			FontWeight:  mediajob.OverlayWeightBold,
			Color:       mediajob.OverlayColorAmber,
			Backdrop:    mediajob.OverlayBackdropBox,
			OpacityPct:  90,
		},
	)
	// 不传 SourceBounds（Valid=false），要求装配层在写锁内补齐并冻结当前缩放布局 (10,20,320,180)
	queued := must(s.SubmitVideoOverlayText(ctx, SubmitVideoOverlayTextRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  source.Node.ID,
		SourceAssetID: historicalVideo.ID,
		Items:         items,
	}))(t)
	if queued.Status != mediajob.StatusQueued || queued.Operation != mediajob.OperationVideoOverlayText {
		t.Fatalf("queued overlay job = %#v", queued)
	}

	// 活跃转码期间 ListOverlayFonts 无锁只读仍可正常返回
	duringCatalog := must(s.ListOverlayFonts(ctx))(t)
	if duringCatalog.Fonts == nil {
		t.Fatal("ListOverlayFonts during active job returned nil Fonts slice")
	}

	var terminal mediajob.JobSummary
	testkit.Eventually(t, 20*time.Second, "video overlay text succeeded", func() bool {
		jobs := s.MediaJobs.ListProjectJobs(proj.ID)
		if len(jobs) == 1 && jobs[0].Status.IsTerminal() {
			terminal = jobs[0]
			return true
		}
		return false
	})
	if terminal.Status != mediajob.StatusSucceeded || terminal.Progress != 1 ||
		terminal.OutputNodeID == "" || terminal.OutputAssetID == "" || terminal.OutputNodeKind != "video" {
		t.Fatalf("terminal overlay job = %#v", terminal)
	}
	if entries := must(os.ReadDir(tempRoot))(t); len(entries) != 0 {
		t.Fatalf("media-jobs temp root leaked entries: %v", entries)
	}

	testkit.Eventually(t, 5*time.Second, "overlay lifecycle events", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return slices.ContainsFunc(events, func(e mediajob.JobSummary) bool {
			return e.ID == queued.ID && e.Status == mediajob.StatusSucceeded && e.Progress == 1
		})
	})
	mu.Lock()
	var statuses []mediajob.JobStatus
	for _, ev := range events {
		if ev.ID == queued.ID {
			statuses = append(statuses, ev.Status)
		}
	}
	mu.Unlock()
	if !slices.Contains(statuses, mediajob.StatusQueued) ||
		!slices.Contains(statuses, mediajob.StatusRunning) ||
		!slices.Contains(statuses, mediajob.StatusArchiving) ||
		!slices.Contains(statuses, mediajob.StatusSucceeded) {
		t.Fatalf("observed statuses = %v", statuses)
	}

	canvas := must(s.Projects.GetCanvas(ctx, proj.ID))(t)
	var outCanvas project.CanvasNode
	for _, cn := range canvas.Nodes {
		if cn.Node.ID == terminal.OutputNodeID {
			outCanvas = cn
		}
	}
	if outCanvas.Node.ID == "" || outCanvas.X < 10+320+36 || outCanvas.Y == obstacle.Y {
		t.Fatalf("overlay canvas node did not avoid obstacle at (%v,%v): out=%#v obstacle=%#v", obstacle.X, obstacle.Y, outCanvas, obstacle)
	}
	outNode := must(s.Nodes.GetNode(ctx, terminal.OutputNodeID))(t)
	if outNode.Media == nil || !outNode.Media.HasDerivation || outNode.Media.HasMetadata ||
		!strings.HasSuffix(outNode.Media.Name, "-text.mp4") {
		t.Fatalf("overlay node media = %#v", outNode.Media)
	}
	if !strings.Contains(outNode.Name, "OverlaySource") {
		t.Fatalf("overlay node name = %q, want containing OverlaySource", outNode.Name)
	}
	if len(outNode.NodeReferences) != 1 || outNode.NodeReferences[0].SourceNodeID != source.Node.ID {
		t.Fatalf("overlay node references = %#v, want single edge from %s", outNode.NodeReferences, source.Node.ID)
	}
	if _, err := s.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, SourceNodeID: outNode.ID,
		SourceAssetID: terminal.OutputAssetID, Name: "reject overlay", NodeKind: "video",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}

	deriv := must(s.Assets.GetAssetDerivation(ctx, terminal.OutputAssetID))(t)
	if deriv == nil || deriv.Operation != mediajob.OperationVideoOverlayText || len(deriv.Inputs) != 1 ||
		deriv.Inputs[0].SlotIndex != 0 || deriv.Inputs[0].Role != "source" ||
		deriv.Inputs[0].Kind != "video" || deriv.Inputs[0].InputAssetID != historicalVideo.ID {
		t.Fatalf("overlay derivation = %#v", deriv)
	}
	var outParams mediajob.VideoOverlayTextOutputParams
	mustOK(t, json.Unmarshal([]byte(deriv.ParamsJSON), &outParams))
	if outParams.ItemCount != 2 || len(outParams.FontFamilies) == 0 || outParams.PreviewText != "片头标题" ||
		outParams.OutputDurationMS <= 0 || outParams.OutputWidth <= 0 || outParams.OutputHeight <= 0 ||
		outParams.HasAudio {
		t.Fatalf("outParams = %+v", outParams)
	}

	// 异步落盘不得清空项目重做栈；重做恢复原移动且新字幕视频节点完好保留
	undoState := must(s.Undo.State(ctx, proj.ID))(t)
	if !undoState.CanRedo || undoState.RedoDepth != 1 || undoState.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo state after async overlay = %#v", undoState)
	}
	redone := must(s.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindMoveNodes {
		t.Fatalf("redo after async overlay = %#v", redone)
	}
	positions := must(s.Projects.GetCanvasPositions(ctx, proj.ID, []string{source.Node.ID, outNode.ID}))(t)
	foundSource, foundOut := false, false
	for _, pos := range positions {
		if pos.ID == source.Node.ID && pos.X == 40 && pos.Y == 60 {
			foundSource = true
		}
		if pos.ID == outNode.ID {
			foundOut = true
		}
	}
	if !foundSource || !foundOut {
		t.Fatalf("positions after redo = %#v", positions)
	}

	// 项目克隆完整保留并重映射 video_overlay_text 衍生来源
	cloned := must(s.Projects.DuplicateProject(ctx, proj.ID, " 副本"))(t)
	_, assetMap := pairedReadyAssets(t, s, proj.ID, cloned.ID)
	cloneDeriv := must(s.Assets.GetAssetDerivation(ctx, assetMap[terminal.OutputAssetID]))(t)
	if cloneDeriv == nil || cloneDeriv.Operation != mediajob.OperationVideoOverlayText ||
		cloneDeriv.ProjectID != cloned.ID || len(cloneDeriv.Inputs) != 1 ||
		cloneDeriv.Inputs[0].SlotIndex != 0 || cloneDeriv.Inputs[0].Role != "source" ||
		cloneDeriv.Inputs[0].Kind != "video" || cloneDeriv.Inputs[0].InputAssetID != assetMap[historicalVideo.ID] {
		t.Fatalf("cloned overlay derivation = %#v", cloneDeriv)
	}

	// 结束模拟云端任务后删除源节点，再删除历史源视频触发二级软保护并支持确认断链
	mustExec(t, s.Store, sqlite.Statement{
		SQL: `DELETE FROM generation_tasks WHERE id='overlay-cloud-lock'`,
	})
	mustOK(t, s.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{source.Node.ID}))
	tier2 := must(s.Assets.DeleteProjectAsset(ctx, historicalVideo.ID, nil, false))(t)
	if tier2.Deleted || tier2.BlockedTier != asset.UsageTierDetachable ||
		!slices.ContainsFunc(tier2.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == "derivation_input" && u.Location == "derivation_input:0:source" && u.OutputAssetID == terminal.OutputAssetID
		}) {
		t.Fatalf("historical video Tier 2 delete = %#v", tier2)
	}
	if confirmed := must(s.Assets.DeleteProjectAsset(ctx, historicalVideo.ID, []string{terminal.OutputAssetID}, true))(t); !confirmed.Deleted {
		t.Fatalf("confirmed Tier 2 delete = %#v", confirmed)
	}
}

func TestSubmitVideoOverlayTextConcurrencyCancelGuardsAndDeletedSource(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	tempRoot := filepath.Join(dataDir, "tmp", "media-jobs")
	gateDir := t.TempDir()
	startLog := filepath.Join(gateDir, "started.log")
	releaseFile := filepath.Join(gateDir, "release")

	s := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), func(opts *Options) {
		opts.MediaJobs.FFmpegPath = writeGatedOverlayFFmpeg(t, startLog, releaseFile)
		opts.MediaJobs.MaxConcurrency = 1
		opts.MediaJobs.TermGrace = 200 * time.Millisecond
	})

	proj := must(s.Projects.CreateProject(ctx, "并发取消与保护"))(t)
	video := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	source := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 30, 40))(t)

	jobByID := func(id string) mediajob.JobSummary {
		for _, item := range s.MediaJobs.ListProjectJobs(proj.ID) {
			if item.ID == id {
				return item
			}
		}
		t.Fatalf("job %s not found", id)
		return mediajob.JobSummary{}
	}

	// 入队前校验：空项目 ID、不存在项目、非法边界、空文本、越界时间区间
	var appErr *platform.AppError
	if _, err := s.SubmitVideoOverlayText(ctx, SubmitVideoOverlayTextRequest{
		ProjectID: "   ", SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Items: sampleOverlayTextItems(video.DurationMS, "ok"),
	}); !errors.As(err, &appErr) || appErr.Code != "project_id_required" {
		t.Fatalf("empty project err = %v, want project_id_required", err)
	}
	if _, err := s.SubmitVideoOverlayText(ctx, SubmitVideoOverlayTextRequest{
		ProjectID: "missing-proj", SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Items: sampleOverlayTextItems(video.DurationMS, "ok"),
	}); !errors.Is(err, project.ErrProjectNotFound) {
		t.Fatalf("missing project err = %v, want ErrProjectNotFound", err)
	}
	if _, err := s.SubmitVideoOverlayText(ctx, SubmitVideoOverlayTextRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Items:        sampleOverlayTextItems(video.DurationMS, "ok"),
		SourceBounds: mediajob.SourceBounds{X: 30, Y: 40, Width: 0, Height: 100, Valid: true},
	}); !errors.As(err, &appErr) || appErr.Code != "invalid_canvas_position" {
		t.Fatalf("invalid bounds err = %v, want invalid_canvas_position", err)
	}
	if _, err := s.SubmitVideoOverlayText(ctx, SubmitVideoOverlayTextRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Items: sampleOverlayTextItems(video.DurationMS, "   "),
	}); !errors.As(err, &appErr) || appErr.Code != mediajob.CodeVideoOverlayTextEmptyText {
		t.Fatalf("empty text err = %v, want %s", err, mediajob.CodeVideoOverlayTextEmptyText)
	}
	badRange := sampleOverlayTextItems(video.DurationMS, "越界")
	badRange[0].EndMS = video.DurationMS + 500
	if _, err := s.SubmitVideoOverlayText(ctx, SubmitVideoOverlayTextRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Items: badRange,
	}); !errors.As(err, &appErr) || appErr.Code != mediajob.CodeVideoOverlayTextInvalidRange {
		t.Fatalf("invalid range err = %v, want %s", err, mediajob.CodeVideoOverlayTextInvalidRange)
	}
	if jobs := s.MediaJobs.ListProjectJobs(proj.ID); len(jobs) != 0 {
		t.Fatalf("invalid submits leaked jobs: %#v", jobs)
	}

	// Phase 1: 烧录中共享队列并发限流、一级删除保护、运行中取消清理临时 overlay.ass 与半成品
	cancelJob := must(s.SubmitVideoOverlayText(ctx, SubmitVideoOverlayTextRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Items:        sampleOverlayTextItems(video.DurationMS, "将被取消"),
		SourceBounds: mediajob.SourceBounds{X: 30, Y: 40, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	testkit.Eventually(t, 10*time.Second, "overlay burn gated with ASS script", func() bool {
		_, err := os.Stat(filepath.Join(tempRoot, cancelJob.ID, "overlay.ass"))
		return err == nil && len(readStartedOutputNames(startLog)) == 1
	})

	queuedTrim := must(s.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		StartMS: 0, EndMS: 500,
		SourceBounds: mediajob.SourceBounds{X: 30, Y: 40, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	if got := jobByID(queuedTrim.ID).Status; got != mediajob.StatusQueued {
		t.Fatalf("expected queued trim behind running overlay under MaxConcurrency=1, got %s", got)
	}
	blockedAsset := must(s.Assets.DeleteProjectAsset(ctx, video.ID, nil, true))(t)
	if blockedAsset.Deleted || blockedAsset.BlockedTier != asset.UsageTierBlocking ||
		!slices.ContainsFunc(blockedAsset.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == mediajob.UsageKindLocalMediaJobInput &&
				u.Location == fmt.Sprintf("local_media_job:%s:0:source", cancelJob.ID)
		}) {
		t.Fatalf("blocked video delete during active overlay = %#v", blockedAsset)
	}
	if err := s.Projects.DeleteProject(ctx, proj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("DeleteProject during active overlay err = %v, want ErrProjectHasActiveTasks", err)
	}

	must(s.MediaJobs.CancelJob(queuedTrim.ID))(t)
	if got := jobByID(queuedTrim.ID).Status; got != mediajob.StatusCancelled {
		t.Fatalf("expected queued trim cancelled, got %s", got)
	}
	must(s.MediaJobs.CancelJob(cancelJob.ID))(t)
	testkit.Eventually(t, 5*time.Second, "running overlay cancelled and cleaned", func() bool {
		return jobByID(cancelJob.ID).Status == mediajob.StatusCancelled
	})
	if entries := must(os.ReadDir(tempRoot))(t); len(entries) != 0 {
		t.Fatalf("temp entries leaked after cancelling running overlay: %v", entries)
	}

	// Phase 2: 转码中途删除源节点，释放门控后按冻结边界右侧落盘且无悬空引用连线
	keepJob := must(s.SubmitVideoOverlayText(ctx, SubmitVideoOverlayTextRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		Items:        sampleOverlayTextItems(video.DurationMS, "源节点被删除"),
		SourceBounds: mediajob.SourceBounds{X: 30, Y: 40, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	testkit.Eventually(t, 10*time.Second, "second overlay burn started", func() bool {
		return len(readStartedOutputNames(startLog)) == 2
	})
	mustOK(t, s.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{source.Node.ID}))
	mustOK(t, os.WriteFile(releaseFile, []byte("go"), 0o600))

	testkit.Eventually(t, 20*time.Second, "deleted-source overlay succeeded", func() bool {
		return jobByID(keepJob.ID).Status.IsTerminal()
	})
	finished := jobByID(keepJob.ID)
	if finished.Status != mediajob.StatusSucceeded || finished.OutputNodeID == "" {
		t.Fatalf("finished keepJob = %#v", finished)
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
	if entries := must(os.ReadDir(tempRoot))(t); len(entries) != 0 {
		t.Fatalf("temp entries leaked after deleted-source overlay: %v", entries)
	}
}
