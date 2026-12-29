package mediajob_test

import (
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/mediajob"
)

func TestVideoSpeedWebMMismatchedStreamDuration(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping multi-container codec matrix in -short mode")
	}
	t.Parallel()

	f := newTestFixture(t, nil)
	webmMismatchPath := filepath.Join(t.TempDir(), "v2-a6.webm")
	runFFmpegTest(t,
		"-f", "lavfi", "-i", "color=c=red:s=128x96:r=25:d=2.0",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=6.0",
		"-c:v", "libvpx-vp9", "-c:a", "libopus",
		webmMismatchPath,
	)
	webmSrc := importTestVideo(t, f, "proj-webm-align", webmMismatchPath)
	for _, tc := range []struct {
		mode    string
		pct     int
		wantMin int64
		wantMax int64
	}{
		{mediajob.VideoSpeedModeNormal, 200, 900, 1150},
		{mediajob.VideoSpeedModeReverse, 100, 1850, 2150},
		{mediajob.VideoSpeedModePingPong, 100, 3850, 4150},
	} {
		_, params, outPath := runVideoSpeedOK(t, f, "proj-webm-align", webmSrc, tc.mode, tc.pct, mediajob.VideoSpeedAudioModeSync)
		if params.SourceDurationMS < 1900 || params.SourceDurationMS > 2100 {
			t.Fatalf("webm %s %d%% SourceDurationMS = %d, want ~2000", tc.mode, tc.pct, params.SourceDurationMS)
		}
		if params.OutputDurationMS < tc.wantMin || params.OutputDurationMS > tc.wantMax {
			t.Fatalf("webm %s %d%% OutputDurationMS = %d, want [%d,%d]", tc.mode, tc.pct, params.OutputDurationMS, tc.wantMin, tc.wantMax)
		}
		_, outVideoDurMS, _, _, hasAudio := probeVideoSpeedFPSAndStart(t, outPath)
		if !hasAudio || outVideoDurMS < tc.wantMin || outVideoDurMS > tc.wantMax {
			t.Fatalf("webm %s %d%% outVideoDurMS = %d hasAudio=%v, want [%d,%d]", tc.mode, tc.pct, outVideoDurMS, hasAudio, tc.wantMin, tc.wantMax)
		}
	}

	// 带正 start_time 的 WebM：tags.DURATION 为结束时间戳（~2.08s），扣除正偏移后按净视频时长 2.0s 处理
	webmOffsetPath := filepath.Join(t.TempDir(), "v2-offset-a6.webm")
	runFFmpegTest(t,
		"-itsoffset", "0.06",
		"-f", "lavfi", "-i", "color=c=red:s=128x96:r=25:d=2.0",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=6.0",
		"-copyts", "-c:v", "libvpx-vp9", "-c:a", "libopus",
		webmOffsetPath,
	)
	webmOffsetSrc := importTestVideo(t, f, "proj-webm-align", webmOffsetPath)
	_, offsetParams, offsetOutPath := runVideoSpeedOK(t, f, "proj-webm-align", webmOffsetSrc, mediajob.VideoSpeedModeNormal, 200, mediajob.VideoSpeedAudioModeSync)
	if offsetParams.SourceDurationMS < 1900 || offsetParams.SourceDurationMS > 2050 {
		t.Fatalf("webm offset SourceDurationMS = %d, want ~2000 (deducting positive start_time)", offsetParams.SourceDurationMS)
	}
	if offsetParams.OutputDurationMS < 900 || offsetParams.OutputDurationMS > 1150 {
		t.Fatalf("webm offset OutputDurationMS = %d, want [900,1150]", offsetParams.OutputDurationMS)
	}
	_, offsetOutVideoMS, _, _, offsetHasAudio := probeVideoSpeedFPSAndStart(t, offsetOutPath)
	if !offsetHasAudio || offsetOutVideoMS < 900 || offsetOutVideoMS > 1150 {
		t.Fatalf("webm offset outVideoDurMS = %d hasAudio=%v, want [900,1150]", offsetOutVideoMS, offsetHasAudio)
	}
}
