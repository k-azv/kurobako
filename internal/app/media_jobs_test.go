package app

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

var (
	appTrimVideoOnce  sync.Once
	appTrimVideoBytes []byte
	appTrimVideoErr   error
)

func writeAppTrimVideo(t *testing.T) string {
	t.Helper()
	appTrimVideoOnce.Do(func() {
		dir, err := os.MkdirTemp("", "kurobako-app-trim-*")
		if err != nil {
			appTrimVideoErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		samplePath := filepath.Join(dir, "trim-source.mp4")
		cmd := exec.Command("ffmpeg", "-v", "error", "-y", "-threads", "1",
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=0.5",
			"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=10:d=0.5",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
			"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map", "[v]", "-map", "2:a",
			"-threads", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", samplePath)
		if out, err := cmd.CombinedOutput(); err != nil {
			appTrimVideoErr = fmt.Errorf("ffmpeg: %w %s", err, out)
			return
		}
		appTrimVideoBytes, appTrimVideoErr = os.ReadFile(samplePath)
	})
	if appTrimVideoErr != nil {
		t.Fatalf("cached app trim video: %v", appTrimVideoErr)
	}
	path := filepath.Join(t.TempDir(), "trim-source.mp4")
	if err := os.WriteFile(path, appTrimVideoBytes, 0o600); err != nil {
		t.Fatalf("write app trim video: %v", err)
	}
	return path
}

func writeBlockingFakeFFmpeg(t *testing.T, startedFile, releaseFile string) string {
	t.Helper()
	script := filepath.Join(t.TempDir(), "fake-ffmpeg.sh")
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
printf 'fake-mp4' > "$out"
echo "out_time_us=400000"
echo "progress=end"
`, startedFile, releaseFile)
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatalf("write fake ffmpeg: %v", err)
	}
	return script
}

type failingAppBlobHolderChecker struct {
	mu  sync.Mutex
	err error
}

func (c *failingAppBlobHolderChecker) BlobHolders(context.Context, string) ([]asset.BlobHolder, error) {
	c.mu.Lock()
	err := c.err
	c.mu.Unlock()
	return nil, err
}

func (c *failingAppBlobHolderChecker) clear() {
	c.mu.Lock()
	c.err = nil
	c.mu.Unlock()
}

func TestMediaJobsAssemblyVideoTrimUndoRedoAndTierProtection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	tempRoot := filepath.Join(dataDir, "tmp", "local-tasks")
	staleFile := filepath.Join(tempRoot, "crashed-job", "partial.mp4")
	mustOK(t, os.MkdirAll(filepath.Dir(staleFile), 0o700))
	mustOK(t, os.WriteFile(staleFile, []byte("stale"), 0o600))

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

	if entries := must(os.ReadDir(tempRoot))(t); len(entries) != 0 {
		t.Fatalf("startup did not clean stale local-tasks temp root: %v", entries)
	}

	proj := must(services.Projects.CreateProject(ctx, "异步截取集成"))(t)
	video := must(services.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	source := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 10, 20))(t)
	must(services.Undo.RenameNode(ctx, source.Node.ID, "ClipSource"))(t)
	mustOK(t, services.Undo.UpdateNodePositions(ctx, proj.ID, []project.Position{
		{ID: source.Node.ID, X: 40, Y: 60, ZIndex: source.ZIndex},
	}))
	undone := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || !undone.State.CanRedo || undone.State.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo before trim = %#v", undone)
	}

	queued := must(services.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  source.Node.ID,
		SourceAssetID: video.ID,
		StartMS:       500,
		EndMS:         900,
		SourceBounds:  mediajob.SourceBounds{X: 10, Y: 20, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	if queued.Status != generation.TaskStatusPending || queued.Operation != mediajob.OperationVideoTrim {
		t.Fatalf("queued summary = %#v", queued)
	}

	terminal := waitTaskWithTimeout(t, services.Catalog, queued.ID, localMediaTaskTimeout, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if terminal.Status != generation.TaskStatusSucceeded || terminal.Progress != 1 ||
		terminal.OutputNodeID == "" || terminal.OutputAssetID == "" || terminal.NodeKind != "video" {
		t.Fatalf("terminal trim job = %#v", terminal)
	}
	waitTempRootEmpty(t, tempRoot, "local-tasks temp root empty after video trim success")

	testkit.Eventually(t, 5*time.Second, "local task progress events", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return slices.ContainsFunc(progress, func(e generation.TaskProgressEvent) bool {
			return e.TaskID == queued.ID && e.Phase == string(generation.TaskStatusArchiving) && e.Percent == 100
		})
	})

	canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	var trimmedCanvasNode project.CanvasNode
	for _, cn := range canvas.Nodes {
		if cn.Node.ID == terminal.OutputNodeID {
			trimmedCanvasNode = cn
		}
	}
	if trimmedCanvasNode.Node.ID == "" || trimmedCanvasNode.X <= 10+source.Width || trimmedCanvasNode.Y != 20 {
		t.Fatalf("trimmed canvas node placement = %#v (source width=%v)", trimmedCanvasNode, source.Width)
	}
	trimmedNode := must(services.Nodes.GetNode(ctx, terminal.OutputNodeID))(t)
	if trimmedNode.Media == nil || !trimmedNode.Media.HasDerivation || trimmedNode.Media.HasMetadata {
		t.Fatalf("trimmed node media flags = %#v", trimmedNode.Media)
	}
	if len(trimmedNode.NodeReferences) != 1 || trimmedNode.NodeReferences[0].SourceNodeID != source.Node.ID {
		t.Fatalf("trimmed node references = %#v", trimmedNode.NodeReferences)
	}
	if _, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, SourceNodeID: trimmedNode.ID,
		SourceAssetID: terminal.OutputAssetID, Name: "reject trim", NodeKind: "video",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}
	deriv := must(services.Assets.GetAssetDerivation(ctx, terminal.OutputAssetID))(t)
	if deriv == nil || deriv.Operation != mediajob.OperationVideoTrim || len(deriv.Inputs) != 1 ||
		deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Kind != "video" || deriv.Inputs[0].InputAssetID != video.ID {
		t.Fatalf("trimmed derivation = %#v", deriv)
	}

	// 异步落盘不得清空用户重做栈；重做恢复原移动且新视频片段节点完好保留
	undoState := must(services.Undo.State(ctx, proj.ID))(t)
	if !undoState.CanRedo || undoState.RedoDepth != 1 || undoState.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo state after async trim = %#v", undoState)
	}
	redone := must(services.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindMoveNodes {
		t.Fatalf("redo after async trim = %#v", redone)
	}
	positions := must(services.Projects.GetCanvasPositions(ctx, proj.ID, []string{source.Node.ID, trimmedNode.ID}))(t)
	foundSource, foundTrim := false, false
	for _, pos := range positions {
		if pos.ID == source.Node.ID && pos.X == 40 && pos.Y == 60 {
			foundSource = true
		}
		if pos.ID == trimmedNode.ID {
			foundTrim = true
		}
	}
	if !foundSource || !foundTrim {
		t.Fatalf("positions after redo = %#v", positions)
	}

	// 完成后删除源节点，再删除原视频触发 Tier 2 衍生来源软保护并可确认断链
	mustOK(t, services.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{source.Node.ID}))
	unconfirmed := must(services.Assets.DeleteProjectAsset(ctx, video.ID, nil, false))(t)
	if unconfirmed.Deleted || unconfirmed.BlockedTier != asset.UsageTierDetachable ||
		len(unconfirmed.Usages) != 1 || unconfirmed.Usages[0].Kind != "derivation_input" {
		t.Fatalf("unconfirmed Tier 2 delete = %#v", unconfirmed)
	}
	confirmed := must(services.Assets.DeleteProjectAsset(ctx, video.ID, []string{terminal.OutputAssetID}, true))(t)
	if !confirmed.Deleted {
		t.Fatalf("confirmed Tier 2 delete = %#v", confirmed)
	}
}

func TestMediaJobsBlockingGuardsConcurrencyAndClearProjectOnReclaimFailure(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	gateDir := t.TempDir()
	startedFile := filepath.Join(gateDir, "started")
	releaseFile := filepath.Join(gateDir, "release")
	fakeFFmpeg := writeBlockingFakeFFmpeg(t, startedFile, releaseFile)
	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), func(opts *Options) {
		opts.LocalMedia.FFmpegPath = fakeFFmpeg
		opts.Engine.LocalSlotLimit = 1
		opts.LocalMedia.TermGrace = 200 * time.Millisecond
	})

	proj := must(services.Projects.CreateProject(ctx, "保护与清理"))(t)
	video := must(services.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	source := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 0, 0))(t)

	job := must(services.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  source.Node.ID,
		SourceAssetID: video.ID,
		StartMS:       100,
		EndMS:         500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "fake ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})

	// 活跃期间 Tier 1 硬阻断删素材，且项目删除被阻断且不清空记录
	blockedAsset := must(services.Assets.DeleteProjectAsset(ctx, video.ID, nil, true))(t)
	wantLoc := fmt.Sprintf("task:%s:0:source", job.ID)
	if blockedAsset.Deleted || blockedAsset.BlockedTier != asset.UsageTierBlocking ||
		!slices.ContainsFunc(blockedAsset.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == "generation_task_input" && u.Location == wantLoc
		}) {
		t.Fatalf("blocked asset delete during active local task = %#v", blockedAsset)
	}
	if err := services.Projects.DeleteProject(ctx, proj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("DeleteProject during active local task err = %v, want ErrProjectHasActiveTasks", err)
	}
	if snap := must(services.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10))(t); len(snap.ListTasks) != 1 {
		t.Fatalf("blocked DeleteProject unexpectedly cleared task records: %#v", snap.ListTasks)
	}

	// 受控并发交错：提交、删项目与删源素材并发竞争无死锁且不变量成立
	var (
		wg             sync.WaitGroup
		submitErr      error
		deleteProjErr  error
		deleteAssetRes asset.DeleteAssetResult
		deleteAssetErr error
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		_, submitErr = services.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
			ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
			StartMS: 200, EndMS: 600,
		})
	}()
	go func() {
		defer wg.Done()
		deleteProjErr = services.Projects.DeleteProject(ctx, proj.ID)
	}()
	go func() {
		defer wg.Done()
		deleteAssetRes, deleteAssetErr = services.Assets.DeleteProjectAsset(ctx, video.ID, nil, false)
	}()
	wg.Wait()
	if submitErr != nil {
		t.Fatalf("concurrent SubmitVideoTrim err = %v", submitErr)
	}
	if !errors.Is(deleteProjErr, project.ErrProjectHasActiveTasks) {
		t.Fatalf("concurrent DeleteProject err = %v, want ErrProjectHasActiveTasks", deleteProjErr)
	}
	if deleteAssetErr != nil || deleteAssetRes.Deleted || deleteAssetRes.BlockedTier != asset.UsageTierBlocking {
		t.Fatalf("concurrent DeleteProjectAsset = (%#v, %v), want Tier 1 block", deleteAssetRes, deleteAssetErr)
	}

	// 仍有活跃任务，项目仍存在；取消所有排队/运行任务后等待全部终结，再验证 DeleteProject 正常路径与 ErrProjectReclaimFailed 均清理任务记录
	testkit.Eventually(t, 10*time.Second, "all local tasks settled terminal", func() bool {
		items := must(services.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10))(t).ListTasks
		allTerminal := true
		for _, item := range items {
			switch item.Status {
			case generation.TaskStatusPending:
				_, _ = services.Catalog.WithdrawTask(ctx, item.ID)
				allTerminal = false
			case generation.TaskStatusQueued, generation.TaskStatusRunning:
				_, _ = services.Catalog.CancelTask(ctx, item.ID)
				allTerminal = false
			case generation.TaskStatusSubmitting, generation.TaskStatusArchiving:
				allTerminal = false
			}
		}
		return allTerminal
	})
	if exists := must(services.Projects.ProjectExists(ctx, proj.ID))(t); !exists {
		t.Fatalf("project was deleted while active local task existed")
	}
	if snap := must(services.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10))(t); len(snap.ListTasks) == 0 {
		t.Fatalf("expected terminal task records before project deletion")
	}

	sentinel := errors.New("reclaim failed for local task test")
	checker := &failingAppBlobHolderChecker{err: sentinel}
	services.Assets.RegisterBlobHolderChecker(checker)
	delErr := services.Projects.DeleteProject(ctx, proj.ID)
	if !errors.Is(delErr, sentinel) || !errors.Is(delErr, project.ErrProjectReclaimFailed) {
		t.Fatalf("DeleteProject reclaim fail err = %v", delErr)
	}
	if snap := must(services.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10))(t); len(snap.ListTasks) != 0 {
		t.Fatalf("task records leaked after ErrProjectReclaimFailed: %#v", snap.ListTasks)
	}
	checker.clear()

	// 正常删除成功路径也必须清理终态记录
	proj2 := must(services.Projects.CreateProject(ctx, "正常删项清理"))(t)
	video2 := must(services.Assets.ImportMediaFile(ctx, proj2.ID, writeAppTrimVideo(t)))(t)
	source2 := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj2.ID, video2.ID, 0, 0))(t)
	badErrJob := must(services.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID: proj2.ID, SourceNodeID: source2.Node.ID, SourceAssetID: video2.ID,
		StartMS: 100, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "badErrJob active", func() bool {
		rec, err := services.Catalog.GetTask(ctx, badErrJob.ID)
		return err == nil && rec.Status == generation.TaskStatusRunning
	})
	must(services.Catalog.CancelTask(ctx, badErrJob.ID))(t)
	waitTaskWithTimeout(t, services.Catalog, badErrJob.ID, localMediaTaskTimeout, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusCancelled || summary.Status == generation.TaskStatusFailed
	})
	mustOK(t, services.Projects.DeleteProject(ctx, proj2.ID))
	if snap := must(services.Catalog.GetProjectTasksSnapshot(ctx, proj2.ID, 10))(t); len(snap.ListTasks) != 0 {
		t.Fatalf("task records leaked after successful DeleteProject: %#v", snap.ListTasks)
	}

	// Services.Close() 必须终止在途 FFmpeg 进程并清理运行工作目录；重启时 reconcileOnStartup 结算中断任务
	closeGate := t.TempDir()
	closeStarted := filepath.Join(closeGate, "started")
	closeRelease := filepath.Join(closeGate, "release")
	closeDataDir := t.TempDir()
	closeDBPath := filepath.Join(closeDataDir, "kurobako.db")
	sClose := openAppServicesAt(t, closeDataDir, closeDBPath, func(opts *Options) {
		opts.LocalMedia.FFmpegPath = writeBlockingFakeFFmpeg(t, closeStarted, closeRelease)
		opts.LocalMedia.TermGrace = 100 * time.Millisecond
	})
	pClose := must(sClose.Projects.CreateProject(ctx, "停机项目"))(t)
	vClose := must(sClose.Assets.ImportMediaFile(ctx, pClose.ID, writeAppTrimVideo(t)))(t)
	nClose := must(sClose.Projects.CreateCanvasNodeFromAsset(ctx, pClose.ID, vClose.ID, 0, 0))(t)
	jClose := must(sClose.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID: pClose.ID, SourceNodeID: nClose.Node.ID, SourceAssetID: vClose.ID,
		StartMS: 100, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "close fake ffmpeg started", func() bool {
		_, err := os.Stat(closeStarted)
		return err == nil
	})
	mustOK(t, sClose.Close())
	closeTempRoot := filepath.Join(closeDataDir, "tmp", "local-tasks")
	if entries := must(os.ReadDir(closeTempRoot))(t); len(entries) != 0 {
		t.Fatalf("temp entries leaked after Services.Close: %v", entries)
	}
	sReopen := openAppServicesAt(t, closeDataDir, closeDBPath)
	afterRestart := must(sReopen.Catalog.GetTask(ctx, jClose.ID))(t)
	if afterRestart.Status != generation.TaskStatusFailed ||
		afterRestart.ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("job after restart = %#v", afterRestart)
	}
}

func TestSubmitVideoTrimAndMuxAudioResolveMissingBounds(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		submit func(ctx context.Context, s *Services, projectID, nodeID, videoID, audioID string) (generation.TaskSummary, error)
	}{
		{
			name: "video_trim",
			submit: func(ctx context.Context, s *Services, projectID, nodeID, videoID, _ string) (generation.TaskSummary, error) {
				return s.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
					ProjectID: projectID, SourceNodeID: nodeID, SourceAssetID: videoID,
					StartMS: 200, EndMS: 700,
				})
			},
		},
		{
			name: "video_mux_audio",
			submit: func(ctx context.Context, s *Services, projectID, nodeID, videoID, audioID string) (generation.TaskSummary, error) {
				return s.SubmitVideoMuxAudio(ctx, SubmitVideoMuxAudioRequest{
					ProjectID: projectID, SourceNodeID: nodeID, SourceAssetID: videoID,
					AudioAssetID: audioID, Mode: mediajob.VideoMuxModeReplace,
					OriginalVolumePct: 0, AudioVolumePct: 100,
					DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
				})
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			gateDir := t.TempDir()
			startedFile := filepath.Join(gateDir, "started")
			releaseFile := filepath.Join(gateDir, "release")
			dataDir := t.TempDir()
			s := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), func(opts *Options) {
				opts.LocalMedia.FFmpegPath = writeGatedRealFFmpeg(t, startedFile, releaseFile)
			})

			proj := must(s.Projects.CreateProject(ctx, "缺失边界冻结-"+tc.name))(t)
			video := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
			audio := must(s.Assets.ImportAudioFile(ctx, proj.ID, writeAppAudioWAV(t, "0.6")))(t)
			source := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 120, 80))(t)
			mustOK(t, s.Projects.UpdateNodeLayout(ctx, proj.ID, project.NodeLayoutUpdate{
				ID: source.Node.ID, X: 120, Y: 80, Width: 360, Height: 200,
			}))
			// Place a distractor far right so an unresolved fallback (maxRight+36, 0) is unmistakable.
			must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, audio.ID, 1200, 500))(t)

			job := must(tc.submit(ctx, s, proj.ID, source.Node.ID, video.ID, audio.ID))(t)
			testkit.Eventually(t, 5*time.Second, "gated ffmpeg started", func() bool {
				_, err := os.Stat(startedFile)
				return err == nil
			})
			mustOK(t, s.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{source.Node.ID}))
			mustOK(t, os.WriteFile(releaseFile, []byte("go"), 0o600))

			terminal := waitTaskWithTimeout(t, s.Catalog, job.ID, localMediaTaskTimeout, func(summary generation.TaskSummary) bool {
				return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
			})
			if terminal.Status != generation.TaskStatusSucceeded {
				t.Fatalf("terminal = %#v", terminal)
			}
			canvas := must(s.Projects.GetCanvas(ctx, proj.ID))(t)
			var outCanvas project.CanvasNode
			for _, cn := range canvas.Nodes {
				if cn.Node.ID == terminal.OutputNodeID {
					outCanvas = cn
				}
			}
			if outCanvas.Node.ID == "" || outCanvas.X != 120+360+36 || outCanvas.Y != 80 || len(outCanvas.Node.NodeReferences) != 0 {
				t.Fatalf("outCanvas = %#v, want pos=(516,80) without wires", outCanvas)
			}
		})
	}
}

func TestVideoTrimLandingAfterUndoSkipsRedoDelete(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	s := openAppServices(t, func(opts *Options) {
		opts.LocalMedia.FFmpegPath = writeGatedRealFFmpeg(t, startedFile, releaseFile)
		opts.Engine.LocalSlotLimit = 1
	})

	proj := must(s.Projects.CreateProject(ctx, "撤销后异步落盘跳过重做删除"))(t)
	video := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	source := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 80, 90))(t)

	job := must(s.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  source.Node.ID,
		SourceAssetID: video.ID,
		StartMS:       200,
		EndMS:         700,
		SourceBounds:  mediajob.SourceBounds{X: 80, Y: 90, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	testkit.Eventually(t, 5*time.Second, "gated ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})

	mustOK(t, s.Undo.DeleteCanvasNodes(ctx, proj.ID, []string{source.Node.ID}))
	undone := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindDeleteSelection || !undone.State.CanRedo ||
		undone.State.NextRedoKind != undo.KindDeleteSelection {
		t.Fatalf("undo delete before trim landing = %#v", undone)
	}

	mustOK(t, os.WriteFile(releaseFile, []byte("go"), 0o600))
	terminal := waitTaskWithTimeout(t, s.Catalog, job.ID, localMediaTaskTimeout, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if terminal.Status != generation.TaskStatusSucceeded || terminal.OutputNodeID == "" {
		t.Fatalf("terminal trim job = %#v", terminal)
	}
	derived := must(s.Nodes.GetNode(ctx, terminal.OutputNodeID))(t)
	if len(derived.NodeReferences) != 1 || derived.NodeReferences[0].SourceNodeID != source.Node.ID {
		t.Fatalf("derived node references before redo = %#v, want edge from %s", derived.NodeReferences, source.Node.ID)
	}

	redone := must(s.Undo.Redo(ctx, proj.ID))(t)
	if redone.Applied || redone.Kind != undo.KindDeleteSelection ||
		redone.NoticeCode != undo.NoticeReferenceChangedSkipped {
		t.Fatalf("redo delete after trim landing = %#v, want skipped %s", redone, undo.NoticeReferenceChangedSkipped)
	}
	_ = must(s.Nodes.GetNode(ctx, source.Node.ID))(t)
	keptDerived := must(s.Nodes.GetNode(ctx, terminal.OutputNodeID))(t)
	if len(keptDerived.NodeReferences) != 1 || keptDerived.NodeReferences[0].SourceNodeID != source.Node.ID {
		t.Fatalf("derived node references after skipped redo = %#v, want preserved edge from %s", keptDerived.NodeReferences, source.Node.ID)
	}
}
