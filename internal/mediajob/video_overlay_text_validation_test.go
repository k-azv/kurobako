package mediajob_test

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestVideoOverlayTextValidationAndRuntimeErrors(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t, nil)

	catalog, err := f.service.ListOverlayFonts(f.ctx)
	if err != nil || len(catalog.Fonts) == 0 || catalog.DefaultFamily == "" {
		t.Fatalf("Service.ListOverlayFonts = (%+v, %v), want non-empty catalog", catalog, err)
	}

	makeReq := func(mutate func(req *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams)) mediajob.EnqueueRequest {
		p := mediajob.VideoOverlayTextParams{
			Items:            []mediajob.VideoOverlayTextItem{baseOverlayItem()},
			SourceDurationMS: 2000,
			SourceVideoMIME:  "video/mp4",
		}
		req := mediajob.EnqueueRequest{
			ProjectID:      "proj-ov-val",
			Operation:      mediajob.OperationVideoOverlayText,
			SourceNodeID:   "n1",
			SourceNodeName: "Video",
			SourceNodeKind: "video",
			Inputs:         []mediajob.InputRef{{SlotIndex: 0, Role: "source", Kind: "video", AssetID: "a1", BlobID: "b1", Name: "clip.mp4"}},
		}
		if mutate != nil {
			mutate(&req, &p)
		}
		req.Params = p
		return req
	}

	cases := []struct {
		name   string
		mutate func(req *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams)
		want   string
	}{
		{"wrong_input_kind", func(req *mediajob.EnqueueRequest, _ *mediajob.VideoOverlayTextParams) { req.Inputs[0].Kind = "audio" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"wrong_input_role", func(req *mediajob.EnqueueRequest, _ *mediajob.VideoOverlayTextParams) { req.Inputs[0].Role = "audio" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"two_inputs", func(req *mediajob.EnqueueRequest, _ *mediajob.VideoOverlayTextParams) {
			req.Inputs = append(req.Inputs, mediajob.InputRef{SlotIndex: 1, Role: "extra", Kind: "video", AssetID: "a2", BlobID: "b2", Name: "x.mp4"})
		}, mediajob.CodeVideoOverlayTextInvalidParams},
		{"source_too_short", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.SourceDurationMS = 99 }, mediajob.CodeVideoOverlayTextInvalidRange},
		{"empty_items", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items = nil }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"too_many_items", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) {
			p.Items = make([]mediajob.VideoOverlayTextItem, 51)
			for i := range p.Items {
				p.Items[i] = baseOverlayItem()
			}
		}, mediajob.CodeVideoOverlayTextInvalidParams},
		{"blank_text", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].Text = " \n\t " }, mediajob.CodeVideoOverlayTextEmptyText},
		{"text_over_500_runes", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) {
			p.Items[0].Text = strings.Repeat("中", 501)
		}, mediajob.CodeVideoOverlayTextInvalidParams},
		{"negative_start", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].StartMS = -1 }, mediajob.CodeVideoOverlayTextInvalidRange},
		{"end_exceeds_duration", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].EndMS = 2001 }, mediajob.CodeVideoOverlayTextInvalidRange},
		{"duration_under_100ms", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) {
			p.Items[0].StartMS = 500
			p.Items[0].EndMS = 599
		}, mediajob.CodeVideoOverlayTextInvalidRange},
		{"bad_position", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].Position = "center" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_font_size_low", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].FontSizePct = 1 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_font_size_high", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].FontSizePct = 16 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_weight", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].FontWeight = "heavy" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_color", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].Color = "#ffffff" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_backdrop", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].Backdrop = "pill" }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_opacity_low", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].OpacityPct = 19 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"bad_opacity_high", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) { p.Items[0].OpacityPct = 101 }, mediajob.CodeVideoOverlayTextInvalidParams},
		{"font_family_newline", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) {
			p.Items[0].FontFamily = "Noto\nSans"
		}, mediajob.CodeVideoOverlayTextInvalidParams},
		{"font_family_too_long", func(_ *mediajob.EnqueueRequest, p *mediajob.VideoOverlayTextParams) {
			p.Items[0].FontFamily = strings.Repeat("a", 201)
		}, mediajob.CodeVideoOverlayTextInvalidParams},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var appErr *platform.AppError
			if _, err := f.service.Enqueue(makeReq(tc.mutate)); !errors.As(err, &appErr) || appErr.Code != tc.want {
				t.Fatalf("Enqueue err = %v, want %s", err, tc.want)
			}
		})
	}

	t.Run("explicit_missing_font_unavailable", func(t *testing.T) {
		t.Parallel()
		fm := newTestFixture(t, nil)
		path := filepath.Join(t.TempDir(), "src.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, fm, "proj-missing-font", path)
		item := baseOverlayItem()
		item.FontFamily = "KurobakoMissingFontXYZ_999"
		job, err := enqueueOverlayText(fm, "proj-missing-font", src, []mediajob.VideoOverlayTextItem{item})
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, fm.service, "proj-missing-font", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeVideoOverlayTextFontUnavailable {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeVideoOverlayTextFontUnavailable)
		}
		if entries, err := os.ReadDir(fm.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})

	t.Run("wrap_unicode_warning_fails_without_false_positive", func(t *testing.T) {
		t.Parallel()
		fakeFFmpeg := filepath.Join(t.TempDir(), "fake-ffmpeg.sh")
		script := "#!/bin/sh\necho '[Parsed_subtitles_0 @ 0x1] libass does not support wrap_unicode' >&2\nexit 0\n"
		if err := os.WriteFile(fakeFFmpeg, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		fm := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFmpegPath = fakeFFmpeg
		})
		path := filepath.Join(t.TempDir(), "src.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, fm, "proj-bad-filter", path)
		job, err := enqueueOverlayText(fm, "proj-bad-filter", src, []mediajob.VideoOverlayTextItem{baseOverlayItem()})
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, fm.service, "proj-bad-filter", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeVideoOverlayTextFilterUnavailable {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeVideoOverlayTextFilterUnavailable)
		}
		if entries, err := os.ReadDir(fm.tempRoot); err != nil || len(entries) != 0 {
			t.Fatalf("tempRoot not empty: %v err=%v", entries, err)
		}
	})

	t.Run("missing_ffprobe_error_code", func(t *testing.T) {
		t.Parallel()
		fm := newTestFixture(t, func(cfg *mediajob.Config) {
			cfg.FFprobePath = filepath.Join(t.TempDir(), "nonexistent-ffprobe")
		})
		path := filepath.Join(t.TempDir(), "src.mp4")
		runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
		src := importTestVideo(t, fm, "proj-ov-noprobe", path)
		job, err := enqueueOverlayText(fm, "proj-ov-noprobe", src, []mediajob.VideoOverlayTextItem{baseOverlayItem()})
		if err != nil {
			t.Fatal(err)
		}
		done := waitForJobTerminal(t, fm.service, "proj-ov-noprobe", job.ID)
		if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeFFmpegNotFound {
			t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeFFmpegNotFound)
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
			fm := newTestFixture(t, func(cfg *mediajob.Config) {
				cfg.FFmpegPath = fakeFFmpeg
			})
			path := filepath.Join(t.TempDir(), "src.mp4")
			runFFmpegTest(t, "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
			src := importTestVideo(t, fm, "proj-ov-"+tc.name, path)
			baselineFiles := countRegularFiles(t, fm.media.Root())
			job, err := enqueueOverlayText(fm, "proj-ov-"+tc.name, src, []mediajob.VideoOverlayTextItem{baseOverlayItem()})
			if err != nil {
				t.Fatal(err)
			}
			done := waitForJobTerminal(t, fm.service, "proj-ov-"+tc.name, job.ID)
			if done.Status != mediajob.StatusFailed || done.ErrorCode != mediajob.CodeLocalTranscodeFailed {
				t.Fatalf("done = %#v, want failed(%s)", done, mediajob.CodeLocalTranscodeFailed)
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
