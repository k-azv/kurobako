import { describe, expect, test } from "bun:test";
import { canSpeedVideoSource, formatSpeedMultiplier } from "@/components/shared/videoSpeed";
import {
  computeExpectedOutputMs,
  formatSpeedInput,
  mapOutputTimeToSource,
  parseSpeedInput,
  validateVideoSpeedParams,
} from "@/features/video-editor/videoSpeedModel";

describe("videoSpeed shared contract and pure model", () => {
  test("checks source eligibility for speed/reverse actions", () => {
    expect(
      canSpeedVideoSource({
        kind: "video",
        nodeID: "vid-1",
        assetID: "asset-1",
        mediaURL: "/media/clip.mp4",
      }),
    ).toBe(true);
    expect(
      canSpeedVideoSource({
        kind: "image",
        nodeID: "img-1",
        assetID: "asset-1",
        mediaURL: "/media/still.png",
      }),
    ).toBe(false);
    expect(
      canSpeedVideoSource({
        kind: "video",
        nodeID: "",
        assetID: "asset-1",
        mediaURL: "/media/clip.mp4",
      }),
    ).toBe(false);
    expect(
      canSpeedVideoSource({
        kind: "video",
        nodeID: "vid-1",
        assetID: "",
        mediaURL: "/media/clip.mp4",
      }),
    ).toBe(false);
    expect(
      canSpeedVideoSource({
        kind: "video",
        nodeID: "vid-1",
        assetID: "asset-1",
        mediaURL: "",
      }),
    ).toBe(false);
  });

  test("formats and parses speed multipliers cleanly without floating-point drift", () => {
    expect(formatSpeedMultiplier(25)).toBe("0.25×");
    expect(formatSpeedMultiplier(50)).toBe("0.5×");
    expect(formatSpeedMultiplier(75)).toBe("0.75×");
    expect(formatSpeedMultiplier(100)).toBe("1×");
    expect(formatSpeedMultiplier(150)).toBe("1.5×");
    expect(formatSpeedMultiplier(200)).toBe("2×");
    expect(formatSpeedMultiplier(400)).toBe("4×");
    expect(formatSpeedMultiplier(133)).toBe("1.33×");

    expect(formatSpeedInput(100)).toBe("1");
    expect(formatSpeedInput(150)).toBe("1.5");
    expect(formatSpeedInput(25)).toBe("0.25");

    expect(parseSpeedInput("0.25")).toBe(25);
    expect(parseSpeedInput("1.5×")).toBe(150);
    expect(parseSpeedInput("2x")).toBe(200);
    expect(parseSpeedInput(" 1.33 ")).toBe(133);
    expect(parseSpeedInput("0.1")).toBe(10);
    expect(parseSpeedInput("5")).toBe(500);
    expect(parseSpeedInput("1.234")).toBeNull();
    expect(parseSpeedInput("-1")).toBeNull();
    expect(parseSpeedInput("abc")).toBeNull();
    expect(parseSpeedInput("")).toBeNull();
  });

  test("computes expected output durations and validates all guardrails", () => {
    expect(computeExpectedOutputMs("normal", 100, 10_000)).toBe(10_000);
    expect(computeExpectedOutputMs("normal", 200, 10_000)).toBe(5_000);
    expect(computeExpectedOutputMs("normal", 25, 10_000)).toBe(40_000);
    expect(computeExpectedOutputMs("reverse", 200, 10_000)).toBe(5_000);
    expect(computeExpectedOutputMs("ping_pong", 200, 10_000)).toBe(10_000);
    expect(computeExpectedOutputMs("ping_pong", 150, 3_000)).toBe(4_000);
    expect(computeExpectedOutputMs("normal", 400, 400)).toBe(100);
    expect(computeExpectedOutputMs("normal", 400, 396)).toBe(99);

    expect(validateVideoSpeedParams("normal", 100, 0)).toEqual({
      valid: false,
      reason: "loading",
    });
    expect(validateVideoSpeedParams("normal", 100, 10_000)).toEqual({
      valid: false,
      reason: "unchanged",
    });
    expect(validateVideoSpeedParams("normal", 10, 10_000)).toEqual({
      valid: false,
      reason: "invalid_speed",
    });
    expect(validateVideoSpeedParams("normal", 500, 10_000)).toEqual({
      valid: false,
      reason: "invalid_speed",
    });
    expect(validateVideoSpeedParams("normal", null, 10_000)).toEqual({
      valid: false,
      reason: "invalid_speed",
    });
    expect(validateVideoSpeedParams("reverse", 100, 60_001)).toEqual({
      valid: false,
      reason: "reverse_too_long",
    });
    expect(validateVideoSpeedParams("ping_pong", 200, 60_001)).toEqual({
      valid: false,
      reason: "reverse_too_long",
    });
    expect(validateVideoSpeedParams("reverse", 100, 60_000)).toEqual({
      valid: true,
      expectedOutputMs: 60_000,
    });
    expect(validateVideoSpeedParams("normal", 200, 60_001)).toEqual({
      valid: true,
      expectedOutputMs: 30_001,
    });
    expect(validateVideoSpeedParams("normal", 400, 396)).toEqual({
      valid: false,
      reason: "output_too_short",
    });
    expect(validateVideoSpeedParams("normal", 400, 400)).toEqual({
      valid: true,
      expectedOutputMs: 100,
    });
  });

  test("maps virtual 1x wall-clock output timeline to source time without double-applying speed", () => {
    expect(mapOutputTimeToSource(0, "reverse", 200, 10_000)).toEqual({
      outputTimeMs: 0,
      sourceTimeMs: 10_000,
      isReverseLeg: true,
    });
    expect(mapOutputTimeToSource(2_500, "reverse", 200, 10_000)).toEqual({
      outputTimeMs: 2_500,
      sourceTimeMs: 5_000,
      isReverseLeg: true,
    });
    expect(mapOutputTimeToSource(5_000, "reverse", 200, 10_000)).toEqual({
      outputTimeMs: 5_000,
      sourceTimeMs: 0,
      isReverseLeg: true,
    });
    expect(mapOutputTimeToSource(5_000, "ping_pong", 200, 10_000)).toEqual({
      outputTimeMs: 5_000,
      sourceTimeMs: 10_000,
      isReverseLeg: false,
    });
    expect(mapOutputTimeToSource(7_500, "ping_pong", 200, 10_000)).toEqual({
      outputTimeMs: 7_500,
      sourceTimeMs: 5_000,
      isReverseLeg: true,
    });
    expect(mapOutputTimeToSource(10_000, "ping_pong", 200, 10_000)).toEqual({
      outputTimeMs: 10_000,
      sourceTimeMs: 0,
      isReverseLeg: true,
    });
    expect(mapOutputTimeToSource(10_000, "normal", 50, 10_000)).toEqual({
      outputTimeMs: 10_000,
      sourceTimeMs: 5_000,
      isReverseLeg: false,
    });
  });
});
