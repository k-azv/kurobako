import { describe, expect, test } from "bun:test";
import {
  IMAGE_ANGLE_AZIMUTH_MAX,
  IMAGE_ANGLE_AZIMUTH_MIN,
  IMAGE_ANGLE_DISTANCES,
  IMAGE_ANGLE_ELEVATION_MAX,
  IMAGE_ANGLE_ELEVATION_MIN,
  IMAGE_ANGLE_EXTRA_PROMPT_MAX,
  createImageAngleDraft,
  isImageAngleDirty,
} from "@/lib/imageAngle";
import {
  IMAGE_ANGLE_PRESETS,
  applyImageAngleDrag,
  clampImageAngleElevation,
  computeImageAngleProjection,
  isImageAngleBackFacing,
  matchImageAnglePreset,
  stepImageAngleDistance,
  wrapImageAngleAzimuth,
} from "@/features/image-editor/imageAngleEngine";

describe("image angle state kernel", () => {
  test("exposes the agreed bounds, distance set, and clean default draft", () => {
    expect(IMAGE_ANGLE_DISTANCES).toEqual([
      "close_up",
      "medium_close",
      "original",
      "wide",
      "extreme_wide",
    ]);
    expect(IMAGE_ANGLE_AZIMUTH_MIN).toBe(-180);
    expect(IMAGE_ANGLE_AZIMUTH_MAX).toBe(180);
    expect(IMAGE_ANGLE_ELEVATION_MIN).toBe(-60);
    expect(IMAGE_ANGLE_ELEVATION_MAX).toBe(60);
    expect(IMAGE_ANGLE_EXTRA_PROMPT_MAX).toBe(4000);
    expect(createImageAngleDraft()).toEqual({
      azimuth: 0,
      elevation: 0,
      distance: "original",
      extra_prompt: "",
    });
  });

  test("wraps azimuth into range while keeping both endpoints and clamping elevation", () => {
    expect(wrapImageAngleAzimuth(0)).toBe(0);
    expect(wrapImageAngleAzimuth(180)).toBe(180);
    expect(wrapImageAngleAzimuth(-180)).toBe(-180);
    expect(wrapImageAngleAzimuth(181)).toBe(-179);
    expect(wrapImageAngleAzimuth(-181)).toBe(179);
    expect(wrapImageAngleAzimuth(360)).toBe(0);
    expect(wrapImageAngleAzimuth(-360)).toBe(0);
    expect(wrapImageAngleAzimuth(540)).toBe(180);
    expect(wrapImageAngleAzimuth(-540)).toBe(-180);
    expect(wrapImageAngleAzimuth(44.6)).toBe(45);
    expect(wrapImageAngleAzimuth(Number.NaN)).toBe(0);

    expect(clampImageAngleElevation(0)).toBe(0);
    expect(clampImageAngleElevation(60)).toBe(60);
    expect(clampImageAngleElevation(75)).toBe(60);
    expect(clampImageAngleElevation(-75)).toBe(-60);
    expect(clampImageAngleElevation(12.6)).toBe(13);
    expect(clampImageAngleElevation(Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("steps through the five shot distances and clamps at both ends", () => {
    expect(stepImageAngleDistance("original", 1)).toBe("wide");
    expect(stepImageAngleDistance("original", 2)).toBe("extreme_wide");
    expect(stepImageAngleDistance("original", 9)).toBe("extreme_wide");
    expect(stepImageAngleDistance("original", -1)).toBe("medium_close");
    expect(stepImageAngleDistance("original", -9)).toBe("close_up");
    expect(stepImageAngleDistance("close_up", -1)).toBe("close_up");
    expect(stepImageAngleDistance("extreme_wide", 1)).toBe("extreme_wide");
    expect(stepImageAngleDistance("wide", 1)).toBe("extreme_wide");
    expect(stepImageAngleDistance("wide", -1)).toBe("original");
  });

  test("detects back-facing only beyond 90 degrees", () => {
    expect(isImageAngleBackFacing(0)).toBe(false);
    expect(isImageAngleBackFacing(90)).toBe(false);
    expect(isImageAngleBackFacing(-90)).toBe(false);
    expect(isImageAngleBackFacing(91)).toBe(true);
    expect(isImageAngleBackFacing(-91)).toBe(true);
    expect(isImageAngleBackFacing(180)).toBe(true);
    expect(isImageAngleBackFacing(-180)).toBe(true);
  });

  test("defines six quick camera presets and matches them by angles and distance", () => {
    expect(IMAGE_ANGLE_PRESETS.map((preset) => preset.id)).toEqual([
      "front",
      "front_left",
      "front_right",
      "side",
      "high",
      "low",
    ]);
    expect(
      IMAGE_ANGLE_PRESETS.map(({ azimuth, elevation, distance }) => ({
        azimuth,
        elevation,
        distance,
      })),
    ).toEqual([
      { azimuth: 0, elevation: 0, distance: "original" },
      { azimuth: -45, elevation: 10, distance: "original" },
      { azimuth: 45, elevation: 10, distance: "original" },
      { azimuth: 90, elevation: 0, distance: "original" },
      { azimuth: 0, elevation: 45, distance: "wide" },
      { azimuth: 0, elevation: -35, distance: "close_up" },
    ]);

    for (const preset of IMAGE_ANGLE_PRESETS) {
      expect(
        matchImageAnglePreset({
          azimuth: preset.azimuth,
          elevation: preset.elevation,
          distance: preset.distance,
          extra_prompt: "",
        }),
      ).toEqual(preset);
      expect(
        matchImageAnglePreset({
          azimuth: preset.azimuth,
          elevation: preset.elevation,
          distance: preset.distance,
          extra_prompt: "keep the coat",
        }),
      ).toEqual(preset);
    }
    expect(
      matchImageAnglePreset({
        azimuth: 12,
        elevation: 0,
        distance: "original",
        extra_prompt: "",
      }),
    ).toBeNull();
  });

  test("keeps submit disabled until any axis changes or a non-blank note exists", () => {
    expect(isImageAngleDirty(createImageAngleDraft())).toBe(false);
    expect(
      isImageAngleDirty({ ...createImageAngleDraft(), extra_prompt: "   \n\t " }),
    ).toBe(false);
    expect(isImageAngleDirty({ ...createImageAngleDraft(), azimuth: 1 })).toBe(true);
    expect(isImageAngleDirty({ ...createImageAngleDraft(), elevation: -1 })).toBe(true);
    expect(isImageAngleDirty({ ...createImageAngleDraft(), distance: "wide" })).toBe(true);
    expect(
      isImageAngleDirty({ ...createImageAngleDraft(), extra_prompt: "keep details" }),
    ).toBe(true);
  });

  test("maps pointer deltas into wrapped azimuth and clamped elevation", () => {
    const dragged = applyImageAngleDrag(0, 0, 80, -40);
    expect(dragged.azimuth).toBeGreaterThan(0);
    expect(dragged.elevation).toBeGreaterThan(0);

    const wrapped = applyImageAngleDrag(170, 0, 100, 0);
    expect(wrapped.azimuth).toBeGreaterThanOrEqual(-180);
    expect(wrapped.azimuth).toBeLessThanOrEqual(180);
    expect(wrapped.azimuth).toBeLessThan(0);

    const clampedHigh = applyImageAngleDrag(0, 55, 0, -100);
    expect(clampedHigh.elevation).toBe(60);
    const clampedLow = applyImageAngleDrag(0, -55, 0, 100);
    expect(clampedLow.elevation).toBe(-60);
  });
});

describe("pure SVG 3D perspective projection", () => {
  test("projects a deterministic scene with rings, ground grid, camera frustum, and finite card corners", () => {
    const projection = computeImageAngleProjection(0, 0, "original");
    expect(projection.backFacing).toBe(false);
    expect(projection.cardTransform).toContain("perspective(");
    expect(projection.cardTransform).toContain("rotateX(0deg)");
    expect(projection.cardTransform).toContain("rotateY(0deg)");
    expect(projection.cardTransform).toContain("scale(1)");
    expect(projection.cardCorners).toHaveLength(4);
    for (const corner of projection.cardCorners) {
      expect(Number.isFinite(corner.x)).toBe(true);
      expect(Number.isFinite(corner.y)).toBe(true);
    }
    expect(projection.orbitRings).toHaveLength(3);
    for (const ring of projection.orbitRings) {
      expect(ring.length).toBeGreaterThan(16);
      for (const point of ring) {
        expect(Number.isFinite(point.x)).toBe(true);
        expect(Number.isFinite(point.y)).toBe(true);
      }
    }
    expect(projection.groundGrid.length).toBeGreaterThan(8);
    for (const line of projection.groundGrid) {
      expect(line).toHaveLength(2);
      expect(Number.isFinite(line[0]!.x)).toBe(true);
      expect(Number.isFinite(line[1]!.y)).toBe(true);
    }
    expect(projection.cameraFrustum).toHaveLength(5);
    expect(Number.isFinite(projection.cameraPosition.x)).toBe(true);
    expect(Number.isFinite(projection.cameraPosition.y)).toBe(true);

    expect(computeImageAngleProjection(0, 0, "original")).toEqual(projection);
  });

  test("moves the camera indicator right and up for positive angles without singularities", () => {
    const front = computeImageAngleProjection(0, 0, "original");
    const right = computeImageAngleProjection(45, 0, "original");
    const high = computeImageAngleProjection(0, 45, "original");
    const low = computeImageAngleProjection(0, -45, "original");

    expect(right.cameraPosition.x).toBeGreaterThan(front.cameraPosition.x);
    expect(high.cameraPosition.y).toBeLessThan(front.cameraPosition.y);
    expect(low.cameraPosition.y).toBeGreaterThan(front.cameraPosition.y);
    for (const elevation of [-60, 60]) {
      const projection = computeImageAngleProjection(180, elevation, "extreme_wide");
      expect(projection.cardCorners.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))).toBe(
        true,
      );
      expect(projection.cameraFrustum.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))).toBe(
        true,
      );
    }
  });

  test("drives the card preview transform and foreshortening from the three axes", () => {
    const wide = computeImageAngleProjection(45, 10, "wide");
    expect(wide.cardTransform).toContain("rotateX(-10deg)");
    expect(wide.cardTransform).toContain("rotateY(-45deg)");
    expect(wide.cardTransform).toContain("scale(0.84)");

    // 相机右转后，卡片右侧更靠近观察者、投影宽度大于左侧，体现真实透视
    const angled = computeImageAngleProjection(45, 0, "original");
    const [topLeft, topRight] = angled.cardCorners;
    expect(topRight!.x).toBeGreaterThan(0);
    expect(topRight!.x).toBeGreaterThan(-topLeft!.x);

    const span = (corners: ReadonlyArray<{ x: number; y: number }>) =>
      Math.max(...corners.map((corner) => corner.x)) -
      Math.min(...corners.map((corner) => corner.x));
    expect(span(computeImageAngleProjection(0, 0, "close_up").cardCorners)).toBeGreaterThan(
      span(computeImageAngleProjection(0, 0, "extreme_wide").cardCorners),
    );

    expect(computeImageAngleProjection(91, 0, "original").backFacing).toBe(true);
    expect(computeImageAngleProjection(90, 0, "original").backFacing).toBe(false);
    expect(computeImageAngleProjection(-91, 0, "original").backFacing).toBe(true);
  });
});
