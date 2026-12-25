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
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func writeAppTrimVideo(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "trim-source.mp4")
	cmd := exec.Command("ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=0.5",
		"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=10:d=0.5",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
		"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
		"-map", "[v]", "-map", "2:a",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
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
	tempRoot := filepath.Join(dataDir, "tmp", "media-jobs")
	staleFile := filepath.Join(tempRoot, "crashed-job", "partial.mp4")
	mustOK(t, os.MkdirAll(filepath.Dir(staleFile), 0o700))
	mustOK(t, os.WriteFile(staleFile, []byte("stale"), 0o600))

	var (
		mu     sync.Mutex
		events []mediajob.JobSummary
	)
	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), func(opts *Options) {
		opts.MediaJobs.OnEvent = func(summary mediajob.JobSummary) {
			mu.Lock()
			events = append(events, summary)
			mu.Unlock()
		}
	})

	if entries := must(os.ReadDir(tempRoot))(t); len(entries) != 0 {
		t.Fatalf("startup did not clean stale media-jobs temp root: %v", entries)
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
	if queued.Status != mediajob.StatusQueued || queued.Operation != mediajob.OperationVideoTrim {
		t.Fatalf("queued summary = %#v", queued)
	}

	var terminal mediajob.JobSummary
	testkit.Eventually(t, 15*time.Second, "video trim succeeded", func() bool {
		jobs := services.MediaJobs.ListProjectJobs(proj.ID)
		if len(jobs) == 1 && jobs[0].Status.IsTerminal() {
			terminal = jobs[0]
			return true
		}
		return false
	})
	if terminal.Status != mediajob.StatusSucceeded || terminal.Progress != 1 ||
		terminal.OutputNodeID == "" || terminal.OutputAssetID == "" || terminal.OutputNodeKind != "video" {
		t.Fatalf("terminal trim job = %#v", terminal)
	}
	if entries := must(os.ReadDir(tempRoot))(t); len(entries) != 0 {
		t.Fatalf("media-jobs temp root leaked entries after success: %v", entries)
	}

	testkit.Eventually(t, 5*time.Second, "media job lifecycle events", func() bool {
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
		opts.MediaJobs.FFmpegPath = fakeFFmpeg
		opts.MediaJobs.MaxConcurrency = 1
		opts.MediaJobs.TermGrace = 200 * time.Millisecond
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
	wantLoc := fmt.Sprintf("local_media_job:%s:0:source", job.ID)
	if blockedAsset.Deleted || blockedAsset.BlockedTier != asset.UsageTierBlocking ||
		!slices.ContainsFunc(blockedAsset.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == mediajob.UsageKindLocalMediaJobInput && u.Location == wantLoc
		}) {
		t.Fatalf("blocked asset delete during active mediajob = %#v", blockedAsset)
	}
	if err := services.Projects.DeleteProject(ctx, proj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("DeleteProject during active mediajob err = %v, want ErrProjectHasActiveTasks", err)
	}
	if len(services.MediaJobs.ListProjectJobs(proj.ID)) != 1 {
		t.Fatalf("blocked DeleteProject unexpectedly cleared mediajob records")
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

	// 仍有活跃任务，项目仍存在；取消所有排队/运行任务后验证 DeleteProject 正常路径与 ErrProjectReclaimFailed 均清理内存记录
	for _, item := range services.MediaJobs.ListProjectJobs(proj.ID) {
		if item.Status.IsActive() {
			_, _ = services.MediaJobs.CancelJob(item.ID)
		}
	}
	if exists := must(services.Projects.ProjectExists(ctx, proj.ID))(t); !exists {
		t.Fatalf("project was deleted while active mediajob existed")
	}
	if len(services.MediaJobs.ListProjectJobs(proj.ID)) == 0 {
		t.Fatalf("expected terminal mediajob records before project deletion")
	}

	sentinel := errors.New("reclaim failed for mediajob test")
	checker := &failingAppBlobHolderChecker{err: sentinel}
	services.Assets.RegisterBlobHolderChecker(checker)
	delErr := services.Projects.DeleteProject(ctx, proj.ID)
	if !errors.Is(delErr, sentinel) || !errors.Is(delErr, project.ErrProjectReclaimFailed) {
		t.Fatalf("DeleteProject reclaim fail err = %v", delErr)
	}
	if jobs := services.MediaJobs.ListProjectJobs(proj.ID); len(jobs) != 0 {
		t.Fatalf("mediajob records leaked after ErrProjectReclaimFailed: %#v", jobs)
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
	must(services.MediaJobs.CancelJob(badErrJob.ID))(t)
	mustOK(t, services.Projects.DeleteProject(ctx, proj2.ID))
	if jobs := services.MediaJobs.ListProjectJobs(proj2.ID); len(jobs) != 0 {
		t.Fatalf("mediajob records leaked after successful DeleteProject: %#v", jobs)
	}

	// Services.Close() 必须终止在途 FFmpeg 进程并清扫临时目录
	closeGate := t.TempDir()
	closeStarted := filepath.Join(closeGate, "started")
	closeRelease := filepath.Join(closeGate, "release")
	closeDataDir := t.TempDir()
	sClose := openAppServicesAt(t, closeDataDir, filepath.Join(closeDataDir, "kurobako.db"), func(opts *Options) {
		opts.MediaJobs.FFmpegPath = writeBlockingFakeFFmpeg(t, closeStarted, closeRelease)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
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
	afterClose := sClose.MediaJobs.ListProjectJobs(pClose.ID)
	if len(afterClose) != 1 || afterClose[0].ID != jClose.ID ||
		afterClose[0].Status != mediajob.StatusFailed ||
		afterClose[0].ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
		t.Fatalf("job after Services.Close = %#v", afterClose)
	}
	closeTempRoot := filepath.Join(closeDataDir, "tmp", "media-jobs")
	if entries := must(os.ReadDir(closeTempRoot))(t); len(entries) != 0 {
		t.Fatalf("temp entries leaked after Services.Close: %v", entries)
	}
}
