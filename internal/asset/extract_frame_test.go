package asset_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func videoFrameColor(t *testing.T, img image.Image) string {
	t.Helper()
	bounds := img.Bounds()
	r, g, b, _ := img.At(bounds.Min.X+bounds.Dx()/2, bounds.Min.Y+bounds.Dy()/2).RGBA()
	r8, g8, b8 := uint8(r>>8), uint8(g>>8), uint8(b>>8)
	switch {
	case r8 > 180 && g8 < 90 && b8 < 90:
		return "red"
	case b8 > 180 && r8 < 90 && g8 < 90:
		return "blue"
	case g8 > 180 && r8 < 90 && b8 < 90:
		return "lime"
	default:
		t.Fatalf("unexpected center pixel rgb(%d,%d,%d)", r8, g8, b8)
		return ""
	}
}

type extractedFrame struct {
	img      image.Image
	result   asset.VideoFrameExtractResult
	prepared *asset.PreparedMedia
	data     []byte
}

func extractTestFrame(t *testing.T, f *mediaFixture, source asset.Asset, mode asset.VideoFrameMode, timestampMS int64) extractedFrame {
	t.Helper()
	prepared, result, err := f.service.PrepareVideoFrameMedia(
		f.ctx, "project", source.BlobID, mode, timestampMS, source.DurationMS,
	)
	if err != nil {
		t.Fatalf("extract %s at %dms: %v", mode, timestampMS, err)
	}
	data, err := os.ReadFile(filepath.Join(f.media.Root(), filepath.FromSlash(prepared.Asset.RelativePath)))
	if err != nil {
		prepared.Release()
		t.Fatalf("read extracted frame: %v", err)
	}
	decoded, format, err := image.Decode(bytes.NewReader(data))
	if err != nil || format != "png" {
		prepared.Release()
		t.Fatalf("decode extracted frame format=%q err=%v", format, err)
	}
	if prepared.Asset.Kind != "image" || prepared.Asset.MIMEType != "image/png" || prepared.Blob.Kind != "image" {
		prepared.Release()
		t.Fatalf("prepared asset = %#v blob = %#v", prepared.Asset, prepared.Blob)
	}
	return extractedFrame{img: decoded, result: result, prepared: prepared, data: data}
}

func assertExtractedFrame(t *testing.T, frame extractedFrame, wantColor string, wantTimestampMS int64, wantW, wantH int) {
	t.Helper()
	defer frame.prepared.Release()
	if got := videoFrameColor(t, frame.img); got != wantColor {
		t.Fatalf("frame color = %s, want %s (bounds %v)", got, wantColor, frame.img.Bounds())
	}
	if frame.img.Bounds().Dx() != wantW || frame.img.Bounds().Dy() != wantH {
		t.Fatalf("frame size = %dx%d, want %dx%d", frame.img.Bounds().Dx(), frame.img.Bounds().Dy(), wantW, wantH)
	}
	if frame.result.TimestampMS != wantTimestampMS {
		t.Fatalf("timestamp_ms = %d, want %d", frame.result.TimestampMS, wantTimestampMS)
	}
	if _, err := png.Decode(bytes.NewReader(frame.data)); err != nil {
		t.Fatalf("extracted frame is not valid png: %v", err)
	}
}

func TestExtractVideoFrameModesAcrossContainers(t *testing.T) {
	t.Parallel()

	t.Run("mp4_two_frame_precision_and_png", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		path := filepath.Join(t.TempDir(), "two.mp4")
		runFFmpeg(t, "-y",
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
			"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=2:d=0.5",
			"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		source, err := f.service.ImportMediaFile(f.ctx, "project", path)
		if err != nil {
			t.Fatal(err)
		}
		if source.DurationMS != 1000 || source.Width != 64 || source.Height != 48 {
			t.Fatalf("source = %#v", source)
		}

		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeFirst, 0), "red", 0, 64, 48)
		// 250ms 处于 0ms 红帧与 500ms 蓝帧之间，必须取 PTS <= 250 的红帧而非下一帧
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 250), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 0), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 499), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 500), "blue", 500, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 750), "blue", 500, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 99999), "blue", 500, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeLast, 0), "blue", 500, 64, 48)
	})

	t.Run("webm_segments", func(t *testing.T) {
		if testing.Short() {
			t.Skip("skipping multi-container codec matrix in -short mode")
		}
		t.Parallel()
		f := openMediaFixture(t)
		path := filepath.Join(t.TempDir(), "two.webm")
		runFFmpeg(t, "-y",
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
			"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=2:d=0.5",
			"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map", "[v]", "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "30", path)
		source, err := f.service.ImportMediaFile(f.ctx, "project", path)
		if err != nil {
			t.Fatal(err)
		}
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeFirst, 0), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 250), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 750), "blue", 500, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeLast, 0), "blue", 500, 64, 48)
	})

	t.Run("vfr_mp4_uses_pts_intervals", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		path := filepath.Join(t.TempDir(), "vfr.mp4")
		runFFmpeg(t, "-y",
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=0.2",
			"-f", "lavfi", "-i", "color=c=lime:s=64x48:r=10:d=0.2",
			"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0,settb=1/1000,setpts='if(eq(N,0),0,if(eq(N,1),50,if(eq(N,2),400,900)))'[v]",
			"-map", "[v]", "-frames:v", "4", "-fps_mode", "passthrough", "-c:v", "mpeg4", path)
		source, err := f.service.ImportMediaFile(f.ctx, "project", path)
		if err != nil {
			t.Fatal(err)
		}
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeFirst, 0), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 250), "red", 100, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 500), "lime", 400, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 1000), "lime", 900, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeLast, 0), "lime", 900, 64, 48)
	})

	t.Run("long_offset_mp4_sseof_window_and_start_time", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		path := filepath.Join(t.TempDir(), "long-offset.mp4")
		runFFmpeg(t, "-y",
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=9.5",
			"-f", "lavfi", "-i", "color=c=lime:s=64x48:r=2:d=0.5",
			"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map", "[v]", "-c:v", "libx264", "-g", "4", "-keyint_min", "4",
			"-pix_fmt", "yuv420p", "-output_ts_offset", "5", path)
		source, err := f.service.ImportMediaFile(f.ctx, "project", path)
		if err != nil {
			t.Fatal(err)
		}
		if source.DurationMS < 9000 || source.DurationMS > 10500 {
			t.Fatalf("offset source duration = %d", source.DurationMS)
		}
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeFirst, 0), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 250), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 9499), "red", 9000, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 9500), "lime", 9500, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 99999), "lime", 9500, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeLast, 0), "lime", 9500, 64, 48)
	})

	t.Run("short_single_frame_mp4", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		path := filepath.Join(t.TempDir(), "single.mp4")
		runFFmpeg(t, "-y", "-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.25",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-frames:v", "1", path)
		source, err := f.service.ImportMediaFile(f.ctx, "project", path)
		if err != nil {
			t.Fatal(err)
		}
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeFirst, 0), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 5000), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeLast, 0), "red", 0, 64, 48)
	})

	t.Run("rotated_metadata", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		dir := t.TempDir()
		src := filepath.Join(dir, "base.mp4")
		runFFmpeg(t, "-y", "-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", src)
		rot := filepath.Join(dir, "rot.mp4")
		runFFmpeg(t, "-y", "-display_rotation:v:0", "90", "-i", src, "-c", "copy", rot)
		source, err := f.service.ImportMediaFile(f.ctx, "project", rot)
		if err != nil {
			t.Fatal(err)
		}
		if source.Width != 48 || source.Height != 64 {
			t.Fatalf("rotated source dims = %dx%d", source.Width, source.Height)
		}
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeFirst, 0), "red", 0, 48, 64)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 0), "red", 0, 48, 64)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeLast, 0), "red", 0, 48, 64)
	})

	t.Run("three_fps_nonzero_start_pts_exact_boundary", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		dir := t.TempDir()
		base := filepath.Join(dir, "three-fps-base.mp4")
		path := filepath.Join(dir, "three-fps-offset.mp4")
		// 3fps + time_base=1/12288 + start_pts=4096（ffprobe start_time 字符串会截断为 0.333333）
		// 帧时间：0ms(red), 333ms(red), 667ms(lime), 1000ms(blue)
		runFFmpeg(t, "-y",
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=3:d=1",
			"-f", "lavfi", "-i", "color=c=lime:s=64x48:r=3:d=1",
			"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=3:d=1",
			"-filter_complex", "[0:v]trim=end_frame=2[v0];[1:v]trim=end_frame=1[v1];[2:v]trim=end_frame=1[v2];[v0][v1][v2]concat=n=3:v=1:a=0,settb=1/12288,setpts=N*4096[v]",
			"-map", "[v]", "-fps_mode", "passthrough", "-c:v", "libx264", "-bf", "0", "-pix_fmt", "yuv420p",
			"-video_track_timescale", "12288", base)
		runFFmpeg(t, "-y", "-i", base, "-c", "copy", "-bsf:v", "setts=pts=PTS+4096:dts=DTS+4096", path)
		source, err := f.service.ImportMediaFile(f.ctx, "project", path)
		if err != nil {
			t.Fatal(err)
		}
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 666), "red", 333, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 667), "lime", 667, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 999), "lime", 667, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeCurrent, 1000), "blue", 1000, 64, 48)
	})

	t.Run("attached_pic_cover_skipped", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		path := filepath.Join(t.TempDir(), "cover.mp4")
		runFFmpeg(t, "-y",
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
			"-f", "lavfi", "-i", "color=c=lime:s=32x32",
			"-filter_complex", "[1:v]trim=end_frame=1,loop=loop=-1:size=1:start=0[v1]",
			"-map", "0:v", "-map", "[v1]", "-c:v:0", "libx264", "-pix_fmt:v:0", "yuv420p",
			"-c:v:1", "png", "-disposition:v:1", "attached_pic", "-shortest", path)
		source, err := f.service.ImportMediaFile(f.ctx, "project", path)
		if err != nil {
			t.Fatal(err)
		}
		if source.Width != 64 || source.Height != 48 {
			t.Fatalf("cover source dims = %dx%d", source.Width, source.Height)
		}
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeFirst, 0), "red", 0, 64, 48)
		assertExtractedFrame(t, extractTestFrame(t, f, source, asset.VideoFrameModeLast, 0), "red", 0, 64, 48)
	})
}

func listDirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	return names
}

// serial: 覆盖进程 TMPDIR 验证抽帧失败后系统临时工作目录零残留
func TestExtractVideoFrameFailuresLeaveNoResidue(t *testing.T) {
	f := openMediaFixture(t)
	dir := t.TempDir()
	src := filepath.Join(dir, "two.mp4")
	runFFmpeg(t, "-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", src)
	source, err := f.service.ImportMediaFile(f.ctx, "project", src)
	if err != nil {
		t.Fatal(err)
	}
	before := listDirNames(t, f.media.Root())

	workTemp := filepath.Join(dir, "work-tmp")
	if err := os.Mkdir(workTemp, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", workTemp)

	for _, tc := range []struct {
		name     string
		mode     asset.VideoFrameMode
		ts       int64
		wantCode string
	}{
		{"invalid mode", "bogus", 0, "invalid_video_frame_mode"},
		{"negative timestamp", asset.VideoFrameModeCurrent, -1, "invalid_video_frame_timestamp"},
	} {
		_, _, err := f.service.PrepareVideoFrameMedia(f.ctx, "project", source.BlobID, tc.mode, tc.ts, source.DurationMS)
		if err == nil {
			t.Fatalf("%s: succeeded", tc.name)
		}
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s: err = %v, want code %s", tc.name, err, tc.wantCode)
		}
	}

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := f.service.PrepareVideoFrameMedia(canceled, "project", source.BlobID, asset.VideoFrameModeFirst, 0, source.DurationMS); err == nil ||
		!errors.Is(err, context.Canceled) {
		t.Fatalf("canceled err = %v, want context.Canceled", err)
	} else if _, ok := platform.AsAppError(err); !ok {
		t.Fatal("canceled error is not structured")
	}

	expired, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Millisecond))
	defer cancelExpired()
	if _, _, err := f.service.PrepareVideoFrameMedia(expired, "project", source.BlobID, asset.VideoFrameModeLast, 0, source.DurationMS); err == nil ||
		!errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expired err = %v, want context.DeadlineExceeded", err)
	} else if _, ok := platform.AsAppError(err); !ok {
		t.Fatal("expired error is not structured")
	}

	imagePath := testkit.WritePNG(t, dir, "still.png", 4, 4)
	imageSource, err := f.service.ImportImageFile(f.ctx, "project", imagePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.service.PrepareVideoFrameMedia(f.ctx, "project", imageSource.BlobID, asset.VideoFrameModeFirst, 0, 1000); err == nil {
		t.Fatal("extracted frame from image blob")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_media_kind" {
		t.Fatalf("image blob err = %v", err)
	}

	// 损坏源视频仍须返回结构化错误且不遗留任何临时文件或产物
	managedVideo := filepath.Join(f.media.Root(), filepath.FromSlash(source.RelativePath))
	if err := os.WriteFile(managedVideo, []byte("not a valid mp4"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.service.PrepareVideoFrameMedia(f.ctx, "project", source.BlobID, asset.VideoFrameModeFirst, 0, source.DurationMS); err == nil ||
		!errors.Is(err, asset.ErrInvalidMedia) {
		t.Fatalf("corrupt video err = %v, want ErrInvalidMedia", err)
	}
	after := listDirNames(t, f.media.Root())
	expected := append([]string{}, before...)
	expected = append(expected, filepath.Base(imageSource.RelativePath))
	sort.Strings(expected)
	if len(after) != len(expected) {
		t.Fatalf("managed root entries after failures = %v, want %v", after, expected)
	}
	for index := range after {
		if after[index] != expected[index] {
			t.Fatalf("managed root entries after failures = %v, want %v", after, expected)
		}
	}
	if entries := listDirNames(t, workTemp); len(entries) != 0 {
		t.Fatalf("temporary frame workdirs leaked: %v", entries)
	}
}
