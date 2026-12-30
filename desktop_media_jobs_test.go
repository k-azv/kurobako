package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

var (
	desktopTrimVideoOnce  sync.Once
	desktopTrimVideoBytes []byte
	desktopTrimVideoErr   error

	desktopFadeWAVOnce  sync.Once
	desktopFadeWAVBytes []byte
	desktopFadeWAVErr   error

	desktopAudioWAVOnce  sync.Once
	desktopAudioWAVBytes []byte
	desktopAudioWAVErr   error
)

func cachedDesktopFFmpegBytes(once *sync.Once, data *[]byte, cachedErr *error, fileName string, args ...string) []byte {
	once.Do(func() {
		dir, err := os.MkdirTemp("", "kurobako-desktop-media-*")
		if err != nil {
			*cachedErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		samplePath := filepath.Join(dir, fileName)
		fullArgs := append([]string{"-v", "error", "-y", "-threads", "1"}, args...)
		fullArgs = append(fullArgs, samplePath)
		if out, err := exec.Command("ffmpeg", fullArgs...).CombinedOutput(); err != nil {
			*cachedErr = fmt.Errorf("ffmpeg %s: %w %s", fileName, err, out)
			return
		}
		*data, *cachedErr = os.ReadFile(samplePath)
	})
	return *data
}

func writeDesktopTrimVideo(t *testing.T) string {
	t.Helper()
	data := cachedDesktopFFmpegBytes(&desktopTrimVideoOnce, &desktopTrimVideoBytes, &desktopTrimVideoErr, "desktop-trim.mp4",
		"-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=0.6",
		"-threads", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p")
	if desktopTrimVideoErr != nil {
		t.Fatalf("%v", desktopTrimVideoErr)
	}
	path := filepath.Join(t.TempDir(), "desktop-trim.mp4")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("write desktop trim video: %v", err)
	}
	return path
}

func writeDesktopFadeWAV(t *testing.T) string {
	t.Helper()
	data := cachedDesktopFFmpegBytes(&desktopFadeWAVOnce, &desktopFadeWAVBytes, &desktopFadeWAVErr, "desktop-fade.wav",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
		"-c:a", "pcm_s16le")
	if desktopFadeWAVErr != nil {
		t.Fatalf("%v", desktopFadeWAVErr)
	}
	path := filepath.Join(t.TempDir(), "desktop-fade.wav")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("write desktop fade wav: %v", err)
	}
	return path
}

func writeDesktopFakeFFmpeg(t *testing.T, startedFile, releaseFile string) string {
	t.Helper()
	script := filepath.Join(t.TempDir(), "desktop-fake-ffmpeg.sh")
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

func importDesktopVideoNode(t *testing.T, s *app.Services, projID string) (string, asset.Asset) {
	t.Helper()
	ctx := context.Background()
	vid := must(s.Assets.ImportMediaFile(ctx, projID, writeDesktopTrimVideo(t)))(t)
	cn := must(s.Projects.CreateCanvasNodeFromAsset(ctx, projID, vid.ID, 0, 0))(t)
	return cn.Node.ID, vid
}

func TestTasksAPIBindingsAndStructuredErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	s := openDesktopServices(t, func(opts *app.Options) {
		opts.LocalMedia.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile)
		opts.LocalMedia.TermGrace = 100 * time.Millisecond
	})
	api := tasksAPI{services: s}
	genAPI := generationAPI{service: s.Catalog}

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

	task := must(api.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		StartMS: 100, EndMS: 500,
	}))(t)
	snap := must(genAPI.GetProjectTasksSnapshot(ctx, proj.ID, 10))(t)
	if len(snap.ListTasks) != 1 || snap.ListTasks[0].ID != task.ID || snap.ListTasks[0].DriverKind != generation.TaskDriverLocal {
		t.Fatalf("GetProjectTasksSnapshot = %#v", snap.ListTasks)
	}
	testkit.Eventually(t, 5*time.Second, "fake ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})
	cancelled := must(genAPI.CancelTask(ctx, task.ID))(t)
	if cancelled.Task.Status != generation.TaskStatusCancelled {
		t.Fatalf("CancelTask = %#v", cancelled)
	}
	if _, err := genAPI.CancelTask(ctx, task.ID); err == nil {
		t.Fatal("expected state conflict on second CancelTask")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "task_state_conflict" {
		t.Fatalf("second CancelTask err = %v", err)
	}

	// audio_fade and video_speed structured validation errors propagate across tasksAPI.
	wavPath := writeDesktopFadeWAV(t)
	aud := must(s.Assets.ImportMediaFile(ctx, proj.ID, wavPath))(t)
	cn := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, aud.ID, 24, 48))(t)
	if _, err := api.SubmitAudioFade(ctx, app.SubmitAudioFadeRequest{
		ProjectID: proj.ID, SourceNodeID: cn.Node.ID, SourceAssetID: aud.ID,
		FadeInMS: 0, FadeOutMS: 0,
	}); err == nil {
		t.Fatal("expected unchanged audio fade error")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeAudioFadeUnchanged {
		t.Fatalf("unchanged SubmitAudioFade err = %v", err)
	}
	if _, err := api.SubmitVideoSpeed(ctx, app.SubmitVideoSpeedRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		Mode: mediajob.VideoSpeedModeNormal, SpeedPercent: 100, AudioMode: mediajob.VideoSpeedAudioModeSync,
	}); err == nil {
		t.Fatal("expected unchanged video speed error")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoSpeedUnchanged {
		t.Fatalf("unchanged SubmitVideoSpeed err = %v", err)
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
		opts.LocalMedia.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile)
		opts.LocalMedia.TermGrace = 100 * time.Millisecond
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
	localTask := must(s.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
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
	if got := must(s.Catalog.GetTask(ctx, localTask.ID))(t); got.Status != generation.TaskStatusRunning {
		t.Fatalf("canceled quit interrupted local task: %#v", got)
	}
	_, _ = s.Catalog.CancelTask(ctx, localTask.ID)
}

func TestQuitSaveFailureResumesUnifiedCatalog(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitSaveFailureResumesUnifiedCatalog") {
		return
	}
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	dataDir := t.TempDir()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	s := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "s3.db"), withFastDesktopEngine, func(opts *app.Options) {
		opts.LocalMedia.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile)
		opts.LocalMedia.TermGrace = 100 * time.Millisecond
	})
	shell := &desktop{}
	shell.configure(s, nil)
	shell.confirmQuit = func(int) (bool, error) { return true, nil }
	proj := must(s.Projects.CreateProject(ctx, "保存失败双恢复"))(t)
	prov := createDesktopMediaProvider(t, s, "双恢复账号", fake.URL())
	genNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveDesktopConfig(t, s, genNode.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "双恢复任务", nil)
	cloudTask := must(s.Nodes.SubmitNodeTask(ctx, genNode.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, cloudTask.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})
	vidNodeID, vid := importDesktopVideoNode(t, s, proj.ID)
	localTask := must(s.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: vidNodeID, SourceAssetID: vid.ID, StartMS: 100, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "fake ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})

	catalogPausedDuringSave := false
	localPausedDuringSave := false
	shell.coordinator = platform.NewQuitCoordinator(s.Store, s.Changes, func(saveCtx context.Context) error {
		_, _, genErr := s.Catalog.SubmitTask(saveCtx, generation.TaskSubmission{
			ProjectID: proj.ID, NodeID: genNode.Node.ID, NodeKind: generation.NodeKindVideo,
			ProviderID: prov.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		})
		catalogPausedDuringSave = errors.Is(genErr, generation.ErrTaskEnginePaused)
		_, localErr := s.SubmitVideoTrim(saveCtx, app.SubmitVideoTrimRequest{
			ProjectID: proj.ID, SourceNodeID: vidNodeID, SourceAssetID: vid.ID, StartMS: 100, EndMS: 450,
		})
		localPausedDuringSave = errors.Is(localErr, generation.ErrTaskEnginePaused)
		return errors.New("save aborted")
	}, s.Catalog, s.Media)

	if quitting, err := shell.attemptQuit(ctx, false); quitting || !errors.Is(err, platform.ErrQuitSaveFailed) ||
		!catalogPausedDuringSave || !localPausedDuringSave || shell.quitPending || shell.allowQuit {
		t.Fatalf("save fail quit = (%v, %v) catPaused=%v localPaused=%v", quitting, err, catalogPausedDuringSave, localPausedDuringSave)
	}
	if got := must(s.Catalog.GetTask(ctx, localTask.ID))(t); got.Status != generation.TaskStatusFailed || got.ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("interrupted local task after save fail = %#v", got)
	}
	// After ResumeFromQuit, both local and cloud tasks dispatch again.
	afterLocal := must(s.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: vidNodeID, SourceAssetID: vid.ID, StartMS: 100, EndMS: 450,
	}))(t)
	_, _ = s.Catalog.CancelTask(ctx, afterLocal.ID)
	genNodeB := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 240, 0))(t)
	saveDesktopConfig(t, s, genNodeB.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "双恢复后继续派发", nil)
	afterCloud := must(s.Nodes.SubmitNodeTask(ctx, genNodeB.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, afterCloud.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})
}

func TestQuitSessionEndClosesTasksAndCleansTemp(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitSessionEndClosesTasksAndCleansTemp") {
		return
	}
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	dataDir := t.TempDir()
	s := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "s4.db"), withFastDesktopEngine, func(opts *app.Options) {
		opts.LocalMedia.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile)
		opts.LocalMedia.TermGrace = 100 * time.Millisecond
	})
	shell := &desktop{}
	shell.configure(s, nil)
	proj := must(s.Projects.CreateProject(ctx, "强制关闭"))(t)
	vidNodeID, vid := importDesktopVideoNode(t, s, proj.ID)
	localTask := must(s.SubmitVideoTrim(ctx, app.SubmitVideoTrimRequest{
		ProjectID: proj.ID, SourceNodeID: vidNodeID, SourceAssetID: vid.ID, StartMS: 100, EndMS: 500,
	}))(t)
	testkit.Eventually(t, 5*time.Second, "fake ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})
	shell.coordinator = platform.NewQuitCoordinator(s.Store, s.Changes, func(context.Context) error {
		return errors.New("session end save failed")
	}, s.Catalog, s.Media)
	if quitting, err := shell.attemptQuit(ctx, true); !quitting || !errors.Is(err, platform.ErrQuitSaveFailed) {
		t.Fatalf("session end quit = (%v, %v)", quitting, err)
	}
	if entries, err := os.ReadDir(filepath.Join(dataDir, "tmp", "local-tasks")); err == nil && len(entries) != 0 {
		t.Fatalf("temp entries leaked after session end: %v", entries)
	}
	// Reopen DB to verify task converged cleanly to failed(local_queued_interrupted).
	s2 := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "s4.db"), withFastDesktopEngine)
	if got := must(s2.Catalog.GetTask(ctx, localTask.ID))(t); got.Status != generation.TaskStatusFailed || got.ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("task after session end reopen = %#v", got)
	}
}

func writeDesktopAudioWAV(t *testing.T) string {
	t.Helper()
	data := cachedDesktopFFmpegBytes(&desktopAudioWAVOnce, &desktopAudioWAVBytes, &desktopAudioWAVErr, "desktop-audio.wav",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=0.5",
		"-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le")
	if desktopAudioWAVErr != nil {
		t.Fatalf("%v", desktopAudioWAVErr)
	}
	path := filepath.Join(t.TempDir(), "desktop-audio.wav")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("write desktop audio wav: %v", err)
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
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "mux.db")
	s := openDesktopServicesAt(t, dataDir, dbPath, withFastDesktopEngine, func(opts *app.Options) {
		opts.LocalMedia.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile)
		opts.LocalMedia.TermGrace = 100 * time.Millisecond
	})
	shell := &desktop{}
	shell.configure(s, nil)
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	assetAPI := assetsAPI{service: s.Assets}
	tAPI := tasksAPI{services: s}
	proj := must(s.Projects.CreateProject(ctx, "合音绑定与退出"))(t)
	nodeID, vid := importDesktopVideoNode(t, s, proj.ID)
	audio := must(assetAPI.ImportAudioFile(ctx, proj.ID, writeDesktopAudioWAV(t)))(t)

	probe := must(tAPI.ProbeVideoAudio(ctx, proj.ID, vid.ID))(t)
	if probe.HasAudio {
		t.Fatalf("ProbeVideoAudio = %+v, want HasAudio=false", probe)
	}
	_, err := tAPI.SubmitVideoMuxAudio(ctx, app.SubmitVideoMuxAudioRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		AudioAssetID: audio.ID, Mode: mediajob.VideoMuxModeReplace,
		AudioVolumePct: 0, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoMuxSilentOutput ||
		!strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("silent SubmitVideoMuxAudio err = %v, want %s", err, mediajob.CodeVideoMuxSilentOutput)
	}

	muxTask := must(tAPI.SubmitVideoMuxAudio(ctx, app.SubmitVideoMuxAudioRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		AudioAssetID: audio.ID, Mode: mediajob.VideoMuxModeReplace,
		AudioVolumePct: 100, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
	}))(t)
	if muxTask.Operation != mediajob.OperationVideoMuxAudio {
		t.Fatalf("mux task = %#v", muxTask)
	}
	testkit.Eventually(t, 5*time.Second, "mux fake ffmpeg started", func() bool {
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
	sReopen := openDesktopServicesAt(t, dataDir, dbPath, withFastDesktopEngine)
	if got := must(sReopen.Catalog.GetTask(ctx, muxTask.ID))(t); got.Status != generation.TaskStatusFailed || got.ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("mux task after quit = %#v", got)
	}
}

func TestVideoOverlayTextBindingsAndQuitProtection(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("video_overlay_text bindings burn-in requires Linux fontconfig/libass; non-Linux support is tracked in TODO.md")
	}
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
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "overlay.db")
	s := openDesktopServicesAt(t, dataDir, dbPath, withFastDesktopEngine, func(opts *app.Options) {
		opts.LocalMedia.FFmpegPath = gatedFFmpeg
		opts.LocalMedia.TermGrace = 100 * time.Millisecond
	})
	shell := &desktop{}
	shell.configure(s, nil)
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	tAPI := tasksAPI{services: s}
	catalog := must(tAPI.ListOverlayFonts(ctx))(t)
	if catalog.Fonts == nil {
		t.Fatal("ListOverlayFonts returned nil Fonts slice")
	}

	proj := must(s.Projects.CreateProject(ctx, "字幕绑定与退出"))(t)
	nodeID, vid := importDesktopVideoNode(t, s, proj.ID)

	validItem := mediajob.VideoOverlayTextItem{
		Text:              "测试标题",
		StartMS:           0,
		EndMS:             400,
		PositionXPermille: 500,
		PositionYPermille: 840,
		FontFamily:        "",
		FontSizePct:       6,
		FontWeight:        mediajob.OverlayWeightNormal,
		Color:             mediajob.OverlayColorWhite,
		Backdrop:          mediajob.OverlayBackdropOutline,
		OpacityPct:        100,
	}
	emptyItem := validItem
	emptyItem.Text = "   "
	_, err = tAPI.SubmitVideoOverlayText(ctx, app.SubmitVideoOverlayTextRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		Items: []mediajob.VideoOverlayTextItem{emptyItem},
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoOverlayTextEmptyText ||
		!strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("empty text SubmitVideoOverlayText err = %v, want %s", err, mediajob.CodeVideoOverlayTextEmptyText)
	}

	overlayTask := must(tAPI.SubmitVideoOverlayText(ctx, app.SubmitVideoOverlayTextRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		Items: []mediajob.VideoOverlayTextItem{validItem},
	}))(t)
	if overlayTask.Operation != mediajob.OperationVideoOverlayText {
		t.Fatalf("overlay task = %#v", overlayTask)
	}
	testkit.Eventually(t, 10*time.Second, "overlay gated ffmpeg started", func() bool {
		_, statErr := os.Stat(startedFile)
		return statErr == nil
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
	sReopen := openDesktopServicesAt(t, dataDir, dbPath, withFastDesktopEngine)
	if got := must(sReopen.Catalog.GetTask(ctx, overlayTask.ID))(t); got.Status != generation.TaskStatusFailed || got.ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("overlay task after quit = %#v", got)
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
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "wm.db")
	s := openDesktopServicesAt(t, dataDir, dbPath, withFastDesktopEngine, func(opts *app.Options) {
		opts.LocalMedia.FFmpegPath = writeDesktopFakeFFmpeg(t, startedFile, releaseFile)
		opts.LocalMedia.TermGrace = 100 * time.Millisecond
	})
	shell := &desktop{}
	shell.configure(s, nil)
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	assetAPI := assetsAPI{service: s.Assets}
	tAPI := tasksAPI{services: s}
	proj := must(s.Projects.CreateProject(ctx, "水印绑定与退出"))(t)
	nodeID, vid := importDesktopVideoNode(t, s, proj.ID)
	wm := must(assetAPI.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "logo.png", 16, 16)))(t)

	_, err := tAPI.SubmitVideoOverlayWatermark(ctx, app.SubmitVideoOverlayWatermarkRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		WatermarkAssetID: wm.ID, ScalePct: 3, OpacityPct: 80,
		PositionXPermille: 960, PositionYPermille: 960,
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != mediajob.CodeVideoWatermarkInvalidParams ||
		!strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("invalid SubmitVideoOverlayWatermark err = %v, want %s", err, mediajob.CodeVideoWatermarkInvalidParams)
	}

	wmTask := must(tAPI.SubmitVideoOverlayWatermark(ctx, app.SubmitVideoOverlayWatermarkRequest{
		ProjectID: proj.ID, SourceNodeID: nodeID, SourceAssetID: vid.ID,
		WatermarkAssetID: wm.ID, ScalePct: 20, OpacityPct: 80,
		PositionXPermille: 960, PositionYPermille: 960,
	}))(t)
	if wmTask.Operation != mediajob.OperationVideoOverlayWatermark || wmTask.NodeKind != "video" {
		t.Fatalf("watermark task = %#v", wmTask)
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
	sReopen := openDesktopServicesAt(t, dataDir, dbPath, withFastDesktopEngine)
	if got := must(sReopen.Catalog.GetTask(ctx, wmTask.ID))(t); got.Status != generation.TaskStatusFailed || got.ErrorCode != generation.CodeLocalQueuedInterrupted {
		t.Fatalf("watermark task after quit = %#v", got)
	}
}
