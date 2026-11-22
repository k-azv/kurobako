package asset_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/k-azv/kurobako/internal/asset"
	"io"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestAVImport(test *testing.T) {
	for _, kind := range []string{"video", "audio"} {
		test.Run(kind, func(test *testing.T) {
			fixture := openMediaFixture(test)
			extension, source, codec := ".mp4", "color=size=160x90:rate=10", "mpeg4"
			if kind == "audio" {
				extension, source, codec = ".wav", "sine=frequency=440", "pcm_s16le"
			}
			path := filepath.Join(test.TempDir(), "sample"+extension)
			command := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", source, "-t", "1", "-c", codec, path)
			if output, err := command.CombinedOutput(); err != nil {
				test.Fatalf("sample: %v %s", err, output)
			}
			record, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path)
			if err != nil {
				test.Fatal(err)
			}
			if record.Kind != kind || record.DurationMS < 900 || (kind == "video" && (record.Width != 160 || record.Height != 90)) {
				test.Fatalf("metadata: %#v", record)
			}
			if kind == "video" && record.FPS != 10 {
				test.Fatalf("video fps = %v, want 10", record.FPS)
			}
			if kind == "audio" && record.FPS != 0 {
				test.Fatalf("audio fps = %v, want unknown", record.FPS)
			}
			preview := fixture.service.Preview(record)
			if preview == nil || preview.FPS != record.FPS {
				test.Fatalf("preview: %#v", preview)
			}
			fixture.reopen(test)
			restored, err := fixture.service.GetAsset(fixture.ctx, record.ID)
			if err != nil || restored.DurationMS != record.DurationMS || restored.FPS != record.FPS {
				test.Fatalf("restore: %#v %v", restored, err)
			}
			target := filepath.Join(test.TempDir(), "export"+extension)
			if err := fixture.service.ExportAssetToFile(fixture.ctx, record.ID, target); err != nil {
				test.Fatal(err)
			}
			original, _ := os.ReadFile(path)
			exported, _ := os.ReadFile(target)
			if !bytes.Equal(original, exported) {
				test.Fatal("export bytes")
			}
			if err := os.WriteFile(path, []byte("forged media"), 0600); err != nil {
				test.Fatal(err)
			}
			if _, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path); err == nil {
				test.Fatal("accepted forged media")
			}
		})
	}
}

func TestAVStreamingUploadAndRanges(test *testing.T) {
	fixture := openMediaFixture(test)
	fixture.media.SetUploadHandler(asset.MediaUploadHandler(fixture.service))
	path := filepath.Join(test.TempDir(), "clip.mp4")
	if output, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c", "libx264", path).CombinedOutput(); err != nil {
		test.Fatalf("%s %v", output, err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		test.Fatal(err)
	}
	endpoint := fixture.service.ImageUploadURL("http://localhost") + "&project_id=project&name=clip.mp4"
	request, err := http.NewRequest("POST", endpoint, bytes.NewReader(data))
	if err != nil {
		test.Fatal(err)
	}
	request.Header.Set("Origin", "http://localhost")
	request.Header.Set("Content-Type", "video/mp4")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		test.Fatal(err)
	}
	var record asset.Asset
	err = json.NewDecoder(response.Body).Decode(&record)
	response.Body.Close()
	if err != nil || response.StatusCode != 200 || record.Kind != "video" {
		test.Fatalf("upload: %#v %v", record, err)
	}
	for _, specification := range []struct {
		header     string
		start, end int
	}{{"bytes=0-31", 0, 32}, {"bytes=16-", 16, len(data)}} {
		request, _ := http.NewRequest("GET", record.MediaURL, nil)
		request.Header.Set("Range", specification.header)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			test.Fatal(err)
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		if err != nil || response.StatusCode != 206 || response.Header.Get("Accept-Ranges") != "bytes" || response.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/%d", specification.start, specification.end-1, len(data)) || !bytes.Equal(body, data[specification.start:specification.end]) {
			test.Fatalf("range %s: %d %v", specification.header, response.StatusCode, err)
		}
	}
	request, _ = http.NewRequest("GET", record.MediaURL, nil)
	request.Header.Set("Range", "bytes=0-7,16-31")
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		test.Fatal(err)
	}
	defer response.Body.Close()
	_, parameters, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil || response.StatusCode != 206 {
		test.Fatalf("multipart: %v", err)
	}
	reader := multipart.NewReader(response.Body, parameters["boundary"])
	for _, expected := range [][]byte{data[:8], data[16:32]} {
		part, err := reader.NextPart()
		if err != nil {
			test.Fatal(err)
		}
		actual, err := io.ReadAll(part)
		if err != nil || !bytes.Equal(actual, expected) {
			test.Fatal("multipart bytes")
		}
	}
}

func TestFractionalVideoFPS(test *testing.T) {
	fixture := openMediaFixture(test)
	path := filepath.Join(test.TempDir(), "fractional.mp4")
	runFFmpeg(
		test,
		"-f", "lavfi",
		"-i", "testsrc2=size=160x90:rate=30000/1001",
		"-t", "1",
		"-c:v", "libx264",
		path,
	)
	record, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	if math.Abs(record.FPS-30000.0/1001.0) > 0.0001 {
		test.Fatalf("fractional fps = %v", record.FPS)
	}
}

func runFFmpeg(test *testing.T, args ...string) {
	test.Helper()
	if output, err := exec.Command("ffmpeg", append([]string{"-v", "error"}, args...)...).CombinedOutput(); err != nil {
		test.Fatalf("ffmpeg: %v %s", err, output)
	}
}

func TestRejectDamagedMP4(test *testing.T) {
	fixture := openMediaFixture(test)
	path := filepath.Join(test.TempDir(), "clip.mp4")
	runFFmpeg(test, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libx264", "-movflags", "+faststart", path)
	original, err := os.ReadFile(path)
	if err != nil {
		test.Fatal(err)
	}
	offset := bytes.Index(original, []byte("mdat"))
	if offset < 4 {
		test.Fatal("missing mdat")
	}
	for _, damage := range []string{"truncated", "corrupt"} {
		test.Run(damage, func(test *testing.T) {
			data := append([]byte(nil), original...)
			if damage == "truncated" {
				data = data[:offset+4]
			} else {
				clear(data[offset+4:])
			}
			if err := os.WriteFile(path, data, 0600); err != nil {
				test.Fatal(err)
			}
			_, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path)
			if err == nil {
				test.Fatal("accepted damaged MP4")
			}
			if !errors.Is(err, asset.ErrInvalidMedia) {
				test.Fatalf("damaged MP4 error = %v, want ErrInvalidMedia", err)
			}
			records, err := fixture.service.ListProjectAssets(fixture.ctx, "project")
			if err != nil || len(records) != 0 {
				test.Fatalf("assets: %#v %v", records, err)
			}
		})
	}
}

func TestMediaToolFailuresKeepOriginalClassification(test *testing.T) {
	fixture := openMediaFixture(test)
	path := filepath.Join(test.TempDir(), "unknown.bin")
	if err := os.WriteFile(path, []byte("not a media container"), 0o600); err != nil {
		test.Fatal(err)
	}
	test.Setenv("PATH", test.TempDir())
	_, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path)
	if err == nil {
		test.Fatal("accepted media without probing tools")
	}
	if errors.Is(err, asset.ErrInvalidMedia) {
		test.Fatalf("missing tool was classified as invalid media: %v", err)
	}

	toolDir := test.TempDir()
	if err := os.WriteFile(filepath.Join(toolDir, "ffprobe"), []byte("#!/bin/sh\necho 'permission denied' >&2\nexit 1\n"), 0o700); err != nil {
		test.Fatal(err)
	}
	test.Setenv("PATH", toolDir)
	_, err = fixture.service.ImportMediaFile(fixture.ctx, "project", path)
	if err == nil {
		test.Fatal("accepted media after a tool IO failure")
	}
	if errors.Is(err, asset.ErrInvalidMedia) {
		test.Fatalf("tool IO failure was classified as invalid media: %v", err)
	}
}

func TestMediaToolExitAndProgressClassification(test *testing.T) {
	fixture := openMediaFixture(test)
	path := filepath.Join(test.TempDir(), "probe.mp4")
	if err := os.WriteFile(path, []byte("probe input"), 0o600); err != nil {
		test.Fatal(err)
	}
	validProbe := `#!/bin/sh
printf '%s\n' '{"streams":[{"index":0,"codec_type":"video","codec_name":"mpeg4","avg_frame_rate":"10/1","width":16,"height":16}],"format":{"format_name":"mov,mp4,m4a,3gp,3g2,mj2","duration":"1.0","tags":{"major_brand":"isom"}}}'
`
	testCases := []struct {
		name          string
		ffprobe       string
		ffmpeg        string
		wantInvalid   bool
		wantExitError bool
		wantSignaled  bool
		wantSuccess   bool
	}{
		{
			name: "ffprobe signal with corruption diagnostic",
			ffprobe: `#!/bin/sh
echo 'moov atom not found' >&2
kill -TERM $$
`,
			wantExitError: true,
			wantSignaled:  true,
		},
		{
			name: "ffprobe generic decode diagnostic",
			ffprobe: `#!/bin/sh
echo 'error while decoding stream' >&2
exit 1
`,
			wantExitError: true,
		},
		{
			name: "ffprobe mixed io and corruption diagnostic",
			ffprobe: `#!/bin/sh
printf '%s\n' 'input/output error' 'moov atom not found' >&2
exit 1
`,
			wantExitError: true,
		},
		{
			name:    "ffmpeg signal with corruption diagnostic",
			ffprobe: validProbe,
			ffmpeg: `#!/bin/sh
echo 'invalid nal unit' >&2
kill -TERM $$
`,
			wantExitError: true,
			wantSignaled:  true,
		},
		{
			name:    "ffmpeg generic decode diagnostic",
			ffprobe: validProbe,
			ffmpeg: `#!/bin/sh
echo 'error while decoding stream' >&2
exit 1
`,
			wantExitError: true,
		},
		{
			name:    "ffmpeg N/A progress only",
			ffprobe: validProbe,
			ffmpeg: `#!/bin/sh
printf '%s\n' 'out_time_us=N/A'
`,
		},
		{
			name:    "ffmpeg N/A before positive progress",
			ffprobe: validProbe,
			ffmpeg: `#!/bin/sh
printf '%s\n' 'out_time_us=N/A' 'out_time_us=100000' 'progress=end'
`,
			wantSuccess: true,
		},
		{
			name:    "ffmpeg malformed progress",
			ffprobe: validProbe,
			ffmpeg: `#!/bin/sh
printf '%s\n' 'out_time_us=garbage'
`,
		},
		{
			name:    "ffmpeg negative progress",
			ffprobe: validProbe,
			ffmpeg: `#!/bin/sh
printf '%s\n' 'out_time_us=-1'
`,
		},
		{
			name:    "ffmpeg missing progress",
			ffprobe: validProbe,
			ffmpeg: `#!/bin/sh
printf '%s\n' 'progress=end'
`,
		},
		{
			name:    "ffmpeg zero progress complete",
			ffprobe: validProbe,
			ffmpeg: `#!/bin/sh
printf '%s\n' 'out_time_us=0' 'progress=end'
`,
			wantInvalid: true,
		},
		{
			name:    "ffmpeg positive progress",
			ffprobe: validProbe,
			ffmpeg: `#!/bin/sh
printf '%s\n' 'out_time_us=100000' 'progress=end'
`,
			wantSuccess: true,
		},
	}
	for _, scenario := range testCases {
		test.Run(scenario.name, func(test *testing.T) {
			toolDir := test.TempDir()
			writeTool := func(name, contents string) {
				test.Helper()
				if contents == "" {
					return
				}
				if err := os.WriteFile(filepath.Join(toolDir, name), []byte(contents), 0o700); err != nil {
					test.Fatal(err)
				}
			}
			writeTool("ffprobe", scenario.ffprobe)
			writeTool("ffmpeg", scenario.ffmpeg)
			test.Setenv("PATH", toolDir)
			_, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path)
			if scenario.wantSuccess {
				if err != nil {
					test.Fatalf("valid progress rejected: %v", err)
				}
				return
			}
			if err == nil {
				test.Fatal("tool failure was accepted")
			}
			if errors.Is(err, asset.ErrInvalidMedia) != scenario.wantInvalid {
				test.Fatalf("error = %v, ErrInvalidMedia = %v", err, scenario.wantInvalid)
			}
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) != scenario.wantExitError {
				test.Fatalf("error = %v, ExitError = %v", err, scenario.wantExitError)
			}
			if scenario.wantSignaled && exitErr.Exited() {
				test.Fatalf("signal exit was reported as a normal exit: %v", exitErr.ProcessState)
			}
			if scenario.wantExitError && !scenario.wantSignaled && !exitErr.Exited() {
				test.Fatalf("normal exit was reported as a signal: %v", exitErr.ProcessState)
			}
		})
	}
}

func TestMediaContainerClassification(test *testing.T) {
	fixture := openMediaFixture(test)
	base := filepath.Join(test.TempDir(), "source.mkv")
	runFFmpeg(test, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libx264", base)
	mkvData, err := os.ReadFile(base)
	if err != nil {
		test.Fatal(err)
	}
	disguisedWebM := filepath.Join(test.TempDir(), "disguised.webm")
	if err = os.WriteFile(disguisedWebM, mkvData, 0o600); err != nil {
		test.Fatal(err)
	}
	vp9MKV := filepath.Join(test.TempDir(), "vp9.mkv")
	runFFmpeg(test, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libvpx-vp9", vp9MKV)
	vp9Data, err := os.ReadFile(vp9MKV)
	if err != nil {
		test.Fatal(err)
	}
	disguisedVP9WebM := filepath.Join(test.TempDir(), "disguised-vp9.webm")
	if err = os.WriteFile(disguisedVP9WebM, vp9Data, 0o600); err != nil {
		test.Fatal(err)
	}
	mov := filepath.Join(test.TempDir(), "clip.mov")
	runFFmpeg(test, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libx264", mov)
	for _, path := range []string{base, disguisedWebM, disguisedVP9WebM, mov} {
		if _, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path); err == nil {
			test.Fatalf("accepted incompatible container %s", filepath.Base(path))
		}
	}

	webm := filepath.Join(test.TempDir(), "clip.webm")
	runFFmpeg(test, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libvpx-vp9", webm)
	record, err := fixture.service.ImportMediaFile(fixture.ctx, "project", webm)
	if err != nil {
		test.Fatal(err)
	}
	if record.Kind != "video" || record.MIMEType != "video/webm" || filepath.Ext(record.RelativePath) != ".webm" {
		test.Fatalf("WebM import = %#v", record)
	}
}

func TestAudioWithAttachedCover(test *testing.T) {
	fixture := openMediaFixture(test)
	path := filepath.Join(test.TempDir(), "cover.mp3")
	runFFmpeg(test, "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-f", "lavfi", "-i", "color=size=32x32", "-map", "0:a", "-map", "1:v", "-c:a", "libmp3lame", "-c:v", "mjpeg", "-frames:v", "1", "-disposition:v", "attached_pic", path)
	record, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path)
	if err != nil || record.Kind != "audio" || record.Width != 0 || record.Height != 0 {
		test.Fatalf("audio: %#v %v", record, err)
	}
	if _, err := fixture.service.ImportImageFile(fixture.ctx, "project", path); err == nil {
		test.Fatal("image import accepted audio")
	}
}

func TestRotatedVideoDimensions(test *testing.T) {
	fixture := openMediaFixture(test)
	source := filepath.Join(test.TempDir(), "source.mp4")
	runFFmpeg(test, "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c:v", "libx264", source)
	for _, rotation := range []string{"90", "-90", "270", "-270"} {
		test.Run(rotation, func(test *testing.T) {
			path := filepath.Join(test.TempDir(), "rotated.mp4")
			runFFmpeg(test, "-display_rotation:v:0", rotation, "-i", source, "-c", "copy", path)
			record, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path)
			if err != nil || record.Kind != "video" || record.Width != 90 || record.Height != 160 {
				test.Fatalf("video: %#v %v", record, err)
			}
		})
	}
}

func TestFLACImportAndAlias(test *testing.T) {
	fixture := openMediaFixture(test)
	fixture.media.SetUploadHandler(asset.MediaUploadHandler(fixture.service))
	path := filepath.Join(test.TempDir(), "sample.flac")
	runFFmpeg(test, "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", "-c:a", "flac", path)

	record, err := fixture.service.ImportMediaFile(fixture.ctx, "project", path)
	if err != nil {
		test.Fatalf("import flac: %v", err)
	}
	if record.Kind != "audio" || record.MIMEType != "audio/flac" || filepath.Ext(record.RelativePath) != ".flac" || record.DurationMS < 900 || record.FPS != 0 {
		test.Fatalf("flac record = %#v", record)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		test.Fatal(err)
	}
	endpoint := fixture.service.ImageUploadURL("http://localhost") + "&project_id=project&name=alias.flac"
	request, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(data))
	if err != nil {
		test.Fatal(err)
	}
	request.Header.Set("Origin", "http://localhost")
	request.Header.Set("Content-Type", "audio/x-flac")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		test.Fatal(err)
	}
	var uploaded asset.Asset
	decodeErr := json.NewDecoder(response.Body).Decode(&uploaded)
	_ = response.Body.Close()
	if decodeErr != nil || response.StatusCode != http.StatusOK {
		test.Fatalf("x-flac upload status=%d err=%v", response.StatusCode, decodeErr)
	}
	if uploaded.Kind != "audio" || uploaded.MIMEType != "audio/flac" || filepath.Ext(uploaded.RelativePath) != ".flac" {
		test.Fatalf("x-flac uploaded = %#v", uploaded)
	}

	mismatchReq, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(data))
	if err != nil {
		test.Fatal(err)
	}
	mismatchReq.Header.Set("Origin", "http://localhost")
	mismatchReq.Header.Set("Content-Type", "audio/wav")
	mismatchResp, err := http.DefaultClient.Do(mismatchReq)
	if err != nil {
		test.Fatal(err)
	}
	_ = mismatchResp.Body.Close()
	if mismatchResp.StatusCode != http.StatusBadRequest {
		test.Fatalf("mismatched mime status = %d, want 400", mismatchResp.StatusCode)
	}
}
