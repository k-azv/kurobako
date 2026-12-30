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

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

var (
	appFadeWAVOnce  sync.Once
	appFadeWAVBytes []byte
	appFadeWAVErr   error
)

func writeAppFadeWAV(t *testing.T) string {
	t.Helper()
	appFadeWAVOnce.Do(func() {
		dir, err := os.MkdirTemp("", "kurobako-app-fade-*")
		if err != nil {
			appFadeWAVErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		samplePath := filepath.Join(dir, "fade-source.wav")
		cmd := exec.Command("ffmpeg", "-v", "error", "-y", "-threads", "1",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
			"-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", samplePath)
		if out, err := cmd.CombinedOutput(); err != nil {
			appFadeWAVErr = fmt.Errorf("ffmpeg: %w %s", err, out)
			return
		}
		appFadeWAVBytes, appFadeWAVErr = os.ReadFile(samplePath)
	})
	if appFadeWAVErr != nil {
		t.Fatalf("cached app fade wav: %v", appFadeWAVErr)
	}
	path := filepath.Join(t.TempDir(), "fade-source.wav")
	if err := os.WriteFile(path, appFadeWAVBytes, 0o600); err != nil {
		t.Fatalf("write app fade wav: %v", err)
	}
	return path
}

func writeBlockingFakeWAVFFmpeg(t *testing.T, sampleWAV, startedFile, releaseFile string) string {
	t.Helper()
	quotedWAV := "'" + strings.ReplaceAll(sampleWAV, "'", "'\\''") + "'"
	script := filepath.Join(t.TempDir(), "fake-wav-ffmpeg.sh")
	body := fmt.Sprintf(`#!/bin/sh
set -eu
out=""
for arg in "$@"; do
  out="$arg"
done
echo "out_time_us=100000"
echo "progress=continue"
: > %q
while [ ! -f %q ]; do
  sleep 0.02
done
cp %s "$out"
echo "out_time_us=1200000"
echo "progress=end"
`, startedFile, releaseFile, quotedWAV)
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatalf("write fake wav ffmpeg: %v", err)
	}
	return script
}

func TestMediaJobsAssemblyAudioFadeUndoRedoCloneAndTierProtection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	tempRoot := filepath.Join(dataDir, "tmp", "local-tasks")

	var (
		mu       sync.Mutex
		progress []generation.TaskProgressEvent
	)
	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), func(opts *Options) {
		opts.Engine.OnLocalTaskProgress = func(ev generation.TaskProgressEvent) {
			mu.Lock()
			progress = append(progress, ev)
			mu.Unlock()
		}
	})

	proj := must(services.Projects.CreateProject(ctx, "异步淡入淡出集成"))(t)
	audio := must(services.Assets.ImportMediaFile(ctx, proj.ID, writeAppFadeWAV(t)))(t)
	source := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, audio.ID, 10, 20))(t)
	must(services.Undo.RenameNode(ctx, source.Node.ID, "FadeSource"))(t)
	mustOK(t, services.Undo.UpdateNodePositions(ctx, proj.ID, []project.Position{
		{ID: source.Node.ID, X: 40, Y: 60, ZIndex: source.ZIndex},
	}))
	undone := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || !undone.State.CanRedo || undone.State.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo before audio fade = %#v", undone)
	}

	queued := must(services.SubmitAudioFade(ctx, SubmitAudioFadeRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  source.Node.ID,
		SourceAssetID: audio.ID,
		FadeInMS:      300,
		FadeOutMS:     300,
		SourceBounds:  mediajob.SourceBounds{X: 10, Y: 20, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	if queued.Status != generation.TaskStatusPending || queued.Operation != mediajob.OperationAudioFade {
		t.Fatalf("queued summary = %#v", queued)
	}

	terminal := waitTaskWithTimeout(t, services.Catalog, queued.ID, localMediaTaskTimeout, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if terminal.Status != generation.TaskStatusSucceeded || terminal.Progress != 1 ||
		terminal.OutputNodeID == "" || terminal.OutputAssetID == "" || terminal.NodeKind != "audio" {
		t.Fatalf("terminal audio fade job = %#v", terminal)
	}
	waitTempRootEmpty(t, tempRoot, "local-tasks temp root empty after audio fade")

	testkit.Eventually(t, 5*time.Second, "audio fade progress events", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return slices.ContainsFunc(progress, func(e generation.TaskProgressEvent) bool {
			return e.TaskID == queued.ID && e.Phase == string(generation.TaskStatusArchiving) && e.Percent == 100
		})
	})

	canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	var fadedCanvas project.CanvasNode
	for _, cn := range canvas.Nodes {
		if cn.Node.ID == terminal.OutputNodeID {
			fadedCanvas = cn
		}
	}
	if fadedCanvas.Node.ID == "" || fadedCanvas.X != 10+source.Width+36 || fadedCanvas.Y != 20 ||
		fadedCanvas.Width != 224 || fadedCanvas.Height != 64 {
		t.Fatalf("faded canvas node placement = %#v (source width=%v)", fadedCanvas, source.Width)
	}
	fadedNode := must(services.Nodes.GetNode(ctx, terminal.OutputNodeID))(t)
	if fadedNode.Media == nil || !fadedNode.Media.HasDerivation || fadedNode.Media.HasMetadata {
		t.Fatalf("faded node media flags = %#v", fadedNode.Media)
	}
	if len(fadedNode.NodeReferences) != 1 || fadedNode.NodeReferences[0].SourceNodeID != source.Node.ID {
		t.Fatalf("faded node references = %#v", fadedNode.NodeReferences)
	}
	if _, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, SourceNodeID: fadedNode.ID,
		SourceAssetID: terminal.OutputAssetID, Name: "reject fade", NodeKind: "audio",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}
	deriv := must(services.Assets.GetAssetDerivation(ctx, terminal.OutputAssetID))(t)
	if deriv == nil || deriv.Operation != mediajob.OperationAudioFade || len(deriv.Inputs) != 1 ||
		deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Kind != "audio" || deriv.Inputs[0].InputAssetID != audio.ID {
		t.Fatalf("faded derivation = %#v", deriv)
	}
	var outParams mediajob.AudioFadeOutputParams
	mustOK(t, json.Unmarshal([]byte(deriv.ParamsJSON), &outParams))
	if outParams.FadeInMS != 300 || outParams.FadeOutMS != 300 || outParams.Curve != "tri" || outParams.OutputFormat != "wav" {
		t.Fatalf("outParams = %+v", outParams)
	}

	// 异步落盘不得清空用户重做栈；重做恢复原移动且新音频节点完好保留
	undoState := must(services.Undo.State(ctx, proj.ID))(t)
	if !undoState.CanRedo || undoState.RedoDepth != 1 || undoState.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo state after async fade = %#v", undoState)
	}
	redone := must(services.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindMoveNodes {
		t.Fatalf("redo after async fade = %#v", redone)
	}
	positions := must(services.Projects.GetCanvasPositions(ctx, proj.ID, []string{source.Node.ID, fadedNode.ID}))(t)
	foundSource, foundFade := false, false
	for _, pos := range positions {
		if pos.ID == source.Node.ID && pos.X == 40 && pos.Y == 60 {
			foundSource = true
		}
		if pos.ID == fadedNode.ID {
			foundFade = true
		}
	}
	if !foundSource || !foundFade {
		t.Fatalf("positions after redo = %#v", positions)
	}

	// 项目克隆完整复制 audio_fade 衍生来源
	clonedProj := must(services.Projects.DuplicateProject(ctx, proj.ID, "副本"))(t)
	clonedAssets := must(services.Assets.ListProjectAssets(ctx, clonedProj.ID))(t)
	var clonedFadeAsset asset.Asset
	for _, item := range clonedAssets {
		if item.HasDerivation {
			clonedFadeAsset = item
		}
	}
	if clonedFadeAsset.ID == "" || !clonedFadeAsset.HasDerivation || clonedFadeAsset.HasMetadata {
		t.Fatalf("cloned assets missing derived fade audio: %#v", clonedAssets)
	}
	clonedDeriv := must(services.Assets.GetAssetDerivation(ctx, clonedFadeAsset.ID))(t)
	if clonedDeriv == nil || clonedDeriv.Operation != mediajob.OperationAudioFade ||
		len(clonedDeriv.Inputs) != 1 || clonedDeriv.Inputs[0].Kind != "audio" || clonedDeriv.Inputs[0].Removed {
		t.Fatalf("cloned fade derivation = %#v", clonedDeriv)
	}

	// 完成后删除源节点，再删除原音频触发 Tier 2 软保护并支持确认断链
	mustOK(t, services.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{source.Node.ID}))
	unconfirmed := must(services.Assets.DeleteProjectAsset(ctx, audio.ID, nil, false))(t)
	if unconfirmed.Deleted || unconfirmed.BlockedTier != asset.UsageTierDetachable ||
		len(unconfirmed.Usages) != 1 || unconfirmed.Usages[0].Kind != "derivation_input" {
		t.Fatalf("unconfirmed Tier 2 delete = %#v", unconfirmed)
	}
	confirmed := must(services.Assets.DeleteProjectAsset(ctx, audio.ID, []string{terminal.OutputAssetID}, true))(t)
	if !confirmed.Deleted {
		t.Fatalf("confirmed Tier 2 delete = %#v", confirmed)
	}
}

func TestMediaJobsAssemblyAudioFadeFreezesResizedBoundsAndGuards(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	gateDir := t.TempDir()
	startedFile := filepath.Join(gateDir, "started")
	releaseFile := filepath.Join(gateDir, "release")
	sampleWAV := writeAppFadeWAV(t)
	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), func(opts *Options) {
		opts.LocalMedia.FFmpegPath = writeBlockingFakeWAVFFmpeg(t, sampleWAV, startedFile, releaseFile)
		opts.LocalMedia.TermGrace = 200 * time.Millisecond
	})

	proj := must(services.Projects.CreateProject(ctx, "冻结边界与保护"))(t)
	audio := must(services.Assets.ImportMediaFile(ctx, proj.ID, sampleWAV))(t)
	source := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, audio.ID, 120, 80))(t)
	mustOK(t, services.Projects.UpdateNodeLayout(ctx, proj.ID, project.NodeLayoutUpdate{
		ID: source.Node.ID, X: 120, Y: 80, Width: 360, Height: 64,
	}))

	// 非法 Valid: true 边界必须立即拒绝而不入队
	if _, err := services.SubmitAudioFade(ctx, SubmitAudioFadeRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: audio.ID,
		FadeInMS: 200, FadeOutMS: 0,
		SourceBounds: mediajob.SourceBounds{X: 120, Y: 80, Width: 0, Height: 64, Valid: true},
	}); err == nil {
		t.Fatal("expected invalid_canvas_position for invalid Valid=true bounds")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_canvas_position" {
		t.Fatalf("invalid bounds err = %v", err)
	}

	// 不传 SourceBounds（Valid=false）：SubmitAudioFade 必须在 Store.WithWrite 内冻结当前缩放布局 (120,80,360,64)
	job := must(services.SubmitAudioFade(ctx, SubmitAudioFadeRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: audio.ID,
		FadeInMS: 200, FadeOutMS: 200,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "fake wav ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})

	// 活跃期间 Tier 1 硬阻断删素材，且项目删除被阻断
	blockedAsset := must(services.Assets.DeleteProjectAsset(ctx, audio.ID, nil, true))(t)
	wantLoc := fmt.Sprintf("task:%s:0:source", job.ID)
	if blockedAsset.Deleted || blockedAsset.BlockedTier != asset.UsageTierBlocking ||
		!slices.ContainsFunc(blockedAsset.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == "generation_task_input" && u.Location == wantLoc
		}) {
		t.Fatalf("blocked asset delete during active audio fade = %#v", blockedAsset)
	}
	if err := services.Projects.DeleteProject(ctx, proj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("DeleteProject during active audio fade err = %v, want ErrProjectHasActiveTasks", err)
	}

	// 转码中途删除已调整宽度的非原点源音频节点；释放后成果节点仍须落于冻结边界右侧且尺寸 224x64、无连线
	mustOK(t, services.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{source.Node.ID}))
	mustOK(t, os.WriteFile(releaseFile, []byte("go"), 0o600))

	terminal := waitTaskWithTimeout(t, services.Catalog, job.ID, localMediaTaskTimeout, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if terminal.Status != generation.TaskStatusSucceeded {
		t.Fatalf("terminal = %#v", terminal)
	}
	canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	if len(canvas.Nodes) != 1 {
		t.Fatalf("canvas nodes = %#v, want 1", canvas.Nodes)
	}
	outCanvas := canvas.Nodes[0]
	if outCanvas.Node.ID != terminal.OutputNodeID ||
		outCanvas.X != 120+360+36 || outCanvas.Y != 80 ||
		outCanvas.Width != 224 || outCanvas.Height != 64 ||
		len(outCanvas.Node.NodeReferences) != 0 {
		t.Fatalf("outCanvas = %#v, want pos=(516,80) size=224x64 without wires", outCanvas)
	}
}

func writeBlockingFakeMediaFFmpeg(t *testing.T, realFFmpeg, startLog, releaseFile string) string {
	t.Helper()
	quote := func(v string) string {
		return "'" + strings.ReplaceAll(v, "'", "'\\''") + "'"
	}
	script := filepath.Join(t.TempDir(), "fake-media-ffmpeg.sh")
	body := fmt.Sprintf(`#!/bin/sh
set -eu
out=""
for arg in "$@"; do
  out="$arg"
done
base="$(basename "$out")"
printf '%%s\n' "$base" >> %s
echo "out_time_us=100000"
echo "progress=continue"
while [ ! -f %s ]; do
  sleep 0.02
done
exec %s "$@"
`, quote(startLog), quote(releaseFile), quote(realFFmpeg))
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatalf("write fake media ffmpeg: %v", err)
	}
	return script
}

func readStartedOutputNames(path string) []string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var lines []string
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if line != "" {
			lines = append(lines, line)
		}
	}
	return lines
}

func TestMediaJobsSharedConcurrencyFIFOAndCancel(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	realFFmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatalf("ffmpeg not found: %v", err)
	}
	dataDir := t.TempDir()
	tempRoot := filepath.Join(dataDir, "tmp", "local-tasks")
	gateDir := t.TempDir()
	startLog := filepath.Join(gateDir, "started.log")
	releaseFile := filepath.Join(gateDir, "release")

	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), func(opts *Options) {
		opts.LocalMedia.FFmpegPath = writeBlockingFakeMediaFFmpeg(t, realFFmpeg, startLog, releaseFile)
		opts.Engine.LocalSlotLimit = 1
		opts.LocalMedia.TermGrace = 200 * time.Millisecond
	})

	proj := must(services.Projects.CreateProject(ctx, "共享队列并发与取消"))(t)
	video := must(services.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	audio := must(services.Assets.ImportMediaFile(ctx, proj.ID, writeAppFadeWAV(t)))(t)
	videoNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 0, 0))(t)
	audioNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, audio.ID, 0, 120))(t)

	jobByID := func(id string) generation.TaskSummary {
		return must(services.Catalog.GetTask(ctx, id))(t)
	}

	// Phase 1: video_trim 占住唯一槽位 -> audio_fade 与后续 video_trim FIFO 排队 -> 取消在途 trim 释放槽位给 fade2 -> 撤回排队 trim3 -> fade2 完成
	trim1 := must(services.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: videoNode.Node.ID, SourceAssetID: video.ID,
		StartMS: 0, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "trim1 started", func() bool {
		return slices.Equal(readStartedOutputNames(startLog), []string{"output.mp4"})
	})
	fade2 := must(services.SubmitAudioFade(ctx, SubmitAudioFadeRequest{
		ProjectID: proj.ID, SourceNodeID: audioNode.Node.ID, SourceAssetID: audio.ID,
		FadeInMS: 200, FadeOutMS: 200,
	}))(t)
	// Ensure trim3 gets a strictly later millisecond created_at than fade2 so FIFO ordering is deterministic.
	time.Sleep(2 * time.Millisecond)
	trim3 := must(services.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: videoNode.Node.ID, SourceAssetID: video.ID,
		StartMS: 200, EndMS: 700,
	}))(t)
	time.Sleep(80 * time.Millisecond)
	if got := readStartedOutputNames(startLog); !slices.Equal(got, []string{"output.mp4"}) {
		t.Fatalf("expected shared LocalSlotLimit=1 to keep only trim1 started, got %v", got)
	}
	if fade2Status, trim3Status := jobByID(fade2.ID).Status, jobByID(trim3.ID).Status; fade2Status != generation.TaskStatusPending || trim3Status != generation.TaskStatusPending {
		t.Fatalf("expected fade2 and trim3 pending, got fade2=%s trim3=%s", fade2Status, trim3Status)
	}

	must(services.Catalog.CancelTask(ctx, trim1.ID))(t)
	testkit.Eventually(t, 15*time.Second, "trim1 cancelled and fade2 started in FIFO order", func() bool {
		return jobByID(trim1.ID).Status == generation.TaskStatusCancelled &&
			slices.Equal(readStartedOutputNames(startLog), []string{"output.mp4", "output.wav"})
	})
	if trim3Status := jobByID(trim3.ID).Status; trim3Status != generation.TaskStatusPending {
		t.Fatalf("expected trim3 still pending behind fade2, got %s", trim3Status)
	}

	must(services.Catalog.WithdrawTask(ctx, trim3.ID))(t)
	if trim3Status := jobByID(trim3.ID).Status; trim3Status != generation.TaskStatusCancelled {
		t.Fatalf("expected pending trim3 withdrawn immediately, got %s", trim3Status)
	}

	mustOK(t, os.WriteFile(releaseFile, []byte("go"), 0o600))
	testkit.Eventually(t, 15*time.Second, "fade2 succeeded after trim1 and trim3 cancelled", func() bool {
		return jobByID(fade2.ID).Status == generation.TaskStatusSucceeded
	})
	if got := jobByID(fade2.ID); got.NodeKind != "audio" || got.OutputNodeID == "" {
		t.Fatalf("fade2 terminal summary = %#v", got)
	}
	mustOK(t, os.Remove(releaseFile))

	// Phase 2: audio_fade 占住唯一槽位 -> video_trim 排队 -> 取消在途 fade4 释放槽位给 trim5 -> trim5 完成
	fade4 := must(services.SubmitAudioFade(ctx, SubmitAudioFadeRequest{
		ProjectID: proj.ID, SourceNodeID: audioNode.Node.ID, SourceAssetID: audio.ID,
		FadeInMS: 150, FadeOutMS: 150,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "fade4 started", func() bool {
		return slices.Equal(readStartedOutputNames(startLog), []string{"output.mp4", "output.wav", "output.wav"})
	})
	trim5 := must(services.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: videoNode.Node.ID, SourceAssetID: video.ID,
		StartMS: 100, EndMS: 600,
	}))(t)
	time.Sleep(80 * time.Millisecond)
	if got := readStartedOutputNames(startLog); !slices.Equal(got, []string{"output.mp4", "output.wav", "output.wav"}) {
		t.Fatalf("expected trim5 blocked by fade4 under LocalSlotLimit=1, got %v", got)
	}
	if trim5Status := jobByID(trim5.ID).Status; trim5Status != generation.TaskStatusPending {
		t.Fatalf("expected trim5 pending, got %s", trim5Status)
	}

	must(services.Catalog.CancelTask(ctx, fade4.ID))(t)
	testkit.Eventually(t, 5*time.Second, "fade4 cancelled and trim5 started", func() bool {
		return jobByID(fade4.ID).Status == generation.TaskStatusCancelled &&
			slices.Equal(readStartedOutputNames(startLog), []string{"output.mp4", "output.wav", "output.wav", "output.mp4"})
	})
	mustOK(t, os.WriteFile(releaseFile, []byte("go"), 0o600))
	testkit.Eventually(t, 15*time.Second, "trim5 succeeded after fade4 cancelled", func() bool {
		return jobByID(trim5.ID).Status == generation.TaskStatusSucceeded
	})
	if got := jobByID(trim5.ID); got.NodeKind != "video" || got.OutputNodeID == "" {
		t.Fatalf("trim5 terminal summary = %#v", got)
	}
	waitTempRootEmpty(t, tempRoot, "local-tasks temp root empty after audio fade")
}
