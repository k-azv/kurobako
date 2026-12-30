package mediajob_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestVideoOverlayTextValidationAndRuntimeErrors(t *testing.T) {
	t.Parallel()
	execUnit, ok := mediajob.LookupExecutor(mediajob.OperationVideoOverlayText)
	if !ok {
		t.Fatal("LookupExecutor(video_overlay_text) returned false")
	}

	if runtime.GOOS == "linux" {
		catalog, err := mediajob.ListOverlayFonts(context.Background())
		if err != nil || len(catalog.Fonts) == 0 || catalog.DefaultFamily == "" {
			t.Fatalf("ListOverlayFonts = (%+v, %v), want non-empty catalog", catalog, err)
		}
	}

	type valCase struct {
		inputs []mediajob.InputRef
		params mediajob.VideoOverlayTextParams
	}
	makeCase := func(mutate func(inputs *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams)) valCase {
		inputs := []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a1", BlobID: "b1", Name: "clip.mp4"}}
		p := mediajob.VideoOverlayTextParams{
			Items:            []mediajob.VideoOverlayTextItem{baseOverlayItem()},
			SourceDurationMS: 2000,
			SourceVideoMIME:  "video/mp4",
		}
		if mutate != nil {
			mutate(&inputs, &p)
		}
		return valCase{inputs: inputs, params: p}
	}

	cases := []struct {
		name   string
		mutate func(inputs *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams)
		want   string
	}{
		{"wrong_input_kind", func(inputs *[]mediajob.InputRef, _ *mediajob.VideoOverlayTextParams) { (*inputs)[0].Kind = "audio" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"wrong_input_role", func(inputs *[]mediajob.InputRef, _ *mediajob.VideoOverlayTextParams) { (*inputs)[0].Role = "audio" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"two_inputs", func(inputs *[]mediajob.InputRef, _ *mediajob.VideoOverlayTextParams) {
			*inputs = append(*inputs, mediajob.InputRef{SlotIndex: 1, Role: "extra", Kind: "video", AssetID: "a2", BlobID: "b2", Name: "x.mp4"})
		}, mediajob.CodeVideoOverlayTextInvalidParams},
		{"source_too_short", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.SourceDurationMS = 99 }, mediajob.CodeVideoOverlayTextInvalidRange},
		{"empty_items", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items = nil }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"too_many_items", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) {
			p.Items = make([]mediajob.VideoOverlayTextItem, 51)
			for i := range p.Items {
				p.Items[i] = baseOverlayItem()
			}
		}, mediajob.CodeVideoOverlayTextInvalidParams},
		{"blank_text", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].Text = " \n\t " }, mediajob.CodeVideoOverlayTextEmptyText},
		{"text_over_500_runes", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) {
			p.Items[0].Text = strings.Repeat("中", 501)
		}, mediajob.CodeVideoOverlayTextInvalidParams},
		{"negative_start", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].StartMS = -1 }, mediajob.CodeVideoOverlayTextInvalidRange},
		{"end_exceeds_duration", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].EndMS = 2001 }, mediajob.CodeVideoOverlayTextInvalidRange},
		{"duration_under_100ms", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) {
			p.Items[0].StartMS = 500
			p.Items[0].EndMS = 599
		}, mediajob.CodeVideoOverlayTextInvalidRange},
		{"pos_x_negative", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].PositionXPermille = -1 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"pos_x_over_1000", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].PositionXPermille = 1001 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"pos_y_negative", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].PositionYPermille = -1 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"pos_y_over_1000", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].PositionYPermille = 1001 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_font_size_low", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].FontSizePct = 1 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_font_size_high", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].FontSizePct = 16 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_weight", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].FontWeight = "heavy" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_color", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].Color = "#ffffff" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_backdrop", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].Backdrop = "pill" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_opacity_low", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].OpacityPct = 19 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_opacity_high", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) { p.Items[0].OpacityPct = 101 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"font_family_newline", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) {
			p.Items[0].FontFamily = "Noto\nSans"
		}, mediajob.CodeVideoOverlayTextInvalidParams},
		{"font_family_too_long", func(_ *[]mediajob.InputRef, p *mediajob.VideoOverlayTextParams) {
			p.Items[0].FontFamily = strings.Repeat("a", 201)
		}, mediajob.CodeVideoOverlayTextInvalidParams},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			c := makeCase(tc.mutate)
			var appErr *platform.AppError
			if _, err := execUnit.Validate(c.inputs, c.params); !errors.As(err, &appErr) || appErr.Code != tc.want {
				t.Fatalf("validate err = %v, want %s", err, tc.want)
			}
		})
	}

	t.Run("explicit_missing_font_unavailable", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("video_overlay_text burn-in requires Linux fontconfig/libass; non-Linux support is tracked in TODO.md")
		}
		t.Parallel()
		fm := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "src.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, fm, "proj-missing-font", path)
		item := baseOverlayItem()
		item.FontFamily = "KurobakoMissingFontXYZ_999"
		if _, errCode, err := runOverlayText(t, fm, "proj-missing-font", src, []mediajob.VideoOverlayTextItem{item}); err == nil || errCode != mediajob.CodeVideoOverlayTextFontUnavailable {
			t.Fatalf("runOverlayText errCode=%q err=%v, want failed(%s)", errCode, err, mediajob.CodeVideoOverlayTextFontUnavailable)
		}
		if entries, err := os.ReadDir(fm.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})

	t.Run("wrap_unicode_warning_fails_without_false_positive", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("video_overlay_text filter probe script requires Linux; non-Linux support is tracked in TODO.md")
		}
		t.Parallel()
		fakeFFmpeg := filepath.Join(t.TempDir(), "fake-ffmpeg.sh")
		script := "#!/bin/sh\necho '[Parsed_subtitles_0 @ 0x1] libass does not support wrap_unicode' >&2\nexit 0\n"
		if err := os.WriteFile(fakeFFmpeg, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		fm := newTestFixture(t, func(fx *testFixture) {
			fx.ffmpegPath = fakeFFmpeg
		})
		path := filepath.Join(t.TempDir(), "src.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, fm, "proj-bad-filter", path)
		if _, errCode, err := runOverlayText(t, fm, "proj-bad-filter", src, []mediajob.VideoOverlayTextItem{baseOverlayItem()}); err == nil || errCode != mediajob.CodeVideoOverlayTextFilterUnavailable {
			t.Fatalf("runOverlayText errCode=%q err=%v, want failed(%s)", errCode, err, mediajob.CodeVideoOverlayTextFilterUnavailable)
		}
		if entries, err := os.ReadDir(fm.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})

	t.Run("missing_ffprobe_error_code", func(t *testing.T) {
		t.Parallel()
		fm := newTestFixture(t, func(fx *testFixture) {
			fx.ffprobePath = filepath.Join(t.TempDir(), "nonexistent-ffprobe")
		})
		path := filepath.Join(t.TempDir(), "src.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, fm, "proj-ov-noprobe", path)
		if _, errCode, err := runOverlayText(t, fm, "proj-ov-noprobe", src, []mediajob.VideoOverlayTextItem{baseOverlayItem()}); err == nil || errCode != mediajob.CodeFFmpegNotFound {
			t.Fatalf("runOverlayText errCode=%q err=%v, want failed(%s)", errCode, err, mediajob.CodeFFmpegNotFound)
		}
	})

	for _, tc := range []struct {
		name   string
		outDur string
	}{
		{"output_too_short_rejected", "0.4"},
		{"output_too_long_rejected", "2.5"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if runtime.GOOS != "linux" {
				t.Skip("video_overlay_text fake-ffmpeg shell wrapper requires Linux; non-Linux support is tracked in TODO.md")
			}
			t.Parallel()
			realFFmpeg, err := exec.LookPath("ffmpeg")
			if err != nil {
				t.Fatalf("ffmpeg not found: %v", err)
			}
			fakeFFmpeg := filepath.Join(t.TempDir(), "fake-dur-ffmpeg.sh")
			script := fmt.Sprintf(`#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "null" ]; then
    exit 0
  fi
  out="$arg"
done
exec %q -y -nostdin -v error -f lavfi -i color=c=black:s=160x120:r=10:d=%s -c:v libx264 -pix_fmt yuv420p -f mp4 "$out"
`, realFFmpeg, tc.outDur)
			if err := os.WriteFile(fakeFFmpeg, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			fm := newTestFixture(t, func(fx *testFixture) {
				fx.ffmpegPath = fakeFFmpeg
			})
			path := filepath.Join(t.TempDir(), "src.mp4")
			runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
			src := importTestVideo(t, fm, "proj-ov-"+tc.name, path)
			baselineFiles := countRegularFiles(t, fm.media.Root())
			if _, errCode, err := runOverlayText(t, fm, "proj-ov-"+tc.name, src, []mediajob.VideoOverlayTextItem{baseOverlayItem()}); err == nil || errCode != mediajob.CodeLocalTranscodeFailed {
				t.Fatalf("runOverlayText errCode=%q err=%v, want failed(%s)", errCode, err, mediajob.CodeLocalTranscodeFailed)
			}
			fm.committer.mu.Lock()
			callCount := len(fm.committer.calls)
			fm.committer.mu.Unlock()
			if callCount != 0 {
				t.Fatalf("expected 0 commit calls for %s, got %d", tc.name, callCount)
			}
			if after := countRegularFiles(t, fm.media.Root()); after != baselineFiles {
				t.Fatalf("managed media files = %d, want %d (leaked output)", after, baselineFiles)
			}
			if entries, err := os.ReadDir(fm.tempRoot); err != nil || len(entries) != 0 {
				t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
			}
		})
	}
}
