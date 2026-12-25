package mediajob_test

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"image"
	_ "image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func enqueueVideoSpeed(
	f *testFixture,
	projectID string,
	src asset.Asset,
	mode string,
	speedPercent int,
	audioMode string,
) (mediajob.JobSummary, error) {
	return f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      projectID,
		Operation:      mediajob.OperationVideoSpeed,
		SourceNodeID:   "src-video-node",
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
		Params: mediajob.VideoSpeedParams{
			Mode:             mode,
			SpeedPercent:     speedPercent,
			AudioMode:        audioMode,
			SourceDurationMS: src.DurationMS,
		},
	})
}

func TestVideoSpeedValidationAndBudgets(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t, nil)
	baseReq := func(mode string, speedPct int, audioMode string, durMS int64) mediajob.EnqueueRequest {
		return mediajob.EnqueueRequest{
			ProjectID:      "proj-speed-val",
			Operation:      mediajob.OperationVideoSpeed,
			SourceNodeID:   "n1",
			SourceNodeName: "Video",
			SourceNodeKind: "video",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a1", BlobID: "b1", Name: "clip.mp4"}},
			Params: mediajob.VideoSpeedParams{
				Mode:             mode,
				SpeedPercent:     speedPct,
				AudioMode:        audioMode,
				SourceDurationMS: durMS,
			},
		}
	}
	cases := []struct {
		name string
		req  mediajob.EnqueueRequest
		want string
	}{
		{"invalid_mode", baseReq("boomerang", 100, mediajob.VideoSpeedAudioModeSync, 1000), mediajob.CodeVideoSpeedInvalidParams},
		{"invalid_audio_mode", baseReq(mediajob.VideoSpeedModeReverse, 100, "pitch", 1000), mediajob.CodeVideoSpeedInvalidParams},
		{"speed_below_min", baseReq(mediajob.VideoSpeedModeNormal, 24, mediajob.VideoSpeedAudioModeSync, 1000), mediajob.CodeVideoSpeedInvalidParams},
		{"speed_above_max", baseReq(mediajob.VideoSpeedModeNormal, 401, mediajob.VideoSpeedAudioModeSync, 1000), mediajob.CodeVideoSpeedInvalidParams},
		{"zero_duration", baseReq(mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync, 0), mediajob.CodeVideoSpeedInvalidParams},
		{"negative_duration", baseReq(mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync, -100), mediajob.CodeVideoSpeedInvalidParams},
		{"normal_100_sync_unchanged", baseReq(mediajob.VideoSpeedModeNormal, 100, mediajob.VideoSpeedAudioModeSync, 1000), mediajob.CodeVideoSpeedUnchanged},
		{"normal_100_mute_unchanged", baseReq(mediajob.VideoSpeedModeNormal, 100, mediajob.VideoSpeedAudioModeMute, 1000), mediajob.CodeVideoSpeedUnchanged},
		{"reverse_over_60s", baseReq(mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync, 60_001), mediajob.CodeVideoSpeedReverseTooLong},
		{"ping_pong_over_60s", baseReq(mediajob.VideoSpeedModePingPong, 150, mediajob.VideoSpeedAudioModeSync, 60_001), mediajob.CodeVideoSpeedReverseTooLong},
		{"normal_output_too_short", baseReq(mediajob.VideoSpeedModeNormal, 400, mediajob.VideoSpeedAudioModeSync, 396), mediajob.CodeVideoSpeedOutputTooShort},
		{"reverse_output_too_short", baseReq(mediajob.VideoSpeedModeReverse, 400, mediajob.VideoSpeedAudioModeSync, 396), mediajob.CodeVideoSpeedOutputTooShort},
		{"ping_pong_output_too_short", baseReq(mediajob.VideoSpeedModePingPong, 400, mediajob.VideoSpeedAudioModeSync, 196), mediajob.CodeVideoSpeedOutputTooShort},
		{"wrong_input_kind", mediajob.EnqueueRequest{
			ProjectID: "proj-speed-val", Operation: mediajob.OperationVideoSpeed,
			SourceNodeID: "n1", SourceNodeName: "Audio", SourceNodeKind: "audio",
			Inputs: []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: "a1", BlobID: "b1", Name: "voice.wav"}},
			Params: mediajob.VideoSpeedParams{Mode: mediajob.VideoSpeedModeReverse, SpeedPercent: 100, AudioMode: mediajob.VideoSpeedAudioModeSync, SourceDurationMS: 1000},
		}, mediajob.CodeLocalTranscodeFailed},
		{"wrong_input_role", mediajob.EnqueueRequest{
			ProjectID: "proj-speed-val", Operation: mediajob.OperationVideoSpeed,
			SourceNodeID: "n1", SourceNodeName: "Video", SourceNodeKind: "video",
			Inputs: []mediajob.InputRef{{SlotIndex: 0, Role: "reference", Kind: "video", AssetID: "a1", BlobID: "b1", Name: "clip.mp4"}},
			Params: mediajob.VideoSpeedParams{Mode: mediajob.VideoSpeedModeReverse, SpeedPercent: 100, AudioMode: mediajob.VideoSpeedAudioModeSync, SourceDurationMS: 1000},
		}, mediajob.CodeLocalTranscodeFailed},
		{"multiple_inputs", mediajob.EnqueueRequest{
			ProjectID: "proj-speed-val", Operation: mediajob.OperationVideoSpeed,
			SourceNodeID: "n1", SourceNodeName: "Video", SourceNodeKind: "video",
			Inputs: []mediajob.InputRef{
				{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a1", BlobID: "b1", Name: "c1.mp4"},
				{SlotIndex: 1, Role: "source", Kind: "video", AssetID: "a2", BlobID: "b2", Name: "c2.mp4"},
			},
			Params: mediajob.VideoSpeedParams{Mode: mediajob.VideoSpeedModeReverse, SpeedPercent: 100, AudioMode: mediajob.VideoSpeedAudioModeSync, SourceDurationMS: 1000},
		}, mediajob.CodeLocalTranscodeFailed},
		{"missing_params", mediajob.EnqueueRequest{
			ProjectID: "proj-speed-val", Operation: mediajob.OperationVideoSpeed,
			SourceNodeID: "n1", SourceNodeName: "Video", SourceNodeKind: "video",
			Inputs: []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a1", BlobID: "b1", Name: "clip.mp4"}},
		}, mediajob.CodeLocalTranscodeFailed},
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

	t.Run("normal_over_60s_and_reverse_100_enqueue", func(t *testing.T) {
		t.Parallel()
		fx := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFprobePath = filepath.Join(t.TempDir(), "nonexistent-ffprobe")
		})
		for _, tc := range []struct {
			mode string
			pct  int
			dur  int64
		}{
			{mediajob.VideoSpeedModeNormal, 200, 65_000},
			{mediajob.VideoSpeedModeReverse, 100, 60_000},
			{mediajob.VideoSpeedModePingPong, 100, 60_000},
		} {
			job, err := fx.service.Enqueue(mediajob.EnqueueRequest{
				ProjectID:      "proj-allow",
				Operation:      mediajob.OperationVideoSpeed,
				SourceNodeID:   "n1",
				SourceNodeName: "Video",
				SourceNodeKind: "video",
				Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a1", BlobID: "b1", Name: "clip.mp4"}},
				Params: mediajob.VideoSpeedParams{
					Mode:             tc.mode,
					SpeedPercent:     tc.pct,
					AudioMode:        mediajob.VideoSpeedAudioModeSync,
					SourceDurationMS: tc.dur,
				},
			})
			if err != nil {
				t.Fatalf("expected enqueue allowed for %+v, got %v", tc, err)
			}
			_ = waitForJobTerminal(t, fx.service, "proj-allow", job.ID)
		}
	})

	t.Run("missing_ffprobe_error_code", func(t *testing.T) {
		t.Parallel()
		fm := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFprobePath = filepath.Join(t.TempDir(), "nonexistent-ffprobe")
		})
		path := filepath.Join(t.TempDir(), "src.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, fm, "proj-speed-noprobe", path)
		job, err := enqueueVideoSpeed(fm, "proj-speed-noprobe", src, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, fm.service, "proj-speed-noprobe", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeFFmpegNotFound {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeFFmpegNotFound)
		}
	})

	t.Run("prepare_rechecks_output_too_short_on_shorter_video_stream", func(t *testing.T) {
		t.Parallel()
		fm := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "short-v-long-a.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=25:d=0.3",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=0.6",
			"-map", "0:v", "-map", "1:a",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			path,
		)
		src := importTestVideo(t, fm, "proj-short-v", path)
		if src.DurationMS < 500 {
			t.Fatalf("expected container duration >= 500ms, got %dms", src.DurationMS)
		}
		// Validate 按容器时长 >= 500ms 计算 4× 得 >= 125ms 放行，Prepare 按视频流 300ms 计算 4× 得 75ms < 100ms 拦截
		job, err := enqueueVideoSpeed(fm, "proj-short-v", src, mediajob.VideoSpeedModeNormal, 400, mediajob.VideoSpeedAudioModeSync)
		if err != nil {
			t.Fatalf("expected Validate to accept container duration, got %v", err)
		}
		done := waitForJobTerminal(t, fm.service, "proj-short-v", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeVideoSpeedOutputTooShort {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeVideoSpeedOutputTooShort)
		}
		if entries, err := os.ReadDir(fm.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})

	t.Run("prepare_rechecks_reverse_60s_ceiling_on_video_stream", func(t *testing.T) {
		t.Parallel()
		fm := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "long-v-61s.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=black:s=16x16:r=1:d=61",
			"-c:v", "libx264", "-preset", "ultrafast", "-crf", "51", "-pix_fmt", "yuv420p",
			path,
		)
		src := importTestVideo(t, fm, "proj-long-v", path)
		// 模拟入队时长被记录为 59s（如异常容器元数据）但视频流实际为 61s，Prepare 复核必须拦截
		job, err := fm.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-long-v",
			Operation:      mediajob.OperationVideoSpeed,
			SourceNodeID:   "src-node",
			SourceNodeName: "Source Video",
			SourceNodeKind: "video",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "video", AssetID: src.ID, BlobID: src.BlobID, Name: src.Name}},
			Params: mediajob.VideoSpeedParams{
				Mode:             mediajob.VideoSpeedModeReverse,
				SpeedPercent:     100,
				AudioMode:        mediajob.VideoSpeedAudioModeMute,
				SourceDurationMS: 59_000,
			},
		})
		if err != nil {
			t.Fatalf("expected enqueue with 59s recorded duration, got %v", err)
		}
		done := waitForJobTerminal(t, fm.service, "proj-long-v", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeVideoSpeedReverseTooLong {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeVideoSpeedReverseTooLong)
		}
	})

	t.Run("prepare_enforces_2gib_reverse_frame_buffer_budget", func(t *testing.T) {
		t.Parallel()
		fm := newTestFixture(t, nil)
		// 3840*2160*1.5*60*3 = 2,239,488,000 bytes > 2 GiB (2,147,483,648)
		path := filepath.Join(t.TempDir(), "uhd-60fps.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=black:s=3840x2160:r=60:d=3",
			"-c:v", "libx264", "-preset", "ultrafast", "-crf", "51", "-pix_fmt", "yuv420p",
			path,
		)
		src := importTestVideo(t, fm, "proj-mem", path)
		for _, mode := range []string{mediajob.VideoSpeedModeReverse, mediajob.VideoSpeedModePingPong} {
			job, err := enqueueVideoSpeed(fm, "proj-mem", src, mode, 100, mediajob.VideoSpeedAudioModeMute)
			if err != nil {
				t.Fatalf("enqueue %s: %v", mode, err)
			}
			done := waitForJobTerminal(t, fm.service, "proj-mem", job.ID)
			if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeVideoSpeedReverseMemoryLimit {
				t.Fatalf("%s done = %#v, want failed(%s)", mode, done, mediajob.CodeVideoSpeedReverseMemoryLimit)
			}
		}
		if entries, err := os.ReadDir(fm.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
		// normal 模式下确认 JSON 字段结构无误（仅检查无需缓冲限制；不真正跑 4K 转码，以假 ffmpeg 秒返回只验未命中内存预算）
		normalFx := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = filepath.Join(t.TempDir(), "missing-ffmpeg")
		})
		src2 := importTestVideo(t, normalFx, "proj-mem-normal", path)
		job, err := enqueueVideoSpeed(normalFx, "proj-mem-normal", src2, mediajob.VideoSpeedModeNormal, 200, mediajob.VideoSpeedAudioModeMute)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, normalFx.service, "proj-mem-normal", job.ID)
		if done.ErrorCode != mediajob.CodeFFmpegNotFound {
			t.Fatalf("normal 4K60 job = %#v, want ffmpeg_not_found (must bypass reverse memory limit)", done)
		}
	})
}

func frameColorAtMS(t *testing.T, path string, timeMS int64) string {
	t.Helper()
	out, err := exec.Command(
		"ffmpeg", "-v", "error",
		"-ss", strconv.FormatFloat(float64(timeMS)/1000.0, 'f', 3, 64),
		"-i", path,
		"-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-",
	).Output()
	if err != nil {
		t.Fatalf("extract frame at %dms from %s: %v", timeMS, path, err)
	}
	img, _, err := image.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatalf("decode frame png at %dms: %v", timeMS, err)
	}
	b := img.Bounds()
	r, g, bl, _ := img.At(b.Min.X+b.Dx()/2, b.Min.Y+b.Dy()/2).RGBA()
	r8, g8, b8 := uint8(r>>8), uint8(g>>8), uint8(bl>>8)
	switch {
	case r8 > 180 && g8 < 90 && b8 < 90:
		return "red"
	case g8 > 100 && r8 < 90 && b8 < 90:
		return "green"
	case b8 > 180 && r8 < 90 && g8 < 90:
		return "blue"
	default:
		t.Fatalf("unexpected pixel at %dms: rgb(%d,%d,%d)", timeMS, r8, g8, b8)
		return ""
	}
}

func probeVideoSpeedFPSAndStart(t *testing.T, path string) (fps float64, videoDurMS, audioStartMS, videoStartMS int64, hasAudio bool) {
	t.Helper()
	out, err := exec.Command("ffprobe", "-v", "error", "-show_streams", "-of", "json", path).Output()
	if err != nil {
		t.Fatalf("ffprobe %s: %v", path, err)
	}
	var parsed struct {
		Streams []struct {
			CodecType    string `json:"codec_type"`
			AvgFrameRate string `json:"avg_frame_rate"`
			StartTime    string `json:"start_time"`
			Duration     string `json:"duration"`
			Disposition  struct {
				AttachedPic int `json:"attached_pic"`
			} `json:"disposition"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		t.Fatalf("parse ffprobe json: %v", err)
	}
	parseFrac := func(raw string) float64 {
		n, d, ok := strings.Cut(raw, "/")
		if !ok {
			v, _ := strconv.ParseFloat(raw, 64)
			return v
		}
		nf, _ := strconv.ParseFloat(n, 64)
		df, _ := strconv.ParseFloat(d, 64)
		if df <= 0 {
			return 0
		}
		return nf / df
	}
	parseMS := func(raw string) int64 {
		v, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
			return 0
		}
		return int64(math.Round(v * 1000))
	}
	for _, s := range parsed.Streams {
		if s.Disposition.AttachedPic == 1 {
			continue
		}
		if s.CodecType == "video" && fps == 0 {
			fps = parseFrac(s.AvgFrameRate)
			videoDurMS = parseMS(s.Duration)
			videoStartMS = parseMS(s.StartTime)
		}
		if s.CodecType == "audio" && !hasAudio {
			hasAudio = true
			audioStartMS = parseMS(s.StartTime)
		}
	}
	return fps, videoDurMS, audioStartMS, videoStartMS, hasAudio
}

func dominantToneFreq(t *testing.T, path string, startMS, durationMS int64, candidates []float64) float64 {
	t.Helper()
	const sampleRate = 16000
	pcm, err := exec.Command("ffmpeg", "-v", "error",
		"-i", path, "-vn", "-ac", "1", "-ar", strconv.Itoa(sampleRate),
		"-f", "f32le", "-").Output()
	if err != nil {
		t.Fatalf("decode pcm %s: %v", path, err)
	}
	totalSamples := len(pcm) / 4
	start := int(startMS * sampleRate / 1000)
	count := int(durationMS * sampleRate / 1000)
	if start < 0 || count <= 0 || start+count > totalSamples {
		t.Fatalf("tone window [%d,%d) out of range (totalMS=%d)", startMS, startMS+durationMS, totalSamples*1000/sampleRate)
	}
	var bestFreq float64
	bestMag := -1.0
	for _, freq := range candidates {
		var re, im float64
		omega := 2 * math.Pi * freq / sampleRate
		for i := range count {
			bits := binary.LittleEndian.Uint32(pcm[(start+i)*4 : (start+i+1)*4])
			s := float64(math.Float32frombits(bits))
			angle := omega * float64(i)
			re += s * math.Cos(angle)
			im += s * math.Sin(angle)
		}
		mag := re*re + im*im
		if mag > bestMag {
			bestMag = mag
			bestFreq = freq
		}
	}
	return bestFreq
}

func probeVideoFrameTimestamps(t *testing.T, path string) []float64 {
	t.Helper()
	out, err := exec.Command("ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames",
		"-show_entries", "frame=best_effort_timestamp_time", "-of", "json", path).Output()
	if err != nil {
		t.Fatalf("ffprobe -show_frames %s: %v", path, err)
	}
	var parsed struct {
		Frames []struct {
			Timestamp string `json:"best_effort_timestamp_time"`
		} `json:"frames"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		t.Fatalf("parse ffprobe frames json: %v", err)
	}
	timestamps := make([]float64, 0, len(parsed.Frames))
	for _, frame := range parsed.Frames {
		ts, err := strconv.ParseFloat(strings.TrimSpace(frame.Timestamp), 64)
		if err != nil || math.IsNaN(ts) || math.IsInf(ts, 0) {
			t.Fatalf("invalid frame timestamp %q in %s", frame.Timestamp, path)
		}
		timestamps = append(timestamps, ts)
	}
	return timestamps
}

func assertUniformCFRFrameIntervals(t *testing.T, path string, expectedFPS float64) {
	t.Helper()
	ts := probeVideoFrameTimestamps(t, path)
	if len(ts) < 2 {
		t.Fatalf("expected >= 2 video frames in %s, got %d", path, len(ts))
	}
	wantDelta := 1.0 / expectedFPS
	for i := 1; i < len(ts); i++ {
		if delta := ts[i] - ts[i-1]; math.Abs(delta-wantDelta) > 0.005 {
			t.Fatalf("non-CFR interval at frame %d in %s: %.6fs (want %.6fs ± 0.005s)", i, path, delta, wantDelta)
		}
	}
}

func writeRGBToneVideo(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "rgb-tone.mp4")
	runFFmpegTest(t,
		"-f", "lavfi", "-i", "color=c=red:s=128x96:r=20:d=0.5",
		"-f", "lavfi", "-i", "color=c=green:s=128x96:r=20:d=0.5",
		"-f", "lavfi", "-i", "color=c=blue:s=128x96:r=20:d=0.5",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=0.5",
		"-f", "lavfi", "-i", "sine=frequency=880:duration=0.5",
		"-f", "lavfi", "-i", "sine=frequency=1320:duration=0.5",
		"-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a][4:a][5:a]concat=n=3:v=0:a=1[a]",
		"-map", "[v]", "-map", "[a]",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
		path,
	)
	return path
}

func runVideoSpeedOK(
	t *testing.T,
	f *testFixture,
	projectID string,
	src asset.Asset,
	mode string,
	speedPercent int,
	audioMode string,
) (mediajob.CommitDerivedOutputRequest, mediajob.VideoSpeedOutputParams, string) {
	t.Helper()
	job, err := enqueueVideoSpeed(f, projectID, src, mode, speedPercent, audioMode)
	if err != nil {
		t.Fatalf("enqueue %s %d%% %s: %v", mode, speedPercent, audioMode, err)
	}
	if done := waitForJobTerminal(t, f.service, projectID, job.ID); done.Status != mediajob.StatusSucceeded || done.Progress != 1 {
		t.Fatalf("%s %d%% %s done = %#v", mode, speedPercent, audioMode, done)
	}
	f.committer.mu.Lock()
	call := f.committer.calls[len(f.committer.calls)-1]
	f.committer.mu.Unlock()
	var params mediajob.VideoSpeedOutputParams
	if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
		t.Fatalf("unmarshal VideoSpeedOutputParams: %v", err)
	}
	outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
	return call, params, outPath
}

func TestVideoSpeedRealFFmpegCases(t *testing.T) {
	t.Parallel()
	tones := []float64{440, 880, 1320}

	t.Run("normal_025x_2x_4x_keep_color_and_tone_order", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		src := importTestVideo(t, f, "proj-norm", writeRGBToneVideo(t))
		for _, tc := range []struct {
			pct        int
			wantSuffix string
			wantDurMS  int64
		}{
			{25, "-speed-25pct", 6000},
			{200, "-speed-200pct", 750},
			{400, "-speed-400pct", 375},
		} {
			call, params, outPath := runVideoSpeedOK(t, f, "proj-norm", src, mediajob.VideoSpeedModeNormal, tc.pct, mediajob.VideoSpeedAudioModeSync)
			if call.ArchiveSuffix != tc.wantSuffix || call.OutputKind != "video" ||
				params.Mode != mediajob.VideoSpeedModeNormal || params.SpeedPercent != tc.pct ||
				params.AudioMode != mediajob.VideoSpeedAudioModeSync || !params.HasAudio ||
				params.SourceWidth != 128 || params.SourceHeight != 96 ||
				params.OutputWidth != 128 || params.OutputHeight != 96 {
				t.Fatalf("%d%% call=%q params=%+v", tc.pct, call.ArchiveSuffix, params)
			}
			dur := params.OutputDurationMS
			if math.Abs(float64(dur-tc.wantDurMS)) > 200 {
				t.Fatalf("%d%% dur = %dms, want ~%dms", tc.pct, dur, tc.wantDurMS)
			}
			if got := []string{
				frameColorAtMS(t, outPath, dur/6),
				frameColorAtMS(t, outPath, dur/2),
				frameColorAtMS(t, outPath, dur*5/6),
			}; got[0] != "red" || got[1] != "green" || got[2] != "blue" {
				t.Fatalf("%d%% colors = %v, want [red green blue]", tc.pct, got)
			}
			headTone := dominantToneFreq(t, outPath, dur/12, dur/6, tones)
			tailTone := dominantToneFreq(t, outPath, dur*3/4, dur/6, tones)
			if headTone != 440 || tailTone != 1320 {
				t.Fatalf("%d%% tones head=%.0f tail=%.0f, want 440/1320", tc.pct, headTone, tailTone)
			}
			assertUniformCFRFrameIntervals(t, outPath, 20)
		}
	})

	t.Run("boundary_400ms_25fps_4x_and_025x", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "b400.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=25:d=0.4",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=0.4",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			path,
		)
		src := importTestVideo(t, f, "proj-b400", path)
		for _, tc := range []struct {
			mode    string
			pct     int
			wantMin int64
			wantMax int64
		}{
			{mediajob.VideoSpeedModeNormal, 400, 80, 180},
			{mediajob.VideoSpeedModeReverse, 400, 80, 180},
			{mediajob.VideoSpeedModeNormal, 25, 1480, 1720},
		} {
			call, _, outPath := runVideoSpeedOK(t, f, "proj-b400", src, tc.mode, tc.pct, mediajob.VideoSpeedAudioModeSync)
			fps, _, _, _, hasAudio := probeVideoSpeedFPSAndStart(t, outPath)
			dur := call.PreparedMedia.Asset.DurationMS
			if dur < tc.wantMin || dur > tc.wantMax || !hasAudio || math.Abs(fps-25) > 1 {
				t.Fatalf("%s %d%% dur=%dms fps=%.2f hasAudio=%v", tc.mode, tc.pct, dur, fps, hasAudio)
			}
			assertUniformCFRFrameIntervals(t, outPath, 25)
		}
	})

	t.Run("reverse_1x_sync_and_2x_mute", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		src := importTestVideo(t, f, "proj-rev", writeRGBToneVideo(t))

		call1, params1, out1 := runVideoSpeedOK(t, f, "proj-rev", src, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
		if call1.ArchiveSuffix != "-reverse-100pct" || !params1.HasAudio {
			t.Fatalf("call1=%q params1=%+v", call1.ArchiveSuffix, params1)
		}
		dur1 := params1.OutputDurationMS
		if got := []string{
			frameColorAtMS(t, out1, dur1/6),
			frameColorAtMS(t, out1, dur1/2),
			frameColorAtMS(t, out1, dur1*5/6),
		}; got[0] != "blue" || got[1] != "green" || got[2] != "red" {
			t.Fatalf("reverse colors = %v, want [blue green red]", got)
		}
		if head, tail := dominantToneFreq(t, out1, 100, 250, tones), dominantToneFreq(t, out1, dur1-350, 250, tones); head != 1320 || tail != 440 {
			t.Fatalf("reverse tones head=%.0f tail=%.0f, want 1320/440", head, tail)
		}

		call2, params2, out2 := runVideoSpeedOK(t, f, "proj-rev", src, mediajob.VideoSpeedModeReverse, 200, mediajob.VideoSpeedAudioModeMute)
		if call2.ArchiveSuffix != "-reverse-200pct" || params2.HasAudio || params2.AudioMode != mediajob.VideoSpeedAudioModeMute {
			t.Fatalf("call2=%q params2=%+v", call2.ArchiveSuffix, params2)
		}
		if probed := probeOutputFile(t, out2); probed.hasAudio {
			t.Fatalf("expected muted output without audio stream, got %+v", probed)
		}
		if got := []string{frameColorAtMS(t, out2, 100), frameColorAtMS(t, out2, 600)}; got[0] != "blue" || got[1] != "red" {
			t.Fatalf("reverse 2x mute colors = %v, want [blue red]", got)
		}
	})

	t.Run("ping_pong_1x_and_150pct_sequence", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		src := importTestVideo(t, f, "proj-pp", writeRGBToneVideo(t))
		for _, tc := range []struct {
			pct        int
			audioMode  string
			wantSuffix string
			wantDurMS  int64
			wantAudio  bool
		}{
			{100, mediajob.VideoSpeedAudioModeSync, "-pingpong-100pct", 3000, true},
			{150, mediajob.VideoSpeedAudioModeSync, "-pingpong-150pct", 2000, true},
			{100, mediajob.VideoSpeedAudioModeMute, "-pingpong-100pct", 3000, false},
		} {
			call, params, outPath := runVideoSpeedOK(t, f, "proj-pp", src, mediajob.VideoSpeedModePingPong, tc.pct, tc.audioMode)
			if call.ArchiveSuffix != tc.wantSuffix || params.HasAudio != tc.wantAudio {
				t.Fatalf("%+v suffix=%q params=%+v", tc, call.ArchiveSuffix, params)
			}
			dur := params.OutputDurationMS
			if math.Abs(float64(dur-tc.wantDurMS)) > 200 {
				t.Fatalf("%+v dur=%dms, want ~%dms", tc, dur, tc.wantDurMS)
			}
			got := []string{
				frameColorAtMS(t, outPath, dur*1/12),
				frameColorAtMS(t, outPath, dur*3/12),
				frameColorAtMS(t, outPath, dur*5/12),
				frameColorAtMS(t, outPath, dur*9/12),
				frameColorAtMS(t, outPath, dur*11/12),
			}
			if got[0] != "red" || got[1] != "green" || got[2] != "blue" || got[3] != "green" || got[4] != "red" {
				t.Fatalf("%+v ping_pong colors = %v, want [red green blue green red]", tc, got)
			}
			if tc.wantAudio && tc.pct == 100 {
				fStart := dominantToneFreq(t, outPath, 100, 250, tones)
				fMidL := dominantToneFreq(t, outPath, 1100, 250, tones)
				fMidR := dominantToneFreq(t, outPath, 1600, 250, tones)
				fEnd := dominantToneFreq(t, outPath, 2600, 250, tones)
				if fStart != 440 || fMidL != 1320 || fMidR != 1320 || fEnd != 440 {
					t.Fatalf("ping_pong tones = [%.0f %.0f %.0f %.0f], want [440 1320 1320 440]", fStart, fMidL, fMidR, fEnd)
				}
			}
		}
	})

	t.Run("vfr_reverse_and_ping_pong_keep_av_sync", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		dir := t.TempDir()
		seg1, seg2 := filepath.Join(dir, "seg1.mp4"), filepath.Join(dir, "seg2.mp4")
		listPath, vfrOnly, vfrPath := filepath.Join(dir, "list.txt"), filepath.Join(dir, "vfr-only.mp4"), filepath.Join(dir, "vfr.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1.0", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-video_track_timescale", "90000", seg1)
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=blue:s=128x96:r=40:d=1.0", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-video_track_timescale", "90000", seg2)
		listBody := "file '" + strings.ReplaceAll(seg1, "'", "'\\''") + "'\nfile '" + strings.ReplaceAll(seg2, "'", "'\\''") + "'\n"
		if err := os.WriteFile(listPath, []byte(listBody), 0o600); err != nil {
			t.Fatal(err)
		}
		runFFmpegTest(t, "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", vfrOnly)
		runFFmpegTest(t, "-i", vfrOnly, "-f", "lavfi", "-i", "sine=frequency=440:duration=1.0", "-f", "lavfi", "-i", "sine=frequency=1320:duration=1.0",
			"-filter_complex", "[1:a][2:a]concat=n=2:v=0:a=1[a]", "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k", vfrPath)

		srcTS := probeVideoFrameTimestamps(t, vfrPath)
		if len(srcTS) < 40 || srcTS[1]-srcTS[0] < 0.08 || srcTS[len(srcTS)-1]-srcTS[len(srcTS)-2] > 0.035 {
			t.Fatalf("fixture is not genuinely VFR: frames=%d", len(srcTS))
		}
		srcFPS, _, _, _, _ := probeVideoSpeedFPSAndStart(t, vfrPath)
		if srcFPS <= 0 || srcFPS > 120 {
			t.Fatalf("expected VFR avg fps in (0, 120], got %.2f", srcFPS)
		}
		src := importTestVideo(t, f, "proj-vfr", vfrPath)
		vfrTones := []float64{440, 1320}
		for _, tc := range []struct {
			mode         string
			minMS, maxMS int64
			samples      [][2]any
			tones        [][3]int64
		}{
			{mediajob.VideoSpeedModeReverse, 1900, 2150,
				[][2]any{{int64(200), "blue"}, {int64(750), "blue"}, {int64(1250), "red"}, {int64(1800), "red"}},
				[][3]int64{{150, 600, 1320}, {1250, 600, 440}}},
			{mediajob.VideoSpeedModePingPong, 3850, 4200,
				[][2]any{{int64(300), "red"}, {int64(750), "red"}, {int64(1250), "blue"}, {int64(1750), "blue"}, {int64(2250), "blue"}, {int64(2750), "blue"}, {int64(3250), "red"}, {int64(3750), "red"}},
				[][3]int64{{150, 600, 440}, {1250, 500, 1320}, {2250, 500, 1320}, {3250, 600, 440}}},
		} {
			_, params, outPath := runVideoSpeedOK(t, f, "proj-vfr", src, tc.mode, 100, mediajob.VideoSpeedAudioModeSync)
			if params.OutputDurationMS < tc.minMS || params.OutputDurationMS > tc.maxMS {
				t.Fatalf("vfr %s dur = %dms, want [%d,%d]", tc.mode, params.OutputDurationMS, tc.minMS, tc.maxMS)
			}
			assertUniformCFRFrameIntervals(t, outPath, srcFPS)
			for _, s := range tc.samples {
				if got := frameColorAtMS(t, outPath, s[0].(int64)); got != s[1].(string) {
					t.Fatalf("vfr %s color@%dms = %s, want %s", tc.mode, s[0], got, s[1])
				}
			}
			for _, tn := range tc.tones {
				if got := dominantToneFreq(t, outPath, tn[0], tn[1], vfrTones); got != float64(tn[2]) {
					t.Fatalf("vfr %s tone@[%d+%d] = %.0f, want %d", tc.mode, tn[0], tn[1], got, tn[2])
				}
			}
		}
	})

	t.Run("av_mismatch_short_audio_and_long_audio_alignment", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)

		// 2.0s 视频 + 1.5s 音轨（尾部 0.5s 静音）
		shortAudioPath := filepath.Join(t.TempDir(), "v2-a15.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=2.0",
			"-f", "lavfi", "-i", "sine=frequency=660:duration=1.5",
			"-map", "0:v", "-map", "1:a",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			shortAudioPath,
		)
		shortSrc := importTestVideo(t, f, "proj-align", shortAudioPath)

		_, _, revOut := runVideoSpeedOK(t, f, "proj-align", shortSrc, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
		if headRMS, bodyRMS := decodeAudioRMS(t, revOut, 50, 350), decodeAudioRMS(t, revOut, 700, 1000); headRMS > 0.01 || bodyRMS < 0.05 {
			t.Fatalf("short-audio reverse alignment failed: headRMS=%.4f bodyRMS=%.4f", headRMS, bodyRMS)
		}

		_, _, ppOut := runVideoSpeedOK(t, f, "proj-align", shortSrc, mediajob.VideoSpeedModePingPong, 100, mediajob.VideoSpeedAudioModeSync)
		fwdRMS := decodeAudioRMS(t, ppOut, 200, 1000)
		turnLeftRMS := decodeAudioRMS(t, ppOut, 1600, 300)
		turnRightRMS := decodeAudioRMS(t, ppOut, 2100, 300)
		revRMS := decodeAudioRMS(t, ppOut, 2700, 1000)
		if fwdRMS < 0.05 || turnLeftRMS > 0.01 || turnRightRMS > 0.01 || revRMS < 0.05 {
			t.Fatalf("short-audio ping_pong turnaround misaligned: fwd=%.4f turnL=%.4f turnR=%.4f rev=%.4f", fwdRMS, turnLeftRMS, turnRightRMS, revRMS)
		}

		// 2.0s 视频 + 2.5s 音轨（前 2.0s 440Hz，后 0.5s 1200Hz），必须截断至 2.0s 且不得出现 1200Hz
		longAudioPath := filepath.Join(t.TempDir(), "v2-a25.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=10:d=2.0",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=2.0",
			"-f", "lavfi", "-i", "sine=frequency=1200:duration=0.5",
			"-filter_complex", "[1:a][2:a]concat=n=2:v=0:a=1[a]",
			"-map", "0:v", "-map", "[a]",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			longAudioPath,
		)
		longSrc := importTestVideo(t, f, "proj-align", longAudioPath)
		longCall, _, longOut := runVideoSpeedOK(t, f, "proj-align", longSrc, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
		if dur := longCall.PreparedMedia.Asset.DurationMS; dur < 1900 || dur > 2150 {
			t.Fatalf("long-audio reverse stretched duration = %dms, want ~2000ms", dur)
		}
		if freq := dominantToneFreq(t, longOut, 50, 350, []float64{440, 1200}); freq != 440 {
			t.Fatalf("long-audio reverse head tone = %.0fHz, want 440Hz", freq)
		}
	})

	t.Run("av_positive_and_negative_start_time_offsets", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)

		posPath := filepath.Join(t.TempDir(), "pos-offset.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=2.0",
			"-itsoffset", "0.5", "-f", "lavfi", "-i", "sine=frequency=660:duration=1.0",
			"-map", "0:v", "-map", "1:a",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			"-copyts", "-start_at_zero",
			posPath,
		)
		_, _, posAStart, posVStart, posHasAudio := probeVideoSpeedFPSAndStart(t, posPath)
		if !posHasAudio || posAStart-posVStart < 350 {
			t.Fatalf("fixture pos offset invalid: aStart=%dms vStart=%dms", posAStart, posVStart)
		}
		posSrc := importTestVideo(t, f, "proj-offset", posPath)
		_, _, posOut := runVideoSpeedOK(t, f, "proj-offset", posSrc, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
		if headRMS, midRMS, tailRMS := decodeAudioRMS(t, posOut, 50, 300), decodeAudioRMS(t, posOut, 700, 600), decodeAudioRMS(t, posOut, 1600, 300); headRMS > 0.01 || midRMS < 0.05 || tailRMS > 0.01 {
			t.Fatalf("pos offset reverse RMS head=%.4f mid=%.4f tail=%.4f", headRMS, midRMS, tailRMS)
		}

		// asset/probe.go 对视频做 -t 0.1 解码探测会拒绝 start_time>0.1s 的 MP4，先导入合法占位源再替换为负偏移 Blob
		negPlaceholder := filepath.Join(t.TempDir(), "neg-placeholder.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=10:d=2.0",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=2.0",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			negPlaceholder,
		)
		negPath := filepath.Join(t.TempDir(), "neg-offset.mp4")
		runFFmpegTest(t,
			"-itsoffset", "0.4", "-f", "lavfi", "-i", "color=c=blue:s=64x48:r=10:d=2.0",
			"-f", "lavfi", "-i", "sine=frequency=1200:duration=0.4",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=2.0",
			"-filter_complex", "[1:a][2:a]concat=n=2:v=0:a=1[a]",
			"-map", "0:v", "-map", "[a]",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			"-copyts",
			negPath,
		)
		_, _, negAStart, negVStart, negHasAudio := probeVideoSpeedFPSAndStart(t, negPath)
		if !negHasAudio || negAStart-negVStart > -250 {
			t.Fatalf("fixture neg offset invalid: aStart=%dms vStart=%dms", negAStart, negVStart)
		}
		negSrc := importTestVideo(t, f, "proj-offset", negPlaceholder)
		negBlobPath, err := f.assets.ResolveBlobPath(f.ctx, negSrc.BlobID)
		if err != nil {
			t.Fatal(err)
		}
		negRaw, err := os.ReadFile(negPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(negBlobPath, negRaw, 0o600); err != nil {
			t.Fatal(err)
		}
		_, _, negOut := runVideoSpeedOK(t, f, "proj-offset", negSrc, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
		if tailTone := dominantToneFreq(t, negOut, 1600, 300, []float64{440, 1200}); tailTone != 440 {
			t.Fatalf("neg offset reverse tail tone = %.0fHz, want 440Hz", tailTone)
		}
	})

	t.Run("silent_source_sync_and_odd_webm_and_rotation_and_cover", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)

		silentPath := filepath.Join(t.TempDir(), "silent.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=1.0", "-c:v", "libx264", "-pix_fmt", "yuv420p", silentPath)
		silentSrc := importTestVideo(t, f, "proj-edge", silentPath)
		_, silentParams, _ := runVideoSpeedOK(t, f, "proj-edge", silentSrc, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
		if silentParams.AudioMode != mediajob.VideoSpeedAudioModeSync || silentParams.HasAudio {
			t.Fatalf("silent sync params = %+v", silentParams)
		}

		webmPath := filepath.Join(t.TempDir(), "odd.webm")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=blue:s=321x241:r=10:d=1.0",
			"-f", "lavfi", "-i", "sine=frequency=520:duration=1.0",
			"-c:v", "libvpx", "-b:v", "200k", "-c:a", "libopus",
			webmPath,
		)
		webmSrc := importTestVideo(t, f, "proj-edge", webmPath)
		for _, mode := range []string{mediajob.VideoSpeedModeReverse, mediajob.VideoSpeedModePingPong} {
			_, _, outPath := runVideoSpeedOK(t, f, "proj-edge", webmSrc, mode, 100, mediajob.VideoSpeedAudioModeSync)
			if probed := probeOutputFile(t, outPath); probed.width != 322 || probed.height != 242 || !probed.hasAudio {
				t.Fatalf("webm %s probed = %+v, want 322x242 with audio", mode, probed)
			}
		}

		for _, angle := range []struct{ name, value, topColor, botColor string }{
			{"rot90", "90", "blue", "red"},
			{"rot270", "-90", "red", "blue"},
		} {
			rawPath := filepath.Join(t.TempDir(), angle.name+".mp4")
			runFFmpegTest(t,
				"-f", "lavfi", "-i", "color=c=red:s=80x96:r=10:d=1.0",
				"-f", "lavfi", "-i", "color=c=blue:s=80x96:r=10:d=1.0",
				"-filter_complex", "[0:v][1:v]hstack=inputs=2[v]",
				"-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p",
				rawPath,
			)
			rotPath := filepath.Join(t.TempDir(), angle.name+"-matrix.mp4")
			runFFmpegTest(t, "-display_rotation:v:0", angle.value, "-i", rawPath, "-c", "copy", rotPath)
			rotSrc := importTestVideo(t, f, "proj-edge", rotPath)
			_, _, outPath := runVideoSpeedOK(t, f, "proj-edge", rotSrc, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
			if probed := probeOutputFile(t, outPath); probed.width != 96 || probed.height != 160 || probed.hasRotation {
				t.Fatalf("%s probed = %+v, want upright 96x160", angle.name, probed)
			}
			framePNG, err := exec.Command("ffmpeg", "-v", "error", "-i", outPath, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-").Output()
			if err != nil {
				t.Fatal(err)
			}
			img, _, err := image.Decode(bytes.NewReader(framePNG))
			if err != nil {
				t.Fatal(err)
			}
			classify := func(x, y int) string {
				r, g, bl, _ := img.At(x, y).RGBA()
				if uint8(r>>8) > 180 && uint8(g>>8) < 90 && uint8(bl>>8) < 90 {
					return "red"
				}
				if uint8(bl>>8) > 180 && uint8(r>>8) < 90 && uint8(g>>8) < 90 {
					return "blue"
				}
				t.Fatalf("%s unexpected pixel at (%d,%d): rgb(%d,%d,%d)", angle.name, x, y, uint8(r>>8), uint8(g>>8), uint8(bl>>8))
				return ""
			}
			if classify(48, 24) != angle.topColor || classify(48, 136) != angle.botColor {
				t.Fatalf("%s colors mismatch: top=%s bot=%s", angle.name, classify(48, 24), classify(48, 136))
			}
		}

		coverPath := testkit.WritePNG(t, "", "cover.png", 32, 32)
		withCover := filepath.Join(t.TempDir(), "cover.mp4")
		runFFmpegTest(t,
			"-i", coverPath, "-f", "lavfi", "-i", "color=c=blue:s=128x96:r=10:d=1.0",
			"-map", "0:v", "-map", "1:v", "-c:v:0", "png", "-disposition:v:0", "attached_pic",
			"-c:v:1", "libx264", "-pix_fmt", "yuv420p", withCover,
		)
		coverSrc := importTestVideo(t, f, "proj-edge", withCover)
		_, _, coverOut := runVideoSpeedOK(t, f, "proj-edge", coverSrc, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
		if color := frameColorAtMS(t, coverOut, 200); color != "blue" {
			t.Fatalf("cover output color = %s, want blue", color)
		}

		hiFPSPath := filepath.Join(t.TempDir(), "hi-fps.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=red:s=64x48:r=160:d=0.5",
			"-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", hiFPSPath)
		hiSrc := importTestVideo(t, f, "proj-edge", hiFPSPath)
		_, _, hiOut := runVideoSpeedOK(t, f, "proj-edge", hiSrc, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeMute)
		hiOutFPS, _, _, _, _ := probeVideoSpeedFPSAndStart(t, hiOut)
		if math.Abs(hiOutFPS-120) > 1 {
			t.Fatalf("160fps reverse output fps = %.2f, want ~120", hiOutFPS)
		}
	})

	t.Run("corrupt_source_and_finalize_guards", func(t *testing.T) {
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
		src := importTestVideo(t, f, "proj-corrupt", fullPath)
		blobPath, err := f.assets.ResolveBlobPath(f.ctx, src.BlobID)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(blobPath, raw[:len(raw)*35/100], 0o600); err != nil {
			t.Fatal(err)
		}
		baselineFiles := countRegularFiles(t, f.media.Root())
		job, err := enqueueVideoSpeed(f, "proj-corrupt", src, mediajob.VideoSpeedModeNormal, 200, mediajob.VideoSpeedAudioModeMute)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-corrupt", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeLocalTranscodeFailed {
			t.Fatalf("corrupt done = %#v, want failed(%s)", done, mediajob.CodeLocalTranscodeFailed)
		}
		if after := countRegularFiles(t, f.media.Root()); after != baselineFiles {
			t.Fatalf("managed media leaked: %d != %d", after, baselineFiles)
		}
		if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}

		// Finalize 双校验：fake ffmpeg 输出 0.5s 视频 + 2.0s 音轨（容器时长 2.0s 掩盖视频截断）及 mute 模式偷留音轨
		maskedShort := filepath.Join(t.TempDir(), "masked-short.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=0.5",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=2.0",
			"-map", "0:v", "-map", "1:a",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			maskedShort,
		)
		fakeCopy := func(filePath string) string {
			script := filepath.Join(t.TempDir(), "copy-ffmpeg.sh")
			quoted := "'" + strings.ReplaceAll(filePath, "'", "'\\''") + "'"
			body := "#!/bin/sh\nset -eu\nout=\"\"\nfor arg in \"$@\"; do out=\"$arg\"; done\ncp " + quoted + " \"$out\"\n"
			if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
				t.Fatal(err)
			}
			return script
		}
		fm := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = fakeCopy(maskedShort)
		})
		validSrcPath := filepath.Join(t.TempDir(), "valid2s.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=2.0",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=2.0",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			validSrcPath,
		)
		validSrc := importTestVideo(t, fm, "proj-fin", validSrcPath)
		jMask, err := enqueueVideoSpeed(fm, "proj-fin", validSrc, mediajob.VideoSpeedModeReverse, 100, mediajob.VideoSpeedAudioModeSync)
		if err != nil {
			t.Fatal(err)
		}
		if d := waitForJobTerminal(t, fm.service, "proj-fin", jMask.ID); d.Status != mediajob.StatusFailed || d.ErrorCode != mediajob.CodeLocalTranscodeFailed {
			t.Fatalf("masked short video stream should fail Finalize, got %#v", d)
		}
		// mute 模式若输出含音轨也必须被 Finalize 拒绝
		jMuteLeak, err := enqueueVideoSpeed(fm, "proj-fin", validSrc, mediajob.VideoSpeedModeNormal, 200, mediajob.VideoSpeedAudioModeMute)
		if err != nil {
			t.Fatal(err)
		}
		if d := waitForJobTerminal(t, fm.service, "proj-fin", jMuteLeak.ID); d.Status != mediajob.StatusFailed || d.ErrorCode != mediajob.CodeLocalTranscodeFailed {
			t.Fatalf("mute output containing audio must fail Finalize, got %#v", d)
		}
	})
}
