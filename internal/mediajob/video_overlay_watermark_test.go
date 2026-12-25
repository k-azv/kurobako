package mediajob_test

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/gif"
	"image/jpeg"
	"image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestVideoOverlayWatermarkValidation(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t, nil)
	twoInputs := []mediajob.InputRef{
		{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "v1", BlobID: "bv1", Name: "shot.mp4"},
		{SlotIndex: 1, Role: "watermark", Kind: "image", AssetID: "i1", BlobID: "bi1", Name: "logo.png"},
	}
	baseReq := func(inputs []mediajob.InputRef, params any) mediajob.EnqueueRequest {
		return mediajob.EnqueueRequest{
			ProjectID:      "proj-wm-val",
			Operation:      mediajob.OperationVideoOverlayWatermark,
			SourceNodeID:   "n1",
			SourceNodeName: "Shot 1",
			SourceNodeKind: "video",
			Inputs:         inputs,
			Params:         params,
		}
	}
	validParams := func(mutate func(*mediajob.VideoWatermarkParams)) mediajob.VideoWatermarkParams {
		p := mediajob.VideoWatermarkParams{
			ScalePct:          20,
			OpacityPct:        80,
			PositionXPermille: 960,
			PositionYPermille: 960,
			SourceDurationMS:  2000,
			SourceVideoMIME:   "video/mp4",
			WatermarkWidth:    200,
			WatermarkHeight:   100,
			WatermarkMIME:     "image/png",
		}
		if mutate != nil {
			mutate(&p)
		}
		return p
	}

	// Generic empty inputs stay on queue's existing error code.
	var genericErr *platform.AppError
	if _, err := f.service.Enqueue(baseReq(nil, validParams(nil))); !errors.As(err, &genericErr) || genericErr.Code != mediajob.CodeLocalTranscodeFailed {
		t.Fatalf("empty inputs err = %v, want %s", err, mediajob.CodeLocalTranscodeFailed)
	}

	cases := []struct {
		name string
		req  mediajob.EnqueueRequest
	}{
		{"single_input", baseReq(twoInputs[:1], validParams(nil))},
		{"wrong_slot_order", baseReq([]mediajob.InputRef{twoInputs[1], twoInputs[0]}, validParams(nil))},
		{"wrong_watermark_role", baseReq([]mediajob.InputRef{twoInputs[0], {SlotIndex: 1, Role: "overlay", Kind: "image", AssetID: "i1", BlobID: "bi1", Name: "logo.png"}}, validParams(nil))},
		{"wrong_watermark_kind", baseReq([]mediajob.InputRef{twoInputs[0], {SlotIndex: 1, Role: "watermark", Kind: "audio", AssetID: "a1", BlobID: "ba1", Name: "logo.wav"}}, validParams(nil))},
		{"nil_params", baseReq(twoInputs, (*mediajob.VideoWatermarkParams)(nil))},
		{"wrong_params_type", baseReq(twoInputs, "bad")},
		{"source_too_short", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.SourceDurationMS = 99 }))},
		{"scale_below_min", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.ScalePct = 4 }))},
		{"scale_above_max", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.ScalePct = 101 }))},
		{"opacity_below_min", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.OpacityPct = 9 }))},
		{"opacity_above_max", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.OpacityPct = 101 }))},
		{"pos_x_negative", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.PositionXPermille = -1 }))},
		{"pos_x_above_max", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.PositionXPermille = 1001 }))},
		{"pos_y_negative", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.PositionYPermille = -1 }))},
		{"pos_y_above_max", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.PositionYPermille = 1001 }))},
		{"zero_watermark_width", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.WatermarkWidth = 0 }))},
		{"zero_watermark_height", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.WatermarkHeight = 0 }))},
		{"unsupported_mime_webp", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.WatermarkMIME = "image/webp" }))},
		{"unsupported_mime_svg", baseReq(twoInputs, validParams(func(p *mediajob.VideoWatermarkParams) { p.WatermarkMIME = "image/svg+xml" }))},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var appErr *platform.AppError
			if _, err := f.service.Enqueue(tc.req); !errors.As(err, &appErr) || appErr.Code != mediajob.CodeVideoWatermarkInvalidParams {
				t.Fatalf("Enqueue err = %v, want %s", err, mediajob.CodeVideoWatermarkInvalidParams)
			}
		})
	}
}

func writeCustomPNG(t *testing.T, img image.Image) string {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	path := filepath.Join(t.TempDir(), "wm.png")
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatalf("write png: %v", err)
	}
	return path
}

func writeSolidPNG(t *testing.T, w, h int, c color.NRGBA) string {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	draw.Draw(img, img.Bounds(), &image.Uniform{C: c}, image.Point{}, draw.Src)
	return writeCustomPNG(t, img)
}

func writeJPEGWithEXIF(t *testing.T, w, h int, orientation uint16, bigEndian bool) string {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	halfW, halfH := w/2, h/2
	// Asymmetric 4-quadrant pattern: TL=red, TR=green, BL=blue, BR=yellow.
	draw.Draw(img, image.Rect(0, 0, halfW, halfH), &image.Uniform{C: color.NRGBA{255, 0, 0, 255}}, image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(halfW, 0, w, halfH), &image.Uniform{C: color.NRGBA{0, 255, 0, 255}}, image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(0, halfH, halfW, h), &image.Uniform{C: color.NRGBA{0, 0, 255, 255}}, image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(halfW, halfH, w, h), &image.Uniform{C: color.NRGBA{255, 255, 0, 255}}, image.Point{}, draw.Src)
	var raw bytes.Buffer
	if err := jpeg.Encode(&raw, img, &jpeg.Options{Quality: 98}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	data := raw.Bytes()
	var order binary.ByteOrder = binary.LittleEndian
	endianTag := []byte("II")
	if bigEndian {
		order = binary.BigEndian
		endianTag = []byte("MM")
	}
	payload := make([]byte, 6+8+2+12+4)
	copy(payload[0:6], "Exif\x00\x00")
	copy(payload[6:8], endianTag)
	order.PutUint16(payload[8:10], 0x002A)
	order.PutUint32(payload[10:14], 8)
	order.PutUint16(payload[14:16], 1)
	order.PutUint16(payload[16:18], 0x0112)
	order.PutUint16(payload[18:20], 3)
	order.PutUint32(payload[20:24], 1)
	order.PutUint16(payload[24:26], orientation)

	var out bytes.Buffer
	out.Write(data[:2])
	out.Write([]byte{0xFF, 0xE1})
	_ = binary.Write(&out, binary.BigEndian, uint16(len(payload)+2))
	out.Write(payload)
	out.Write(data[2:])

	path := filepath.Join(t.TempDir(), "wm-exif.jpg")
	if err := os.WriteFile(path, out.Bytes(), 0o600); err != nil {
		t.Fatalf("write exif jpeg: %v", err)
	}
	return path
}

func writeTwoFrameGIF(t *testing.T, w, h int, first, second color.Color) string {
	t.Helper()
	pal := color.Palette{color.Black, first, second}
	f0 := image.NewPaletted(image.Rect(0, 0, w, h), pal)
	f1 := image.NewPaletted(image.Rect(0, 0, w, h), pal)
	draw.Draw(f0, f0.Bounds(), &image.Uniform{C: first}, image.Point{}, draw.Src)
	draw.Draw(f1, f1.Bounds(), &image.Uniform{C: second}, image.Point{}, draw.Src)
	var buf bytes.Buffer
	if err := gif.EncodeAll(&buf, &gif.GIF{
		Image:     []*image.Paletted{f0, f1},
		Delay:     []int{20, 20},
		Config:    image.Config{ColorModel: pal, Width: w, Height: h},
		LoopCount: 0,
	}); err != nil {
		t.Fatalf("encode gif: %v", err)
	}
	path := filepath.Join(t.TempDir(), "anim.gif")
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatalf("write gif: %v", err)
	}
	return path
}

func decodeVideoFrameNRGBA(t *testing.T, path, timeSec string) *image.NRGBA {
	t.Helper()
	args := []string{"-v", "error"}
	if timeSec != "" {
		args = append(args, "-ss", timeSec)
	}
	args = append(args, "-i", path, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-")
	out, err := exec.Command("ffmpeg", args...).Output()
	if err != nil {
		t.Fatalf("ffmpeg extract frame %s@%s: %v", path, timeSec, err)
	}
	img, _, err := image.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatalf("decode frame png: %v", err)
	}
	b := img.Bounds()
	dst := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(dst, dst.Bounds(), img, b.Min, draw.Src)
	return dst
}

func pixelBoundingBox(img *image.NRGBA, match func(color.NRGBA) bool) (image.Rectangle, bool) {
	b := img.Bounds()
	minX, minY := b.Max.X, b.Max.Y
	maxX, maxY := b.Min.X-1, b.Min.Y-1
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if match(img.NRGBAAt(x, y)) {
				if x < minX {
					minX = x
				}
				if y < minY {
					minY = y
				}
				if x > maxX {
					maxX = x
				}
				if y > maxY {
					maxY = y
				}
			}
		}
	}
	if maxX < minX || maxY < minY {
		return image.Rectangle{}, false
	}
	return image.Rect(minX, minY, maxX+1, maxY+1), true
}

func audioStreamSHA256(t *testing.T, path string) string {
	t.Helper()
	out, err := exec.Command("ffmpeg", "-v", "error", "-i", path, "-map", "0:a:0", "-c:a", "copy", "-f", "hash", "-hash", "sha256", "-").Output()
	if err != nil {
		t.Fatalf("hash audio stream %s: %v", path, err)
	}
	return string(bytes.TrimSpace(out))
}

func probeVideoSAR(t *testing.T, path string) string {
	t.Helper()
	out, err := exec.Command("ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=sample_aspect_ratio", "-of", "default=nw=1:nk=1", path).Output()
	if err != nil {
		t.Fatalf("ffprobe sar %s: %v", path, err)
	}
	return string(bytes.TrimSpace(out))
}

func runWatermarkJob(
	t *testing.T,
	f *testFixture,
	projectID string,
	video, watermark asset.Asset,
	params mediajob.VideoWatermarkParams,
) (mediajob.CommitDerivedOutputRequest, mediajob.VideoWatermarkOutputParams, string) {
	t.Helper()
	if params.SourceDurationMS == 0 {
		params.SourceDurationMS = video.DurationMS
	}
	if params.SourceVideoMIME == "" {
		params.SourceVideoMIME = video.MIMEType
	}
	if params.WatermarkWidth == 0 {
		params.WatermarkWidth = watermark.Width
	}
	if params.WatermarkHeight == 0 {
		params.WatermarkHeight = watermark.Height
	}
	if params.WatermarkMIME == "" {
		params.WatermarkMIME = watermark.MIMEType
	}
	f.committer.mu.Lock()
	before := len(f.committer.calls)
	f.committer.mu.Unlock()

	job, err := f.service.Enqueue(mediajob.EnqueueRequest{
		ProjectID:      projectID,
		Operation:      mediajob.OperationVideoOverlayWatermark,
		SourceNodeID:   "src-video-node",
		SourceNodeName: "Source Video",
		SourceNodeKind: "video",
		Inputs: []mediajob.InputRef{
			{SlotIndex: 0, Role: "source", Kind: "video", AssetID: video.ID, BlobID: video.BlobID, Name: video.Name},
			{SlotIndex: 1, Role: "watermark", Kind: "image", AssetID: watermark.ID, BlobID: watermark.BlobID, Name: watermark.Name},
		},
		Params: params,
	})
	if err != nil {
		t.Fatalf("Enqueue watermark: %v", err)
	}
	done := waitForJobTerminal(t, f.service, projectID, job.ID)
	if done.Status != mediajob.StatusSucceeded || done.Progress != 1 {
		t.Fatalf("watermark job terminal = %#v", done)
	}
	f.committer.mu.Lock()
	call := f.committer.calls[before]
	f.committer.mu.Unlock()
	if call.ArchiveSuffix != "-watermark" || call.OutputKind != "video" || len(call.Inputs) != 2 {
		t.Fatalf("commit call = %#v", call)
	}
	var outParams mediajob.VideoWatermarkOutputParams
	if err := json.Unmarshal([]byte(call.ParamsJSON), &outParams); err != nil {
		t.Fatalf("unmarshal VideoWatermarkOutputParams: %v", err)
	}
	outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
	return call, outParams, outPath
}

func TestVideoOverlayWatermarkRealFFmpegCases(t *testing.T) {
	t.Parallel()

	t.Run("transparent_black_bg_white_png_no_dark_halo", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		srcMP4 := filepath.Join(t.TempDir(), "white.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=white:s=240x160:r=10:d=0.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)

		wmImg := image.NewNRGBA(image.Rect(0, 0, 80, 80))
		// Explicit black RGB with zero alpha simulates dark-RGB transparent PNGs exported by design tools.
		for y := 20; y < 60; y++ {
			for x := 20; x < 60; x++ {
				wmImg.SetNRGBA(x, y, color.NRGBA{255, 255, 255, 255})
			}
		}
		video := importTestAsset(t, f, "proj-halo", srcMP4)
		wm := importTestAsset(t, f, "proj-halo", writeCustomPNG(t, wmImg))

		_, outParams, outPath := runWatermarkJob(t, f, "proj-halo", video, wm, mediajob.VideoWatermarkParams{
			ScalePct:          20,
			OpacityPct:        100,
			PositionXPermille: 500,
			PositionYPermille: 500,
		})
		if outParams.RenderedWidth != 48 || outParams.RenderedHeight != 48 {
			t.Fatalf("outParams = %+v, want rendered 48x48", outParams)
		}
		frame := decodeVideoFrameNRGBA(t, outPath, "")
		minCh := uint8(255)
		for y := range frame.Bounds().Dy() {
			for x := range frame.Bounds().Dx() {
				c := frame.NRGBAAt(x, y)
				minCh = min(minCh, c.R, c.G, c.B)
			}
		}
		if minCh < 235 {
			t.Fatalf("dark halo detected on white-on-white premultiplied scale: min RGB channel = %d, want >= 235", minCh)
		}
	})

	t.Run("semitransparent_png_blends_and_preserves_transparent_area", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		srcMP4 := filepath.Join(t.TempDir(), "blue.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=#0000ff:s=200x120:r=10:d=0.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)

		wmImg := image.NewNRGBA(image.Rect(0, 0, 40, 40))
		for y := range 40 {
			for x := 20; x < 40; x++ {
				wmImg.SetNRGBA(x, y, color.NRGBA{255, 0, 0, 255})
			}
		}
		video := importTestAsset(t, f, "proj-alpha", srcMP4)
		wm := importTestAsset(t, f, "proj-alpha", writeCustomPNG(t, wmImg))

		_, outParams, outPath := runWatermarkJob(t, f, "proj-alpha", video, wm, mediajob.VideoWatermarkParams{
			ScalePct:          20,
			OpacityPct:        50,
			PositionXPermille: 500,
			PositionYPermille: 500,
		})
		if outParams.OffsetX != 80 || outParams.OffsetY != 40 || outParams.RenderedWidth != 40 || outParams.RenderedHeight != 40 {
			t.Fatalf("outParams = %+v", outParams)
		}
		frame := decodeVideoFrameNRGBA(t, outPath, "")
		transparent := frame.NRGBAAt(90, 60)
		blended := frame.NRGBAAt(110, 60)
		if transparent.R > 30 || transparent.G > 30 || transparent.B < 200 {
			t.Fatalf("transparent watermark half mutated background: %+v", transparent)
		}
		if blended.R < 90 || blended.R > 165 || blended.B < 90 || blended.B > 165 || blended.G > 35 {
			t.Fatalf("50%% red-over-blue blend unexpected pixel: %+v", blended)
		}
	})

	t.Run("presets_odd_offset_and_custom_coords_exact_bbox", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		srcMP4 := filepath.Join(t.TempDir(), "black200x150.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=200x150:r=10:d=0.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)
		video := importTestAsset(t, f, "proj-pos", srcMP4)
		wm := importTestAsset(t, f, "proj-pos", writeSolidPNG(t, 40, 20, color.NRGBA{255, 255, 255, 255}))

		isWhite := func(c color.NRGBA) bool { return c.R > 128 && c.G > 128 && c.B > 128 }
		for _, tc := range []struct {
			name   string
			posX   int
			posY   int
			wantOX int
			wantOY int
		}{
			{"odd_offset_7_13", 45, 100, 7, 13},
			{"top_left_preset", 40, 40, 6, 5},
			{"center_preset", 500, 500, 80, 65},
			{"bottom_right_preset", 960, 960, 154, 125},
			{"custom_250_750", 250, 750, 40, 98},
		} {
			_, outParams, outPath := runWatermarkJob(t, f, "proj-pos", video, wm, mediajob.VideoWatermarkParams{
				ScalePct:          20,
				OpacityPct:        100,
				PositionXPermille: tc.posX,
				PositionYPermille: tc.posY,
			})
			if outParams.OffsetX != tc.wantOX || outParams.OffsetY != tc.wantOY {
				t.Fatalf("%s offset = (%d,%d), want (%d,%d)", tc.name, outParams.OffsetX, outParams.OffsetY, tc.wantOX, tc.wantOY)
			}
			frame := decodeVideoFrameNRGBA(t, outPath, "")
			bbox, ok := pixelBoundingBox(frame, isWhite)
			want := image.Rect(tc.wantOX, tc.wantOY, tc.wantOX+40, tc.wantOY+20)
			if !ok || bbox != want {
				t.Fatalf("%s pixel bbox = %v (ok=%v), want %v", tc.name, bbox, ok, want)
			}
		}
	})

	t.Run("nonsquare_sar_wide_and_tall_preserve_square_watermark", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		isWhite := func(c color.NRGBA) bool { return c.R > 128 && c.G > 128 && c.B > 128 }
		wm := importTestAsset(t, f, "proj-sar", writeSolidPNG(t, 100, 100, color.NRGBA{255, 255, 255, 255}))

		for _, tc := range []struct {
			name     string
			srcSize  string
			sar      string
			wantOutW int
			wantOutH int
			wantWM   int
		}{
			{"sar_gt_1_720x576_64_45", "720x576", "64/45", 1024, 576, 205},
			{"sar_lt_1_480x576_3_4", "480x576", "3/4", 480, 768, 96},
		} {
			srcMP4 := filepath.Join(t.TempDir(), tc.name+".mp4")
			runFFmpegTest(t,
				"-f", "lavfi", "-i", "color=c=black:s="+tc.srcSize+":r=10:d=0.6",
				"-vf", "setsar="+tc.sar,
				"-c:v", "libx264", "-pix_fmt", "yuv420p",
				srcMP4,
			)
			video := importTestAsset(t, f, "proj-sar", srcMP4)
			_, outParams, outPath := runWatermarkJob(t, f, "proj-sar", video, wm, mediajob.VideoWatermarkParams{
				ScalePct:          20,
				OpacityPct:        100,
				PositionXPermille: 500,
				PositionYPermille: 500,
			})
			if outParams.OutputWidth != tc.wantOutW || outParams.OutputHeight != tc.wantOutH ||
				outParams.RenderedWidth != tc.wantWM || outParams.RenderedHeight != tc.wantWM {
				t.Fatalf("%s outParams = %+v, want out=%dx%d wm=%dx%d", tc.name, outParams, tc.wantOutW, tc.wantOutH, tc.wantWM, tc.wantWM)
			}
			if gotSAR := probeVideoSAR(t, outPath); gotSAR != "1:1" {
				t.Fatalf("%s output SAR = %q, want 1:1", tc.name, gotSAR)
			}
			bbox, ok := pixelBoundingBox(decodeVideoFrameNRGBA(t, outPath, ""), isWhite)
			if !ok || math.Abs(float64(bbox.Dx()-tc.wantWM)) > 1 || math.Abs(float64(bbox.Dy()-tc.wantWM)) > 1 {
				t.Fatalf("%s watermark bbox = %v (ok=%v), want square ~%dx%d", tc.name, bbox, ok, tc.wantWM, tc.wantWM)
			}
		}
	})

	t.Run("tall_portrait_watermark_height_capped_and_min_1px", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		srcMP4 := filepath.Join(t.TempDir(), "stage320x180.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=320x180:r=10:d=0.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)
		video := importTestAsset(t, f, "proj-cap", srcMP4)
		tallWM := importTestAsset(t, f, "proj-cap", writeSolidPNG(t, 20, 200, color.NRGBA{255, 255, 255, 255}))

		_, tallOut, tallPath := runWatermarkJob(t, f, "proj-cap", video, tallWM, mediajob.VideoWatermarkParams{
			ScalePct:          100,
			OpacityPct:        100,
			PositionXPermille: 500,
			PositionYPermille: 500,
		})
		if tallOut.RenderedWidth != 18 || tallOut.RenderedHeight != 180 || tallOut.OffsetX != 151 || tallOut.OffsetY != 0 {
			t.Fatalf("tallOut = %+v, want rendered 18x180 offset (151,0)", tallOut)
		}
		isWhite := func(c color.NRGBA) bool { return c.R > 128 && c.G > 128 && c.B > 128 }
		if bbox, ok := pixelBoundingBox(decodeVideoFrameNRGBA(t, tallPath, ""), isWhite); !ok || bbox != image.Rect(151, 0, 169, 180) {
			t.Fatalf("tall bbox = %v (ok=%v), want (151,0)-(169,180)", bbox, ok)
		}

		thinWM := importTestAsset(t, f, "proj-cap", writeSolidPNG(t, 400, 1, color.NRGBA{255, 255, 255, 255}))
		_, thinOut, _ := runWatermarkJob(t, f, "proj-cap", video, thinWM, mediajob.VideoWatermarkParams{
			ScalePct:          5,
			OpacityPct:        100,
			PositionXPermille: 500,
			PositionYPermille: 500,
		})
		if thinOut.RenderedWidth != 16 || thinOut.RenderedHeight != 1 {
			t.Fatalf("thinOut = %+v, want rendered 16x1", thinOut)
		}
	})

	t.Run("exif_orientation_5_to_8_jpeg_watermark_auto_rotated", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		srcMP4 := filepath.Join(t.TempDir(), "black240.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=240x240:r=10:d=0.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)
		video := importTestAsset(t, f, "proj-exif", srcMP4)
		isLit := func(c color.NRGBA) bool { return c.R > 100 || c.G > 100 || c.B > 100 }
		classify := func(c color.NRGBA) string {
			switch {
			case c.R > 180 && c.G > 180 && c.B < 80:
				return "yellow"
			case c.R > 180 && c.G < 80 && c.B < 80:
				return "red"
			case c.G > 180 && c.R < 80 && c.B < 80:
				return "green"
			case c.B > 180 && c.R < 80 && c.G < 80:
				return "blue"
			default:
				return "other"
			}
		}

		for _, tc := range []struct {
			name        string
			orientation uint16
			bigEndian   bool
			wantTL      string
			wantTR      string
			wantBL      string
			wantBR      string
		}{
			{"orientation_5_le", 5, false, "red", "blue", "green", "yellow"},
			{"orientation_6_le", 6, false, "blue", "red", "yellow", "green"},
			{"orientation_7_be", 7, true, "yellow", "green", "blue", "red"},
			{"orientation_8_be", 8, true, "green", "yellow", "red", "blue"},
		} {
			wm := importTestAsset(t, f, "proj-exif", writeJPEGWithEXIF(t, 80, 40, tc.orientation, tc.bigEndian))
			_, outParams, outPath := runWatermarkJob(t, f, "proj-exif", video, wm, mediajob.VideoWatermarkParams{
				ScalePct:          25,
				OpacityPct:        100,
				PositionXPermille: 500,
				PositionYPermille: 500,
			})
			if outParams.WatermarkWidth != 40 || outParams.WatermarkHeight != 80 ||
				outParams.RenderedWidth != 60 || outParams.RenderedHeight != 120 {
				t.Fatalf("%s outParams = %+v, want wm=40x80 rendered=60x120", tc.name, outParams)
			}
			frame := decodeVideoFrameNRGBA(t, outPath, "")
			bbox, ok := pixelBoundingBox(frame, isLit)
			if !ok || math.Abs(float64(bbox.Dx()-60)) > 1 || math.Abs(float64(bbox.Dy()-120)) > 1 {
				t.Fatalf("%s bbox = %v (ok=%v), want portrait ~60x120", tc.name, bbox, ok)
			}
			leftX := bbox.Min.X + bbox.Dx()/4
			rightX := bbox.Min.X + (bbox.Dx()*3)/4
			topY := bbox.Min.Y + bbox.Dy()/4
			bottomY := bbox.Min.Y + (bbox.Dy()*3)/4
			for _, q := range []struct {
				label string
				x, y  int
				want  string
			}{
				{"TL", leftX, topY, tc.wantTL},
				{"TR", rightX, topY, tc.wantTR},
				{"BL", leftX, bottomY, tc.wantBL},
				{"BR", rightX, bottomY, tc.wantBR},
			} {
				px := frame.NRGBAAt(q.x, q.y)
				if got := classify(px); got != q.want {
					t.Fatalf("%s quadrant %s (%d,%d) = %s (%+v), want %s", tc.name, q.label, q.x, q.y, got, px, q.want)
				}
			}
		}
	})

	t.Run("output_duration_out_of_tolerance_rejected", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			outDuration string
		}{
			{"too_short", "0.4"},
			{"too_long", "2.0"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				fakeOut := filepath.Join(t.TempDir(), tc.name+".mp4")
				runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=200x120:r=10:d="+tc.outDuration, "-c:v", "libx264", "-pix_fmt", "yuv420p", fakeOut)
				fakeFFmpeg := filepath.Join(t.TempDir(), "fake-ffmpeg.sh")
				quotedOut := "'" + strings.ReplaceAll(fakeOut, "'", "'\\''") + "'"
				body := "#!/bin/sh\nset -eu\nout=\"\"\nfor arg in \"$@\"; do out=\"$arg\"; done\ncp " + quotedOut + " \"$out\"\n"
				if err := os.WriteFile(fakeFFmpeg, []byte(body), 0o700); err != nil {
					t.Fatal(err)
				}
				f := newTestFixture(t, func(cfg *mediajob.Config) {
					cfg.FFmpegPath = fakeFFmpeg
				})
				srcMP4 := filepath.Join(t.TempDir(), "src.mp4")
				runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=200x120:r=10:d=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)
				projectID := "proj-dur-" + tc.name
				video := importTestAsset(t, f, projectID, srcMP4)
				wm := importTestAsset(t, f, projectID, writeSolidPNG(t, 24, 24, color.NRGBA{255, 255, 255, 255}))
				baselineFiles := countRegularFiles(t, f.media.Root())

				job, err := f.service.Enqueue(mediajob.EnqueueRequest{
					ProjectID:      projectID,
					Operation:      mediajob.OperationVideoOverlayWatermark,
					SourceNodeID:   "n1",
					SourceNodeName: "Clip",
					SourceNodeKind: "video",
					Inputs: []mediajob.InputRef{
						{SlotIndex: 0, Role: "source", Kind: "video", AssetID: video.ID, BlobID: video.BlobID, Name: video.Name},
						{SlotIndex: 1, Role: "watermark", Kind: "image", AssetID: wm.ID, BlobID: wm.BlobID, Name: wm.Name},
					},
					Params: mediajob.VideoWatermarkParams{
						ScalePct:          20,
						OpacityPct:        80,
						PositionXPermille: 960,
						PositionYPermille: 960,
						SourceDurationMS:  video.DurationMS,
						SourceVideoMIME:   video.MIMEType,
						WatermarkWidth:    wm.Width,
						WatermarkHeight:   wm.Height,
						WatermarkMIME:     wm.MIMEType,
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				done := waitForJobTerminal(t, f.service, projectID, job.ID)
				if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeLocalTranscodeFailed {
					t.Fatalf("%s terminal = %#v, want failed(%s)", tc.name, done, mediajob.CodeLocalTranscodeFailed)
				}
				f.committer.mu.Lock()
				calls := len(f.committer.calls)
				f.committer.mu.Unlock()
				if calls != 0 {
					t.Fatalf("expected 0 commit calls for %s output, got %d", tc.name, calls)
				}
				if after := countRegularFiles(t, f.media.Root()); after != baselineFiles {
					t.Fatalf("managed media files = %d, want %d", after, baselineFiles)
				}
				if entries, err := os.ReadDir(f.tempRoot); err != nil || len(entries) != 0 {
					t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
				}
			})
		}
	})

	t.Run("animated_gif_uses_static_first_frame", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		srcMP4 := filepath.Join(t.TempDir(), "black160x120.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)
		video := importTestAsset(t, f, "proj-gif", srcMP4)
		gifWM := importTestAsset(t, f, "proj-gif", writeTwoFrameGIF(t, 40, 40, color.RGBA{255, 0, 0, 255}, color.RGBA{0, 255, 0, 255}))

		_, _, outPath := runWatermarkJob(t, f, "proj-gif", video, gifWM, mediajob.VideoWatermarkParams{
			ScalePct:          25,
			OpacityPct:        100,
			PositionXPermille: 500,
			PositionYPermille: 500,
		})
		for _, ts := range []string{"0.0", "0.5", "1.0"} {
			px := decodeVideoFrameNRGBA(t, outPath, ts).NRGBAAt(80, 60)
			if px.R < 180 || px.G > 60 || px.B > 60 {
				t.Fatalf("frame@%s center pixel = %+v, want static red frame 0", ts, px)
			}
		}
	})

	t.Run("rotated_videos_odd_webm_and_audio_policies", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		wm := importTestAsset(t, f, "proj-media", writeSolidPNG(t, 32, 32, color.NRGBA{255, 255, 255, 255}))

		// MP4 + AAC: lossless audio stream copy.
		baseMP4 := filepath.Join(t.TempDir(), "base-aac.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=black:s=160x96:r=10:d=1.0",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
			baseMP4,
		)
		srcAudioHash := audioStreamSHA256(t, baseMP4)
		baseVideo := importTestAsset(t, f, "proj-media", baseMP4)
		_, aacOut, aacPath := runWatermarkJob(t, f, "proj-media", baseVideo, wm, mediajob.VideoWatermarkParams{
			ScalePct:          20,
			OpacityPct:        80,
			PositionXPermille: 960,
			PositionYPermille: 960,
		})
		if !aacOut.HasAudio {
			t.Fatalf("aacOut = %+v, want HasAudio=true", aacOut)
		}
		if gotHash := audioStreamSHA256(t, aacPath); gotHash != srcAudioHash {
			t.Fatalf("MP4+AAC audio hash changed (not stream copied): got %s want %s", gotHash, srcAudioHash)
		}

		// Rotated 90 and 270 videos normalized upright without residual rotation metadata.
		for _, rot := range []string{"90", "270"} {
			rotMP4 := filepath.Join(t.TempDir(), "rot"+rot+".mp4")
			runFFmpegTest(t, "-display_rotation:v:0", rot, "-i", baseMP4, "-c", "copy", rotMP4)
			rotVideo := importTestAsset(t, f, "proj-media", rotMP4)
			_, rotOut, rotPath := runWatermarkJob(t, f, "proj-media", rotVideo, wm, mediajob.VideoWatermarkParams{
				ScalePct:          20,
				OpacityPct:        100,
				PositionXPermille: 500,
				PositionYPermille: 500,
			})
			probed := probeMuxOutputFile(t, rotPath)
			if rotOut.OutputWidth != 96 || rotOut.OutputHeight != 160 || probed.width != 96 || probed.height != 160 || probed.hasRotation {
				t.Fatalf("rot=%s out=%+v probed=%+v, want upright 96x160 no rotation", rot, rotOut, probed)
			}
		}

		// Odd WebM (321x241 + Opus) padded to even 322x242 and transcoded to H.264/AAC MP4.
		oddWebM := filepath.Join(t.TempDir(), "odd.webm")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=black:s=321x241:r=10:d=1.0",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
			"-c:v", "libvpx", "-b:v", "200k", "-c:a", "libopus",
			oddWebM,
		)
		webmVideo := importTestAsset(t, f, "proj-media", oddWebM)
		_, webmOut, webmPath := runWatermarkJob(t, f, "proj-media", webmVideo, wm, mediajob.VideoWatermarkParams{
			ScalePct:          20,
			OpacityPct:        80,
			PositionXPermille: 960,
			PositionYPermille: 960,
		})
		probedWebM := probeMuxOutputFile(t, webmPath)
		if webmOut.OutputWidth != 322 || webmOut.OutputHeight != 242 || !webmOut.HasAudio ||
			probedWebM.videoCodec != "h264" || probedWebM.audioCodec != "aac" {
			t.Fatalf("webmOut=%+v probed=%+v", webmOut, probedWebM)
		}

		// Silent MP4 produces silent output (-an).
		silentMP4 := filepath.Join(t.TempDir(), "silent.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x96:r=10:d=1.0", "-c:v", "libx264", "-pix_fmt", "yuv420p", silentMP4)
		silentVideo := importTestAsset(t, f, "proj-media", silentMP4)
		_, silentOut, silentPath := runWatermarkJob(t, f, "proj-media", silentVideo, wm, mediajob.VideoWatermarkParams{
			ScalePct:          20,
			OpacityPct:        80,
			PositionXPermille: 960,
			PositionYPermille: 960,
		})
		if silentOut.HasAudio || probeMuxOutputFile(t, silentPath).audioCodec != "" {
			t.Fatalf("silentOut=%+v probed=%+v, want no audio", silentOut, probeMuxOutputFile(t, silentPath))
		}
	})

	t.Run("cancel_running_job_cleans_temp_dir", func(t *testing.T) {
		t.Parallel()
		gate := t.TempDir()
		started := filepath.Join(gate, "started")
		release := filepath.Join(gate, "release")
		fakeFFmpeg := filepath.Join(gate, "fake-ffmpeg.sh")
		script := "#!/bin/sh\nset -eu\n: > '" + started + "'\nwhile [ ! -f '" + release + "' ]; do sleep 0.02; done\nexit 0\n"
		if err := os.WriteFile(fakeFFmpeg, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		f := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = fakeFFmpeg
			cfg.TermGrace = 100 * time.Millisecond
		})
		srcMP4 := filepath.Join(t.TempDir(), "src.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=128x96:r=10:d=0.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", srcMP4)
		video := importTestAsset(t, f, "proj-cancel", srcMP4)
		wm := importTestAsset(t, f, "proj-cancel", writeSolidPNG(t, 24, 24, color.NRGBA{255, 255, 255, 255}))

		job, err := f.service.Enqueue(mediajob.EnqueueRequest{
			ProjectID:      "proj-cancel",
			Operation:      mediajob.OperationVideoOverlayWatermark,
			SourceNodeID:   "n1",
			SourceNodeName: "Clip",
			SourceNodeKind: "video",
			Inputs: []mediajob.InputRef{
				{SlotIndex: 0, Role: "source", Kind: "video", AssetID: video.ID, BlobID: video.BlobID, Name: video.Name},
				{SlotIndex: 1, Role: "watermark", Kind: "image", AssetID: wm.ID, BlobID: wm.BlobID, Name: wm.Name},
			},
			Params: mediajob.VideoWatermarkParams{
				ScalePct:          20,
				OpacityPct:        80,
				PositionXPermille: 960,
				PositionYPermille: 960,
				SourceDurationMS:  video.DurationMS,
				SourceVideoMIME:   video.MIMEType,
				WatermarkWidth:    wm.Width,
				WatermarkHeight:   wm.Height,
				WatermarkMIME:     wm.MIMEType,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		testkit.Eventually(t, 5*time.Second, "fake ffmpeg started", func() bool {
			_, err := os.Stat(started)
			return err == nil
		})
		cancelled, err := f.service.CancelJob(job.ID)
		if err != nil || cancelled.Status != mediajob.StatusCancelled {
			t.Fatalf("CancelJob = %#v err=%v", cancelled, err)
		}
		entries, err := os.ReadDir(f.tempRoot)
		if err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot entries after cancel = %v err=%v, want empty", entries, err)
		}
		f.committer.mu.Lock()
		calls := len(f.committer.calls)
		f.committer.mu.Unlock()
		if calls != 0 {
			t.Fatalf("expected 0 commit calls after cancel, got %d", calls)
		}
	})
}
