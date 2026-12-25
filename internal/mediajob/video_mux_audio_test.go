package mediajob_test

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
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

func TestProbeVideoAudio(t *testing.T) {
	t.Parallel()

	t.Run("detects_audio_stream_and_skips_attached_pic", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		coverPath := testkit.WritePNG(t, "", "cover.png", 32, 32)
		withAudio := filepath.Join(t.TempDir(), "with-audio.mp4")
		runFFmpegTest(t,
			"-i", coverPath,
			"-f", "lavfi", "-i", "color=c=blue:s=128x96:r=10:d=1",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1",
			"-map", "0:v", "-map", "1:v", "-map", "2:a",
			"-c:v:0", "png", "-disposition:v:0", "attached_pic",
			"-c:v:1", "libx264", "-pix_fmt", "yuv420p",
			"-c:a", "aac",
			withAudio,
		)
		got, err := f.service.ProbeVideoAudio(f.ctx, withAudio)
		if err != nil {
			t.Fatalf("ProbeVideoAudio(withAudio): %v", err)
		}
		if !got.HasVideo || !got.HasAudio {
			t.Fatalf("got = %+v, want HasVideo=true HasAudio=true", got)
		}
	})

	t.Run("silent_video_reports_no_audio", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		silent := filepath.Join(t.TempDir(), "silent.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1",
			"-c:v", "libx264", "-pix_fmt", "yuv420p",
			silent,
		)
		got, err := f.service.ProbeVideoAudio(f.ctx, silent)
		if err != nil {
			t.Fatalf("ProbeVideoAudio(silent): %v", err)
		}
		if !got.HasVideo || got.HasAudio {
			t.Fatalf("got = %+v, want HasVideo=true HasAudio=false", got)
		}
		if got.DisplayWidth != 128 || got.DisplayHeight != 96 {
			t.Fatalf("got display = %dx%d, want 128x96", got.DisplayWidth, got.DisplayHeight)
		}
	})

	t.Run("nonsquare_sar_reports_square_display_dimensions", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		sarVideo := filepath.Join(t.TempDir(), "sar-64-45.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=blue:s=360x288:r=10:d=1",
			"-vf", "setsar=64/45",
			"-c:v", "libx264", "-pix_fmt", "yuv420p",
			sarVideo,
		)
		got, err := f.service.ProbeVideoAudio(f.ctx, sarVideo)
		if err != nil {
			t.Fatalf("ProbeVideoAudio(sarVideo): %v", err)
		}
		if !got.HasVideo || got.HasAudio || got.DisplayWidth != 512 || got.DisplayHeight != 288 {
			t.Fatalf("got = %+v, want HasVideo=true HasAudio=false Display=512x288", got)
		}
	})

	t.Run("missing_ffprobe_returns_ffmpeg_not_found", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFprobePath = filepath.Join(t.TempDir(), "missing-ffprobe")
		})
		silent := filepath.Join(t.TempDir(), "silent.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1",
			"-c:v", "libx264", "-pix_fmt", "yuv420p",
			silent,
		)
		var appErr *platform.AppError
		if _, err := f.service.ProbeVideoAudio(f.ctx, silent); !errors.As(err, &appErr) || appErr.Code != mediajob.CodeFFmpegNotFound {
			t.Fatalf("err = %v, want %s", err, mediajob.CodeFFmpegNotFound)
		}
	})
}

func TestVideoMuxAudioValidation(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t, nil)
	twoInputs := []mediajob.InputRef{
		{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "v1", BlobID: "bv1", Name: "shot.mp4"},
		{SlotIndex: 1, Role: "audio", Kind: "audio", AssetID: "a1", BlobID: "ba1", Name: "bgm.wav"},
	}
	baseReq := func(inputs []mediajob.InputRef, params mediajob.VideoMuxAudioParams) mediajob.EnqueueRequest {
		return mediajob.EnqueueRequest{
			ProjectID:      "proj-mux-val",
			Operation:      mediajob.OperationVideoMuxAudio,
			SourceNodeID:   "n1",
			SourceNodeName: "Shot 1",
			SourceNodeKind: "video",
			Inputs:         inputs,
			Params:         params,
		}
	}
	validParams := func(mutate func(*mediajob.VideoMuxAudioParams)) mediajob.VideoMuxAudioParams {
		p := mediajob.VideoMuxAudioParams{
			Mode:              mediajob.VideoMuxModeReplace,
			OriginalVolumePct: 100,
			AudioVolumePct:    100,
			AudioOffsetMS:     0,
			DurationPolicy:    mediajob.VideoMuxDurationMatchVideo,
			VideoDurationMS:   2000,
			AudioDurationMS:   1000,
			SourceVideoMIME:   "video/mp4",
		}
		if mutate != nil {
			mutate(&p)
		}
		return p
	}

	cases := []struct {
		name string
		req  mediajob.EnqueueRequest
		want string
	}{
		{"single_input", baseReq(twoInputs[:1], validParams(nil)), mediajob.CodeVideoMuxInvalidParams},
		{"wrong_slot_order", baseReq([]mediajob.InputRef{twoInputs[1], twoInputs[0]}, validParams(nil)), mediajob.CodeVideoMuxInvalidParams},
		{"wrong_audio_role", baseReq([]mediajob.InputRef{twoInputs[0], {SlotIndex: 1, Role: "bgm", Kind: "audio", AssetID: "a1", BlobID: "ba1", Name: "bgm.wav"}}, validParams(nil)), mediajob.CodeVideoMuxInvalidParams},
		{"wrong_audio_kind", baseReq([]mediajob.InputRef{twoInputs[0], {SlotIndex: 1, Role: "audio", Kind: "video", AssetID: "a1", BlobID: "ba1", Name: "bgm.mp4"}}, validParams(nil)), mediajob.CodeVideoMuxInvalidParams},
		{"invalid_mode", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) { p.Mode = "duck" })), mediajob.CodeVideoMuxInvalidParams},
		{"invalid_policy", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) { p.DurationPolicy = "freeze" })), mediajob.CodeVideoMuxInvalidParams},
		{"video_too_short", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) { p.VideoDurationMS = 99 })), mediajob.CodeVideoMuxInvalidParams},
		{"audio_zero_duration", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) { p.AudioDurationMS = 0 })), mediajob.CodeVideoMuxInvalidParams},
		{"negative_offset", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) { p.AudioOffsetMS = -1 })), mediajob.CodeVideoMuxInvalidOffset},
		{"offset_past_long_audio_limit", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) { p.AudioOffsetMS = 1901 })), mediajob.CodeVideoMuxInvalidOffset},
		{"offset_past_short_sfx_limit", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) { p.AudioDurationMS = 50; p.AudioOffsetMS = 1951 })), mediajob.CodeVideoMuxInvalidOffset},
		{"shortest_output_too_short_sfx", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) {
			p.AudioDurationMS = 50
			p.DurationPolicy = mediajob.VideoMuxDurationShortest
		})), mediajob.CodeVideoMuxOutputTooShort},
		{"shortest_output_too_short_tail", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) {
			p.AudioOffsetMS = 1901
			p.DurationPolicy = mediajob.VideoMuxDurationShortest
		})), mediajob.CodeVideoMuxInvalidOffset},
		{"volume_over_100", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) { p.AudioVolumePct = 101 })), mediajob.CodeVideoMuxInvalidParams},
		{"volume_negative", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) { p.OriginalVolumePct = -1 })), mediajob.CodeVideoMuxInvalidParams},
		{"replace_silent_even_with_original_100", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) {
			p.Mode = mediajob.VideoMuxModeReplace
			p.OriginalVolumePct = 100
			p.AudioVolumePct = 0
		})), mediajob.CodeVideoMuxSilentOutput},
		{"mix_both_zero", baseReq(twoInputs, validParams(func(p *mediajob.VideoMuxAudioParams) {
			p.Mode = mediajob.VideoMuxModeMix
			p.OriginalVolumePct = 0
			p.AudioVolumePct = 0
		})), mediajob.CodeVideoMuxSilentOutput},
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
}

type probedMuxOutput struct {
	width           int
	height          int
	hasRotation     bool
	videoCodec      string
	videoDurationMS int64
	audioCodec      string
	audioSampleRate int
	audioChannels   int
	audioDurationMS int64
	audioStartTime  float64
}

func probeMuxOutputFile(t *testing.T, path string) probedMuxOutput {
	t.Helper()
	out, err := exec.Command("ffprobe", "-v", "error", "-show_streams", "-of", "json", path).Output()
	if err != nil {
		t.Fatalf("ffprobe %s: %v", path, err)
	}
	var parsed struct {
		Streams []struct {
			CodecType   string `json:"codec_type"`
			CodecName   string `json:"codec_name"`
			Width       int    `json:"width"`
			Height      int    `json:"height"`
			SampleRate  string `json:"sample_rate"`
			Channels    int    `json:"channels"`
			Duration    string `json:"duration"`
			StartTime   string `json:"start_time"`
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
	var res probedMuxOutput
	for _, s := range parsed.Streams {
		if s.Disposition.AttachedPic == 1 {
			continue
		}
		if s.CodecType == "video" && res.videoCodec == "" {
			res.videoCodec = s.CodecName
			res.width = s.Width
			res.height = s.Height
			if dur, ok := parseSecondsMS(s.Duration); ok {
				res.videoDurationMS = dur
			}
			if s.Tags.Rotate != "" && s.Tags.Rotate != "0" {
				res.hasRotation = true
			}
			for _, sd := range s.SideData {
				if sd.Rotation != nil && *sd.Rotation != 0 {
					res.hasRotation = true
				}
			}
		}
		if s.CodecType == "audio" && res.audioCodec == "" {
			res.audioCodec = s.CodecName
			res.audioChannels = s.Channels
			res.audioSampleRate, _ = strconv.Atoi(s.SampleRate)
			if dur, ok := parseSecondsMS(s.Duration); ok {
				res.audioDurationMS = dur
			}
			res.audioStartTime, _ = strconv.ParseFloat(s.StartTime, 64)
		}
	}
	return res
}

func parseSecondsMS(raw string) (int64, bool) {
	if raw == "" || raw == "N/A" {
		return 0, false
	}
	secs, err := strconv.ParseFloat(raw, 64)
	if err != nil || secs <= 0 {
		return 0, false
	}
	return int64(math.Round(secs * 1000)), true
}

func videoStreamSHA256(t *testing.T, path string) string {
	t.Helper()
	out, err := exec.Command("ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0", "-c:v", "copy", "-f", "hash", "-hash", "sha256", "-").Output()
	if err != nil {
		t.Fatalf("hash video stream %s: %v", path, err)
	}
	return strings.TrimSpace(string(out))
}

// decodePCMMonoAverage 解码为 48kHz 立体声 float32，返回每帧左右声道均值数组（每 48 个样本对应 1ms）
func decodeStereoPCMFrames(t *testing.T, path string) (frames int, samples []float32) {
	t.Helper()
	out, err := exec.Command("ffmpeg", "-v", "error", "-i", path, "-vn", "-ar", "48000", "-ac", "2", "-f", "f32le", "-").Output()
	if err != nil {
		t.Fatalf("decode pcm %s: %v", path, err)
	}
	count := len(out) / 4
	samples = make([]float32, count)
	reader := bytes.NewReader(out)
	if err := binary.Read(reader, binary.LittleEndian, samples); err != nil {
		t.Fatalf("read pcm floats: %v", err)
	}
	return count / 2, samples
}

func windowRMSAndPeak(samples []float32, startMS, endMS int) (rms, peak float64) {
	const sr = 48
	const ch = 2
	start := startMS * sr * ch
	end := endMS * sr * ch
	if start < 0 {
		start = 0
	}
	if end > len(samples) {
		end = len(samples)
	}
	if start >= end {
		return 0, 0
	}
	var sumSq float64
	for i := start; i < end; i++ {
		v := math.Abs(float64(samples[i]))
		sumSq += v * v
		if v > peak {
			peak = v
		}
	}
	rms = math.Sqrt(sumSq / float64(end-start))
	return rms, peak
}

func importTestAsset(t *testing.T, f *testFixture, projectID, path string) asset.Asset {
	t.Helper()
	rec, err := f.assets.ImportMediaFile(f.ctx, projectID, path)
	if err != nil {
		t.Fatalf("import %s: %v", path, err)
	}
	return rec
}

func enqueueMux(f *testFixture, projectID string, video, audio asset.Asset, params mediajob.VideoMuxAudioParams) (mediajob.JobSummary, error) {
	if params.VideoDurationMS == 0 {
		params.VideoDurationMS = video.DurationMS
	}
	if params.AudioDurationMS == 0 {
		params.AudioDurationMS = audio.DurationMS
	}
	if params.SourceVideoMIME == "" {
		params.SourceVideoMIME = video.MIMEType
	}
	return f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      projectID,
		Operation:      mediajob.OperationVideoMuxAudio,
		SourceNodeID:   "src-video-node",
		SourceNodeName: "Source Video",
		SourceNodeKind: "video",
		Inputs: []mediajob.InputRef{
			{SlotIndex: 0, Role: "source", Kind: "video", AssetID: video.ID, BlobID: video.BlobID, Name: video.Name},
			{SlotIndex: 1, Role: "audio", Kind: "audio", AssetID: audio.ID, BlobID: audio.BlobID, Name: audio.Name},
		},
		Params: params,
	})
}

func TestVideoMuxAudioRealFFmpegCases(t *testing.T) {
	t.Parallel()

	t.Run("mp4_replace_stream_copy_preserves_rotated_video", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		baseMP4 := filepath.Join(t.TempDir(), "base.mp4")
		rotMP4 := filepath.Join(t.TempDir(), "rot90.mp4")
		audioWAV := filepath.Join(t.TempDir(), "new.wav")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=160x96:r=10:d=1.2",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			baseMP4,
		)
		runFFmpegTest(t, "-display_rotation:v:0", "90", "-i", baseMP4, "-c", "copy", rotMP4)
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=660:duration=1.2", "-c:a", "pcm_s16le", audioWAV)

		video := importTestAsset(t, f, "proj-copy", rotMP4)
		audio := importTestAsset(t, f, "proj-copy", audioWAV)
		if video.Width != 96 || video.Height != 160 {
			t.Fatalf("imported rotated size = %dx%d, want 96x160", video.Width, video.Height)
		}
		srcHash := videoStreamSHA256(t, rotMP4)

		job, err := enqueueMux(f, "proj-copy", video, audio, mediajob.VideoMuxAudioParams{
			Mode:              mediajob.VideoMuxModeReplace,
			OriginalVolumePct: 75,
			AudioVolumePct:    100,
			AudioOffsetMS:     0,
			DurationPolicy:    mediajob.VideoMuxDurationMatchVideo,
		})
		if err != nil {
			t.Fatalf("enqueueMux: %v", err)
		}
		done := waitForJobTerminal(t, f.service, "proj-copy", job.ID)
		if done.Status != mediajob.StatusSucceeded || done.Progress != 1 {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		if call.ArchiveSuffix != "-mux" || call.OutputKind != "video" || len(call.Inputs) != 2 {
			t.Fatalf("call = %#v", call)
		}
		var outParams mediajob.VideoMuxAudioOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &outParams); err != nil {
			t.Fatal(err)
		}
		if outParams.OriginalVolumePct != 0 || !outParams.SourceVideoHasAudio ||
			outParams.SourceWidth != 96 || outParams.SourceHeight != 160 ||
			outParams.OutputWidth != 96 || outParams.OutputHeight != 160 {
			t.Fatalf("outParams = %+v", outParams)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		if gotHash := videoStreamSHA256(t, outPath); gotHash != srcHash {
			t.Fatalf("video stream hash changed (not stream-copied): got %s want %s", gotHash, srcHash)
		}
		probed := probeMuxOutputFile(t, outPath)
		if !probed.hasRotation || probed.audioCodec != "aac" || probed.audioSampleRate != 48000 || probed.audioChannels != 2 {
			t.Fatalf("probed = %+v", probed)
		}
	})

	t.Run("webm_odd_dimensions_mix_reencodes_to_mp4", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		webmPath := filepath.Join(t.TempDir(), "odd.webm")
		audioWAV := filepath.Join(t.TempDir(), "voice.wav")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=blue:s=321x241:r=10:d=1.2",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
			"-c:v", "libvpx", "-b:v", "200k", "-c:a", "libopus",
			webmPath,
		)
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=880:duration=1.2", "-c:a", "pcm_s16le", audioWAV)

		video := importTestAsset(t, f, "proj-webm", webmPath)
		audio := importTestAsset(t, f, "proj-webm", audioWAV)
		job, err := enqueueMux(f, "proj-webm", video, audio, mediajob.VideoMuxAudioParams{
			Mode:              mediajob.VideoMuxModeMix,
			OriginalVolumePct: 80,
			AudioVolumePct:    60,
			DurationPolicy:    mediajob.VideoMuxDurationMatchVideo,
		})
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
		var outParams mediajob.VideoMuxAudioOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &outParams); err != nil {
			t.Fatal(err)
		}
		if call.PreparedMedia.Blob.MIMEType != "video/mp4" ||
			outParams.SourceWidth != 321 || outParams.SourceHeight != 241 ||
			outParams.OutputWidth != 322 || outParams.OutputHeight != 242 ||
			!outParams.SourceVideoHasAudio {
			t.Fatalf("outParams=%+v blob=%+v", outParams, call.PreparedMedia.Blob)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		probed := probeMuxOutputFile(t, outPath)
		if probed.videoCodec != "h264" || probed.width != 322 || probed.height != 242 ||
			probed.audioCodec != "aac" || probed.audioSampleRate != 48000 || probed.audioChannels != 2 {
			t.Fatalf("probed = %+v", probed)
		}
	})

	t.Run("silent_source_replace_succeeds_and_mix_rejected", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		silentMP4 := filepath.Join(t.TempDir(), "silent.mp4")
		audioWAV := filepath.Join(t.TempDir(), "bgm.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", silentMP4)
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=520:duration=1.2", "-c:a", "pcm_s16le", audioWAV)

		video := importTestAsset(t, f, "proj-silent", silentMP4)
		audio := importTestAsset(t, f, "proj-silent", audioWAV)

		mixJob, err := enqueueMux(f, "proj-silent", video, audio, mediajob.VideoMuxAudioParams{
			Mode:              mediajob.VideoMuxModeMix,
			OriginalVolumePct: 100,
			AudioVolumePct:    100,
			DurationPolicy:    mediajob.VideoMuxDurationMatchVideo,
		})
		if err != nil {
			t.Fatal(err)
		}
		mixDone := waitForJobTerminal(t, f.service, "proj-silent", mixJob.ID)
		if mixDone.Status != mediajob.StatusFailed || mixDone.ErrorCode != mediajob.CodeVideoMuxSourceNoAudio {
			t.Fatalf("mixDone = %#v, want failed(%s)", mixDone, mediajob.CodeVideoMuxSourceNoAudio)
		}
		f.committer.mu.Lock()
		callsAfterFail := len(f.committer.calls)
		f.committer.mu.Unlock()
		if callsAfterFail != 0 {
			t.Fatalf("expected 0 commits on rejected mix, got %d", callsAfterFail)
		}

		replaceJob, err := enqueueMux(f, "proj-silent", video, audio, mediajob.VideoMuxAudioParams{
			Mode:           mediajob.VideoMuxModeReplace,
			AudioVolumePct: 100,
			DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
		})
		if err != nil {
			t.Fatal(err)
		}
		replaceDone := waitForJobTerminal(t, f.service, "proj-silent", replaceJob.ID)
		if replaceDone.Status != mediajob.StatusSucceeded {
			t.Fatalf("replaceDone = %#v", replaceDone)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		var outParams mediajob.VideoMuxAudioOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &outParams); err != nil {
			t.Fatal(err)
		}
		if outParams.SourceVideoHasAudio {
			t.Fatalf("expected SourceVideoHasAudio=false, got %+v", outParams)
		}
	})

	t.Run("short_sfx_tail_alignment_preserves_transient_peak", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		srcMP4 := filepath.Join(t.TempDir(), "quiet-src.mp4")
		sfxWAV := filepath.Join(t.TempDir(), "sfx50ms.wav")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1.5",
			"-f", "lavfi", "-i", "sine=frequency=180:duration=1.5",
			"-af", "volume=0.4",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			srcMP4,
		)
		// FFmpeg sine 默认幅值为 0.125，放大 6 倍得到约 0.75 峰值的短瞬态音效
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "sine=frequency=1000:duration=0.05",
			"-af", "volume=6.0",
			"-c:a", "pcm_s16le",
			sfxWAV,
		)
		video := importTestAsset(t, f, "proj-sfx", srcMP4)
		sfx := importTestAsset(t, f, "proj-sfx", sfxWAV)
		if sfx.DurationMS >= 100 || sfx.DurationMS <= 0 {
			t.Fatalf("expected <100ms sfx duration, got %dms", sfx.DurationMS)
		}
		offsetMS := video.DurationMS - sfx.DurationMS
		job, err := enqueueMux(f, "proj-sfx", video, sfx, mediajob.VideoMuxAudioParams{
			Mode:              mediajob.VideoMuxModeMix,
			OriginalVolumePct: 100,
			AudioVolumePct:    100,
			AudioOffsetMS:     offsetMS,
			DurationPolicy:    mediajob.VideoMuxDurationMatchVideo,
		})
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-sfx", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		_, samples := decodeStereoPCMFrames(t, outPath)
		earlyRMS, _ := windowRMSAndPeak(samples, 100, 1000)
		_, tailPeak := windowRMSAndPeak(samples, int(offsetMS), int(video.DurationMS))
		_, finalWindowPeak := windowRMSAndPeak(samples, int(video.DurationMS)-15, int(video.DurationMS))
		if earlyRMS > 0.08 {
			t.Fatalf("earlyRMS = %f, expected quiet ambient bed (<0.08)", earlyRMS)
		}
		if tailPeak < 0.45 {
			t.Fatalf("tailPeak = %f, expected preserved tail SFX transient (>0.45)", tailPeak)
		}
		if finalWindowPeak < 0.35 {
			t.Fatalf("finalWindowPeak = %f, expected tail end not clipped by alimiter lookahead (>0.35)", finalWindowPeak)
		}
	})

	t.Run("delayed_original_mp4_mix_preserves_original_audio_start", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		delayedMP4 := filepath.Join(t.TempDir(), "delayed-audio.mp4")
		clickWAV := filepath.Join(t.TempDir(), "click.wav")
		// 使用 -itsoffset 让原视频音轨真实起始 PTS 落在约 0.6s，而非前置静音包
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=blue:s=128x96:r=10:d=1.8",
			"-itsoffset", "0.6", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
			"-map", "0:v", "-map", "1:a",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			delayedMP4,
		)
		srcProbe := probeMuxOutputFile(t, delayedMP4)
		if srcProbe.audioStartTime < 0.5 {
			t.Fatalf("fixture audio start_time = %f, want >= 0.5s", srcProbe.audioStartTime)
		}
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "sine=frequency=880:duration=0.12",
			"-af", "volume=4.0",
			"-c:a", "pcm_s16le",
			clickWAV,
		)
		video := importTestAsset(t, f, "proj-delay", delayedMP4)
		click := importTestAsset(t, f, "proj-delay", clickWAV)
		job, err := enqueueMux(f, "proj-delay", video, click, mediajob.VideoMuxAudioParams{
			Mode:              mediajob.VideoMuxModeMix,
			OriginalVolumePct: 100,
			AudioVolumePct:    100,
			AudioOffsetMS:     0,
			DurationPolicy:    mediajob.VideoMuxDurationMatchVideo,
		})
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-delay", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		_, samples := decodeStereoPCMFrames(t, outPath)
		startRMS, _ := windowRMSAndPeak(samples, 10, 100)
		gapRMS, _ := windowRMSAndPeak(samples, 220, 500)
		origRMS, _ := windowRMSAndPeak(samples, 750, 1400)
		if startRMS < 0.10 {
			t.Fatalf("startRMS = %f, want new click audible (>0.10)", startRMS)
		}
		if gapRMS > 0.02 {
			t.Fatalf("gapRMS = %f, want silence before delayed original audio (<0.02)", gapRMS)
		}
		if origRMS < 0.06 {
			t.Fatalf("origRMS = %f, want delayed original audio audible after 0.6s (>0.06)", origRMS)
		}
	})

	for _, tc := range []struct {
		name string
		ext  string
		args []string
	}{
		{"mp3", ".mp3", []string{"-c:a", "libmp3lame", "-q:a", "4"}},
		{"ogg", ".ogg", []string{"-c:a", "libvorbis", "-q:a", "4"}},
		{"wav", ".wav", []string{"-c:a", "pcm_s16le"}},
	} {
		t.Run("loop_audio_"+tc.name+"_full_samples_and_tail_energy", func(t *testing.T) {
			t.Parallel()
			f := newTestFixture(t, nil)
			srcMP4 := filepath.Join(t.TempDir(), "loop-src.mp4")
			shortAudio := filepath.Join(t.TempDir(), "short"+tc.ext)
			runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=green:s=128x96:r=10:d=1.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)
			ffArgs := append([]string{"-f", "lavfi", "-i", "sine=frequency=520:duration=0.25", "-af", "volume=4.0"}, tc.args...)
			ffArgs = append(ffArgs, shortAudio)
			runFFmpegTest(t, ffArgs...)

			video := importTestAsset(t, f, "proj-loop-"+tc.name, srcMP4)
			audio := importTestAsset(t, f, "proj-loop-"+tc.name, shortAudio)
			job, err := enqueueMux(f, "proj-loop-"+tc.name, video, audio, mediajob.VideoMuxAudioParams{
				Mode:           mediajob.VideoMuxModeReplace,
				AudioVolumePct: 100,
				AudioOffsetMS:  200,
				DurationPolicy: mediajob.VideoMuxDurationLoopAudio,
			})
			if err != nil {
				t.Fatal(err)
			}
			done := waitForJobTerminal(t, f.service, "proj-loop-"+tc.name, job.ID)
			if done.Status != mediajob.StatusSucceeded {
				t.Fatalf("done = %#v", done)
			}
			f.committer.mu.Lock()
			call := f.committer.calls[0]
			f.committer.mu.Unlock()
			outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
			frames, samples := decodeStereoPCMFrames(t, outPath)
			minFrames := int(video.DurationMS-100) * 48
			maxFrames := int(video.DurationMS+100) * 48
			if frames < minFrames || frames > maxFrames {
				t.Fatalf("decoded frames = %d (%.1fms), want [%d, %d]", frames, float64(frames)/48.0, minFrames, maxFrames)
			}
			leadingRMS, _ := windowRMSAndPeak(samples, 10, 150)
			tailRMS, _ := windowRMSAndPeak(samples, int(video.DurationMS)-250, int(video.DurationMS)-50)
			if leadingRMS > 0.01 {
				t.Fatalf("leadingRMS = %f, want silence before 200ms offset (<0.01)", leadingRMS)
			}
			if tailRMS < 0.15 {
				t.Fatalf("tailRMS = %f, want looped audio energy near video tail (>0.15)", tailRMS)
			}
		})
	}

	t.Run("match_video_truncates_overlong_audio", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		srcMP4 := filepath.Join(t.TempDir(), "short-video.mp4")
		longWAV := filepath.Join(t.TempDir(), "long-audio.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=2.5", "-c:a", "pcm_s16le", longWAV)
		video := importTestAsset(t, f, "proj-overlong", srcMP4)
		audio := importTestAsset(t, f, "proj-overlong", longWAV)
		job, err := enqueueMux(f, "proj-overlong", video, audio, mediajob.VideoMuxAudioParams{
			Mode:           mediajob.VideoMuxModeReplace,
			AudioVolumePct: 100,
			AudioOffsetMS:  200,
			DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
		})
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-overlong", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		probed := probeMuxOutputFile(t, outPath)
		if probed.audioDurationMS < video.DurationMS-150 || probed.audioDurationMS > video.DurationMS+150 {
			t.Fatalf("probed audioDurationMS = %d, want ~%d (truncated to video)", probed.audioDurationMS, video.DurationMS)
		}
	})

	t.Run("shortest_truncates_video_frame_accurately", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		srcMP4 := filepath.Join(t.TempDir(), "two-color.mp4")
		shortWAV := filepath.Join(t.TempDir(), "half-sec.wav")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1",
			"-f", "lavfi", "-i", "color=c=blue:s=128x96:r=10:d=1",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=2",
			"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map", "[v]", "-map", "2:a",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			srcMP4,
		)
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=660:duration=0.5", "-c:a", "pcm_s16le", shortWAV)
		video := importTestAsset(t, f, "proj-shortest", srcMP4)
		audio := importTestAsset(t, f, "proj-shortest", shortWAV)

		job, err := enqueueMux(f, "proj-shortest", video, audio, mediajob.VideoMuxAudioParams{
			Mode:           mediajob.VideoMuxModeReplace,
			AudioVolumePct: 100,
			AudioOffsetMS:  200,
			DurationPolicy: mediajob.VideoMuxDurationShortest,
		})
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-shortest", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		probed := probeMuxOutputFile(t, outPath)
		if probed.videoDurationMS < 550 || probed.videoDurationMS > 850 ||
			probed.audioDurationMS < 550 || probed.audioDurationMS > 850 {
			t.Fatalf("probed durations = video:%dms audio:%dms, want ~700ms", probed.videoDurationMS, probed.audioDurationMS)
		}
		if color := firstFrameColor(t, outPath); color != "red" {
			t.Fatalf("first frame = %s, want red", color)
		}
		var outParams mediajob.VideoMuxAudioOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &outParams); err != nil {
			t.Fatal(err)
		}
		if outParams.OutputDurationMS < 550 || outParams.OutputDurationMS > 850 {
			t.Fatalf("OutputDurationMS = %d, want ~700ms", outParams.OutputDurationMS)
		}
	})

	t.Run("low_level_linear_gain_and_cross_rate_mono_mix", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		silentMP4 := filepath.Join(t.TempDir(), "silent-gain.mp4")
		stereoMP4 := filepath.Join(t.TempDir(), "stereo48k.mp4")
		mono24WAV := filepath.Join(t.TempDir(), "mono24k.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", silentMP4)
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=red:s=128x96:r=10:d=1.2",
			"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.2",
			"-af", "volume=0.2",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-ar", "48000",
			stereoMP4,
		)
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "sine=frequency=880:sample_rate=24000:duration=1.2",
			"-af", "volume=0.2",
			"-c:a", "pcm_s16le", "-ac", "1", "-ar", "24000",
			mono24WAV,
		)

		silent := importTestAsset(t, f, "proj-gain", silentMP4)
		stereo := importTestAsset(t, f, "proj-gain", stereoMP4)
		mono := importTestAsset(t, f, "proj-gain", mono24WAV)

		runAndDecode := func(video asset.Asset, params mediajob.VideoMuxAudioParams) (string, []float32) {
			t.Helper()
			job, err := enqueueMux(f, "proj-gain", video, mono, params)
			if err != nil {
				t.Fatal(err)
			}
			done := waitForJobTerminal(t, f.service, "proj-gain", job.ID)
			if done.Status != mediajob.StatusSucceeded {
				t.Fatalf("done = %#v", done)
			}
			f.committer.mu.Lock()
			call := f.committer.calls[len(f.committer.calls)-1]
			f.committer.mu.Unlock()
			outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
			_, pcm := decodeStereoPCMFrames(t, outPath)
			return outPath, pcm
		}

		_, pcm100 := runAndDecode(silent, mediajob.VideoMuxAudioParams{
			Mode: mediajob.VideoMuxModeReplace, AudioVolumePct: 100, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
		})
		_, pcm25 := runAndDecode(silent, mediajob.VideoMuxAudioParams{
			Mode: mediajob.VideoMuxModeReplace, AudioVolumePct: 25, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
		})
		rms100, _ := windowRMSAndPeak(pcm100, 200, 900)
		rms25, _ := windowRMSAndPeak(pcm25, 200, 900)
		ratio := rms100 / rms25
		if ratio < 3.6 || ratio > 4.4 {
			t.Fatalf("linear gain ratio rms100/rms25 = %.2f (rms100=%.4f rms25=%.4f), want ~4.0", ratio, rms100, rms25)
		}

		mixPath, pcmMix := runAndDecode(stereo, mediajob.VideoMuxAudioParams{
			Mode: mediajob.VideoMuxModeMix, OriginalVolumePct: 100, AudioVolumePct: 100, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
		})
		probed := probeMuxOutputFile(t, mixPath)
		if probed.audioSampleRate != 48000 || probed.audioChannels != 2 || probed.audioCodec != "aac" {
			t.Fatalf("mix probed = %+v, want 48000Hz stereo aac", probed)
		}
		rmsMix, _ := windowRMSAndPeak(pcmMix, 200, 900)
		// 等幅双非相关正弦叠加（normalize=0 且 level=0）理论 RMS 约 sqrt(2)*rms100；若被 normalize 减半将约等于 0.707*rms100
		if rmsMix < rms100*1.20 || rmsMix > rms100*1.65 {
			t.Fatalf("rmsMix = %.4f vs single=%.4f, want ~%.4f (no halving, no auto-gain)", rmsMix, rms100, rms100*math.Sqrt2)
		}
	})
}
