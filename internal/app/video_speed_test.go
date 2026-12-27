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
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestMediaJobsAssemblyVideoSpeedUndoRedoCloneAndTierProtection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	tempRoot := filepath.Join(dataDir, "tmp", "media-jobs")

	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"))

	proj := must(services.Projects.CreateProject(ctx, "异步变速倒放集成"))(t)
	video := must(services.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	source := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 10, 20))(t)
	must(services.Undo.RenameNode(ctx, source.Node.ID, "SpeedSource"))(t)
	mustOK(t, services.Undo.UpdateNodePositions(ctx, proj.ID, []project.Position{
		{ID: source.Node.ID, X: 40, Y: 60, ZIndex: source.ZIndex},
	}))
	undone := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || !undone.State.CanRedo || undone.State.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo before video speed = %#v", undone)
	}

	queued := must(services.SubmitVideoSpeed(ctx, SubmitVideoSpeedRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  source.Node.ID,
		SourceAssetID: video.ID,
		Mode:          mediajob.VideoSpeedModeReverse,
		SpeedPercent:  100,
		AudioMode:     mediajob.VideoSpeedAudioModeSync,
		SourceBounds:  mediajob.SourceBounds{X: 10, Y: 20, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	if queued.Status != mediajob.StatusQueued || queued.Operation != mediajob.OperationVideoSpeed || queued.SourceNodeKind != "video" {
		t.Fatalf("queued summary = %#v", queued)
	}

	var terminal mediajob.JobSummary
	testkit.Eventually(t, 15*time.Second, "video speed succeeded", func() bool {
		jobs := services.MediaJobs.ListProjectJobs(proj.ID)
		if len(jobs) == 1 && jobs[0].Status.IsTerminal() {
			terminal = jobs[0]
			return true
		}
		return false
	})
	if terminal.Status != mediajob.StatusSucceeded || terminal.Progress != 1 ||
		terminal.OutputNodeID == "" || terminal.OutputAssetID == "" || terminal.OutputNodeKind != "video" {
		t.Fatalf("terminal video speed job = %#v", terminal)
	}
	if entries := must(os.ReadDir(tempRoot))(t); len(entries) != 0 {
		t.Fatalf("media-jobs temp root leaked entries: %v", entries)
	}

	canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	var outCanvas project.CanvasNode
	for _, cn := range canvas.Nodes {
		if cn.Node.ID == terminal.OutputNodeID {
			outCanvas = cn
		}
	}
	if outCanvas.Node.ID == "" || outCanvas.X <= 10+source.Width || outCanvas.Y != 20 {
		t.Fatalf("derived video speed canvas placement = %#v (source width=%v)", outCanvas, source.Width)
	}
	outNode := must(services.Nodes.GetNode(ctx, terminal.OutputNodeID))(t)
	if outNode.Media == nil || !outNode.Media.HasDerivation || outNode.Media.HasMetadata {
		t.Fatalf("derived node media flags = %#v", outNode.Media)
	}
	if len(outNode.NodeReferences) != 1 || outNode.NodeReferences[0].SourceNodeID != source.Node.ID {
		t.Fatalf("derived node references = %#v", outNode.NodeReferences)
	}
	if _, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, SourceNodeID: outNode.ID,
		SourceAssetID: terminal.OutputAssetID, Name: "reject speed", NodeKind: "video",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}
	deriv := must(services.Assets.GetAssetDerivation(ctx, terminal.OutputAssetID))(t)
	if deriv == nil || deriv.Operation != mediajob.OperationVideoSpeed || len(deriv.Inputs) != 1 ||
		deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Kind != "video" || deriv.Inputs[0].InputAssetID != video.ID {
		t.Fatalf("video speed derivation = %#v", deriv)
	}
	var outParams mediajob.VideoSpeedOutputParams
	mustOK(t, json.Unmarshal([]byte(deriv.ParamsJSON), &outParams))
	if outParams.Mode != mediajob.VideoSpeedModeReverse || outParams.SpeedPercent != 100 ||
		outParams.AudioMode != mediajob.VideoSpeedAudioModeSync || !outParams.HasAudio {
		t.Fatalf("outParams = %+v", outParams)
	}

	// 异步落盘不得清空项目重做栈；重做恢复原移动且新视频节点保留
	undoState := must(services.Undo.State(ctx, proj.ID))(t)
	if !undoState.CanRedo || undoState.RedoDepth != 1 || undoState.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo state after async video speed = %#v", undoState)
	}
	redone := must(services.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindMoveNodes {
		t.Fatalf("redo after async video speed = %#v", redone)
	}
	positions := must(services.Projects.GetCanvasPositions(ctx, proj.ID, []string{source.Node.ID, outNode.ID}))(t)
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

	// 项目克隆完整复制 video_speed 衍生来源
	clonedProj := must(services.Projects.DuplicateProject(ctx, proj.ID, "副本"))(t)
	clonedAssets := must(services.Assets.ListProjectAssets(ctx, clonedProj.ID))(t)
	var clonedAsset asset.Asset
	for _, item := range clonedAssets {
		if item.HasDerivation {
			clonedAsset = item
		}
	}
	if clonedAsset.ID == "" || !clonedAsset.HasDerivation || clonedAsset.HasMetadata {
		t.Fatalf("cloned assets missing derived video speed: %#v", clonedAssets)
	}
	clonedDeriv := must(services.Assets.GetAssetDerivation(ctx, clonedAsset.ID))(t)
	if clonedDeriv == nil || clonedDeriv.Operation != mediajob.OperationVideoSpeed ||
		len(clonedDeriv.Inputs) != 1 || clonedDeriv.Inputs[0].Kind != "video" || clonedDeriv.Inputs[0].Removed {
		t.Fatalf("cloned video speed derivation = %#v", clonedDeriv)
	}

	// 删除源节点后删除原视频触发 Tier 2 软保护并支持确认断链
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

func TestMediaJobsAssemblyVideoSpeedBoundsResolutionAndSharedQueue(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	realFFmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatalf("ffmpeg not found: %v", err)
	}
	dataDir := t.TempDir()
	tempRoot := filepath.Join(dataDir, "tmp", "media-jobs")
	gateDir := t.TempDir()
	startLog := filepath.Join(gateDir, "started.log")
	releaseFile := filepath.Join(gateDir, "release")

	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), func(opts *Options) {
		opts.MediaJobs.FFmpegPath = writeBlockingFakeMediaFFmpeg(t, realFFmpeg, startLog, releaseFile)
		opts.MediaJobs.MaxConcurrency = 1
		opts.MediaJobs.TermGrace = 200 * time.Millisecond
	})

	proj := must(services.Projects.CreateProject(ctx, "边界补齐与共享队列"))(t)
	video := must(services.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	audio := must(services.Assets.ImportMediaFile(ctx, proj.ID, writeAppFadeWAV(t)))(t)
	liveSource := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 100, 50))(t)
	deletedSource := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 120, 600))(t)
	audioNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, audio.ID, 0, 900))(t)
	mustOK(t, services.Projects.UpdateNodeLayout(ctx, proj.ID, project.NodeLayoutUpdate{
		ID: deletedSource.Node.ID, X: 120, Y: 600, Width: 360, Height: 200,
	}))

	// 非法 Valid: true 边界必须立即拒绝
	if _, err := services.SubmitVideoSpeed(ctx, SubmitVideoSpeedRequest{
		ProjectID: proj.ID, SourceNodeID: liveSource.Node.ID, SourceAssetID: video.ID,
		Mode: mediajob.VideoSpeedModeReverse, SpeedPercent: 100, AudioMode: mediajob.VideoSpeedAudioModeSync,
		SourceBounds: mediajob.SourceBounds{X: 100, Y: 50, Width: 0, Height: 100, Valid: true},
	}); err == nil {
		t.Fatal("expected invalid_canvas_position for invalid Valid=true bounds")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_canvas_position" {
		t.Fatalf("invalid bounds err = %v", err)
	}

	jobByID := func(id string) mediajob.JobSummary {
		for _, item := range services.MediaJobs.ListProjectJobs(proj.ID) {
			if item.ID == id {
				return item
			}
		}
		t.Fatalf("job %s not found", id)
		return mediajob.JobSummary{}
	}

	// 1. video_trim 占住唯一并发槽位 -> video_speed（存活源、缺边界）与 audio_fade FIFO 排队 -> 取消 trim 释放给 speed -> 取消 queued fade
	trimJob := must(services.SubmitVideoTrim(ctx, SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: liveSource.Node.ID, SourceAssetID: video.ID,
		StartMS: 0, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "trim started", func() bool {
		return slices.Equal(readStartedOutputNames(startLog), []string{"output.mp4"})
	})

	liveSpeedJob := must(services.SubmitVideoSpeed(ctx, SubmitVideoSpeedRequest{
		ProjectID: proj.ID, SourceNodeID: liveSource.Node.ID, SourceAssetID: video.ID,
		Mode: mediajob.VideoSpeedModeReverse, SpeedPercent: 100, AudioMode: mediajob.VideoSpeedAudioModeSync,
	}))(t)
	deletedSpeedJob := must(services.SubmitVideoSpeed(ctx, SubmitVideoSpeedRequest{
		ProjectID: proj.ID, SourceNodeID: deletedSource.Node.ID, SourceAssetID: video.ID,
		Mode: mediajob.VideoSpeedModeNormal, SpeedPercent: 200, AudioMode: mediajob.VideoSpeedAudioModeMute,
	}))(t)
	fadeJob := must(services.SubmitAudioFade(ctx, SubmitAudioFadeRequest{
		ProjectID: proj.ID, SourceNodeID: audioNode.Node.ID, SourceAssetID: audio.ID,
		FadeInMS: 200, FadeOutMS: 200,
	}))(t)

	// 活跃期间 Tier 1 硬阻断删除源视频和项目
	blockedAsset := must(services.Assets.DeleteProjectAsset(ctx, video.ID, nil, true))(t)
	wantLoc := fmt.Sprintf("local_media_job:%s:0:source", liveSpeedJob.ID)
	if blockedAsset.Deleted || blockedAsset.BlockedTier != asset.UsageTierBlocking ||
		!slices.ContainsFunc(blockedAsset.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == mediajob.UsageKindLocalMediaJobInput && u.Location == wantLoc
		}) {
		t.Fatalf("blocked asset delete during active video_speed = %#v", blockedAsset)
	}
	if err := services.Projects.DeleteProject(ctx, proj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("DeleteProject during active video_speed err = %v, want ErrProjectHasActiveTasks", err)
	}

	// 存活源节点在转码完成前被移动并放大到 (200, 80, 420, 220)；另一源节点被删除（已冻结 120,320,360,200）
	mustOK(t, services.Projects.UpdateNodeLayout(ctx, proj.ID, project.NodeLayoutUpdate{
		ID: liveSource.Node.ID, X: 200, Y: 80, Width: 420, Height: 220,
	}))
	mustOK(t, services.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{deletedSource.Node.ID}))

	// 取消在途 trim -> FIFO 释放槽位给 liveSpeedJob；同时取消排队的 fadeJob
	must(services.MediaJobs.CancelJob(trimJob.ID))(t)
	testkit.Eventually(t, 5*time.Second, "trim cancelled and liveSpeed started", func() bool {
		return jobByID(trimJob.ID).Status == mediajob.StatusCancelled &&
			slices.Equal(readStartedOutputNames(startLog), []string{"output.mp4", "output.mp4"})
	})
	must(services.MediaJobs.CancelJob(fadeJob.ID))(t)
	if jobByID(fadeJob.ID).Status != mediajob.StatusCancelled {
		t.Fatalf("expected queued fadeJob cancelled immediately, got %#v", jobByID(fadeJob.ID))
	}

	mustOK(t, os.WriteFile(releaseFile, []byte("go"), 0o600))
	testkit.Eventually(t, 15*time.Second, "both video_speed jobs succeeded", func() bool {
		return jobByID(liveSpeedJob.ID).Status == mediajob.StatusSucceeded &&
			jobByID(deletedSpeedJob.ID).Status == mediajob.StatusSucceeded
	})

	canvas := must(services.Projects.GetCanvas(ctx, proj.ID))(t)
	var liveOut, deletedOut project.CanvasNode
	for _, cn := range canvas.Nodes {
		switch cn.Node.ID {
		case jobByID(liveSpeedJob.ID).OutputNodeID:
			liveOut = cn
		case jobByID(deletedSpeedJob.ID).OutputNodeID:
			deletedOut = cn
		}
	}
	if liveOut.Node.ID == "" || liveOut.X != 200+420+36 || liveOut.Y != 80 ||
		len(liveOut.Node.NodeReferences) != 1 || liveOut.Node.NodeReferences[0].SourceNodeID != liveSource.Node.ID {
		t.Fatalf("liveOut = %#v, want placed right of latest live bounds (656,80) with wire", liveOut)
	}
	if deletedOut.Node.ID == "" || deletedOut.X != 120+360+36 || deletedOut.Y != 600 ||
		len(deletedOut.Node.NodeReferences) != 0 {
		t.Fatalf("deletedOut = %#v, want placed right of frozen bounds (516,600) without wire", deletedOut)
	}
	if entries := must(os.ReadDir(tempRoot))(t); len(entries) != 0 {
		t.Fatalf("media-jobs temp root leaked entries: %v", entries)
	}
}

func TestMediaJobsAssemblyVideoSpeedMismatchedStreamDuration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	services := openAppServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"))
	proj := must(services.Projects.CreateProject(ctx, "音视频异长变速准入"))(t)
	dir := t.TempDir()

	runFFmpeg := func(args ...string) {
		t.Helper()
		cmd := exec.Command("ffmpeg", append([]string{"-v", "error", "-y"}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("ffmpeg %v: %v\n%s", args, err, out)
		}
	}

	// 1. 复现样本：2s 视频流 + 6s 音频流（容器 ~6s），200% 正放导出 1s 且记录 source_duration_ms=2000
	avPath := filepath.Join(dir, "av-2v-6a.mp4")
	runFFmpeg(
		"-f", "lavfi", "-i", "color=c=red:s=128x96:r=25:d=2",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=6",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
		avPath,
	)
	avAsset := must(services.Assets.ImportMediaFile(ctx, proj.ID, avPath))(t)
	if avAsset.DurationMS < 5800 || avAsset.VideoDurationMS < 1900 || avAsset.VideoDurationMS > 2100 {
		t.Fatalf("avAsset durations = container:%dms video:%dms", avAsset.DurationMS, avAsset.VideoDurationMS)
	}
	avNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, avAsset.ID, 10, 20))(t)
	avJob := must(services.SubmitVideoSpeed(ctx, SubmitVideoSpeedRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  avNode.Node.ID,
		SourceAssetID: avAsset.ID,
		Mode:          mediajob.VideoSpeedModeNormal,
		SpeedPercent:  200,
		AudioMode:     mediajob.VideoSpeedAudioModeSync,
	}))(t)
	var avDone mediajob.JobSummary
	testkit.Eventually(t, 15*time.Second, "av 200% succeeded", func() bool {
		for _, item := range services.MediaJobs.ListProjectJobs(proj.ID) {
			if item.ID == avJob.ID && item.Status.IsTerminal() {
				avDone = item
				return true
			}
		}
		return false
	})
	if avDone.Status != mediajob.StatusSucceeded {
		t.Fatalf("avDone = %#v, want succeeded", avDone)
	}
	avDeriv := must(services.Assets.GetAssetDerivation(ctx, avDone.OutputAssetID))(t)
	var avParams mediajob.VideoSpeedOutputParams
	mustOK(t, json.Unmarshal([]byte(avDeriv.ParamsJSON), &avParams))
	if avParams.SourceDurationMS != 2000 || avParams.OutputDurationMS < 900 || avParams.OutputDurationMS > 1150 {
		t.Fatalf("avParams = %+v, want SourceDurationMS=2000 OutputDurationMS~1000", avParams)
	}

	// 2. 0.3s 视频流 + 2.0s 音频流在 400% 下于入队瞬间同步拦截 video_speed_output_too_short
	shortVPath := filepath.Join(dir, "short-v-03-a2.mp4")
	runFFmpeg(
		"-f", "lavfi", "-i", "color=c=red:s=64x48:r=25:d=0.3",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=2.0",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
		shortVPath,
	)
	shortVAsset := must(services.Assets.ImportMediaFile(ctx, proj.ID, shortVPath))(t)
	shortVNode := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, shortVAsset.ID, 10, 220))(t)
	if _, err := services.SubmitVideoSpeed(ctx, SubmitVideoSpeedRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  shortVNode.Node.ID,
		SourceAssetID: shortVAsset.ID,
		Mode:          mediajob.VideoSpeedModeNormal,
		SpeedPercent:  400,
		AudioMode:     mediajob.VideoSpeedAudioModeSync,
	}); err == nil {
		t.Fatal("expected synchronous video_speed_output_too_short for 0.3s video at 400%")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoSpeedOutputTooShort {
		t.Fatalf("short video 400%% err = %v, want %s", err, mediajob.CodeVideoSpeedOutputTooShort)
	}

	// 3. 58s 视频流 + 62s 音频流（容器 >60s、视频流 <=60s）：reverse 与 ping_pong 均允许入队并成功产出
	v58a62Path := filepath.Join(dir, "v58-a62.mp4")
	runFFmpeg(
		"-f", "lavfi", "-i", "color=c=black:s=16x16:r=1:d=58",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=62",
		"-c:v", "libx264", "-preset", "ultrafast", "-crf", "51", "-pix_fmt", "yuv420p", "-c:a", "aac",
		v58a62Path,
	)
	v58Asset := must(services.Assets.ImportMediaFile(ctx, proj.ID, v58a62Path))(t)
	if v58Asset.DurationMS <= mediajob.VideoSpeedMaxReverseDurationMS || v58Asset.VideoDurationMS > mediajob.VideoSpeedMaxReverseDurationMS {
		t.Fatalf("v58Asset durations = container:%dms video:%dms", v58Asset.DurationMS, v58Asset.VideoDurationMS)
	}
	v58Node := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, v58Asset.ID, 10, 420))(t)
	revJob := must(services.SubmitVideoSpeed(ctx, SubmitVideoSpeedRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  v58Node.Node.ID,
		SourceAssetID: v58Asset.ID,
		Mode:          mediajob.VideoSpeedModeReverse,
		SpeedPercent:  100,
		AudioMode:     mediajob.VideoSpeedAudioModeMute,
	}))(t)
	ppJob := must(services.SubmitVideoSpeed(ctx, SubmitVideoSpeedRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  v58Node.Node.ID,
		SourceAssetID: v58Asset.ID,
		Mode:          mediajob.VideoSpeedModePingPong,
		SpeedPercent:  200,
		AudioMode:     mediajob.VideoSpeedAudioModeMute,
	}))(t)
	testkit.Eventually(t, 20*time.Second, "58s reverse and ping_pong succeeded", func() bool {
		var revOK, ppOK bool
		for _, item := range services.MediaJobs.ListProjectJobs(proj.ID) {
			if item.ID == revJob.ID && item.Status == mediajob.StatusSucceeded {
				revOK = true
			}
			if item.ID == ppJob.ID && item.Status == mediajob.StatusSucceeded {
				ppOK = true
			}
		}
		return revOK && ppOK
	})

	// 4. 对照：61s 视频流 + 62s 音频流在 reverse 下入队瞬间同步拒绝 video_speed_reverse_too_long
	v61Path := filepath.Join(dir, "v61-a62.mp4")
	runFFmpeg(
		"-f", "lavfi", "-i", "color=c=black:s=16x16:r=1:d=61",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=62",
		"-c:v", "libx264", "-preset", "ultrafast", "-crf", "51", "-pix_fmt", "yuv420p", "-c:a", "aac",
		v61Path,
	)
	v61Asset := must(services.Assets.ImportMediaFile(ctx, proj.ID, v61Path))(t)
	v61Node := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, v61Asset.ID, 10, 620))(t)
	if _, err := services.SubmitVideoSpeed(ctx, SubmitVideoSpeedRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  v61Node.Node.ID,
		SourceAssetID: v61Asset.ID,
		Mode:          mediajob.VideoSpeedModeReverse,
		SpeedPercent:  100,
		AudioMode:     mediajob.VideoSpeedAudioModeMute,
	}); err == nil {
		t.Fatal("expected video_speed_reverse_too_long for 61s video stream")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoSpeedReverseTooLong {
		t.Fatalf("61s reverse err = %v, want %s", err, mediajob.CodeVideoSpeedReverseTooLong)
	}
}
