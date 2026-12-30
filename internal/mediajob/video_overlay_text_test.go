package mediajob_test

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	_ "image/png"
	"math"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/mediajob"
)

func baseOverlayItem() mediajob.VideoOverlayTextItem {
	return mediajob.VideoOverlayTextItem{
		Text:              "测试字幕",
		StartMS:           0,
		EndMS:             1000,
		PositionXPermille: 500,
		PositionYPermille: 840,
		FontFamily:        "",
		FontSizePct:       6,
		FontWeight:        mediajob.OverlayWeightNormal,
		Color:             mediajob.OverlayColorWhite,
		Backdrop:          mediajob.OverlayBackdropOutline,
		OpacityPct:        100,
	}
}

func runOverlayText(t *testing.T, f *testFixture, projectID string, src asset.Asset, items []mediajob.VideoOverlayTextItem) (execResult, string, error) {
	t.Helper()
	return f.run(t, f.ctx, projectID, mediajob.OperationVideoOverlayText, []mediajob.InputRef{{
		SlotIndex: 0,
		Role:      "source",
		Kind:      "video",
		AssetID:   src.ID,
		BlobID:    src.BlobID,
		Name:      src.Name,
	}}, mediajob.VideoOverlayTextParams{
		Items:            items,
		SourceDurationMS: src.DurationMS,
		SourceVideoMIME:  src.MIMEType,
	})
}

func decodeFrameAt(t *testing.T, path, timeSec string) image.Image {
	t.Helper()
	out, err := exec.Command("ffmpeg", "-v", "error", "-ss", timeSec, "-i", path, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-").Output()
	if err != nil {
		t.Fatalf("decode frame at %ss from %s: %v", timeSec, path, err)
	}
	img, _, err := image.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatalf("decode png at %ss: %v", timeSec, err)
	}
	return img
}

func pixelRGB(img image.Image, x, y int) (r, g, b uint8) {
	c := color.RGBAModel.Convert(img.At(x, y)).(color.RGBA)
	return c.R, c.G, c.B
}

func countMatchingPixels(img image.Image, match func(r, g, b uint8) bool) (count int, minX, minY, maxX, maxY int, sumY int64) {
	bounds := img.Bounds()
	minX, minY = bounds.Max.X, bounds.Max.Y
	maxX, maxY = bounds.Min.X-1, bounds.Min.Y-1
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			if match(pixelRGB(img, x, y)) {
				count++
				sumY += int64(y)
				if x < minX {
					minX = x
				}
				if x > maxX {
					maxX = x
				}
				if y < minY {
					minY = y
				}
				if y > maxY {
					maxY = y
				}
			}
		}
	}
	return count, minX, minY, maxX, maxY, sumY
}

func countHorizontalBands(img image.Image, match func(r, g, b uint8) bool) int {
	bounds := img.Bounds()
	bands := 0
	inBand := false
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		rowHit := false
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			if match(pixelRGB(img, x, y)) {
				rowHit = true
				break
			}
		}
		if rowHit && !inBand {
			bands++
			inBand = true
		} else if !rowHit {
			inBand = false
		}
	}
	return bands
}

func isBrightWhite(r, g, b uint8) bool { return r > 190 && g > 190 && b > 190 }
func isStrongRed(r, g, b uint8) bool   { return r > 170 && g < 80 && b < 80 }
func isStrongGreen(r, g, b uint8) bool { return g > 150 && r < 90 && b < 90 }
func isStrongBlue(r, g, b uint8) bool  { return b > 160 && r < 110 && g > 130 }

func TestVideoOverlayTextRealFFmpegCases(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("video_overlay_text real FFmpeg burn-in requires Linux fontconfig/libass; non-Linux support is tracked in TODO.md")
	}
	t.Parallel()

	t.Run("portrait_360x640_unspaced_cjk_wrap_and_safe_margin", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "portrait.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=360x640:r=10:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, f, "proj-portrait", path)
		item := mediajob.VideoOverlayTextItem{
			Text:              "这是一段没有任何空格的超长中文测试字幕用于验证自动折行与安全边距边界绝对不被裁切",
			StartMS:           300,
			EndMS:             1700,
			PositionXPermille: 500,
			PositionYPermille: 500,
			FontSizePct:       6,
			FontWeight:        mediajob.OverlayWeightNormal,
			Color:             mediajob.OverlayColorWhite,
			Backdrop:          mediajob.OverlayBackdropNone,
			OpacityPct:        100,
		}
		call, _, err := runOverlayText(t, f, "proj-portrait", src, []mediajob.VideoOverlayTextItem{item})
		if err != nil {
			t.Fatal(err)
		}
		if call.ArchiveSuffix != "-text" || call.OutputKind != "video" {
			t.Fatalf("call = %#v", call)
		}
		var outParams mediajob.VideoOverlayTextOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &outParams); err != nil {
			t.Fatal(err)
		}
		if outParams.ItemCount != 1 || len(outParams.FontFamilies) != 1 || outParams.HasAudio || outParams.OutputWidth != 360 || outParams.OutputHeight != 640 {
			t.Fatalf("outParams = %+v", outParams)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))

		// Outside time window -> no text pixels.
		before := decodeFrameAt(t, outPath, "0.05")
		if cnt, _, _, _, _, _ := countMatchingPixels(before, isBrightWhite); cnt != 0 {
			t.Fatalf("before window white pixels = %d, want 0", cnt)
		}
		after := decodeFrameAt(t, outPath, "1.85")
		if cnt, _, _, _, _, _ := countMatchingPixels(after, isBrightWhite); cnt != 0 {
			t.Fatalf("after window white pixels = %d, want 0", cnt)
		}

		// Inside time window -> multi-line wrap AND strictly inside 6% safe margins.
		mid := decodeFrameAt(t, outPath, "1.0")
		cnt, minX, minY, maxX, maxY, _ := countMatchingPixels(mid, isBrightWhite)
		if cnt < 200 {
			t.Fatalf("expected substantial wrapped Chinese text pixels, got %d", cnt)
		}
		bands := countHorizontalBands(mid, isBrightWhite)
		if bands < 2 {
			t.Fatalf("expected unspaced long CJK sentence to wrap into >=2 lines, got %d band(s) (y=%d..%d)", bands, minY, maxY)
		}
		marginX := int(math.Floor(360 * 0.06))
		marginY := int(math.Floor(640 * 0.06))
		if minX < marginX-1 || maxX > 360-marginX+1 || minY < marginY-1 || maxY > 640-marginY+1 {
			t.Fatalf("text bbox (%d,%d)-(%d,%d) violated 6%% safe margin (marginX=%d marginY=%d)", minX, minY, maxX, maxY, marginX, marginY)
		}
	})

	t.Run("portrait_360x640_overwide_latin_wraps_and_preserves_whole_words", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		catalog, err := mediajob.ListOverlayFonts(f.ctx)
		if err != nil {
			t.Fatal(err)
		}
		fontFamily := catalog.DefaultFamily
		for _, candidate := range []string{"DejaVu Sans", "Liberation Sans", "Noto Sans"} {
			found := false
			for _, opt := range catalog.Fonts {
				if strings.EqualFold(opt.Family, candidate) {
					fontFamily = opt.Family
					found = true
					break
				}
			}
			if found {
				break
			}
		}
		path := filepath.Join(t.TempDir(), "portrait-latin.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=360x640:r=10:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, f, "proj-portrait-latin", path)
		items := []mediajob.VideoOverlayTextItem{
			{
				Text:              "BehindTheScenes2026",
				StartMS:           0,
				EndMS:             1000,
				PositionXPermille: 500,
				PositionYPermille: 180,
				FontFamily:        fontFamily,
				FontSizePct:       8,
				FontWeight:        mediajob.OverlayWeightNormal,
				Color:             mediajob.OverlayColorWhite,
				Backdrop:          mediajob.OverlayBackdropNone,
				OpacityPct:        100,
			},
			{
				Text:              "Wonderful Clip",
				StartMS:           1000,
				EndMS:             2000,
				PositionXPermille: 500,
				PositionYPermille: 180,
				FontFamily:        fontFamily,
				FontSizePct:       8,
				FontWeight:        mediajob.OverlayWeightNormal,
				Color:             mediajob.OverlayColorWhite,
				Backdrop:          mediajob.OverlayBackdropNone,
				OpacityPct:        100,
			},
			{
				Text:              "Wonderful\nClip",
				StartMS:           2000,
				EndMS:             3000,
				PositionXPermille: 500,
				PositionYPermille: 180,
				FontFamily:        fontFamily,
				FontSizePct:       8,
				FontWeight:        mediajob.OverlayWeightNormal,
				Color:             mediajob.OverlayColorWhite,
				Backdrop:          mediajob.OverlayBackdropNone,
				OpacityPct:        100,
			},
		}
		call, _, err := runOverlayText(t, f, "proj-portrait-latin", src, items)
		if err != nil {
			t.Fatal(err)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))

		marginX := int(math.Floor(360 * 0.06))
		marginY := int(math.Floor(640 * 0.06))
		unspaced := decodeFrameAt(t, outPath, "0.5")
		cnt, minX, minY, maxX, maxY, _ := countMatchingPixels(unspaced, isBrightWhite)
		if cnt < 200 {
			t.Fatalf("expected substantial wrapped Latin pixels, got %d (font=%s)", cnt, fontFamily)
		}
		if bands := countHorizontalBands(unspaced, isBrightWhite); bands < 2 {
			t.Fatalf("expected BehindTheScenes2026 to wrap into >=2 lines, got %d band(s) (font=%s x=%d..%d y=%d..%d)", bands, fontFamily, minX, maxX, minY, maxY)
		}
		if minX < marginX-1 || maxX > 360-marginX+1 || minY < marginY-1 || maxY > 640-marginY+1 {
			t.Fatalf("BehindTheScenes2026 bbox (%d,%d)-(%d,%d) violated 6%% safe margin (font=%s marginX=%d marginY=%d)", minX, minY, maxX, maxY, fontFamily, marginX, marginY)
		}

		// Spaced English sentence must wrap on the word boundary identically to explicit newline.
		autoFrame := decodeFrameAt(t, outPath, "1.5")
		refFrame := decodeFrameAt(t, outPath, "2.5")
		aCnt, aMinX, aMinY, aMaxX, aMaxY, _ := countMatchingPixels(autoFrame, isBrightWhite)
		rCnt, rMinX, rMinY, rMaxX, rMaxY, _ := countMatchingPixels(refFrame, isBrightWhite)
		if bands := countHorizontalBands(autoFrame, isBrightWhite); bands != 2 {
			t.Fatalf("expected 'Wonderful Clip' to wrap into 2 lines, got %d (font=%s)", bands, fontFamily)
		}
		if aCnt != rCnt || aMinX != rMinX || aMinY != rMinY || aMaxX != rMaxX || aMaxY != rMaxY {
			t.Fatalf("whole-word wrap mismatch (font=%s): auto=(cnt=%d %d,%d-%d,%d) explicit=(cnt=%d %d,%d-%d,%d)",
				fontFamily, aCnt, aMinX, aMinY, aMaxX, aMaxY, rCnt, rMinX, rMinY, rMaxX, rMaxY)
		}
	})

	t.Run("portrait_360x640_monospace_real_metrics_wrap_and_whole_words", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		catalog, err := mediajob.ListOverlayFonts(f.ctx)
		if err != nil {
			t.Fatal(err)
		}
		monoFont := ""
		for _, candidate := range []string{"Noto Sans Mono", "DejaVu Sans Mono", "Liberation Mono"} {
			for _, opt := range catalog.Fonts {
				if strings.EqualFold(opt.Family, candidate) {
					monoFont = opt.Family
					break
				}
			}
			if monoFont != "" {
				break
			}
		}
		if monoFont == "" {
			for _, opt := range catalog.Fonts {
				if strings.Contains(strings.ToLower(opt.Family), "mono") {
					monoFont = opt.Family
					break
				}
			}
		}
		if monoFont == "" {
			t.Skip("no monospace font installed on host")
		}
		path := filepath.Join(t.TempDir(), "portrait-mono.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=360x640:r=10:d=5", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, f, "proj-portrait-mono", path)
		items := []mediajob.VideoOverlayTextItem{
			{
				Text:              "International",
				StartMS:           0,
				EndMS:             1000,
				PositionXPermille: 500,
				PositionYPermille: 180,
				FontFamily:        monoFont,
				FontSizePct:       8,
				FontWeight:        mediajob.OverlayWeightNormal,
				Color:             mediajob.OverlayColorWhite,
				Backdrop:          mediajob.OverlayBackdropNone,
				OpacityPct:        100,
			},
			{
				Text:              "MOMENT IN",
				StartMS:           1000,
				EndMS:             2000,
				PositionXPermille: 500,
				PositionYPermille: 180,
				FontFamily:        monoFont,
				FontSizePct:       13,
				FontWeight:        mediajob.OverlayWeightNormal,
				Color:             mediajob.OverlayColorWhite,
				Backdrop:          mediajob.OverlayBackdropNone,
				OpacityPct:        100,
			},
			{
				Text:              "MOMENT\nIN",
				StartMS:           2000,
				EndMS:             3000,
				PositionXPermille: 500,
				PositionYPermille: 180,
				FontFamily:        monoFont,
				FontSizePct:       13,
				FontWeight:        mediajob.OverlayWeightNormal,
				Color:             mediajob.OverlayColorWhite,
				Backdrop:          mediajob.OverlayBackdropNone,
				OpacityPct:        100,
			},
			{Text: "ON-SCREEN", StartMS: 3000, EndMS: 4000, PositionXPermille: 500, PositionYPermille: 180, FontFamily: monoFont, FontSizePct: 13, FontWeight: mediajob.OverlayWeightNormal, Color: mediajob.OverlayColorWhite, Backdrop: mediajob.OverlayBackdropNone, OpacityPct: 100},
			{Text: "ON-\nSCREEN", StartMS: 4000, EndMS: 5000, PositionXPermille: 500, PositionYPermille: 180, FontFamily: monoFont, FontSizePct: 13, FontWeight: mediajob.OverlayWeightNormal, Color: mediajob.OverlayColorWhite, Backdrop: mediajob.OverlayBackdropNone, OpacityPct: 100},
		}
		call, _, err := runOverlayText(t, f, "proj-portrait-mono", src, items)
		if err != nil {
			t.Fatal(err)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))

		marginX := int(math.Floor(360 * 0.06))
		marginY := int(math.Floor(640 * 0.06))
		intlFrame := decodeFrameAt(t, outPath, "0.5")
		cnt, minX, minY, maxX, maxY, _ := countMatchingPixels(intlFrame, isBrightWhite)
		if cnt < 200 {
			t.Fatalf("expected substantial wrapped monospace pixels, got %d (font=%s)", cnt, monoFont)
		}
		if bands := countHorizontalBands(intlFrame, isBrightWhite); bands < 2 {
			t.Fatalf("expected International to wrap into >=2 lines, got %d band(s) (font=%s x=%d..%d y=%d..%d)", bands, monoFont, minX, maxX, minY, maxY)
		}
		if minX < marginX-1 || maxX > 360-marginX+1 || minY < marginY-1 || maxY > 640-marginY+1 {
			t.Fatalf("International bbox (%d,%d)-(%d,%d) violated 6%% safe margin (font=%s marginX=%d marginY=%d)", minX, minY, maxX, maxY, monoFont, marginX, marginY)
		}

		// Single word 'MOMENT' fits on one line under real monospace metrics, so 'MOMENT IN' must match explicit 'MOMENT\nIN'.
		autoFrame := decodeFrameAt(t, outPath, "1.5")
		refFrame := decodeFrameAt(t, outPath, "2.5")
		aCnt, aMinX, aMinY, aMaxX, aMaxY, _ := countMatchingPixels(autoFrame, isBrightWhite)
		rCnt, rMinX, rMinY, rMaxX, rMaxY, _ := countMatchingPixels(refFrame, isBrightWhite)
		if bands := countHorizontalBands(autoFrame, isBrightWhite); bands != 2 {
			t.Fatalf("expected 'MOMENT IN' to wrap into 2 lines, got %d (font=%s)", bands, monoFont)
		}
		if aCnt != rCnt || aMinX != rMinX || aMinY != rMinY || aMaxX != rMaxX || aMaxY != rMaxY {
			t.Fatalf("monospace whole-word wrap mismatch (font=%s): auto=(cnt=%d %d,%d-%d,%d) explicit=(cnt=%d %d,%d-%d,%d)",
				monoFont, aCnt, aMinX, aMinY, aMaxX, aMaxY, rCnt, rMinX, rMinY, rMaxX, rMaxY)
		}

		// Hyphen boundary 'ON-' / 'SCREEN' must match explicit 'ON-\nSCREEN' instead of splitting 5+4.
		hAuto := decodeFrameAt(t, outPath, "3.5")
		hRef := decodeFrameAt(t, outPath, "4.5")
		hCnt, hMinX, hMinY, hMaxX, hMaxY, _ := countMatchingPixels(hAuto, isBrightWhite)
		hrCnt, hrMinX, hrMinY, hrMaxX, hrMaxY, _ := countMatchingPixels(hRef, isBrightWhite)
		if bands := countHorizontalBands(hAuto, isBrightWhite); bands != 2 {
			t.Fatalf("expected 'ON-SCREEN' to wrap into 2 lines, got %d (font=%s)", bands, monoFont)
		}
		if hCnt != hrCnt || hMinX != hrMinX || hMinY != hrMinY || hMaxX != hrMaxX || hMaxY != hrMaxY {
			t.Fatalf("hyphen wrap mismatch (font=%s): auto=(cnt=%d %d,%d-%d,%d) explicit=(cnt=%d %d,%d-%d,%d)",
				monoFont, hCnt, hMinX, hMinY, hMaxX, hMaxY, hrCnt, hrMinX, hrMinY, hrMaxX, hrMaxY)
		}

		// Mid-gray background lets BorderStyle=3 dark box edges be measured directly against 6% horizontal safe margin.
		boxPath := filepath.Join(t.TempDir(), "portrait-mono-box.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=0x808080:s=360x640:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", boxPath)
		srcBox := importTestVideo(t, f, "proj-portrait-mono-box", boxPath)
		boxItem := mediajob.VideoOverlayTextItem{
			Text: "MOMENT", StartMS: 0, EndMS: 1000, PositionXPermille: 500, PositionYPermille: 180,
			FontFamily: monoFont, FontSizePct: 13, FontWeight: mediajob.OverlayWeightNormal,
			Color: mediajob.OverlayColorWhite, Backdrop: mediajob.OverlayBackdropBox, OpacityPct: 100,
		}
		boxCall, _, err := runOverlayText(t, f, "proj-portrait-mono-box", srcBox, []mediajob.VideoOverlayTextItem{boxItem})
		if err != nil {
			t.Fatal(err)
		}
		boxFrame := decodeFrameAt(t, filepath.Join(f.media.Root(), filepath.FromSlash(boxCall.PreparedMedia.Blob.RelativePath)), "0.5")
		if bands := countHorizontalBands(boxFrame, isBrightWhite); bands != 2 {
			t.Fatalf("expected box 'MOMENT' to wrap into 2 lines, got %d (font=%s)", bands, monoFont)
		}
		bCnt, bMinX, _, bMaxX, _, _ := countMatchingPixels(boxFrame, func(r, g, b uint8) bool { return r < 100 && g < 100 && b < 100 })
		if bCnt < 1000 {
			t.Fatalf("expected substantial dark box pixels around 'MOMENT', got %d (font=%s)", bCnt, monoFont)
		}
		if bMinX < marginX-1 || bMaxX > 360-marginX+1 {
			t.Fatalf("box 'MOMENT' horizontal bounds (%d..%d) violated 6%% safe margin (marginX=%d font=%s)", bMinX, bMaxX, marginX, monoFont)
		}
	})

	t.Run("overlapping_same_coords_render_in_place_without_stacking", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "overlap.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=320x240:r=10:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, f, "proj-overlap", path)
		items := []mediajob.VideoOverlayTextItem{
			{Text: "重叠红字", StartMS: 0, EndMS: 3000, PositionXPermille: 500, PositionYPermille: 840, FontSizePct: 10, FontWeight: mediajob.OverlayWeightBold, Color: mediajob.OverlayColorRed, Backdrop: mediajob.OverlayBackdropNone, OpacityPct: 100},
			{Text: "重叠绿字", StartMS: 1000, EndMS: 2000, PositionXPermille: 500, PositionYPermille: 840, FontSizePct: 10, FontWeight: mediajob.OverlayWeightBold, Color: mediajob.OverlayColorGreen, Backdrop: mediajob.OverlayBackdropNone, OpacityPct: 100},
		}
		call, _, err := runOverlayText(t, f, "proj-overlap", src, items)
		if err != nil {
			t.Fatal(err)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))

		// t=0.5s: only red centered near y=202 (84% of 240).
		f0 := decodeFrameAt(t, outPath, "0.5")
		rCnt0, _, _, _, _, rSum0 := countMatchingPixels(f0, isStrongRed)
		gCnt0, _, _, _, _, _ := countMatchingPixels(f0, isStrongGreen)
		if rCnt0 < 40 || gCnt0 != 0 {
			t.Fatalf("t=0.5s red=%d green=%d, want red>40 green=0", rCnt0, gCnt0)
		}
		rY0 := float64(rSum0) / float64(rCnt0)

		// t=1.5s: green renders directly at the same center coordinate (no vertical stacking shift).
		f1 := decodeFrameAt(t, outPath, "1.5")
		gCnt1, _, _, _, _, gSum1 := countMatchingPixels(f1, isStrongGreen)
		if gCnt1 < 40 {
			t.Fatalf("t=1.5s green=%d, want >40", gCnt1)
		}
		gY1 := float64(gSum1) / float64(gCnt1)
		if math.Abs(gY1-rY0) > 3.0 {
			t.Fatalf("expected green rendered in place at same Y without stacking, redY=%.1f greenY=%.1f", rY0, gY1)
		}

		// t=2.5s: red remains at the exact same Y.
		f2 := decodeFrameAt(t, outPath, "2.5")
		rCnt2, _, _, _, _, rSum2 := countMatchingPixels(f2, isStrongRed)
		gCnt2, _, _, _, _, _ := countMatchingPixels(f2, isStrongGreen)
		if rCnt2 < 40 || gCnt2 != 0 {
			t.Fatalf("t=2.5s red=%d green=%d, want red>40 green=0", rCnt2, gCnt2)
		}
		rY2 := float64(rSum2) / float64(rCnt2)
		if math.Abs(rY2-rY0) > 2.0 {
			t.Fatalf("expected red to stay at exact Y, before=%.1f after=%.1f", rY0, rY2)
		}
	})

	t.Run("free_coords_exact_center_and_safe_margin_clamp", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "coords.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=300x300:r=10:d=1.8", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, f, "proj-coords", path)
		specs := []struct {
			posX, posY   int
			wantX, wantY float64
		}{
			{280, 620, 84, 186},
			{0, 0, 18, 18},
			{1000, 1000, 282, 282},
		}
		items := make([]mediajob.VideoOverlayTextItem, len(specs))
		for i, sp := range specs {
			items[i] = mediajob.VideoOverlayTextItem{
				Text:              "点",
				StartMS:           int64(i * 600),
				EndMS:             int64((i + 1) * 600),
				PositionXPermille: sp.posX,
				PositionYPermille: sp.posY,
				FontSizePct:       10,
				FontWeight:        mediajob.OverlayWeightBold,
				Color:             mediajob.OverlayColorWhite,
				Backdrop:          mediajob.OverlayBackdropNone,
				OpacityPct:        100,
			}
		}
		call, _, err := runOverlayText(t, f, "proj-coords", src, items)
		if err != nil {
			t.Fatal(err)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		for i, sp := range specs {
			ts := strconv.FormatFloat(float64(i*600+300)/1000.0, 'f', 2, 64)
			cnt, minX, minY, maxX, maxY, _ := countMatchingPixels(decodeFrameAt(t, outPath, ts), isBrightWhite)
			if cnt < 20 {
				t.Fatalf("coord (%d,%d) at %ss: pixels=%d, want >=20", sp.posX, sp.posY, ts, cnt)
			}
			cx := float64(minX+maxX) / 2.0
			cy := float64(minY+maxY) / 2.0
			if math.Abs(cx-sp.wantX) > 6.0 || math.Abs(cy-sp.wantY) > 6.0 {
				t.Fatalf("coord (%d,%d) centroid=(%.1f,%.1f), want near (%.1f,%.1f)", sp.posX, sp.posY, cx, cy, sp.wantX, sp.wantY)
			}
		}
	})

	t.Run("bold_backdrop_opacity_and_ass_escaping", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		// Mid-gray background lets us verify both dark box (white text) and light box (black text).
		path := filepath.Join(t.TempDir(), "styles.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=0x808080:s=360x200:r=10:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, f, "proj-styles", path)
		items := []mediajob.VideoOverlayTextItem{
			{Text: "粗细对比", StartMS: 0, EndMS: 500, PositionXPermille: 500, PositionYPermille: 500, FontSizePct: 12, FontWeight: mediajob.OverlayWeightNormal, Color: mediajob.OverlayColorWhite, Backdrop: mediajob.OverlayBackdropNone, OpacityPct: 100},
			{Text: "粗细对比", StartMS: 500, EndMS: 1000, PositionXPermille: 500, PositionYPermille: 500, FontSizePct: 12, FontWeight: mediajob.OverlayWeightBold, Color: mediajob.OverlayColorWhite, Backdrop: mediajob.OverlayBackdropNone, OpacityPct: 100},
			{Text: "浅框黑字", StartMS: 1000, EndMS: 1500, PositionXPermille: 500, PositionYPermille: 500, FontSizePct: 12, FontWeight: mediajob.OverlayWeightNormal, Color: mediajob.OverlayColorBlack, Backdrop: mediajob.OverlayBackdropBox, OpacityPct: 100},
			{Text: "半透白字", StartMS: 1500, EndMS: 2000, PositionXPermille: 500, PositionYPermille: 500, FontSizePct: 12, FontWeight: mediajob.OverlayWeightNormal, Color: mediajob.OverlayColorWhite, Backdrop: mediajob.OverlayBackdropNone, OpacityPct: 40},
			{Text: `A{\b1\c&H0000FF&}B\Nend`, StartMS: 2000, EndMS: 2800, PositionXPermille: 500, PositionYPermille: 500, FontSizePct: 12, FontWeight: mediajob.OverlayWeightNormal, Color: mediajob.OverlayColorWhite, Backdrop: mediajob.OverlayBackdropNone, OpacityPct: 100},
		}
		call, _, err := runOverlayText(t, f, "proj-styles", src, items)
		if err != nil {
			t.Fatal(err)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))

		regCnt, _, _, _, _, _ := countMatchingPixels(decodeFrameAt(t, outPath, "0.2"), isBrightWhite)
		boldCnt, _, _, _, _, _ := countMatchingPixels(decodeFrameAt(t, outPath, "0.7"), isBrightWhite)
		if !(boldCnt > regCnt) {
			t.Fatalf("expected bold pixels (%d) > regular pixels (%d)", boldCnt, regCnt)
		}

		// Light contrast box with black text on gray background -> bright box pixels AND dark ink pixels.
		boxFrame := decodeFrameAt(t, outPath, "1.2")
		boxLight, _, _, _, _, _ := countMatchingPixels(boxFrame, isBrightWhite)
		boxDark, _, _, _, _, _ := countMatchingPixels(boxFrame, func(r, g, b uint8) bool { return r < 60 && g < 60 && b < 60 })
		if boxLight < 400 || boxDark < 40 {
			t.Fatalf("expected light contrast box and dark text pixels, got light=%d dark=%d", boxLight, boxDark)
		}

		// 40% opacity white text on mid-gray should produce lower max luminance delta than 100% white.
		opFrame := decodeFrameAt(t, outPath, "1.7")
		opHighWhite, _, _, _, _, _ := countMatchingPixels(opFrame, func(r, g, b uint8) bool { return r > 210 && g > 210 && b > 210 })
		if opHighWhite != 0 {
			t.Fatalf("expected 40%% opacity white on 0x80 gray not to exceed 210, got %d bright pixels", opHighWhite)
		}

		// ASS override injection must be neutralized (0 red pixels, single line band).
		escFrame := decodeFrameAt(t, outPath, "2.4")
		redLeak, _, _, _, _, _ := countMatchingPixels(escFrame, isStrongRed)
		if redLeak != 0 {
			t.Fatalf("ASS override tag leaked red pixels: %d", redLeak)
		}
		if bands := countHorizontalBands(escFrame, isBrightWhite); bands != 1 {
			t.Fatalf("expected escaped literal \\N to stay on 1 line band, got %d", bands)
		}
	})

	t.Run("outline_backdrop_and_nine_grid_positions", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)
		// White frame proves dark outline contrast appears around white ink.
		whitePath := filepath.Join(t.TempDir(), "white.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=white:s=300x300:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", whitePath)
		srcWhite := importTestVideo(t, f, "proj-outline", whitePath)
		outlineItem := baseOverlayItem()
		outlineItem.Text = "描边"
		outlineItem.PositionXPermille = 500
		outlineItem.PositionYPermille = 500
		outlineItem.FontSizePct = 14
		outlineItem.Color = mediajob.OverlayColorWhite
		outlineItem.Backdrop = mediajob.OverlayBackdropOutline
		outlineItem.EndMS = 900
		callO, _, err := runOverlayText(t, f, "proj-outline", srcWhite, []mediajob.VideoOverlayTextItem{outlineItem})
		if err != nil {
			t.Fatal(err)
		}
		outO := filepath.Join(f.media.Root(), filepath.FromSlash(callO.PreparedMedia.Blob.RelativePath))
		darkOutlineCnt, _, _, _, _, _ := countMatchingPixels(decodeFrameAt(t, outO, "0.4"), func(r, g, b uint8) bool { return r < 90 && g < 90 && b < 90 })
		if darkOutlineCnt < 40 {
			t.Fatalf("expected dark outline contrast pixels around white text on white video, got %d", darkOutlineCnt)
		}

		// Verify all 9 preset permille coordinates land in their expected 3x3 cell.
		gridPath := filepath.Join(t.TempDir(), "grid.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=300x300:r=10:d=1.8", "-c:v", "libx264", "-pix_fmt", "yuv420p", gridPath)
		srcGrid := importTestVideo(t, f, "proj-grid", gridPath)
		positions := []struct {
			name string
			posX int
			posY int
			col  int
			row  int
		}{
			{"top_left", 160, 160, 0, 0},
			{"top_center", 500, 160, 1, 0},
			{"top_right", 840, 160, 2, 0},
			{"middle_left", 160, 500, 0, 1},
			{"middle_center", 500, 500, 1, 1},
			{"middle_right", 840, 500, 2, 1},
			{"bottom_left", 160, 840, 0, 2},
			{"bottom_center", 500, 840, 1, 2},
			{"bottom_right", 840, 840, 2, 2},
		}
		items := make([]mediajob.VideoOverlayTextItem, len(positions))
		for i, p := range positions {
			items[i] = mediajob.VideoOverlayTextItem{
				Text:              "点",
				StartMS:           int64(i * 200),
				EndMS:             int64((i + 1) * 200),
				PositionXPermille: p.posX,
				PositionYPermille: p.posY,
				FontSizePct:       10,
				FontWeight:        mediajob.OverlayWeightBold,
				Color:             mediajob.OverlayColorWhite,
				Backdrop:          mediajob.OverlayBackdropNone,
				OpacityPct:        100,
			}
		}
		callG, _, err := runOverlayText(t, f, "proj-grid", srcGrid, items)
		if err != nil {
			t.Fatal(err)
		}
		outG := filepath.Join(f.media.Root(), filepath.FromSlash(callG.PreparedMedia.Blob.RelativePath))
		for i, p := range positions {
			ts := strconv.FormatFloat(float64(i*200+100)/1000.0, 'f', 2, 64)
			frame := decodeFrameAt(t, outG, ts)
			cnt, minX, minY, maxX, maxY, _ := countMatchingPixels(frame, isBrightWhite)
			if cnt < 20 {
				t.Fatalf("pos %s at %ss: expected pixels, got %d", p.name, ts, cnt)
			}
			cx := (minX + maxX) / 2
			cy := (minY + maxY) / 2
			if cx/100 != p.col || cy/100 != p.row {
				t.Fatalf("pos %s centroid (%d,%d) landed in cell (%d,%d), want (%d,%d)", p.name, cx, cy, cx/100, cy/100, p.col, p.row)
			}
		}
	})

	t.Run("mp4_aac_stream_copy_and_multi_audio_explicit_map", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, nil)

		// Part A: single AAC track -> lossless stream copy verified by streamhash equality.
		aacPath := filepath.Join(t.TempDir(), "aac.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1.2",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
			aacPath,
		)
		srcAAC := importTestVideo(t, f, "proj-aac-copy", aacPath)
		callA, _, err := runOverlayText(t, f, "proj-aac-copy", srcAAC, []mediajob.VideoOverlayTextItem{baseOverlayItem()})
		if err != nil {
			t.Fatal(err)
		}
		outA := filepath.Join(f.media.Root(), filepath.FromSlash(callA.PreparedMedia.Blob.RelativePath))
		hashIn := audioStreamHash(t, aacPath, "0:a:0")
		hashOut := audioStreamHash(t, outA, "0:a:0")
		if hashIn == "" || hashIn != hashOut {
			t.Fatalf("expected lossless AAC stream copy hash match, in=%q out=%q", hashIn, hashOut)
		}

		// Part B: multi-audio MP4 where first audio stream is MP3 (not AAC) and second is AAC.
		// Must map stream 0 (MP3) and re-encode it to AAC rather than copying MP3 or switching to track 1.
		multiPath := filepath.Join(t.TempDir(), "multi.mp4")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1.2",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
			"-f", "lavfi", "-i", "sine=frequency=880:duration=1.2",
			"-map", "0:v", "-map", "1:a", "-map", "2:a",
			"-c:v", "libx264", "-pix_fmt", "yuv420p",
			"-c:a:0", "libmp3lame", "-c:a:1", "aac",
			multiPath,
		)
		srcMulti := importTestVideo(t, f, "proj-multi-audio", multiPath)
		callB, _, err := runOverlayText(t, f, "proj-multi-audio", srcMulti, []mediajob.VideoOverlayTextItem{baseOverlayItem()})
		if err != nil {
			t.Fatal(err)
		}
		outB := filepath.Join(f.media.Root(), filepath.FromSlash(callB.PreparedMedia.Blob.RelativePath))
		if codec := firstAudioCodec(t, outB); codec != "aac" {
			t.Fatalf("multi-audio output codec = %q, want aac (re-encoded from track 0 mp3)", codec)
		}
		if hashTrack1 := audioStreamHash(t, multiPath, "0:a:1"); audioStreamHash(t, outB, "0:a:0") == hashTrack1 {
			t.Fatal("output mistakenly copied second audio track instead of re-encoding first audio track")
		}
	})

	t.Run("webm_odd_321x241_opus_to_aac_and_preview_truncation", func(t *testing.T) {
		if testing.Short() {
			t.Skip("skipping multi-container codec matrix in -short mode")
		}
		t.Parallel()
		f := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "odd.webm")
		runFFmpegTest(t,
			"-f", "lavfi", "-i", "color=c=black:s=321x241:r=10:d=1.2",
			"-f", "lavfi", "-i", "sine=frequency=520:duration=1.2",
			"-c:v", "libvpx", "-b:v", "200k", "-c:a", "libopus",
			path,
		)
		src := importTestVideo(t, f, "proj-webm-ov", path)
		item := baseOverlayItem()
		item.Text = "第一行\n" + strings.Repeat("字", 80)
		item.EndMS = 1100
		call, _, err := runOverlayText(t, f, "proj-webm-ov", src, []mediajob.VideoOverlayTextItem{item, item})
		if err != nil {
			t.Fatal(err)
		}
		var params mediajob.VideoOverlayTextOutputParams
		if err := json.Unmarshal([]byte(call.ParamsJSON), &params); err != nil {
			t.Fatal(err)
		}
		if params.SourceWidth != 321 || params.SourceHeight != 241 || params.OutputWidth != 322 || params.OutputHeight != 242 || !params.HasAudio {
			t.Fatalf("params = %+v", params)
		}
		if params.ItemCount != 2 || len(params.FontFamilies) != 1 || strings.Contains(params.PreviewText, "\n") || utf8.RuneCountInString(params.PreviewText) > 60 {
			t.Fatalf("unexpected summary fields: %+v", params)
		}
		outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
		if codec := firstAudioCodec(t, outPath); codec != "aac" {
			t.Fatalf("webm output audio codec = %q, want aac", codec)
		}
	})

	for _, angle := range []struct {
		name     string
		value    string
		topColor string
		botColor string
	}{
		{"rotated_90", "90", "blue", "red"},
		{"rotated_270", "-90", "red", "blue"},
	} {
		t.Run("mp4_"+angle.name, func(t *testing.T) {
			if testing.Short() {
				t.Skip("skipping multi-container codec matrix in -short mode")
			}
			t.Parallel()
			f := newTestFixture(t, nil)
			base := filepath.Join(t.TempDir(), angle.name+".mp4")
			runFFmpegTest(t,
				"-f", "lavfi", "-i", "color=c=red:s=120x160:r=10:d=1.2",
				"-f", "lavfi", "-i", "color=c=blue:s=120x160:r=10:d=1.2",
				"-filter_complex", "[0:v][1:v]hstack=inputs=2[v]",
				"-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p",
				base,
			)
			rot := filepath.Join(t.TempDir(), angle.name+"-rot.mp4")
			runFFmpegTest(t, "-display_rotation:v:0", angle.value, "-i", base, "-c", "copy", rot)
			src := importTestVideo(t, f, "proj-ov-"+angle.name, rot)
			item := baseOverlayItem()
			item.PositionXPermille = 500
			item.PositionYPermille = 500
			item.FontSizePct = 10
			item.Backdrop = mediajob.OverlayBackdropNone
			item.Text = "正"
			call, _, err := runOverlayText(t, f, "proj-ov-"+angle.name, src, []mediajob.VideoOverlayTextItem{item})
			if err != nil {
				t.Fatal(err)
			}
			outPath := filepath.Join(f.media.Root(), filepath.FromSlash(call.PreparedMedia.Blob.RelativePath))
			probed := probeOutputFile(t, outPath)
			if probed.width != 160 || probed.height != 240 || probed.hasRotation {
				t.Fatalf("probed = %+v, want upright 160x240", probed)
			}
			frame := decodeFrameAt(t, outPath, "0.5")
			classify := func(x, y int) string {
				r, _, b := pixelRGB(frame, x, y)
				if r > 180 && b < 90 {
					return "red"
				}
				if b > 180 && r < 90 {
					return "blue"
				}
				t.Fatalf("unexpected pixel at (%d,%d)", x, y)
				return ""
			}
			if got := classify(80, 20); got != angle.topColor {
				t.Fatalf("top = %s, want %s", got, angle.topColor)
			}
			if got := classify(80, 220); got != angle.botColor {
				t.Fatalf("bot = %s, want %s", got, angle.botColor)
			}
			if white, _, _, _, _, _ := countMatchingPixels(frame, isBrightWhite); white < 20 {
				t.Fatalf("expected upright burned white text pixels, got %d", white)
			}
		})
	}
}

func audioStreamHash(t *testing.T, path, streamMap string) string {
	t.Helper()
	out, err := exec.Command("ffmpeg", "-v", "error", "-i", path, "-map", streamMap, "-c:a", "copy", "-f", "hash", "-hash", "sha256", "-").Output()
	if err != nil {
		t.Fatalf("streamhash %s (%s): %v", path, streamMap, err)
	}
	return strings.TrimSpace(string(out))
}

func firstAudioCodec(t *testing.T, path string) string {
	t.Helper()
	out, err := exec.Command("ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name", "-of", "default=nw=1:nk=1", path).Output()
	if err != nil {
		t.Fatalf("ffprobe audio codec %s: %v", path, err)
	}
	return strings.TrimSpace(string(out))
}
