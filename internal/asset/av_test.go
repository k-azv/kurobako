package asset_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func runFFmpeg(t *testing.T, args ...string) {
	t.Helper()
	if out, err := exec.Command("ffmpeg", append([]string{"-v", "error"}, args...)...).CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
}

func TestAVImportAndStreamingRanges(t *testing.T) {
	t.Parallel()
	for _, kind := range []string{"video", "audio"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			f := openMediaFixture(t)
			ext, path := ".mp4", filepath.Join(t.TempDir(), "sample.mp4")
			if kind == "video" {
				runFFmpeg(t, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c", "mpeg4", path)
			} else {
				ext, path = ".wav", filepath.Join(t.TempDir(), "sample.wav")
				runFFmpeg(t, "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", "-c", "pcm_s16le", path)
			}
			rec, err := f.service.ImportMediaFile(f.ctx, "project", path)
			if err != nil || rec.Kind != kind || rec.DurationMS < 900 ||
				(kind == "video" && (rec.Width != 160 || rec.Height != 90 || rec.FPS != 10)) ||
				(kind == "audio" && rec.FPS != 0) {
				t.Fatalf("import %s = %#v, err=%v", kind, rec, err)
			}
			if prev := f.service.Preview(rec); prev == nil || prev.FPS != rec.FPS {
				t.Fatalf("preview = %#v", prev)
			}
			f.reopen(t)
			if restored, err := f.service.GetAsset(f.ctx, rec.ID); err != nil || restored.DurationMS != rec.DurationMS || restored.FPS != rec.FPS {
				t.Fatalf("restored = %#v, err=%v", restored, err)
			}
			target := filepath.Join(t.TempDir(), "export"+ext)
			if err := f.service.ExportAssetToFile(f.ctx, rec.ID, target); err != nil {
				t.Fatal(err)
			}
			orig, _ := os.ReadFile(path)
			if exp, _ := os.ReadFile(target); !bytes.Equal(orig, exp) {
				t.Fatal("export bytes mismatch")
			}
			_ = os.WriteFile(path, []byte("forged media"), 0o600)
			if _, err := f.service.ImportMediaFile(f.ctx, "project", path); err == nil {
				t.Fatal("accepted forged media")
			}
		})
	}

	t.Run("streaming_upload_and_ranges", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		f.media.SetUploadHandler(asset.MediaUploadHandler(f.service))
		path := filepath.Join(t.TempDir(), "clip.mp4")
		runFFmpeg(t, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c", "libx264", path)
		data, _ := os.ReadFile(path)

		endpoint := f.service.ImageUploadURL("http://localhost") + "&project_id=project&name=clip.mp4"
		req, _ := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(data))
		req.Header.Set("Origin", "http://localhost")
		req.Header.Set("Content-Type", "video/mp4")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var rec asset.Asset
		decErr := json.NewDecoder(resp.Body).Decode(&rec)
		resp.Body.Close()
		if decErr != nil || resp.StatusCode != 200 || rec.Kind != "video" {
			t.Fatalf("upload = %#v, err=%v", rec, decErr)
		}

		for _, seg := range []struct {
			header     string
			start, end int
		}{{"bytes=0-31", 0, 32}, {"bytes=16-", 16, len(data)}} {
			r, _ := http.NewRequest(http.MethodGet, rec.MediaURL, nil)
			r.Header.Set("Range", seg.header)
			got, err := http.DefaultClient.Do(r)
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(got.Body)
			got.Body.Close()
			if got.StatusCode != 206 || got.Header.Get("Accept-Ranges") != "bytes" ||
				got.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/%d", seg.start, seg.end-1, len(data)) || !bytes.Equal(body, data[seg.start:seg.end]) {
				t.Fatalf("range %s = %d", seg.header, got.StatusCode)
			}
		}

		mpReq, _ := http.NewRequest(http.MethodGet, rec.MediaURL, nil)
		mpReq.Header.Set("Range", "bytes=0-7,16-31")
		mpResp, err := http.DefaultClient.Do(mpReq)
		if err != nil {
			t.Fatal(err)
		}
		defer mpResp.Body.Close()
		_, params, err := mime.ParseMediaType(mpResp.Header.Get("Content-Type"))
		if err != nil || mpResp.StatusCode != 206 {
			t.Fatalf("multipart = %v", err)
		}
		mr := multipart.NewReader(mpResp.Body, params["boundary"])
		for _, want := range [][]byte{data[:8], data[16:32]} {
			part, err := mr.NextPart()
			if err != nil {
				t.Fatal(err)
			}
			if actual, err := io.ReadAll(part); err != nil || !bytes.Equal(actual, want) {
				t.Fatal("multipart bytes mismatch")
			}
		}
	})
}

func TestFractionalFPSAndDamagedMP4(t *testing.T) {
	t.Parallel()
	t.Run("fractional_fps", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		path := filepath.Join(t.TempDir(), "fractional.mp4")
		runFFmpeg(t, "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30000/1001", "-t", "1", "-c:v", "libx264", path)
		if rec, err := f.service.ImportMediaFile(f.ctx, "project", path); err != nil || math.Abs(rec.FPS-30000.0/1001.0) > 0.0001 {
			t.Fatalf("fractional fps = %v, err=%v", rec.FPS, err)
		}
	})

	t.Run("damaged_mp4", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		path := filepath.Join(t.TempDir(), "clip.mp4")
		runFFmpeg(t, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libx264", "-movflags", "+faststart", path)
		orig, _ := os.ReadFile(path)
		offset := bytes.Index(orig, []byte("mdat"))
		if offset < 4 {
			t.Fatal("missing mdat")
		}
		for _, damage := range []string{"truncated", "corrupt"} {
			data := append([]byte(nil), orig...)
			if damage == "truncated" {
				data = data[:offset+4]
			} else {
				clear(data[offset+4:])
			}
			_ = os.WriteFile(path, data, 0o600)
			if _, err := f.service.ImportMediaFile(f.ctx, "project", path); !errors.Is(err, asset.ErrInvalidMedia) {
				t.Fatalf("%s err = %v, want ErrInvalidMedia", damage, err)
			}
			if list, _ := f.service.ListProjectAssets(f.ctx, "project"); len(list) != 0 {
				t.Fatalf("assets leaked: %#v", list)
			}
		}
	})
}

func TestMediaContainerAudioCoverRotationAndFLAC(t *testing.T) {
	t.Parallel()
	t.Run("containers", func(t *testing.T) {
		if testing.Short() {
			t.Skip("skipping multi-container codec matrix in -short mode")
		}
		t.Parallel()
		f := openMediaFixture(t)
		dir := t.TempDir()
		mkv, disguised := filepath.Join(dir, "source.mkv"), filepath.Join(dir, "disguised.webm")
		runFFmpeg(t, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libx264", mkv)
		mkvBytes, _ := os.ReadFile(mkv)
		_ = os.WriteFile(disguised, mkvBytes, 0o600)

		vp9MKV, disguisedVP9 := filepath.Join(dir, "vp9.mkv"), filepath.Join(dir, "disguised-vp9.webm")
		runFFmpeg(t, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libvpx-vp9", vp9MKV)
		vp9Bytes, _ := os.ReadFile(vp9MKV)
		_ = os.WriteFile(disguisedVP9, vp9Bytes, 0o600)

		mov := filepath.Join(dir, "clip.mov")
		runFFmpeg(t, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libx264", mov)

		for _, bad := range []string{mkv, disguised, disguisedVP9, mov} {
			if _, err := f.service.ImportMediaFile(f.ctx, "project", bad); err == nil {
				t.Fatalf("accepted incompatible container %s", filepath.Base(bad))
			}
		}
		webm := filepath.Join(dir, "clip.webm")
		runFFmpeg(t, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libvpx-vp9", webm)
		if rec, err := f.service.ImportMediaFile(f.ctx, "project", webm); err != nil || rec.Kind != "video" || rec.MIMEType != "video/webm" || filepath.Ext(rec.RelativePath) != ".webm" {
			t.Fatalf("webm = %#v, err=%v", rec, err)
		}
	})

	t.Run("audio_with_cover", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		path := filepath.Join(t.TempDir(), "cover.mp3")
		runFFmpeg(t, "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-f", "lavfi", "-i", "color=size=32x32",
			"-map", "0:a", "-map", "1:v", "-c:a", "libmp3lame", "-c:v", "mjpeg", "-frames:v", "1", "-disposition:v", "attached_pic", path)
		if rec, err := f.service.ImportMediaFile(f.ctx, "project", path); err != nil || rec.Kind != "audio" || rec.Width != 0 {
			t.Fatalf("audio = %#v, err=%v", rec, err)
		}
		if _, err := f.service.ImportImageFile(f.ctx, "project", path); err == nil {
			t.Fatal("image import accepted audio")
		}
	})

	t.Run("rotated_dimensions", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		src := filepath.Join(t.TempDir(), "source.mp4")
		runFFmpeg(t, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libx264", src)
		for _, rot := range []string{"90", "-90", "270", "-270"} {
			out := filepath.Join(t.TempDir(), "rot.mp4")
			runFFmpeg(t, "-display_rotation:v:0", rot, "-i", src, "-c", "copy", out)
			if rec, err := f.service.ImportMediaFile(f.ctx, "project", out); err != nil || rec.Width != 90 || rec.Height != 160 {
				t.Fatalf("rot %s = %#v, err=%v", rot, rec, err)
			}
		}
	})

	t.Run("flac_import_and_alias", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		f.media.SetUploadHandler(asset.MediaUploadHandler(f.service))
		path := filepath.Join(t.TempDir(), "sample.flac")
		runFFmpeg(t, "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", "-c:a", "flac", path)
		if rec, err := f.service.ImportMediaFile(f.ctx, "project", path); err != nil || rec.MIMEType != "audio/flac" || rec.DurationMS < 900 {
			t.Fatalf("flac = %#v, err=%v", rec, err)
		}
		data, _ := os.ReadFile(path)
		endpoint := f.service.ImageUploadURL("http://localhost") + "&project_id=project&name=alias.flac"
		for _, tc := range []struct {
			ct   string
			want int
		}{{"audio/x-flac", http.StatusOK}, {"audio/wav", http.StatusBadRequest}} {
			req, _ := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(data))
			req.Header.Set("Origin", "http://localhost")
			req.Header.Set("Content-Type", tc.ct)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			var up asset.Asset
			if tc.want == http.StatusOK {
				_ = json.NewDecoder(resp.Body).Decode(&up)
			}
			resp.Body.Close()
			if resp.StatusCode != tc.want || (tc.want == http.StatusOK && (up.MIMEType != "audio/flac" || filepath.Ext(up.RelativePath) != ".flac")) {
				t.Fatalf("upload %s = %d %#v", tc.ct, resp.StatusCode, up)
			}
		}
	})
}

func TestMediaToolExitAndProgressClassification(t *testing.T) {
	// serial: mutates PATH; keep serial
	f := openMediaFixture(t)
	unknown := filepath.Join(t.TempDir(), "unknown.bin")
	_ = os.WriteFile(unknown, []byte("not a media container"), 0o600)
	t.Setenv("PATH", t.TempDir())
	if _, err := f.service.ImportMediaFile(f.ctx, "project", unknown); err == nil || errors.Is(err, asset.ErrInvalidMedia) {
		t.Fatalf("missing tool err = %v", err)
	}
	ioDir := t.TempDir()
	testkit.WriteFakeCommand(t, ioDir, "ffprobe", testkit.FakeCommandSpec{
		PreStderr: "permission denied\n",
		ExitCode:  1,
	})
	t.Setenv("PATH", ioDir)
	if _, err := f.service.ImportMediaFile(f.ctx, "project", unknown); err == nil || errors.Is(err, asset.ErrInvalidMedia) {
		t.Fatalf("tool IO err = %v", err)
	}

	probePath := filepath.Join(t.TempDir(), "probe.mp4")
	_ = os.WriteFile(probePath, []byte("probe input"), 0o600)
	okProbe := &testkit.FakeCommandSpec{
		PreStdout: "{\"streams\":[{\"index\":0,\"codec_type\":\"video\",\"codec_name\":\"mpeg4\",\"avg_frame_rate\":\"10/1\",\"width\":16,\"height\":16}],\"format\":{\"format_name\":\"mov,mp4,m4a,3gp,3g2,mj2\",\"duration\":\"1.0\",\"tags\":{\"major_brand\":\"isom\"}}}\n",
	}

	for _, tc := range []struct {
		name                                     string
		ffprobe, ffmpeg                          *testkit.FakeCommandSpec
		wantInvalid, wantExit, wantSig, wantPass bool
	}{
		{"ffprobe_signal_corrupt", &testkit.FakeCommandSpec{PreStderr: "moov atom not found\n", SelfSignalTerm: true}, nil, false, true, true, false},
		{"ffprobe_generic_decode", &testkit.FakeCommandSpec{PreStderr: "error while decoding stream\n", ExitCode: 1}, nil, false, true, false, false},
		{"ffprobe_mixed_io_corrupt", &testkit.FakeCommandSpec{PreStderr: "input/output error\nmoov atom not found\n", ExitCode: 1}, nil, false, true, false, false},
		{"ffmpeg_signal_corrupt", okProbe, &testkit.FakeCommandSpec{PreStderr: "invalid nal unit\n", SelfSignalTerm: true}, false, true, true, false},
		{"ffmpeg_generic_decode", okProbe, &testkit.FakeCommandSpec{PreStderr: "error while decoding stream\n", ExitCode: 1}, false, true, false, false},
		{"ffmpeg_na_only", okProbe, &testkit.FakeCommandSpec{PreStdout: "out_time_us=N/A\n"}, false, false, false, false},
		{"ffmpeg_na_then_pos", okProbe, &testkit.FakeCommandSpec{PreStdout: "out_time_us=N/A\nout_time_us=100000\nprogress=end\n"}, false, false, false, true},
		{"ffmpeg_malformed_prog", okProbe, &testkit.FakeCommandSpec{PreStdout: "out_time_us=garbage\n"}, false, false, false, false},
		{"ffmpeg_neg_prog", okProbe, &testkit.FakeCommandSpec{PreStdout: "out_time_us=-1\n"}, false, false, false, false},
		{"ffmpeg_missing_prog", okProbe, &testkit.FakeCommandSpec{PreStdout: "progress=end\n"}, false, false, false, false},
		{"ffmpeg_zero_prog", okProbe, &testkit.FakeCommandSpec{PreStdout: "out_time_us=0\nprogress=end\n"}, true, false, false, false},
		{"ffmpeg_pos_prog", okProbe, &testkit.FakeCommandSpec{PreStdout: "out_time_us=100000\nprogress=end\n"}, false, false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.wantSig && runtime.GOOS == "windows" {
				t.Skip("POSIX signal exit classification is not supported on Windows")
			}
			dir := t.TempDir()
			if tc.ffprobe != nil {
				testkit.WriteFakeCommand(t, dir, "ffprobe", *tc.ffprobe)
			}
			if tc.ffmpeg != nil {
				testkit.WriteFakeCommand(t, dir, "ffmpeg", *tc.ffmpeg)
			}
			t.Setenv("PATH", dir)
			_, err := f.service.ImportMediaFile(f.ctx, "project", probePath)
			if tc.wantPass {
				if err != nil {
					t.Fatalf("unexpected err: %v", err)
				}
				return
			}
			if err == nil || errors.Is(err, asset.ErrInvalidMedia) != tc.wantInvalid {
				t.Fatalf("err = %v, wantInvalid=%v", err, tc.wantInvalid)
			}
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) != tc.wantExit || (tc.wantExit && tc.wantSig == exitErr.Exited()) {
				t.Fatalf("err = %v, wantExit=%v wantSig=%v", err, tc.wantExit, tc.wantSig)
			}
		})
	}
}

func TestImportAudioFileRejectsNonAudioAndDisguisedExtensions(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	dir := t.TempDir()

	validWAV := filepath.Join(dir, "voice.wav")
	runFFmpeg(t, "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.5", "-c:a", "pcm_s16le", validWAV)

	imgPath := filepath.Join(dir, "photo.png")
	if err := os.WriteFile(imgPath, testkit.PNGShade(16, 16, 40), 0o600); err != nil {
		t.Fatal(err)
	}
	disguisedImg := filepath.Join(dir, "disguised-image.wav")
	if err := os.WriteFile(disguisedImg, testkit.PNGShade(16, 16, 40), 0o600); err != nil {
		t.Fatal(err)
	}
	videoPath := filepath.Join(dir, "clip.mp4")
	runFFmpeg(t, "-f", "lavfi", "-i", "color=size=64x48:rate=10", "-t", "0.3", "-c:v", "libx264", "-pix_fmt", "yuv420p", videoPath)
	videoBytes, err := os.ReadFile(videoPath)
	if err != nil {
		t.Fatal(err)
	}
	disguisedVideo := filepath.Join(dir, "disguised-video.mp3")
	if err := os.WriteFile(disguisedVideo, videoBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	for _, bad := range []string{imgPath, disguisedImg, videoPath, disguisedVideo} {
		var appErr *platform.AppError
		if _, err := f.service.ImportAudioFile(f.ctx, "project", bad); !errors.As(err, &appErr) || appErr.Code != "media_type_mismatch" || !errors.Is(err, asset.ErrInvalidMedia) {
			t.Fatalf("ImportAudioFile(%s) err = %v, want media_type_mismatch wrapping ErrInvalidMedia", filepath.Base(bad), err)
		}
		if list, err := f.service.ListProjectAssets(f.ctx, "project"); err != nil || len(list) != 0 {
			t.Fatalf("assets leaked after rejected %s: len=%d err=%v", filepath.Base(bad), len(list), err)
		}
	}

	imported, err := f.service.ImportAudioFile(f.ctx, "project", validWAV)
	if err != nil || imported.Kind != "audio" || imported.MIMEType != "audio/wav" || imported.DurationMS < 400 {
		t.Fatalf("ImportAudioFile(validWAV) = %#v, err=%v", imported, err)
	}
	if list, err := f.service.ListProjectAssets(f.ctx, "project"); err != nil || len(list) != 1 {
		t.Fatalf("assets after valid import: len=%d err=%v", len(list), err)
	}
}

func TestVideoStreamDurationProbingAndPersistence(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	dir := t.TempDir()

	mp4Path := filepath.Join(dir, "av-mismatch.mp4")
	runFFmpeg(t,
		"-f", "lavfi", "-i", "color=c=red:s=128x96:r=25:d=2",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=6",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
		mp4Path,
	)
	mp4Rec, err := f.service.ImportMediaFile(f.ctx, "project", mp4Path)
	if err != nil {
		t.Fatalf("import mp4: %v", err)
	}
	if mp4Rec.DurationMS < 5800 || mp4Rec.DurationMS > 6200 {
		t.Fatalf("mp4 container DurationMS = %d, want ~6000", mp4Rec.DurationMS)
	}
	if mp4Rec.VideoDurationMS < 1900 || mp4Rec.VideoDurationMS > 2100 ||
		mp4Rec.EffectiveVideoDurationMS() != mp4Rec.VideoDurationMS {
		t.Fatalf("mp4 VideoDurationMS = %d (effective=%d), want ~2000", mp4Rec.VideoDurationMS, mp4Rec.EffectiveVideoDurationMS())
	}
	if prev := f.service.Preview(mp4Rec); prev == nil || prev.VideoDurationMS != mp4Rec.VideoDurationMS {
		t.Fatalf("mp4 preview = %#v, want VideoDurationMS=%d", prev, mp4Rec.VideoDurationMS)
	}

	t.Run("webm_vp9", func(t *testing.T) {
		if testing.Short() {
			t.Skip("skipping multi-container codec matrix in -short mode")
		}
		webmPath := filepath.Join(dir, "av-mismatch.webm")
		runFFmpeg(t,
			"-f", "lavfi", "-i", "color=c=red:s=128x96:r=25:d=2",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=6",
			"-c:v", "libvpx-vp9", "-c:a", "libopus",
			webmPath,
		)
		webmRec, err := f.service.ImportMediaFile(f.ctx, "project", webmPath)
		if err != nil {
			t.Fatalf("import webm: %v", err)
		}
		if webmRec.DurationMS < 5800 || webmRec.DurationMS > 6200 {
			t.Fatalf("webm container DurationMS = %d, want ~6000", webmRec.DurationMS)
		}
		if webmRec.VideoDurationMS < 1900 || webmRec.VideoDurationMS > 2100 {
			t.Fatalf("webm VideoDurationMS = %d, want ~2000", webmRec.VideoDurationMS)
		}

		offsetWebmPath := filepath.Join(dir, "av-offset.webm")
		runFFmpeg(t,
			"-itsoffset", "0.06", "-f", "lavfi", "-i", "color=c=blue:s=64x48:r=25:d=2",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=6",
			"-c:v", "libvpx-vp9", "-c:a", "libopus", "-copyts",
			offsetWebmPath,
		)
		offsetWebmRec, err := f.service.ImportMediaFile(f.ctx, "project", offsetWebmPath)
		if err != nil {
			t.Fatalf("import offset webm: %v", err)
		}
		if offsetWebmRec.VideoDurationMS < 1950 || offsetWebmRec.VideoDurationMS > 2050 {
			t.Fatalf("offset webm VideoDurationMS = %d, want ~2000 (start_time deducted)", offsetWebmRec.VideoDurationMS)
		}
	})

	wavPath := filepath.Join(dir, "tone.wav")
	runFFmpeg(t, "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.5", "-c:a", "pcm_s16le", wavPath)
	wavRec, err := f.service.ImportMediaFile(f.ctx, "project", wavPath)
	if err != nil || wavRec.VideoDurationMS != 0 || wavRec.EffectiveVideoDurationMS() != wavRec.DurationMS {
		t.Fatalf("wav rec = %#v, err=%v", wavRec, err)
	}

	f.reopen(t)
	restored, err := f.service.GetAsset(f.ctx, mp4Rec.ID)
	if err != nil || restored.DurationMS != mp4Rec.DurationMS || restored.VideoDurationMS != mp4Rec.VideoDurationMS {
		t.Fatalf("restored mp4 = %#v, err=%v", restored, err)
	}
}
