package mediajob_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/mediajob"
)

var (
	trimFixtureVideoOnce  sync.Once
	trimFixtureVideoBytes []byte
	trimFixtureVideoErr   error
)

func writeTrimFixtureVideo(t *testing.T, name string) string {
	t.Helper()
	trimFixtureVideoOnce.Do(func() {
		dir, err := os.MkdirTemp("", "kurobako-trim-fixture-*")
		if err != nil {
			trimFixtureVideoErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		samplePath := filepath.Join(dir, "source.mp4")
		args := ffmpegFixtureArgs([]string{
			"-f", "lavfi", "-i", "color=c=navy:s=64x48:r=10:d=1.2",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
			"-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
			"-c:a", "aac", "-shortest",
			samplePath,
		})
		if out, err := exec.Command("ffmpeg", args...).CombinedOutput(); err != nil {
			trimFixtureVideoErr = fmt.Errorf("ffmpeg trim fixture: %w %s", err, out)
			return
		}
		trimFixtureVideoBytes, trimFixtureVideoErr = os.ReadFile(samplePath)
	})
	if trimFixtureVideoErr != nil {
		t.Fatalf("cached trim fixture video: %v", trimFixtureVideoErr)
	}
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, trimFixtureVideoBytes, 0o600); err != nil {
		t.Fatalf("write trim fixture video: %v", err)
	}
	return path
}

func TestStandaloneProbeVideoAudioAndListOverlayFonts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	videoPath := writeTrimFixtureVideo(t, "probe.mp4")

	probe, err := mediajob.ProbeVideoAudio(ctx, "ffprobe", videoPath)
	if err != nil {
		t.Fatalf("ProbeVideoAudio: %v", err)
	}
	if !probe.HasVideo || !probe.HasAudio || probe.DisplayWidth != 64 || probe.DisplayHeight != 48 {
		t.Fatalf("probe = %+v, want HasVideo=true HasAudio=true 64x48", probe)
	}

	catalog, err := mediajob.ListOverlayFonts(ctx)
	if err != nil {
		t.Fatalf("ListOverlayFonts: %v", err)
	}
	if len(catalog.Fonts) > 0 && strings.TrimSpace(catalog.DefaultFamily) == "" {
		t.Fatalf("catalog returned %d fonts without DefaultFamily", len(catalog.Fonts))
	}
}

func TestVideoTrimExecutorReconstructsAndExecutesWithoutQueue(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	exec, ok := mediajob.LookupExecutor(mediajob.OperationVideoTrim)
	if !ok {
		t.Fatal("LookupExecutor(video_trim) returned false")
	}

	sourcePath := writeTrimFixtureVideo(t, "source.mp4")
	inputs := []mediajob.InputRef{{
		SlotIndex: 0, Role: "source", Kind: "video",
		AssetID: "asset-src", BlobID: "blob-src", Name: "source.mp4",
	}}
	opPlan, err := exec.Validate(inputs, mediajob.VideoTrimParams{
		StartMS: 200, EndMS: 900, SourceDurationMS: 1200,
	})
	if err != nil {
		t.Fatalf("Validate: %v", err)
	}
	var persisted mediajob.VideoTrimParams
	if err := json.Unmarshal([]byte(opPlan.ParamsJSON), &persisted); err != nil {
		t.Fatalf("ParamsJSON %q invalid: %v", opPlan.ParamsJSON, err)
	}
	if persisted.StartMS != 200 || persisted.EndMS != 900 || persisted.SourceDurationMS != 1200 {
		t.Fatalf("persisted params = %+v", persisted)
	}

	workDir := t.TempDir()
	frozen := []mediajob.FrozenInput{{
		SlotIndex: 0, Role: "source", Kind: "video",
		AssetID: "asset-src", BlobID: "blob-src", Name: "source.mp4", Path: sourcePath,
	}}
	plan1, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
		Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
	})
	if err != nil {
		t.Fatalf("BuildPlan #1: %v", err)
	}
	plan2, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
		Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
	})
	if err != nil {
		t.Fatalf("BuildPlan #2: %v", err)
	}
	if !slices.Equal(plan1.Args, plan2.Args) ||
		plan1.OutputPath != plan2.OutputPath ||
		plan1.ExpectedDurationUS != 700_000 ||
		plan1.OutputKind != "video" ||
		plan1.ArchiveSuffix != opPlan.ArchiveSuffix {
		t.Fatalf("non-deterministic plan: #1=%+v #2=%+v archive=%q", plan1, plan2, opPlan.ArchiveSuffix)
	}

	var (
		mu       sync.Mutex
		progress []float64
	)
	execPlan, stderr, err := exec.Execute(ctx, mediajob.ExecuteRequest{
		Inputs:           frozen,
		ParamsJSON:       opPlan.ParamsJSON,
		WorkDir:          workDir,
		FFmpegPath:       "ffmpeg",
		FFprobePath:      "ffprobe",
		ProgressThrottle: time.Nanosecond,
		OnProgress: func(ratio float64) {
			mu.Lock()
			progress = append(progress, ratio)
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("Execute: %v (stderr=%s)", err, stderr)
	}
	if info, err := os.Stat(execPlan.OutputPath); err != nil || info.Size() == 0 {
		t.Fatalf("output %s missing/empty: %v", execPlan.OutputPath, err)
	}
	mu.Lock()
	sawProgress := len(progress) > 0
	mu.Unlock()
	if !sawProgress {
		t.Fatal("expected at least one progress callback during Execute")
	}

	cancelCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, _, err := exec.Execute(cancelCtx, mediajob.ExecuteRequest{
		Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: t.TempDir(),
		FFmpegPath: "ffmpeg", FFprobePath: "ffprobe",
	}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled Execute err = %v, want context.Canceled", err)
	}
}

func TestVideoSpeedAndAudioFadeExecutorsReconstructFromParamsJSON(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("video_speed", func(t *testing.T) {
		t.Parallel()
		exec, ok := mediajob.LookupExecutor(mediajob.OperationVideoSpeed)
		if !ok {
			t.Fatal("LookupExecutor(video_speed) returned false")
		}
		sourcePath := writeTrimFixtureVideo(t, "speed-source.mp4")
		inputs := []mediajob.InputRef{{
			SlotIndex: 0, Role: "source", Kind: "video",
			AssetID: "asset-v", BlobID: "blob-v", Name: "speed.mp4",
		}}
		opPlan, err := exec.Validate(inputs, mediajob.VideoSpeedParams{
			Mode: mediajob.VideoSpeedModeReverse, SpeedPercent: 150,
			AudioMode: mediajob.VideoSpeedAudioModeSync, SourceDurationMS: 1200,
		})
		if err != nil {
			t.Fatalf("Validate: %v", err)
		}
		var persisted mediajob.VideoSpeedParams
		if err := json.Unmarshal([]byte(opPlan.ParamsJSON), &persisted); err != nil {
			t.Fatalf("ParamsJSON %q invalid: %v", opPlan.ParamsJSON, err)
		}
		if persisted.Mode != mediajob.VideoSpeedModeReverse || persisted.SpeedPercent != 150 || persisted.AudioMode != mediajob.VideoSpeedAudioModeSync {
			t.Fatalf("persisted = %+v", persisted)
		}

		frozen := []mediajob.FrozenInput{{
			SlotIndex: 0, Role: "source", Kind: "video",
			AssetID: "asset-v", BlobID: "blob-v", Name: "speed.mp4", Path: sourcePath,
		}}
		workDir := t.TempDir()
		plan1, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #1: %v", err)
		}
		plan2, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #2: %v", err)
		}
		if !slices.Equal(plan1.Args, plan2.Args) || plan1.OutputPath != plan2.OutputPath || plan1.ArchiveSuffix != "-reverse-150pct" {
			t.Fatalf("plan mismatch: #1=%+v #2=%+v", plan1, plan2)
		}
		execPlan, stderr, err := exec.Execute(ctx, mediajob.ExecuteRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFmpegPath: "ffmpeg", FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("Execute: %v (stderr=%s)", err, stderr)
		}
		if info, err := os.Stat(execPlan.OutputPath); err != nil || info.Size() == 0 {
			t.Fatalf("output %s missing/empty: %v", execPlan.OutputPath, err)
		}
	})

	t.Run("audio_fade", func(t *testing.T) {
		t.Parallel()
		exec, ok := mediajob.LookupExecutor(mediajob.OperationAudioFade)
		if !ok {
			t.Fatal("LookupExecutor(audio_fade) returned false")
		}
		audioPath := filepath.Join(t.TempDir(), "tone.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-c:a", "pcm_s16le", audioPath)
		inputs := []mediajob.InputRef{{
			SlotIndex: 0, Role: "source", Kind: "audio",
			AssetID: "asset-a", BlobID: "blob-a", Name: "tone.wav",
		}}
		opPlan, err := exec.Validate(inputs, mediajob.AudioFadeParams{
			FadeInMS: 250, FadeOutMS: 300, SourceDurationMS: 1200,
		})
		if err != nil {
			t.Fatalf("Validate: %v", err)
		}
		var persisted mediajob.AudioFadeParams
		if err := json.Unmarshal([]byte(opPlan.ParamsJSON), &persisted); err != nil {
			t.Fatalf("ParamsJSON %q invalid: %v", opPlan.ParamsJSON, err)
		}
		if persisted.FadeInMS != 250 || persisted.FadeOutMS != 300 || persisted.SourceDurationMS != 1200 {
			t.Fatalf("persisted = %+v", persisted)
		}

		frozen := []mediajob.FrozenInput{{
			SlotIndex: 0, Role: "source", Kind: "audio",
			AssetID: "asset-a", BlobID: "blob-a", Name: "tone.wav", Path: audioPath,
		}}
		workDir := t.TempDir()
		plan1, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #1: %v", err)
		}
		plan2, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #2: %v", err)
		}
		if !slices.Equal(plan1.Args, plan2.Args) || plan1.OutputPath != plan2.OutputPath || plan1.ArchiveSuffix != opPlan.ArchiveSuffix || plan1.OutputKind != "audio" {
			t.Fatalf("plan mismatch: #1=%+v #2=%+v archive=%q", plan1, plan2, opPlan.ArchiveSuffix)
		}
		execPlan, stderr, err := exec.Execute(ctx, mediajob.ExecuteRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFmpegPath: "ffmpeg", FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("Execute: %v (stderr=%s)", err, stderr)
		}
		if info, err := os.Stat(execPlan.OutputPath); err != nil || info.Size() == 0 {
			t.Fatalf("output %s missing/empty: %v", execPlan.OutputPath, err)
		}
	})
}

func writeTestPNGFile(t *testing.T, name string, width, height int) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			img.Set(x, y, color.RGBA{R: 240, G: 120, B: 40, A: 200})
		}
	}
	path := filepath.Join(t.TempDir(), name)
	file, err := os.Create(path)
	if err != nil {
		t.Fatalf("create png: %v", err)
	}
	if err := png.Encode(file, img); err != nil {
		_ = file.Close()
		t.Fatalf("encode png: %v", err)
	}
	if err := file.Close(); err != nil {
		t.Fatalf("close png: %v", err)
	}
	return path
}

func TestDualInputAndMultilineOverlayExecutorsReconstructFromParamsJSON(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("video_mux_audio", func(t *testing.T) {
		t.Parallel()
		exec, ok := mediajob.LookupExecutor(mediajob.OperationVideoMuxAudio)
		if !ok {
			t.Fatal("LookupExecutor(video_mux_audio) returned false")
		}
		videoPath := writeTrimFixtureVideo(t, "mux-video.mp4")
		audioPath := filepath.Join(t.TempDir(), "mux-audio.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=660:duration=0.8", "-c:a", "pcm_s16le", audioPath)

		inputs := []mediajob.InputRef{
			{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a-v", BlobID: "b-v", Name: "mux-video.mp4"},
			{SlotIndex: 1, Role: "audio", Kind: "audio", AssetID: "a-a", BlobID: "b-a", Name: "mux-audio.wav"},
		}
		opPlan, err := exec.Validate(inputs, mediajob.VideoMuxAudioParams{
			Mode:              mediajob.VideoMuxModeMix,
			OriginalVolumePct: 40,
			AudioVolumePct:    80,
			AudioOffsetMS:     100,
			DurationPolicy:    mediajob.VideoMuxDurationMatchVideo,
			VideoDurationMS:   1200,
			AudioDurationMS:   800,
			SourceVideoMIME:   " VIDEO/MP4 ",
		})
		if err != nil {
			t.Fatalf("Validate: %v", err)
		}
		var persisted mediajob.VideoMuxAudioParams
		if err := json.Unmarshal([]byte(opPlan.ParamsJSON), &persisted); err != nil {
			t.Fatalf("ParamsJSON invalid: %v", err)
		}
		if persisted.SourceVideoMIME != "video/mp4" || persisted.AudioOffsetMS != 100 || persisted.Mode != mediajob.VideoMuxModeMix {
			t.Fatalf("persisted = %+v", persisted)
		}

		frozen := []mediajob.FrozenInput{
			{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a-v", BlobID: "b-v", Name: "mux-video.mp4", Path: videoPath},
			{SlotIndex: 1, Role: "audio", Kind: "audio", AssetID: "a-a", BlobID: "b-a", Name: "mux-audio.wav", Path: audioPath},
		}
		workDir := t.TempDir()
		plan1, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #1: %v", err)
		}
		plan2, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #2: %v", err)
		}
		if !slices.Equal(plan1.Args, plan2.Args) || plan1.ArchiveSuffix != "-mux" || plan1.OutputKind != "video" {
			t.Fatalf("plan mismatch: #1=%+v #2=%+v", plan1, plan2)
		}
		execPlan, stderr, err := exec.Execute(ctx, mediajob.ExecuteRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFmpegPath: "ffmpeg", FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("Execute: %v (stderr=%s)", err, stderr)
		}
		if info, err := os.Stat(execPlan.OutputPath); err != nil || info.Size() == 0 {
			t.Fatalf("output %s missing/empty: %v", execPlan.OutputPath, err)
		}
	})

	t.Run("video_overlay_text_preserves_multiline_items", func(t *testing.T) {
		t.Parallel()
		exec, ok := mediajob.LookupExecutor(mediajob.OperationVideoOverlayText)
		if !ok {
			t.Fatal("LookupExecutor(video_overlay_text) returned false")
		}
		videoPath := writeTrimFixtureVideo(t, "text-video.mp4")
		multilineFirst := "Line one " + strings.Repeat("alpha ", 16) + "\nLine two tail marker"
		secondItem := "Second subtitle\nSecond line marker"

		inputs := []mediajob.InputRef{
			{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a-v", BlobID: "b-v", Name: "text-video.mp4"},
		}
		opPlan, err := exec.Validate(inputs, mediajob.VideoOverlayTextParams{
			Items: []mediajob.VideoOverlayTextItem{
				{
					Text: multilineFirst, StartMS: 0, EndMS: 600,
					PositionXPermille: 500, PositionYPermille: 840, FontFamily: "",
					FontSizePct: 6, FontWeight: mediajob.OverlayWeightNormal,
					Color: mediajob.OverlayColorWhite, Backdrop: mediajob.OverlayBackdropOutline,
					OpacityPct: 100,
				},
				{
					Text: secondItem, StartMS: 600, EndMS: 1200,
					PositionXPermille: 160, PositionYPermille: 160, FontFamily: "",
					FontSizePct: 5, FontWeight: mediajob.OverlayWeightBold,
					Color: mediajob.OverlayColorAmber, Backdrop: mediajob.OverlayBackdropBox,
					OpacityPct: 90,
				},
			},
			SourceDurationMS: 1200,
			SourceVideoMIME:  "video/mp4",
		})
		if err != nil {
			t.Fatalf("Validate: %v", err)
		}
		var persisted mediajob.VideoOverlayTextParams
		if err := json.Unmarshal([]byte(opPlan.ParamsJSON), &persisted); err != nil {
			t.Fatalf("ParamsJSON invalid: %v", err)
		}
		if len(persisted.Items) != 2 ||
			persisted.Items[0].Text != multilineFirst ||
			persisted.Items[1].Text != secondItem {
			t.Fatalf("persisted subtitle items truncated or altered: %+v", persisted.Items)
		}

		if runtime.GOOS != "linux" {
			t.Skip("video_overlay_text BuildPlan/Execute requires Linux fontconfig/libass; non-Linux support is tracked in TODO.md")
		}
		frozen := []mediajob.FrozenInput{
			{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a-v", BlobID: "b-v", Name: "text-video.mp4", Path: videoPath},
		}
		workDir := t.TempDir()
		plan1, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFmpegPath: "ffmpeg", FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #1: %v", err)
		}
		assBytes, err := os.ReadFile(filepath.Join(workDir, "overlay.ass"))
		if err != nil {
			t.Fatalf("read generated overlay.ass: %v", err)
		}
		assText := string(assBytes)
		if !strings.Contains(assText, `Dialogue: 0,0:00:00.00,0:00:00.60,S0,,0,0,0,,{\an5\pos(32,40)}`) ||
			!strings.Contains(assText, `Dialogue: 1,0:00:00.60,0:00:01.20,S1,,0,0,0,,{\an5\pos(10,8)}`) ||
			!strings.Contains(assText, `\NLine two tail marker`) ||
			!strings.Contains(assText, `Second subtitle\NSecond line marker`) {
			t.Fatalf("overlay.ass missing full multi-line subtitles or exact \\an5\\pos coords:\n%s", assText)
		}
		plan2, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFmpegPath: "ffmpeg", FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #2: %v", err)
		}
		if !slices.Equal(plan1.Args, plan2.Args) || plan1.ArchiveSuffix != "-text" || plan1.OutputKind != "video" {
			t.Fatalf("plan mismatch: #1=%+v #2=%+v", plan1, plan2)
		}
		execPlan, stderr, err := exec.Execute(ctx, mediajob.ExecuteRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFmpegPath: "ffmpeg", FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("Execute: %v (stderr=%s)", err, stderr)
		}
		if info, err := os.Stat(execPlan.OutputPath); err != nil || info.Size() == 0 {
			t.Fatalf("output %s missing/empty: %v", execPlan.OutputPath, err)
		}
	})

	t.Run("video_overlay_watermark", func(t *testing.T) {
		t.Parallel()
		exec, ok := mediajob.LookupExecutor(mediajob.OperationVideoOverlayWatermark)
		if !ok {
			t.Fatal("LookupExecutor(video_overlay_watermark) returned false")
		}
		videoPath := writeTrimFixtureVideo(t, "wm-video.mp4")
		watermarkPath := writeTestPNGFile(t, "wm.png", 16, 12)

		inputs := []mediajob.InputRef{
			{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a-v", BlobID: "b-v", Name: "wm-video.mp4"},
			{SlotIndex: 1, Role: "watermark", Kind: "image", AssetID: "a-w", BlobID: "b-w", Name: "wm.png"},
		}
		opPlan, err := exec.Validate(inputs, mediajob.VideoWatermarkParams{
			ScalePct: 25, OpacityPct: 75,
			PositionXPermille: 900, PositionYPermille: 100,
			SourceDurationMS: 1200, SourceVideoMIME: "video/mp4",
			WatermarkWidth: 16, WatermarkHeight: 12, WatermarkMIME: " IMAGE/PNG ",
		})
		if err != nil {
			t.Fatalf("Validate: %v", err)
		}
		var persisted mediajob.VideoWatermarkParams
		if err := json.Unmarshal([]byte(opPlan.ParamsJSON), &persisted); err != nil {
			t.Fatalf("ParamsJSON invalid: %v", err)
		}
		if persisted.WatermarkMIME != "image/png" || persisted.ScalePct != 25 || persisted.PositionXPermille != 900 {
			t.Fatalf("persisted = %+v", persisted)
		}

		frozen := []mediajob.FrozenInput{
			{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a-v", BlobID: "b-v", Name: "wm-video.mp4", Path: videoPath},
			{SlotIndex: 1, Role: "watermark", Kind: "image", AssetID: "a-w", BlobID: "b-w", Name: "wm.png", Path: watermarkPath},
		}
		workDir := t.TempDir()
		plan1, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #1: %v", err)
		}
		plan2, err := exec.BuildPlan(ctx, mediajob.PlanRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("BuildPlan #2: %v", err)
		}
		if !slices.Equal(plan1.Args, plan2.Args) || plan1.ArchiveSuffix != "-watermark" || plan1.OutputKind != "video" {
			t.Fatalf("plan mismatch: #1=%+v #2=%+v", plan1, plan2)
		}
		execPlan, stderr, err := exec.Execute(ctx, mediajob.ExecuteRequest{
			Inputs: frozen, ParamsJSON: opPlan.ParamsJSON, WorkDir: workDir, FFmpegPath: "ffmpeg", FFprobePath: "ffprobe",
		})
		if err != nil {
			t.Fatalf("Execute: %v (stderr=%s)", err, stderr)
		}
		if info, err := os.Stat(execPlan.OutputPath); err != nil || info.Size() == 0 {
			t.Fatalf("output %s missing/empty: %v", execPlan.OutputPath, err)
		}
	})
}
