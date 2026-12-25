package mediajob_test

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func importTestAudioFile(t *testing.T, f *testFixture, projectID, path string) asset.Asset {
	t.Helper()
	rec, err := f.assets.ImportMediaFile(f.ctx, projectID, path)
	if err != nil {
		t.Fatalf("import audio %s: %v", path, err)
	}
	return rec
}

func enqueueFade(f *testFixture, projectID string, src asset.Asset, fadeInMS, fadeOutMS int64) (mediajob.JobSummary, error) {
	return f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      projectID,
		Operation:      mediajob.OperationAudioFade,
		SourceNodeID:   "src-audio-node",
		SourceNodeName: "Source Audio",
		SourceNodeKind: "audio",
		Inputs: []mediajob.InputRef{{
			SlotIndex: 0,
			Role:      "source",
			Kind:      "audio",
			AssetID:   src.ID,
			BlobID:    src.BlobID,
			Name:      src.Name,
		}},
		Params: mediajob.AudioFadeParams{
			FadeInMS:         fadeInMS,
			FadeOutMS:        fadeOutMS,
			SourceDurationMS: src.DurationMS,
		},
	})
}

type probedAudioOutput struct {
	formatName string
	audioCount int
	videoCount int
	audioCodec string
}

func probeAudioOutputFile(t *testing.T, path string) probedAudioOutput {
	t.Helper()
	out, err := exec.Command("ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path).Output()
	if err != nil {
		t.Fatalf("ffprobe %s: %v", path, err)
	}
	var parsed struct {
		Format struct {
			FormatName string `json:"format_name"`
		} `json:"format"`
		Streams []struct {
			CodecType string `json:"codec_type"`
			CodecName string `json:"codec_name"`
			Duration  string `json:"duration"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		t.Fatalf("parse ffprobe json: %v", err)
	}
	res := probedAudioOutput{formatName: parsed.Format.FormatName}
	for _, s := range parsed.Streams {
		switch s.CodecType {
		case "audio":
			res.audioCount++
			if res.audioCodec == "" {
				res.audioCodec = s.CodecName
			}
		case "video":
			res.videoCount++
		}
	}
	return res
}

func decodeAudioRMS(t *testing.T, path string, startMS, durationMS int64) float64 {
	t.Helper()
	const sampleRate = 16000
	cmd := exec.Command("ffmpeg", "-v", "error",
		"-i", path,
		"-vn", "-ac", "1", "-ar", "16000",
		"-f", "f32le", "-")
	pcm, err := cmd.Output()
	if err != nil {
		t.Fatalf("decode pcm %s: %v", path, err)
	}
	totalSamples := len(pcm) / 4
	start := int(startMS * sampleRate / 1000)
	count := int(durationMS * sampleRate / 1000)
	if start < 0 || count <= 0 || start+count > totalSamples {
		t.Fatalf("rms window [%d,%d) out of range (totalSamples=%d, durMS=%d)", start, start+count, totalSamples, totalSamples*1000/sampleRate)
	}
	var sumSq float64
	for i := start; i < start+count; i++ {
		bits := binary.LittleEndian.Uint32(pcm[i*4 : i*4+4])
		sample := float64(math.Float32frombits(bits))
		sumSq += sample * sample
	}
	return math.Sqrt(sumSq / float64(count))
}

func TestAudioFadeValidationAndArchiveMetadata(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t, nil)
	baseReq := func(fadeIn, fadeOut, dur int64) mediajob.EnqueueRequest {
		return mediajob.EnqueueRequest{
			ProjectID:      "proj-fade-val",
			Operation:      mediajob.OperationAudioFade,
			SourceNodeID:   "n1",
			SourceNodeName: "Audio",
			SourceNodeKind: "audio",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: "a1", BlobID: "b1", Name: "voice.wav"}},
			Params: mediajob.AudioFadeParams{
				FadeInMS:         fadeIn,
				FadeOutMS:        fadeOut,
				SourceDurationMS: dur,
			},
		}
	}
	cases := []struct {
		name string
		req  mediajob.EnqueueRequest
		want string
	}{
		{"zero_source_duration", baseReq(100, 0, 0), mediajob.CodeAudioFadeInvalidParams},
		{"negative_source_duration", baseReq(100, 0, -1), mediajob.CodeAudioFadeInvalidParams},
		{"source_too_short", baseReq(100, 0, 99), mediajob.CodeAudioFadeSourceTooShort},
		{"negative_fade_in", baseReq(-1, 100, 1000), mediajob.CodeAudioFadeInvalidParams},
		{"negative_fade_out", baseReq(100, -1, 1000), mediajob.CodeAudioFadeInvalidParams},
		{"both_zero_unchanged", baseReq(0, 0, 1000), mediajob.CodeAudioFadeUnchanged},
		{"fade_in_too_short", baseReq(99, 0, 1000), mediajob.CodeAudioFadeTooShort},
		{"fade_out_too_short", baseReq(0, 99, 1000), mediajob.CodeAudioFadeTooShort},
		{"overlap_exceeds_duration", baseReq(600, 401, 1000), mediajob.CodeAudioFadeOverlap},
		{"wrong_input_kind", mediajob.EnqueueRequest{
			ProjectID: "proj-fade-val", Operation: mediajob.OperationAudioFade,
			SourceNodeID: "n1", SourceNodeName: "Video", SourceNodeKind: "video",
			Inputs: []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a1", BlobID: "b1", Name: "clip.mp4"}},
			Params: mediajob.AudioFadeParams{FadeInMS: 200, FadeOutMS: 0, SourceDurationMS: 1000},
		}, mediajob.CodeLocalTranscodeFailed},
		{"wrong_input_role", mediajob.EnqueueRequest{
			ProjectID: "proj-fade-val", Operation: mediajob.OperationAudioFade,
			SourceNodeID: "n1", SourceNodeName: "Audio", SourceNodeKind: "audio",
			Inputs: []mediajob.InputRef{{SlotIndex: 0, Role: "reference", Kind: "audio", AssetID: "a1", BlobID: "b1", Name: "voice.wav"}},
			Params: mediajob.AudioFadeParams{FadeInMS: 200, FadeOutMS: 0, SourceDurationMS: 1000},
		}, mediajob.CodeLocalTranscodeFailed},
		{"multiple_inputs", mediajob.EnqueueRequest{
			ProjectID: "proj-fade-val", Operation: mediajob.OperationAudioFade,
			SourceNodeID: "n1", SourceNodeName: "Audio", SourceNodeKind: "audio",
			Inputs: []mediajob.InputRef{
				{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: "a1", BlobID: "b1", Name: "v1.wav"},
				{SlotIndex: 1, Role: "source", Kind: "audio", AssetID: "a2", BlobID: "b2", Name: "v2.wav"},
			},
			Params: mediajob.AudioFadeParams{FadeInMS: 200, FadeOutMS: 0, SourceDurationMS: 1000},
		}, mediajob.CodeLocalTranscodeFailed},
		{"missing_params", mediajob.EnqueueRequest{
			ProjectID: "proj-fade-val", Operation: mediajob.OperationAudioFade,
			SourceNodeID: "n1", SourceNodeName: "Audio", SourceNodeKind: "audio",
			Inputs: []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "audio", AssetID: "a1", BlobID: "b1", Name: "v1.wav"}},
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

	t.Run("missing_ffprobe_error_code", func(t *testing.T) {
		t.Parallel()
		fm := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFprobePath = filepath.Join(t.TempDir(), "nonexistent-ffprobe")
		})
		path := filepath.Join(t.TempDir(), "src.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "pcm_s16le", path)
		src := importTestAudioFile(t, fm, "proj-noprobe", path)
		job, err := enqueueFade(fm, "proj-noprobe", src, 200, 0)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, fm.service, "proj-noprobe", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeFFmpegNotFound {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeFFmpegNotFound)
		}
	})
}

func TestAudioFadeRealFFmpegCases(t *testing.T) {
	t.Parallel()

	t.Run("wav_16bit_both_fades", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "src16.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=1.6", "-ar", "44100", "-c:a", "pcm_s16le", path)
		src := importTestAudioFile(t, f, "proj-wav16", path)
		job, err := enqueueFade(f, "proj-wav16", src, 400, 400)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-wav16", job.ID)
		if done.Status != mediajob.StatusSucceeded || done.Progress != 1 {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		if call.ArchiveSuffix != "-fade-in00m00s400ms-out00m00s400ms" || call.OutputKind != "audio" {
			t.Fatalf("call = %#v", call)
		}
		if call.PreparedMedia.Blob.MIMEType != "audio/wav" || filepath.Ext(call.PreparedMedia.Blob.RelativePath) != ".wav" {
			t.Fatalf("blob = %#v", call.PreparedMedia.Blob)
		}
		var params mediajob.AudioFadeOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatal(err)
		}
		if params.FadeInMS != 400 || params.FadeOutMS != 400 || params.Curve != "tri" ||
			params.OutputFormat != "wav" || params.SourceDurationMS != 1600 || params.OutputDurationMS != 1600 {
			t.Fatalf("params = %+v", params)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		probed := probeAudioOutputFile(t, outPath)
		if probed.formatName != "wav" || probed.audioCodec != "pcm_s16le" || probed.audioCount != 1 || probed.videoCount != 0 {
			t.Fatalf("probed = %+v", probed)
		}
		head := decodeAudioRMS(t, outPath, 0, 80)
		mid := decodeAudioRMS(t, outPath, 600, 400)
		tail := decodeAudioRMS(t, outPath, 1520, 80)
		srcMid := decodeAudioRMS(t, path, 600, 400)
		if head >= mid*0.2 || tail >= mid*0.2 || math.Abs(mid-srcMid) > srcMid*0.05 {
			t.Fatalf("rms head=%.4f mid=%.4f tail=%.4f srcMid=%.4f", head, mid, tail, srcMid)
		}
	})

	t.Run("wav_24bit_fade_in_only_outputs_pcm_s16le", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "src24.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-ar", "48000", "-c:a", "pcm_s24le", path)
		src := importTestAudioFile(t, f, "proj-wav24", path)
		job, err := enqueueFade(f, "proj-wav24", src, 500, 0)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-wav24", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		if call.ArchiveSuffix != "-fade-in00m00s500ms-out00m00s000ms" {
			t.Fatalf("suffix = %q", call.ArchiveSuffix)
		}
		var params mediajob.AudioFadeOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatal(err)
		}
		if params.FadeInMS != 500 || params.FadeOutMS != 0 || params.OutputFormat != "wav" {
			t.Fatalf("params = %+v", params)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		probed := probeAudioOutputFile(t, outPath)
		if probed.formatName != "wav" || probed.audioCodec != "pcm_s16le" || probed.audioCount != 1 {
			t.Fatalf("probed = %+v", probed)
		}
		head := decodeAudioRMS(t, outPath, 0, 80)
		mid := decodeAudioRMS(t, outPath, 600, 200)
		tail := decodeAudioRMS(t, outPath, 1000, 180)
		if head >= mid*0.2 || tail < mid*0.9 {
			t.Fatalf("fade-in-only rms head=%.4f mid=%.4f tail=%.4f", head, mid, tail)
		}
	})

	t.Run("mp3_with_attached_pic_cover_fade_out_only", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		coverPath := testkit.WritePNG(t, "", "cover.png", 32, 32)
		path := filepath.Join(t.TempDir(), "cover.mp3")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.6",
			"-i", coverPath,
			"-map", "0:a", "-map", "1:v",
			"-c:a", "libmp3lame", "-q:a", "2",
			"-c:v", "png", "-disposition:v:0", "attached_pic",
			path,
		)
		src := importTestAudioFile(t, f, "proj-mp3", path)
		job, err := enqueueFade(f, "proj-mp3", src, 0, 500)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-mp3", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		if call.PreparedMedia.Blob.MIMEType != "audio/mpeg" || filepath.Ext(call.PreparedMedia.Blob.RelativePath) != ".mp3" {
			t.Fatalf("blob = %#v", call.PreparedMedia.Blob)
		}
		var params mediajob.AudioFadeOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatal(err)
		}
		if params.FadeInMS != 0 || params.FadeOutMS != 500 || params.OutputFormat != "mp3" || params.Curve != "tri" {
			t.Fatalf("params = %+v", params)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		probed := probeAudioOutputFile(t, outPath)
		if probed.formatName != "mp3" || probed.audioCodec != "mp3" || probed.audioCount != 1 || probed.videoCount != 0 {
			t.Fatalf("probed = %+v", probed)
		}
		head := decodeAudioRMS(t, outPath, 20, 150)
		mid := decodeAudioRMS(t, outPath, 500, 300)
		tail := decodeAudioRMS(t, outPath, 1500, 80)
		if head < mid*0.9 || tail >= mid*0.2 {
			t.Fatalf("fade-out-only mp3 rms head=%.4f mid=%.4f tail=%.4f", head, mid, tail)
		}
	})

	t.Run("flac_both_fades", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "src.flac")
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=1.6", "-c:a", "flac", path)
		src := importTestAudioFile(t, f, "proj-flac", path)
		job, err := enqueueFade(f, "proj-flac", src, 400, 400)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-flac", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		if call.PreparedMedia.Blob.MIMEType != "audio/flac" || filepath.Ext(call.PreparedMedia.Blob.RelativePath) != ".flac" {
			t.Fatalf("blob = %#v", call.PreparedMedia.Blob)
		}
		var params mediajob.AudioFadeOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatal(err)
		}
		if params.OutputFormat != "flac" || params.Curve != "tri" {
			t.Fatalf("params = %+v", params)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		probed := probeAudioOutputFile(t, outPath)
		if probed.formatName != "flac" || probed.audioCodec != "flac" || probed.audioCount != 1 {
			t.Fatalf("probed = %+v", probed)
		}
		head := decodeAudioRMS(t, outPath, 0, 80)
		mid := decodeAudioRMS(t, outPath, 600, 400)
		tail := decodeAudioRMS(t, outPath, 1520, 80)
		if head >= mid*0.2 || tail >= mid*0.2 {
			t.Fatalf("flac rms head=%.4f mid=%.4f tail=%.4f", head, mid, tail)
		}
	})

	for _, codec := range []struct {
		name    string
		encoder string
		want    string
	}{
		{"vorbis", "libvorbis", "vorbis"},
		{"opus", "libopus", "opus"},
	} {
		t.Run("ogg_"+codec.name+"_both_fades", func(t *testing.T) {
			t.Parallel()
			f := newTestFixture(t, nil)
			path := filepath.Join(t.TempDir(), "src-"+codec.name+".ogg")
			runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=1.6", "-c:a", codec.encoder, path)
			src := importTestAudioFile(t, f, "proj-ogg-"+codec.name, path)
			job, err := enqueueFade(f, "proj-ogg-"+codec.name, src, 400, 400)
			if err != nil {
				t.Fatal(err)
			}
			done := waitForJobTerminal(t, f.service, "proj-ogg-"+codec.name, job.ID)
			if done.Status != mediajob.StatusSucceeded {
				t.Fatalf("done = %#v", done)
			}
			f.committer.mu.Lock()
			call := f.committer.calls[0]
			f.committer.mu.Unlock()
			if call.PreparedMedia.Blob.MIMEType != "audio/ogg" || filepath.Ext(call.PreparedMedia.Blob.RelativePath) != ".ogg" {
				t.Fatalf("blob = %#v", call.PreparedMedia.Blob)
			}
			var params mediajob.AudioFadeOutputParams
			if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
				t.Fatal(err)
			}
			if params.OutputFormat != "ogg" || params.Curve != "tri" {
				t.Fatalf("params = %+v", params)
			}
			outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
			probed := probeAudioOutputFile(t, outPath)
			if probed.formatName != "ogg" || probed.audioCodec != codec.want || probed.audioCount != 1 {
				t.Fatalf("probed = %+v, want ogg/%s", probed, codec.want)
			}
			head := decodeAudioRMS(t, outPath, 20, 80)
			mid := decodeAudioRMS(t, outPath, 600, 400)
			tail := decodeAudioRMS(t, outPath, 1500, 80)
			if head >= mid*0.25 || tail >= mid*0.25 {
				t.Fatalf("ogg/%s rms head=%.4f mid=%.4f tail=%.4f", codec.name, head, mid, tail)
			}
		})
	}

	t.Run("ogg_multistream_uses_selected_stream_duration", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "multi.ogg")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
			"-f", "lavfi", "-i", "sine=frequency=880:duration=3.0",
			"-map", "0:a", "-map", "1:a",
			"-c:a", "libvorbis", "-q:a", "5",
			path,
		)
		src := importTestAudioFile(t, f, "proj-ogg-multi", path)
		if src.DurationMS < 2500 {
			t.Fatalf("expected multi-stream container duration >= 2500ms, got %dms", src.DurationMS)
		}
		// 若错误使用容器时长 3000ms，则 fade_out=400ms 会落在 2600ms 之后，首轨末尾（900..1000ms）不会被衰减
		job, err := enqueueFade(f, "proj-ogg-multi", src, 0, 400)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-ogg-multi", job.ID)
		if done.Status != mediajob.StatusSucceeded {
			t.Fatalf("done = %#v", done)
		}
		f.committer.mu.Lock()
		call := f.committer.calls[0]
		f.committer.mu.Unlock()
		var params mediajob.AudioFadeOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatal(err)
		}
		if params.SourceDurationMS < 900 || params.SourceDurationMS > 1100 ||
			params.OutputDurationMS < 900 || params.OutputDurationMS > 1100 {
			t.Fatalf("params = %+v, want effective stream duration ~1000ms", params)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		mid := decodeAudioRMS(t, outPath, 200, 200)
		tail := decodeAudioRMS(t, outPath, 920, 70)
		if tail >= mid*0.25 {
			t.Fatalf("multi-stream ogg tail not faded: mid=%.4f tail=%.4f", mid, tail)
		}

		// 若入队参数超过首轨有效时长但在容器时长内，Prepare 复核必须拦截并返回 audio_fade_overlap
		overlapJob, err := enqueueFade(f, "proj-ogg-multi", src, 1200, 0)
		if err != nil {
			t.Fatal(err)
		}
		overlapDone := waitForJobTerminal(t, f.service, "proj-ogg-multi", overlapJob.ID)
		if overlapDone.Status != mediajob.StatusFailed || overlapDone.ErrorCode != mediajob.CodeAudioFadeOverlap {
			t.Fatalf("overlapDone = %#v, want failed(%s)", overlapDone, mediajob.CodeAudioFadeOverlap)
		}
	})

	t.Run("truncated_wav_rejects_short_output", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		fullPath := filepath.Join(t.TempDir(), "full.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=3.0", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", fullPath)
		raw, err := os.ReadFile(fullPath)
		if err != nil {
			t.Fatal(err)
		}
		src := importTestAudioFile(t, f, "proj-trunc-wav", fullPath)
		blobPath, err := f.assets.ResolveBlobPath(f.ctx, src.BlobID)
		if err != nil {
			t.Fatal(err)
		}
		// 保留完整 WAV 头（声称 3.0s）但截断 PCM 数据至约 0.5s，模拟提前 EOF 的损坏源
		if err := os.WriteFile(blobPath, raw[:len(raw)/6], 0o600); err != nil {
			t.Fatal(err)
		}
		baselineFiles := countRegularFiles(t, f.media.Root())
		job, err := enqueueFade(f, "proj-trunc-wav", src, 200, 200)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-trunc-wav", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeLocalTranscodeFailed {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeLocalTranscodeFailed)
		}
		f.committer.mu.Lock()
		callCount := len(f.committer.calls)
		f.committer.mu.Unlock()
		if callCount != 0 {
			t.Fatalf("expected 0 commit calls for truncated wav, got %d", callCount)
		}
		if after := countRegularFiles(t, f.media.Root()); after != baselineFiles {
			t.Fatalf("managed media files = %d, want %d", after, baselineFiles)
		}
		if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})

	t.Run("short_output_rejected_by_duration_tolerance", func(t *testing.T) {
		t.Parallel()
		shortOut := filepath.Join(t.TempDir(), "short.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3", "-c:a", "pcm_s16le", shortOut)
		// 模拟 FFmpeg 以退出码 0 提前结束并产出严重短于有效音轨时长的合法音频
		fakeFFmpeg := filepath.Join(t.TempDir(), "short-ffmpeg.sh")
		quotedShort := "'" + strings.ReplaceAll(shortOut, "'", "'\\''") + "'"
		body := "#!/bin/sh\nset -eu\nout=\"\"\nfor arg in \"$@\"; do out=\"$arg\"; done\ncp " + quotedShort + " \"$out\"\n"
		if err := os.WriteFile(fakeFFmpeg, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = fakeFFmpeg
		})
		srcPath := filepath.Join(t.TempDir(), "src.wav")
		runFFmpegTest(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=1.6", "-c:a", "pcm_s16le", srcPath)
		src := importTestAudioFile(t, f, "proj-short-out", srcPath)
		baselineFiles := countRegularFiles(t, f.media.Root())
		job, err := enqueueFade(f, "proj-short-out", src, 200, 200)
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, f.service, "proj-short-out", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeLocalTranscodeFailed {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeLocalTranscodeFailed)
		}
		f.committer.mu.Lock()
		callCount := len(f.committer.calls)
		f.committer.mu.Unlock()
		if callCount != 0 {
			t.Fatalf("expected 0 commit calls for short output, got %d", callCount)
		}
		if after := countRegularFiles(t, f.media.Root()); after != baselineFiles {
			t.Fatalf("managed media files = %d, want %d", after, baselineFiles)
		}
		if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})
}
