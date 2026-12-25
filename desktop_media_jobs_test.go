package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func writeDesktopTrimVideo(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "desktop-trim.mp4")
	cmd := exec.Command("ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=0.6",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
	return path
}

func writeDesktopFakeFFmpeg(t *testing.T, startedFile, releaseFile string, trapTermSleepMS int) string {
	t.Helper()
	trapLine := ""
	if trapTermSleepMS > 0 {
		sleepSec := fmt.Sprintf("%.3f", float64(trapTermSleepMS)/1000.0)
		trapLine = fmt.Sprintf("trap 'sleep %s; exit 143' TERM\n", sleepSec)
	}
	script := filepath.Join(t.TempDir(), "desktop-fake-ffmpeg.sh")
	body := fmt.Sprintf(`#!/bin/sh
set -eu
%sout=""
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
`, trapLine, startedFile, releaseFile)
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatalf("write fake ffmpeg: %v", err)
	}
	return script
}

func importDesktopVideoNode(t *testing.T, s *app.Services, projID string) (string, asset.Asset) {
	t.Helper()
	ctx := context.Background()
	vid := must(s.Assets.ImportMediaFile(ctx, projID, writeDesktopTrimVideo(t)))(t)
	cn := must(s.Projects.CreateCanvasNodeFromAsset(ctx, projID, vid.ID, 0, 0))(t)
	return cn.Node.ID, vid
}

func TestMediaJobsAPIBindingsAndStructuredErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	s := openDesktopServices(t, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile, 0)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	api := mediaJobsAPI{services: s}

	if empty := api.ListProjectJobs(ctx, "missing-proj"); empty == nil || len(empty) != 0 {
		t.Fatalf("ListProjectJobs empty = %#v, want non-nil empty slice", empty)
	}

	proj := must(s.Projects.CreateProject(ctx, "绑定测试"))(t)
	nodeID, vid := importDesktopVideoNode(t, s, proj.ID)

	_, err := api.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		StartMS: 0, EndMS: vid.DurationMS,
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoTrimFullRangeUnchanged ||
		!strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("full-range SubmitVideoTrim err = %v", err)
	}

	job := must(api.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		StartMS: 100, EndMS: 500,
	}))(t)
	if listed := api.ListProjectJobs(ctx, proj.ID); len(listed) != 1 || listed[0].ID != job.ID {
		t.Fatalf("ListProjectJobs = %#v", listed)
	}

	cancelled := must(api.CancelJob(ctx, job.ID))(t)
	if cancelled.Status != mediajob.StatusCancelled {
		t.Fatalf("CancelJob = %#v", cancelled)
	}
	if _, err := api.CancelJob(ctx, job.ID); err == nil {
		t.Fatal("expected state conflict on second CancelJob")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeLocalJobStateConflict {
		t.Fatalf("second CancelJob err = %v", err)
	}
	if _, err := api.CancelJob(ctx, "missing-job"); err == nil {
		t.Fatal("expected not found for missing job")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeLocalJobNotFound {
		t.Fatalf("missing CancelJob err = %v", err)
	}
}

func TestMediaJobsSubmitAudioFadeBindingAndErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	s := openDesktopServices(t, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile, 0)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	api := mediaJobsAPI{services: s}

	proj := must(s.Projects.CreateProject(ctx, "音频淡入淡出绑定"))(t)
	wavPath := filepath.Join(t.TempDir(), "desktop-fade.wav")
	cmd := exec.Command("ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
		"-c:a", "pcm_s16le", wavPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
	aud := must(s.Assets.ImportMediaFile(ctx, proj.ID, wavPath))(t)
	cn := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, aud.ID, 24, 48))(t)

	_, err := api.SubmitAudioFade(ctx, app.SubmitAudioFadeRequest{
		ProjectID: proj.ID, SourceNodeID: cn.Node.ID, SourceAssetID: aud.ID,
		FadeInMS: 0, FadeOutMS: 0,
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeAudioFadeUnchanged ||
		!strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("unchanged SubmitAudioFade err = %v", err)
	}

	job := must(api.SubmitAudioFade(ctx, app.SubmitAudioFadeRequest{
		ProjectID: proj.ID, SourceNodeID: cn.Node.ID, SourceAssetID: aud.ID,
		FadeInMS: 200, FadeOutMS: 200,
	}))(t)
	if job.Operation != mediajob.OperationAudioFade || job.SourceNodeKind != "audio" {
		t.Fatalf("SubmitAudioFade summary = %#v", job)
	}
	cancelled := must(api.CancelJob(ctx, job.ID))(t)
	if cancelled.Status != mediajob.StatusCancelled {
		t.Fatalf("CancelJob = %#v", cancelled)
	}
}

func TestMediaJobsSubmitVideoSpeedBindingAndErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	s := openDesktopServices(t, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile, 0)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	api := mediaJobsAPI{services: s}

	proj := must(s.Projects.CreateProject(ctx, "视频变速倒放绑定"))(t)
	nodeID, vid := importDesktopVideoNode(t, s, proj.ID)

	_, err := api.SubmitVideoSpeed(ctx, app.SubmitVideoSpeedRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		Mode: mediajob.VideoSpeedModeNormal, SpeedPercent: 100, AudioMode: mediajob.VideoSpeedAudioModeSync,
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoSpeedUnchanged ||
		!strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("unchanged SubmitVideoSpeed err = %v", err)
	}

	job := must(api.SubmitVideoSpeed(ctx, app.SubmitVideoSpeedRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		Mode: mediajob.VideoSpeedModeReverse, SpeedPercent: 150, AudioMode: mediajob.VideoSpeedAudioModeSync,
	}))(t)
	if job.Operation != mediajob.OperationVideoSpeed || job.SourceNodeKind != "video" {
		t.Fatalf("SubmitVideoSpeed summary = %#v", job)
	}
	cancelled := must(api.CancelJob(ctx, job.ID))(t)
	if cancelled.Status != mediajob.StatusCancelled {
		t.Fatalf("CancelJob = %#v", cancelled)
	}
}

func TestQuitGuardCombinesCountsAndCancelLeavesJobsActive(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitGuardCombinesCountsAndCancelLeavesJobsActive") {
		return
	}
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	s := openDesktopServices(t, withFastDesktopEngine, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile, 0)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	shell := &desktop{}
	shell.configure(s, nil)
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	proj := must(s.Projects.CreateProject(ctx, "汇总退出确认"))(t)
	prov := createDesktopMediaProvider(t, s, "退出汇总账号", fake.URL())
	genNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveDesktopConfig(t, s, genNode.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "汇总任务", nil)
	genTask := must(s.Nodes.SubmitNodeTask(ctx, genNode.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, genTask.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	vidNodeID, vid := importDesktopVideoNode(t, s, proj.ID)
	localJob := must(s.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: vidNodeID, SourceAssetID: vid.ID,
		StartMS: 100, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "fake ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})

	confirmedCount := -1
	shell.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return false, nil
	}
	if quitting, err := shell.attemptQuit(ctx, false); quitting || err != nil || confirmedCount != 2 || shell.quitPending || shell.allowQuit {
		t.Fatalf("canceled quit = (%v, %v), count=%d pending=%v allow=%v", quitting, err, confirmedCount, shell.quitPending, shell.allowQuit)
	}
	if jobs := s.MediaJobs.ListProjectJobs(proj.ID); len(jobs) != 1 || jobs[0].ID != localJob.ID || !jobs[0].Status.IsActive() {
		t.Fatalf("canceled quit interrupted local media job: %#v", jobs)
	}
	_, _ = s.MediaJobs.CancelJob(localJob.ID)
}

func TestQuitMediaPauseFailureResumesMediaJobs(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitMediaPauseFailureResumesMediaJobs") {
		return
	}
	ctx := context.Background()
	t1Gate := t.TempDir()
	t1Started := filepath.Join(t1Gate, "started")
	t1Release := filepath.Join(t1Gate, "release")
	s1Data := t.TempDir()
	s1 := openDesktopServicesAt(t, s1Data, filepath.Join(s1Data, "s1.db"), withFastDesktopEngine, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, t1Started, t1Release, 250)
		opts.MediaJobs.TermGrace = 250 * time.Millisecond
	})
	shell1 := &desktop{}
	shell1.configure(s1, nil)
	shell1.quitFinalizeTimeout = 30 * time.Millisecond
	shell1.confirmQuit = func(int) (bool, error) { return true, nil }
	p1 := must(s1.Projects.CreateProject(ctx, "媒体暂停失败"))(t)
	n1, v1 := importDesktopVideoNode(t, s1, p1.ID)
	j1 := must(s1.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: p1.ID, SourceNodeID: n1, SourceAssetID: v1.ID, StartMS: 100, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "s1 fake ffmpeg started", func() bool {
		_, err := os.Stat(t1Started)
		return err == nil
	})
	if quitting, err := shell1.attemptQuit(ctx, false); quitting || !errors.Is(err, context.DeadlineExceeded) || shell1.quitPending || shell1.allowQuit {
		t.Fatalf("media pause timeout quit = (%v, %v), pending=%v allow=%v", quitting, err, shell1.quitPending, shell1.allowQuit)
	}
	// 恢复后应可立即重新提交本地转码任务（不报 local_transcode_interrupted）
	j1After := must(s1.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: p1.ID, SourceNodeID: n1, SourceAssetID: v1.ID, StartMS: 100, EndMS: 450,
	}))(t)
	if j1After.ID == j1.ID {
		t.Fatalf("expected new job id after resume")
	}
	_, _ = s1.MediaJobs.CancelJob(j1After.ID)
}

func TestQuitCatalogPauseFailureResumesMediaJobs(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitCatalogPauseFailureResumesMediaJobs") {
		return
	}
	ctx := context.Background()
	t2Gate := t.TempDir()
	t2Started := filepath.Join(t2Gate, "started")
	t2Release := filepath.Join(t2Gate, "release")
	s2Data := t.TempDir()
	s2 := openDesktopServicesAt(t, s2Data, filepath.Join(s2Data, "s2.db"), withFastDesktopEngine, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, t2Started, t2Release, 0)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	shell2 := &desktop{}
	shell2.configure(s2, nil)
	shell2.confirmQuit = func(int) (bool, error) { return true, nil }
	p2 := must(s2.Projects.CreateProject(ctx, "云端暂停失败"))(t)
	n2, v2 := importDesktopVideoNode(t, s2, p2.ID)
	j2 := must(s2.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: p2.ID, SourceNodeID: n2, SourceAssetID: v2.ID, StartMS: 100, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "s2 fake ffmpeg started", func() bool {
		_, err := os.Stat(t2Started)
		return err == nil
	})
	mustOK(t, s2.Catalog.Close())
	if quitting, err := shell2.attemptQuit(ctx, false); quitting || !errors.Is(err, generation.ErrTaskEngineNotStarted) || shell2.quitPending || shell2.allowQuit {
		t.Fatalf("catalog pause fail quit = (%v, %v), pending=%v allow=%v", quitting, err, shell2.quitPending, shell2.allowQuit)
	}
	jobs2 := s2.MediaJobs.ListProjectJobs(p2.ID)
	if len(jobs2) != 1 || jobs2[0].ID != j2.ID || jobs2[0].Status != mediajob.StatusFailed || jobs2[0].ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
		t.Fatalf("interrupted local job after catalog pause fail = %#v", jobs2)
	}
	j2After := must(s2.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: p2.ID, SourceNodeID: n2, SourceAssetID: v2.ID, StartMS: 100, EndMS: 450,
	}))(t)
	_, _ = s2.MediaJobs.CancelJob(j2After.ID)
}

func TestQuitSaveFailureResumesBothCatalogAndMediaJobs(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitSaveFailureResumesBothCatalogAndMediaJobs") {
		return
	}
	ctx := context.Background()
	t3Gate := t.TempDir()
	t3Started := filepath.Join(t3Gate, "started")
	t3Release := filepath.Join(t3Gate, "release")
	s3Data := t.TempDir()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	s3 := openDesktopServicesAt(t, s3Data, filepath.Join(s3Data, "s3.db"), withFastDesktopEngine, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, t3Started, t3Release, 0)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	shell3 := &desktop{}
	shell3.configure(s3, nil)
	shell3.confirmQuit = func(int) (bool, error) { return true, nil }
	p3 := must(s3.Projects.CreateProject(ctx, "保存失败双恢复"))(t)
	prov3 := createDesktopMediaProvider(t, s3, "双恢复账号", fake.URL())
	genNode3 := must(s3.Projects.CreateCanvasNode(ctx, p3.ID, "video", 0, 0))(t)
	saveDesktopConfig(t, s3, genNode3.Node.ID, prov3.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "双恢复任务", nil)
	t3 := must(s3.Nodes.SubmitNodeTask(ctx, genNode3.Node.ID))(t)
	waitDesktopTask(t, s3.Catalog, t3.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})
	n3, v3 := importDesktopVideoNode(t, s3, p3.ID)
	j3 := must(s3.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: p3.ID, SourceNodeID: n3, SourceAssetID: v3.ID, StartMS: 100, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "s3 fake ffmpeg started", func() bool {
		_, err := os.Stat(t3Started)
		return err == nil
	})

	catalogPausedDuringSave := false
	mediaPausedDuringSave := false
	shell3.coordinator = platform.NewQuitCoordinator(s3.Store, s3.Changes, func(saveCtx context.Context) error {
		_, _, genErr := s3.Catalog.SubmitTask(saveCtx, generation.TaskSubmission{
			ProjectID: p3.ID, NodeID: genNode3.Node.ID, NodeKind: generation.NodeKindVideo,
			ProviderID: prov3.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		})
		catalogPausedDuringSave = errors.Is(genErr, generation.ErrTaskEnginePaused)
		_, mediaErr := s3.SubmitVideoTrim(saveCtx, app.SubmitVideoTrimRequest{
			ProjectID: p3.ID, SourceNodeID: n3, SourceAssetID: v3.ID, StartMS: 100, EndMS: 450,
		})
		if appErr, ok := platform.AsAppError(mediaErr); ok && appErr.Code == mediajob.CodeLocalTranscodeInterrupted {
			mediaPausedDuringSave = true
		}
		return errors.New("save aborted")
	}, s3.MediaJobs, s3.Catalog, s3.Media)

	if quitting, err := shell3.attemptQuit(ctx, false); quitting || !errors.Is(err, platform.ErrQuitSaveFailed) ||
		!catalogPausedDuringSave || !mediaPausedDuringSave || shell3.quitPending || shell3.allowQuit {
		t.Fatalf("save fail quit = (%v, %v) catPaused=%v mediaPaused=%v", quitting, err, catalogPausedDuringSave, mediaPausedDuringSave)
	}
	for _, item := range s3.MediaJobs.ListProjectJobs(p3.ID) {
		if item.ID == j3.ID && (item.Status != mediajob.StatusFailed || item.ErrorCode != mediajob.CodeLocalTranscodeInterrupted) {
			t.Fatalf("interrupted job after save fail = %#v", item)
		}
	}
	j3After := must(s3.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: p3.ID, SourceNodeID: n3, SourceAssetID: v3.ID, StartMS: 100, EndMS: 450,
	}))(t)
	_, _ = s3.MediaJobs.CancelJob(j3After.ID)
	genNode3b := must(s3.Projects.CreateCanvasNode(ctx, p3.ID, "video", 240, 0))(t)
	saveDesktopConfig(t, s3, genNode3b.Node.ID, prov3.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "双恢复后继续派发", nil)
	t3After := must(s3.Nodes.SubmitNodeTask(ctx, genNode3b.Node.ID))(t)
	waitDesktopTask(t, s3.Catalog, t3After.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})
}

func TestQuitSessionEndClosesMediaJobsAndCleansTemp(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitSessionEndClosesMediaJobsAndCleansTemp") {
		return
	}
	ctx := context.Background()
	t4Gate := t.TempDir()
	t4Started := filepath.Join(t4Gate, "started")
	t4Release := filepath.Join(t4Gate, "release")
	s4Data := t.TempDir()
	s4 := openDesktopServicesAt(t, s4Data, filepath.Join(s4Data, "s4.db"), withFastDesktopEngine, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, t4Started, t4Release, 0)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	shell4 := &desktop{}
	shell4.configure(s4, nil)
	p4 := must(s4.Projects.CreateProject(ctx, "强制关闭"))(t)
	n4, v4 := importDesktopVideoNode(t, s4, p4.ID)
	j4 := must(s4.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: p4.ID, SourceNodeID: n4, SourceAssetID: v4.ID, StartMS: 100, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "s4 fake ffmpeg started", func() bool {
		_, err := os.Stat(t4Started)
		return err == nil
	})
	shell4.coordinator = platform.NewQuitCoordinator(s4.Store, s4.Changes, func(context.Context) error {
		return errors.New("session end save failed")
	}, s4.MediaJobs, s4.Catalog, s4.Media)
	if quitting, err := shell4.attemptQuit(ctx, true); !quitting || !errors.Is(err, platform.ErrQuitSaveFailed) {
		t.Fatalf("session end quit = (%v, %v)", quitting, err)
	}
	if jobs4 := s4.MediaJobs.ListProjectJobs(p4.ID); len(jobs4) != 1 || jobs4[0].ID != j4.ID ||
		jobs4[0].Status != mediajob.StatusFailed || jobs4[0].ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
		t.Fatalf("job after session end = %#v", jobs4)
	}
	if entries := must(os.ReadDir(filepath.Join(s4Data, "tmp", "media-jobs")))(t); len(entries) != 0 {
		t.Fatalf("temp entries leaked after session end: %v", entries)
	}
}

func writeDesktopAudioWAV(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "desktop-audio.wav")
	cmd := exec.Command("ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=0.5",
		"-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg audio: %v %s", err, out)
	}
	return path
}

func TestVideoMuxAudioBindingsAndQuitProtection(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestVideoMuxAudioBindingsAndQuitProtection") {
		return
	}
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	s := openDesktopServices(t, withFastDesktopEngine, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile, 0)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	shell := &desktop{}
	shell.configure(s, nil)
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	assetAPI := assetsAPI{service: s.Assets}
	mediaAPI := mediaJobsAPI{services: s}
	proj := must(s.Projects.CreateProject(ctx, "合音绑定与退出"))(t)
	nodeID, vid := importDesktopVideoNode(t, s, proj.ID)
	audio := must(assetAPI.ImportAudioFile(ctx, proj.ID, writeDesktopAudioWAV(t)))(t)

	// 无声源视频 ProbeVideoAudio 返回 has_audio=false，且 mix 提交返回结构化 video_mux_source_no_audio 或参数校验错误
	probe := must(mediaAPI.ProbeVideoAudio(ctx, proj.ID, vid.ID))(t)
	if probe.HasAudio {
		t.Fatalf("ProbeVideoAudio = %+v, want HasAudio=false", probe)
	}
	_, err := mediaAPI.SubmitVideoMuxAudio(ctx, app.SubmitVideoMuxAudioRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		AudioAssetID: audio.ID, Mode: mediajob.VideoMuxModeReplace,
		AudioVolumePct: 0, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoMuxSilentOutput ||
		!strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("silent SubmitVideoMuxAudio err = %v, want %s", err, mediajob.CodeVideoMuxSilentOutput)
	}

	muxJob := must(mediaAPI.SubmitVideoMuxAudio(ctx, app.SubmitVideoMuxAudioRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		AudioAssetID: audio.ID, Mode: mediajob.VideoMuxModeReplace,
		AudioVolumePct: 100, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
	}))(t)
	if muxJob.Operation != mediajob.OperationVideoMuxAudio {
		t.Fatalf("mux job = %#v", muxJob)
	}
	testkit.Eventually(t, 5*time.Second, "mux fake ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})

	// 活跃 video_mux_audio 任务须纳入桌面退出保护计数，确认退出后中断恢复为 local_transcode_interrupted
	confirmedCount := -1
	shell.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return false, nil
	}
	if quitting, err := shell.attemptQuit(ctx, false); quitting || err != nil || confirmedCount != 1 {
		t.Fatalf("canceled quit = (%v, %v), count=%d", quitting, err, confirmedCount)
	}
	shell.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return true, nil
	}
	if quitting, err := shell.attemptQuit(ctx, false); !quitting || err != nil || confirmedCount != 1 {
		t.Fatalf("confirmed quit = (%v, %v), count=%d", quitting, err, confirmedCount)
	}
	jobs := mediaAPI.ListProjectJobs(ctx, proj.ID)
	if len(jobs) != 1 || jobs[0].ID != muxJob.ID ||
		jobs[0].Status != mediajob.StatusFailed || jobs[0].ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
		t.Fatalf("mux job after quit = %#v", jobs)
	}
}

func TestVideoOverlayTextBindingsAndQuitProtection(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestVideoOverlayTextBindingsAndQuitProtection") {
		return
	}
	realFFmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatalf("lookpath ffmpeg: %v", err)
	}
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	quote := func(v string) string {
		return "'" + strings.ReplaceAll(v, "'", "'\\''") + "'"
	}
	gatedFFmpeg := filepath.Join(gate, "desktop-gated-overlay.sh")
	script := fmt.Sprintf(`#!/bin/sh
set -eu
out=""
for arg in "$@"; do
  out="$arg"
done
case "$out" in
  *.mp4)
    : > %s
    while [ ! -f %s ]; do
      sleep 0.02
    done
    ;;
esac
exec %s "$@"
`, quote(startedFile), quote(releaseFile), quote(realFFmpeg))
	if err := os.WriteFile(gatedFFmpeg, []byte(script), 0o700); err != nil {
		t.Fatalf("write gated overlay ffmpeg: %v", err)
	}
	s := openDesktopServices(t, withFastDesktopEngine, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = gatedFFmpeg
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	shell := &desktop{}
	shell.configure(s, nil)
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	mediaAPI := mediaJobsAPI{services: s}
	catalog := must(mediaAPI.ListOverlayFonts(ctx))(t)
	if catalog.Fonts == nil {
		t.Fatal("ListOverlayFonts returned nil Fonts slice")
	}

	proj := must(s.Projects.CreateProject(ctx, "字幕绑定与退出"))(t)
	nodeID, vid := importDesktopVideoNode(t, s, proj.ID)

	validItem := mediajob.VideoOverlayTextItem{
		Text:        "测试标题",
		StartMS:     0,
		EndMS:       400,
		Position:    mediajob.OverlayPosBottomCenter,
		FontFamily:  "",
		FontSizePct: 6,
		FontWeight:  mediajob.OverlayWeightNormal,
		Color:       mediajob.OverlayColorWhite,
		Backdrop:    mediajob.OverlayBackdropOutline,
		OpacityPct:  100,
	}
	emptyItem := validItem
	emptyItem.Text = "   "
	_, err = mediaAPI.SubmitVideoOverlayText(ctx, app.SubmitVideoOverlayTextRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		Items: []mediajob.VideoOverlayTextItem{emptyItem},
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoOverlayTextEmptyText ||
		!strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("empty text SubmitVideoOverlayText err = %v, want %s", err, mediajob.CodeVideoOverlayTextEmptyText)
	}

	overlayJob := must(mediaAPI.SubmitVideoOverlayText(ctx, app.SubmitVideoOverlayTextRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		Items: []mediajob.VideoOverlayTextItem{validItem},
	}))(t)
	if overlayJob.Operation != mediajob.OperationVideoOverlayText {
		t.Fatalf("overlay job = %#v", overlayJob)
	}
	testkit.Eventually(t, 10*time.Second, "overlay gated ffmpeg started", func() bool {
		_, statErr := os.Stat(startedFile)
		return statErr == nil
	})

	// 活跃 video_overlay_text 任务须纳入桌面退出保护计数，取消退出保持运行，确认退出后收敛为中断终态
	confirmedCount := -1
	shell.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return false, nil
	}
	if quitting, err := shell.attemptQuit(ctx, false); quitting || err != nil || confirmedCount != 1 {
		t.Fatalf("canceled quit = (%v, %v), count=%d", quitting, err, confirmedCount)
	}
	shell.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return true, nil
	}
	if quitting, err := shell.attemptQuit(ctx, false); !quitting || err != nil || confirmedCount != 1 {
		t.Fatalf("confirmed quit = (%v, %v), count=%d", quitting, err, confirmedCount)
	}
	jobs := mediaAPI.ListProjectJobs(ctx, proj.ID)
	if len(jobs) != 1 || jobs[0].ID != overlayJob.ID ||
		jobs[0].Status != mediajob.StatusFailed || jobs[0].ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
		t.Fatalf("overlay job after quit = %#v", jobs)
	}
}

func TestVideoOverlayWatermarkBindingsAndQuitProtection(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestVideoOverlayWatermarkBindingsAndQuitProtection") {
		return
	}
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	s := openDesktopServices(t, withFastDesktopEngine, func(opts *app.Options) {
		opts.MediaJobs.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile, 0)
		opts.MediaJobs.TermGrace = 100 * time.Millisecond
	})
	shell := &desktop{}
	shell.configure(s, nil)
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	assetAPI := assetsAPI{service: s.Assets}
	mediaAPI := mediaJobsAPI{services: s}
	proj := must(s.Projects.CreateProject(ctx, "水印绑定与退出"))(t)
	nodeID, vid := importDesktopVideoNode(t, s, proj.ID)
	wm := must(assetAPI.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "logo.png", 16, 16)))(t)

	_, err := mediaAPI.SubmitVideoOverlayWatermark(ctx, app.SubmitVideoOverlayWatermarkRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		WatermarkAssetID: wm.ID, ScalePct: 3, OpacityPct: 80,
		PositionXPermille: 960, PositionYPermille: 960,
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoWatermarkInvalidParams ||
		!strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("invalid SubmitVideoOverlayWatermark err = %v, want %s", err, mediajob.CodeVideoWatermarkInvalidParams)
	}

	wmJob := must(mediaAPI.SubmitVideoOverlayWatermark(ctx, app.SubmitVideoOverlayWatermarkRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		WatermarkAssetID: wm.ID, ScalePct: 20, OpacityPct: 80,
		PositionXPermille: 960, PositionYPermille: 960,
	}))(t)
	if wmJob.Operation != mediajob.OperationVideoOverlayWatermark || wmJob.SourceNodeKind != "video" {
		t.Fatalf("watermark job = %#v", wmJob)
	}
	testkit.Eventually(t, 5*time.Second, "watermark fake ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})

	confirmedCount := -1
	shell.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return false, nil
	}
	if quitting, err := shell.attemptQuit(ctx, false); quitting || err != nil || confirmedCount != 1 {
		t.Fatalf("canceled quit = (%v, %v), count=%d", quitting, err, confirmedCount)
	}
	shell.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return true, nil
	}
	if quitting, err := shell.attemptQuit(ctx, false); !quitting || err != nil || confirmedCount != 1 {
		t.Fatalf("confirmed quit = (%v, %v), count=%d", quitting, err, confirmedCount)
	}
	jobs := mediaAPI.ListProjectJobs(ctx, proj.ID)
	if len(jobs) != 1 || jobs[0].ID != wmJob.ID ||
		jobs[0].Status != mediajob.StatusFailed || jobs[0].ErrorCode != mediajob.CodeLocalTranscodeInterrupted {
		t.Fatalf("watermark job after quit = %#v", jobs)
	}
}
