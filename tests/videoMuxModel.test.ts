import { describe, expect, test } from "bun:test";
import {
  canUseAlignPreset,
  clampMuxVolumePct,
  computeAlignOffsetMs,
  computeExpectedOutputDurationMs,
  computeMaxAudioOffsetMs,
  computeMuxTimeline,
  computeTrackGain,
  resolveAudioPreviewState,
  validateVideoMuxForm,
} from "@/features/video-editor/videoMuxModel";

describe("videoMuxModel", () => {
  test("computes offset bounds including <100ms short SFX tail alignment", () => {
    expect(computeMaxAudioOffsetMs(5000, 2000)).toBe(4900);
    expect(computeMaxAudioOffsetMs(5000, 50)).toBe(4950);
    expect(computeMaxAudioOffsetMs(5000, 100)).toBe(4900);
    expect(computeMaxAudioOffsetMs(5000, 8000)).toBe(4900);
    expect(computeMaxAudioOffsetMs(99, 50)).toBe(0);
    expect(computeMaxAudioOffsetMs(5000, 0)).toBe(0);

    expect(canUseAlignPreset("start", 5000, 2000)).toBe(true);
    expect(canUseAlignPreset("center", 5000, 2000)).toBe(true);
    expect(canUseAlignPreset("end", 5000, 2000)).toBe(true);
    expect(computeAlignOffsetMs("start", 5000, 2000)).toBe(0);
    expect(computeAlignOffsetMs("center", 5000, 2000)).toBe(1500);
    expect(computeAlignOffsetMs("end", 5000, 2000)).toBe(3000);
    expect(computeAlignOffsetMs("end", 5000, 50)).toBe(4950);

    expect(canUseAlignPreset("start", 5000, 5000)).toBe(true);
    expect(canUseAlignPreset("center", 5000, 5000)).toBe(false);
    expect(canUseAlignPreset("end", 5000, 5000)).toBe(false);
    expect(canUseAlignPreset("center", 5000, 7000)).toBe(false);
    expect(canUseAlignPreset("end", 5000, 7000)).toBe(false);
    expect(computeAlignOffsetMs("center", 5000, 5000)).toBeNull();
    expect(computeAlignOffsetMs("end", 5000, 7000)).toBeNull();
  });

  test("computes expected output duration and alignment timeline segments for all three duration policies", () => {
    expect(computeExpectedOutputDurationMs(5000, 2000, 1000, "match_video")).toBe(5000);
    expect(computeExpectedOutputDurationMs(5000, 2000, 1000, "loop_audio")).toBe(5000);
    expect(computeExpectedOutputDurationMs(5000, 2000, 1000, "shortest")).toBe(3000);
    expect(computeExpectedOutputDurationMs(5000, 6000, 1000, "shortest")).toBe(5000);

    const matchShort = computeMuxTimeline({
      videoDurationMs: 10000,
      audioDurationMs: 3000,
      audioOffsetMs: 2000,
      durationPolicy: "match_video",
    });
    expect(matchShort.outputDurationMs).toBe(10000);
    expect(matchShort.outputEndPct).toBe(100);
    expect(matchShort.truncatedVideo).toBe(false);
    expect(matchShort.truncatedAudio).toBe(false);
    expect(matchShort.segments).toEqual([
      { startMs: 2000, endMs: 5000, startPct: 20, widthPct: 30, looped: false },
    ]);

    const matchTrunc = computeMuxTimeline({
      videoDurationMs: 10000,
      audioDurationMs: 8000,
      audioOffsetMs: 4000,
      durationPolicy: "match_video",
    });
    expect(matchTrunc.truncatedVideo).toBe(false);
    expect(matchTrunc.truncatedAudio).toBe(true);
    expect(matchTrunc.segments).toEqual([
      { startMs: 4000, endMs: 10000, startPct: 40, widthPct: 60, looped: false },
    ]);

    const looped = computeMuxTimeline({
      videoDurationMs: 10000,
      audioDurationMs: 3000,
      audioOffsetMs: 2000,
      durationPolicy: "loop_audio",
    });
    expect(looped.outputDurationMs).toBe(10000);
    expect(looped.truncatedAudio).toBe(false);
    expect(looped.loopCount).toBe(3);
    expect(looped.segments).toEqual([
      { startMs: 2000, endMs: 5000, startPct: 20, widthPct: 30, looped: false },
      { startMs: 5000, endMs: 8000, startPct: 50, widthPct: 30, looped: true },
      { startMs: 8000, endMs: 10000, startPct: 80, widthPct: 20, looped: true },
    ]);

    const shortest = computeMuxTimeline({
      videoDurationMs: 10000,
      audioDurationMs: 3000,
      audioOffsetMs: 2000,
      durationPolicy: "shortest",
    });
    expect(shortest.outputDurationMs).toBe(5000);
    expect(shortest.outputEndPct).toBe(50);
    expect(shortest.truncatedVideo).toBe(true);
    expect(shortest.truncatedAudio).toBe(false);
    expect(shortest.segments).toEqual([
      { startMs: 2000, endMs: 5000, startPct: 20, widthPct: 30, looped: false },
    ]);
  });

  test("validates form rules consistently with backend contract", () => {
    const validBase = {
      videoDurationMs: 5000,
      audioDurationMs: 2000,
      hasSelectedAudio: true,
      sourceHasAudio: true as boolean | null,
      mode: "mix" as const,
      originalVolumePct: 80,
      audioVolumePct: 60,
      offsetInput: "00:01.000",
      durationPolicy: "match_video" as const,
    };

    expect(validateVideoMuxForm(validBase)).toEqual({
      valid: true,
      expectedOutputMs: 5000,
      normalizedOriginalVolumePct: 80,
      normalizedAudioVolumePct: 60,
    });
    expect(validateVideoMuxForm({ ...validBase, mode: "replace", originalVolumePct: 80 })).toEqual(
      {
        valid: true,
        expectedOutputMs: 5000,
        normalizedOriginalVolumePct: 0,
        normalizedAudioVolumePct: 60,
      },
    );
    expect(validateVideoMuxForm({ ...validBase, hasSelectedAudio: false })).toEqual({
      valid: false,
      reason: "no_audio",
    });
    expect(validateVideoMuxForm({ ...validBase, videoDurationMs: 80 })).toEqual({
      valid: false,
      reason: "source_too_short",
    });
    expect(validateVideoMuxForm({ ...validBase, audioDurationMs: 0 })).toEqual({
      valid: false,
      reason: "audio_invalid_duration",
    });
    expect(validateVideoMuxForm({ ...validBase, sourceHasAudio: false })).toEqual({
      valid: false,
      reason: "source_no_audio",
    });
    expect(validateVideoMuxForm({ ...validBase, offsetInput: "bad" })).toEqual({
      valid: false,
      reason: "invalid_offset_format",
    });
    expect(validateVideoMuxForm({ ...validBase, offsetInput: "00:04.950" })).toEqual({
      valid: false,
      reason: "invalid_offset",
    });
    expect(
      validateVideoMuxForm({ ...validBase, audioDurationMs: 50, offsetInput: "00:04.950" }),
    ).toEqual({
      valid: true,
      expectedOutputMs: 5000,
      normalizedOriginalVolumePct: 80,
      normalizedAudioVolumePct: 60,
    });
    expect(
      validateVideoMuxForm({
        ...validBase,
        audioDurationMs: 50,
        offsetInput: "00:00.000",
        durationPolicy: "shortest",
      }),
    ).toEqual({
      valid: false,
      reason: "output_too_short",
    });
    expect(
      validateVideoMuxForm({
        ...validBase,
        mode: "replace",
        audioVolumePct: 0,
        originalVolumePct: 100,
      }),
    ).toEqual({
      valid: false,
      reason: "silent_output",
    });
    expect(
      validateVideoMuxForm({
        ...validBase,
        mode: "mix",
        originalVolumePct: 0,
        audioVolumePct: 0,
      }),
    ).toEqual({
      valid: false,
      reason: "silent_output",
    });
    expect(
      validateVideoMuxForm({
        ...validBase,
        mode: "mix",
        originalVolumePct: 40,
        audioVolumePct: 0,
      }),
    ).toEqual({
      valid: true,
      expectedOutputMs: 5000,
      normalizedOriginalVolumePct: 40,
      normalizedAudioVolumePct: 0,
    });
  });

  test("computes linear track gain against global quadratic curve and resolves dual-track preview sync", () => {
    expect(clampMuxVolumePct(42.6)).toBe(43);
    expect(clampMuxVolumePct(-5)).toBe(0);
    expect(clampMuxVolumePct(120)).toBe(100);
    expect(computeTrackGain(50, 60)).toBeCloseTo(0.25 * 0.6, 10);
    expect(computeTrackGain(100, 50)).toBeCloseTo(0.5, 10);

    expect(
      resolveAudioPreviewState(500, {
        audioOffsetMs: 1000,
        audioDurationMs: 2000,
        durationPolicy: "match_video",
        outputDurationMs: 6000,
      }),
    ).toEqual({ active: false, audioTimeSec: 0 });

    expect(
      resolveAudioPreviewState(2500, {
        audioOffsetMs: 1000,
        audioDurationMs: 2000,
        durationPolicy: "match_video",
        outputDurationMs: 6000,
      }),
    ).toEqual({ active: true, audioTimeSec: 1.5 });

    expect(
      resolveAudioPreviewState(3500, {
        audioOffsetMs: 1000,
        audioDurationMs: 2000,
        durationPolicy: "match_video",
        outputDurationMs: 6000,
      }),
    ).toEqual({ active: false, audioTimeSec: 2 });

    expect(
      resolveAudioPreviewState(3500, {
        audioOffsetMs: 1000,
        audioDurationMs: 2000,
        durationPolicy: "loop_audio",
        outputDurationMs: 6000,
      }),
    ).toEqual({ active: true, audioTimeSec: 0.5 });

    expect(
      resolveAudioPreviewState(3000, {
        audioOffsetMs: 1000,
        audioDurationMs: 2000,
        durationPolicy: "shortest",
        outputDurationMs: 3000,
      }),
    ).toEqual({ active: false, audioTimeSec: 0 });
  });
});
