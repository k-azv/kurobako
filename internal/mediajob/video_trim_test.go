package mediajob_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	_ "image/png"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type probedOutput struct {
	width       int
	height      int
	hasAudio    bool
	hasRotation bool
}

func probeOutputFile(t *testing.T, path string) probedOutput {
	t.Helper()
	out, err := exec.Command("ffprobe", "-v", "error", "-show_streams", "-of", "json", path).Output()
	if err != nil {
		t.Fatalf("ffprobe %s: %v", path, err)
	}
	var parsed struct {
		Streams []struct {
			CodecType   string `json:"codec_type"`
			Width       int    `json:"width"`
			Height      int    `json:"height"`
			Disposition struct {
				AttachedPic int `json:"attached_pic"`
			} `json:"disposition"`
			SideData []struct {
				Rotation *float64 `json:"rotation"`
			} `json:"side_data_list"`
			Tags struct {
				Rotate string `json:"rotate"`
			} `json:"tags"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		t.Fatalf("parse ffprobe json: %v", err)
	}
	var res probedOutput
	for _, s := range parsed.Streams {
		if s.Disposition.AttachedPic == 1 {
			continue
		}
		if s.CodecType == "video" && res.width == 0 {
			res.width = s.Width
			res.height = s.Height
			if s.Tags.Rotate != "" && s.Tags.Rotate != "0" {
				res.hasRotation = true
			}
			for _, sd := range s.SideData {
				if sd.Rotation != nil && *sd.Rotation != 0 {
					res.hasRotation = true
				}
			}
		}
		if s.CodecType == "audio" {
			res.hasAudio = true
		}
	}
	return res
}

func firstFrameColor(t *testing.T, path string) string {
	t.Helper()
	out, err := exec.Command("ffmpeg", "-v", "error", "-i", path, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-").Output()
	if err != nil {
		t.Fatalf("extract first frame from %s: %v", path, err)
	}
	img, _, err := image.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatalf("decode first frame png: %v", err)
	}
	b := img.Bounds()
	r, g, bl, _ := img.At(b.Min.X+b.Dx()/2, b.Min.Y+b.Dy()/2).RGBA()
	r8, g8, b8 := uint8(r>>8), uint8(g>>8), uint8(bl>>8)
	switch {
	case r8 > 180 && g8 < 90 && b8 < 90:
		return "red"
	case b8 > 180 && r8 < 90 && g8 < 90:
		return "blue"
	default:
		t.Fatalf("unexpected center pixel rgb(%d,%d,%d)", r8, g8, b8)
		return ""
	}
}

func importTestVideo(t *testing.T, f *testFixture, projectID, path string) asset.Asset {
	t.Helper()
	rec, err := f.assets.ImportMediaFile(f.ctx, projectID, path)
	if err != nil {
		t.Fatalf("import %s: %v", path, err)
	}
	return rec
}

func enqueueTrim(f *testFixture, projectID string, src asset.Asset, startMS, endMS int64) (mediajob.JobSummary, error) {
	return f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      projectID,
		Operation:      mediajob.OperationVideoTrim,
		SourceNodeID:   "src-node",
		SourceNodeName: "Source Video",
		SourceNodeKind: "video",
		Inputs: []mediajob.InputRef{{
			SlotIndex: 0,
			Role:      "source",
			Kind:      "video",
			AssetID:   src.ID,
			BlobID:    src.BlobID,
			Name:      src.Name,
		}},
		Params: mediajob.VideoTrimParams{
			StartMS:          startMS,
			EndMS:            endMS,
			SourceDurationMS: src.DurationMS,
		},
	})
}

func TestVideoTrimValidationAndMissingFFprobe(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t, nil)
	baseReq := func(start, end, dur int64) mediajob.EnqueueRequest {
		return mediajob.EnqueueRequest{
			ProjectID:      "proj-val",
			Operation:      mediajob.OperationVideoTrim,
			SourceNodeID:   "n1",
			SourceNodeName: "Video",
			SourceNodeKind: "video",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a1", BlobID: "b1", Name: "clip.mp4"}},
			Params: mediajob.VideoTrimParams{
				StartMS:          start,
				EndMS:            end,
				SourceDurationMS: dur,
			},
		}
	}
	cases := []struct {
		name string
		req  mediajob.EnqueueRequest
		want string
	}{
		{"negative_start", baseReq(-1, 500, 1000), mediajob.CodeVideoTrimInvalidRange},
		{"end_equals_start", baseReq(500, 500, 1000), mediajob.CodeVideoTrimInvalidRange},
		{"end_exceeds_duration", baseReq(200, 1001, 1000), mediajob.CodeVideoTrimInvalidRange},
		{"too_short_clip", baseReq(200, 299, 1000), mediajob.CodeVideoTrimTooShort},
		{"too_short_source", baseReq(0, 50, 100), mediajob.CodeVideoTrimTooShort},
		{"full_range_unchanged", baseReq(0, 1000, 1000), mediajob.CodeVideoTrimFullRangeUnchanged},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var appErr *platform.AppError
			if _, err := f.service.Enqueue(tc.req); !errors.As(err, &appErr) || appErr.Code != tc.want {
				t.Fatalf("Enqueue err = %v, want %s", err, tc.want)
			}
		})
	}

	t.Run("missing_ffprobe_error_code", func(t *testing.T) {
		t.Parallel()
		fm := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFprobePath = filepath.Join(t.TempDir(), "nonexistent-ffprobe")
		})
		path := filepath.Join(t.TempDir(), "src.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, fm, "proj-noprobe", path)
		job, err := enqueueTrim(fm, "proj-noprobe", src, 0, 500)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, fm.service, "proj-noprobe", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeFFmpegNotFound {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeFFmpegNotFound)
		}
	})
}

func TestVideoTrimRealFFmpegCases(t *testing.T) {
	t.Parallel()

	t.Run("mp4_with_audio_frame_accurate", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "av.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1",
			"-f", "lavfi", "-i", "color=c=blue:s=128x96:r=10:d=1",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=2",
			"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map", "[v]", "-map", "2:a",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path,
		)
		src := importTestVideo(t, f, "proj-av", path)
		job, err := enqueueTrim(f, "proj-av", src, 1000, 1600)
		if err != nil {
			t.Fatalf("enqueueTrim: %v", err)
		}
		done := waitForJobTerminal(t, f.service, "proj-av", job.ID)
		if done.Status != mediajob.StatusSucceeded || done.Progress != 1 {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		if call.ArchiveSuffix != "-trim-00m01s000ms-00m01s600ms" || call.OutputKind != "video" {
			t.Fatalf("call = %#v", call)
		}
		var params mediajob.VideoTrimOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatalf("unmarshal params: %v", err)
		}
		if params.StartMS != 1000 || params.EndMS != 1600 || params.ClipDurationMS != 600 ||
			params.SourceDurationMS != src.DurationMS || params.SourceWidth != 128 || params.SourceHeight != 96 ||
			params.OutputWidth != 128 || params.OutputHeight != 96 || !params.HasAudio {
			t.Fatalf("params = %+v", params)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		probed := probeOutputFile(t, outPath)
		if probed.width != 128 || probed.height != 96 || !probed.hasAudio {
			t.Fatalf("probed = %+v", probed)
		}
		if color := firstFrameColor(t, outPath); color != "blue" {
			t.Fatalf("first frame color = %s, want blue", color)
		}
		if dur := call.PreparedMedia.Blob.DurationMS; dur < 500 || dur > 720 {
			t.Fatalf("output duration = %dms, want ~600ms", dur)
		}
	})

	t.Run("mp4_silent", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "silent.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, f, "proj-silent", path)
		job, err := enqueueTrim(f, "proj-silent", src, 300, 1100)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-silent", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		var params mediajob.VideoTrimOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatal(err)
		}
		if params.HasAudio {
			t.Fatalf("expected has_audio=false, got %+v", params)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		if probed := probeOutputFile(t, outPath); probed.hasAudio {
			t.Fatalf("expected silent output, got %+v", probed)
		}
	})

	for _, angle := range []struct {
		name     string
		value    string
		topColor string
		botColor string
	}{
		// 源画面左红右蓝 160x96：逆时针 90° 后上蓝下红，顺时针 90°（-90 / 270°）后上红下蓝
		{"rotated_90", "90", "blue", "red"},
		{"rotated_270", "-90", "red", "blue"},
	} {
		t.Run("mp4_"+angle.name, func(t *testing.T) {
			t.Parallel()
			f := newTestFixture(t, nil)
			path := filepath.Join(t.TempDir(), angle.name+".mp4")
			runFFmpegTest(t,
				"-f", "lavfi", "-i", "color=c=red:s=80x96:r=10:d=1.2",
				"-f", "lavfi", "-i", "color=c=blue:s=80x96:r=10:d=1.2",
				"-filter_complex", "[0:v][1:v]hstack=inputs=2[v]",
				"-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p",
				path,
			)
			// 通过输入侧 -display_rotation 写入 Display Matrix，避免编码器直接旋转像素
			rotPath := filepath.Join(t.TempDir(), angle.name+"-matrix.mp4")
			runFFmpegTest(t,
				"-display_rotation:v:0", angle.value,
				"-i", path,
				"-c", "copy",
				rotPath,
			)
			src := importTestVideo(t, f, "proj-"+angle.name, rotPath)
			if src.Width != 96 || src.Height != 160 {
				t.Fatalf("expected imported rotated display size 96x160, got %dx%d", src.Width, src.Height)
			}
			job, err := enqueueTrim(f, "proj-"+angle.name, src, 200, 1000)
			if err != nil {
				t.Fatal(err)
			}
			done := waitForJobTerminal(t, f.service, "proj-"+angle.name, job.ID)
			if done.Status != mediajob.StatusSucceeded {
				t.Fatalf("done = %#v", done)
			}
			f.committer.mu.Lock()
			call := f.committer.calls[0]
			f.committer.mu.Unlock()
			var params mediajob.VideoTrimOutputParams
			if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
				t.Fatal(err)
			}
			if params.SourceWidth != 96 || params.SourceHeight != 160 || params.OutputWidth != 96 || params.OutputHeight != 160 {
				t.Fatalf("params = %+v, want 96x160 source and output", params)
			}
			outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
			probed := probeOutputFile(t, outPath)
			if probed.width != 96 || probed.height != 160 || probed.hasRotation {
				t.Fatalf("probed = %+v, want upright 96x160 without rotation matrix", probed)
			}
			framePNG, err := exec.Command("ffmpeg", "-v", "error", "-i", outPath, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-").Output()
			if err != nil {
				t.Fatalf("extract rotated frame: %v", err)
			}
			img, _, err := image.Decode(bytes.NewReader(framePNG))
			if err != nil {
				t.Fatalf("decode rotated frame: %v", err)
			}
			classify := func(x, y int) string {
				r, g, bl, _ := img.At(x, y).RGBA()
				switch {
				case uint8(r>>8) > 180 && uint8(g>>8) < 90 && uint8(bl>>8) < 90:
					return "red"
				case uint8(bl>>8) > 180 && uint8(r>>8) < 90 && uint8(g>>8) < 90:
					return "blue"
				default:
					t.Fatalf("unexpected pixel at (%d,%d): rgb(%d,%d,%d)", x, y, uint8(r>>8), uint8(g>>8), uint8(bl>>8))
					return ""
				}
			}
			if gotTop := classify(48, 24); gotTop != angle.topColor {
				t.Fatalf("top pixel = %s, want %s", gotTop, angle.topColor)
			}
			if gotBot := classify(48, 136); gotBot != angle.botColor {
				t.Fatalf("bottom pixel = %s, want %s", gotBot, angle.botColor)
			}
		})
	}

	t.Run("mp4_with_attached_pic_skips_cover", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		coverPath := testkit.WritePNG(t, "", "cover.png", 32, 32)
		path := filepath.Join(t.TempDir(), "cover.mp4")
		runFFmpegTest(t,
			"-i", coverPath,
			"-f", "lavfi", "-i", "color=c=blue:s=128x96:r=10:d=1.2",
			"-map", "0:v", "-map", "1:v",
			"-c:v:0", "png", "-disposition:v:0", "attached_pic",
			"-c:v:1", "libx264", "-pix_fmt", "yuv420p",
			path,
		)
		src := importTestVideo(t, f, "proj-cover", path)
		job, err := enqueueTrim(f, "proj-cover", src, 200, 900)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-cover", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		if color := firstFrameColor(t, outPath); color != "blue" {
			t.Fatalf("first frame color = %s, want blue (not cover)", color)
		}
	})

	t.Run("webm_odd_dimensions_321x241_padded_to_even", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "odd.webm")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=blue:s=321x241:r=10:d=1.2",
			"-f", "lavfi", "-i", "sine=frequency=520:duration=1.2",
			"-c:v", "libvpx", "-b:v", "200k", "-c:a", "libopus",
			path,
		)
		src := importTestVideo(t, f, "proj-webm", path)
		if src.Width != 321 || src.Height != 241 {
			t.Fatalf("imported webm size = %dx%d, want 321x241", src.Width, src.Height)
		}
		job, err := enqueueTrim(f, "proj-webm", src, 200, 1000)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-webm", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		var params mediajob.VideoTrimOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatal(err)
		}
		if params.SourceWidth != 321 || params.SourceHeight != 241 ||
			params.OutputWidth != 322 || params.OutputHeight != 242 || !params.HasAudio {
			t.Fatalf("params = %+v, want 321x241 -> 322x242 with audio", params)
		}
		if call.PreparedMedia.Blob.MIMEType != "video/mp4" || call.PreparedMedia.Blob.Width != 322 || call.PreparedMedia.Blob.Height != 242 {
			t.Fatalf("blob = %#v, want mp4 322x242", call.PreparedMedia.Blob)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		probed := probeOutputFile(t, outPath)
		if probed.width != 322 || probed.height != 242 || !probed.hasAudio {
			t.Fatalf("probed = %+v, want 322x242 with audio", probed)
		}
	})

	t.Run("truncated_mp4_rejects_short_output", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		fullPath := filepath.Join(t.TempDir(), "full.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10:duration=4",
			"-c:v", "libx264", "-g", "10", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
			fullPath,
		)
		raw, err := os.ReadFile(fullPath)
		if err != nil {
			t.Fatal(err)
		}
		src := importTestVideo(t, f, "proj-trunc", fullPath)
		if src.DurationMS < 3500 {
			t.Fatalf("expected header duration >= 3500ms, got %dms", src.DurationMS)
		}
		blobPath, err := f.assets.ResolveBlobPath(f.ctx, src.BlobID)
		if err != nil {
			t.Fatal(err)
		}
		// 保留完整 moov 头但截断 mdat，模拟 FFmpeg 提前 EOF 仍退出 0 并产出残缺短片的损坏源
		if err := os.WriteFile(blobPath, raw[:len(raw)*35/100], 0o600); err != nil {
			t.Fatal(err)
		}
		baselineFiles := countRegularFiles(t, f.media.Root())
		job, err := enqueueTrim(f, "proj-trunc", src, 0, src.DurationMS-500)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-trunc", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeLocalTranscodeFailed {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeLocalTranscodeFailed)
		}
		f.committer.mu.Lock()
		callCount := len(f.committer.calls)
		f.committer.mu.Unlock()
		if callCount != 0 {
			t.Fatalf("expected 0 commit calls for truncated source, got %d", callCount)
		}
		if after := countRegularFiles(t, f.media.Root()); after != baselineFiles {
			t.Fatalf("managed media files = %d, want %d (leaked partial output)", after, baselineFiles)
		}
		if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})

	t.Run("truncated_30fps_two_frames_rejects_300ms_trim", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		fullPath := filepath.Join(t.TempDir(), "full30.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "testsrc2=size=160x120:rate=30:duration=4",
			"-c:v", "libx264", "-bf", "0", "-g", "30", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
			fullPath,
		)
		raw, err := os.ReadFile(fullPath)
		if err != nil {
			t.Fatal(err)
		}
		pktOut, err := exec.Command("ffprobe", "-v", "error", "-select_streams", "v:0",
			"-show_packets", "-show_entries", "packet=pos,size", "-of", "json", fullPath).Output()
		if err != nil {
			t.Fatalf("ffprobe packets: %v", err)
		}
		var parsed struct {
			Packets []struct {
				Pos  string `json:"pos"`
				Size string `json:"size"`
			} `json:"packets"`
		}
		if err := json.Unmarshal(pktOut, &parsed); err != nil {
			t.Fatalf("parse ffprobe packets: %v", err)
		}
		if len(parsed.Packets) < 2 {
			t.Fatalf("expected at least 2 packets, got %d", len(parsed.Packets))
		}
		type pktSpan struct{ pos, size int }
		spans := make([]pktSpan, 0, len(parsed.Packets))
		for _, p := range parsed.Packets {
			pos, err := strconv.Atoi(p.Pos)
			if err != nil {
				t.Fatalf("parse packet pos %q: %v", p.Pos, err)
			}
			size, err := strconv.Atoi(p.Size)
			if err != nil {
				t.Fatalf("parse packet size %q: %v", p.Size, err)
			}
			spans = append(spans, pktSpan{pos: pos, size: size})
		}
		sort.Slice(spans, func(i, j int) bool { return spans[i].pos < spans[j].pos })
		// 在无 B 帧 30fps 视频的第 2 个完整包边界处截断，FFmpeg 即使启用 -xerror 仍返回 0 并产出 66.667ms（2 帧）
		cut := spans[1].pos + spans[1].size

		src := importTestVideo(t, f, "proj-trunc-30fps", fullPath)
		if src.DurationMS < 3500 {
			t.Fatalf("expected header duration >= 3500ms, got %dms", src.DurationMS)
		}
		blobPath, err := f.assets.ResolveBlobPath(f.ctx, src.BlobID)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(blobPath, raw[:cut], 0o600); err != nil {
			t.Fatal(err)
		}
		baselineFiles := countRegularFiles(t, f.media.Root())
		job, err := enqueueTrim(f, "proj-trunc-30fps", src, 0, 300)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-trunc-30fps", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeLocalTranscodeFailed {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeLocalTranscodeFailed)
		}
		f.committer.mu.Lock()
		callCount := len(f.committer.calls)
		f.committer.mu.Unlock()
		if callCount != 0 {
			t.Fatalf("expected 0 commit calls for 2-frame truncated source, got %d", callCount)
		}
		if after := countRegularFiles(t, f.media.Root()); after != baselineFiles {
			t.Fatalf("managed media files = %d, want %d (leaked partial output)", after, baselineFiles)
		}
		if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})

	t.Run("min_100ms_trim_30fps_succeeds", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "short30.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=128x96:r=30:d=1",
			"-c:v", "libx264", "-pix_fmt", "yuv420p",
			path,
		)
		src := importTestVideo(t, f, "proj-min100", path)
		job, err := enqueueTrim(f, "proj-min100", src, 50, 150)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-min100", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		var params mediajob.VideoTrimOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatal(err)
		}
		if params.ClipDurationMS != 100 || call.PreparedMedia.Asset.DurationMS < 50 {
			t.Fatalf("params = %+v, output duration = %dms", params, call.PreparedMedia.Asset.DurationMS)
		}
	})
}
