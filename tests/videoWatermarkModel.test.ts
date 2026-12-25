import { describe, expect, test } from "bun:test";
import {
  WATERMARK_DEFAULT_POS_X_PERMILLE,
  WATERMARK_DEFAULT_POS_Y_PERMILLE,
  WATERMARK_OPACITY_DEFAULT,
  WATERMARK_PRESET_STOPS,
  WATERMARK_SCALE_DEFAULT,
  canWatermarkVideoSource,
  findMatchingWatermarkPreset,
  formatPermilleAsPercent,
} from "@/components/shared/videoWatermark";
import {
  applyDragDeltaToPermille,
  computeVideoContentRect,
  computeWatermarkRect,
  createDefaultWatermarkParams,
  nudgeWatermarkPermille,
  parsePositionPercentInput,
  validateVideoWatermarkForm,
} from "@/features/video-editor/videoWatermarkModel";

describe("videoWatermarkModel", () => {
  test("computes object-contain video content rect for landscape and portrait videos", () => {
    expect(computeVideoContentRect(800, 400, 1920, 1080)).toEqual({
      left: (800 - 400 * (16 / 9)) / 2,
      top: 0,
      width: 400 * (16 / 9),
      height: 400,
    });
    expect(computeVideoContentRect(800, 400, 1080, 1920)).toEqual({
      left: (800 - 400 * (9 / 16)) / 2,
      top: 0,
      width: 400 * (9 / 16),
      height: 400,
    });
    expect(computeVideoContentRect(400, 600, 1600, 800)).toEqual({
      left: 0,
      top: 200,
      width: 400,
      height: 200,
    });
    expect(computeVideoContentRect(0, 400, 1920, 1080)).toBeNull();
    expect(computeVideoContentRect(800, 400, 0, 1080)).toBeNull();
  });

  test("mirrors backend pure geometry including odd-size padding, tall height clamp, and 1px minimum", () => {
    // Even landscape 1920x1080 with 200x100 logo at default 20%, bottom-right (960, 960)
    const normal = computeWatermarkRect({
      videoW: 1920,
      videoH: 1080,
      watermarkW: 200,
      watermarkH: 100,
      scalePct: 20,
      posXPermille: 960,
      posYPermille: 960,
    });
    expect(normal).toEqual({
      outW: 1920,
      outH: 1080,
      wmW: 384,
      wmH: 192,
      offsetX: 1475,
      offsetY: 852,
      leftPct: (1475 / 1920) * 100,
      topPct: (852 / 1080) * 100,
      widthPct: (384 / 1920) * 100,
      heightPct: (192 / 1080) * 100,
    });

    // Multiply-before-divide matches Go rounding on 1920x1080 square 31% @ X=70% (927.5 -> 928, not 927)
    const roundingEdge = computeWatermarkRect({
      videoW: 1920,
      videoH: 1080,
      watermarkW: 100,
      watermarkH: 100,
      scalePct: 31,
      posXPermille: 700,
      posYPermille: 500,
    });
    expect(roundingEdge?.wmW).toBe(595);
    expect(roundingEdge?.wmH).toBe(595);
    expect(roundingEdge?.offsetX).toBe(928);
    expect(roundingEdge?.offsetY).toBe(243);

    // Odd source 321x241 pads up to 322x242
    const oddPadded = computeWatermarkRect({
      videoW: 321,
      videoH: 241,
      watermarkW: 100,
      watermarkH: 50,
      scalePct: 50,
      posXPermille: 500,
      posYPermille: 500,
    });
    expect(oddPadded?.outW).toBe(322);
    expect(oddPadded?.outH).toBe(242);
    expect(oddPadded?.wmW).toBe(161);
    expect(oddPadded?.wmH).toBe(81);
    expect(oddPadded?.offsetX).toBe(81);
    expect(oddPadded?.offsetY).toBe(81);

    // Extremely tall stamp on landscape video clamps height to outH without overflowing
    const tallClamped = computeWatermarkRect({
      videoW: 640,
      videoH: 360,
      watermarkW: 100,
      watermarkH: 1000,
      scalePct: 100,
      posXPermille: 500,
      posYPermille: 500,
    });
    expect(tallClamped?.wmW).toBe(36);
    expect(tallClamped?.wmH).toBe(360);
    expect(tallClamped?.offsetX).toBe(302);
    expect(tallClamped?.offsetY).toBe(0);

    // Ultra-wide thin strip clamps rendered height to minimum 1px
    const minClamped = computeWatermarkRect({
      videoW: 640,
      videoH: 360,
      watermarkW: 10000,
      watermarkH: 1,
      scalePct: 5,
      posXPermille: 0,
      posYPermille: 1000,
    });
    expect(minClamped?.wmW).toBe(32);
    expect(minClamped?.wmH).toBe(1);
    expect(minClamped?.offsetX).toBe(0);
    expect(minClamped?.offsetY).toBe(359);

    expect(
      computeWatermarkRect({
        videoW: 0,
        videoH: 360,
        watermarkW: 100,
        watermarkH: 100,
        scalePct: 20,
        posXPermille: 960,
        posYPermille: 960,
      }),
    ).toBeNull();
  });

  test("maps 3x3 preset stops, drag deltas, arrow key nudges, and percent inputs", () => {
    expect(WATERMARK_PRESET_STOPS).toEqual([40, 500, 960]);
    expect(createDefaultWatermarkParams()).toEqual({
      scalePct: WATERMARK_SCALE_DEFAULT,
      opacityPct: WATERMARK_OPACITY_DEFAULT,
      positionXPermille: WATERMARK_DEFAULT_POS_X_PERMILLE,
      positionYPermille: WATERMARK_DEFAULT_POS_Y_PERMILLE,
    });
    expect(findMatchingWatermarkPreset(960, 960)).toBe("bottom_right");
    expect(findMatchingWatermarkPreset(40, 40)).toBe("top_left");
    expect(findMatchingWatermarkPreset(500, 500)).toBe("center");
    expect(findMatchingWatermarkPreset(500, 960)).toBe("bottom_center");
    expect(findMatchingWatermarkPreset(501, 960)).toBeNull();

    // Movable width = 500 * (1 - 0.2) = 400px; dragging +100px adds +250 permille
    const dragged = applyDragDeltaToPermille({
      startPosXPermille: 500,
      startPosYPermille: 500,
      deltaX: 100,
      deltaY: -400,
      contentWidth: 500,
      contentHeight: 500,
      widthPct: 20,
      heightPct: 20,
    });
    expect(dragged).toEqual({ positionXPermille: 750, positionYPermille: 0 });

    // Full-width watermark locks X instead of dividing by zero
    expect(
      applyDragDeltaToPermille({
        startPosXPermille: 500,
        startPosYPermille: 200,
        deltaX: 50,
        deltaY: 0,
        contentWidth: 500,
        contentHeight: 500,
        widthPct: 100,
        heightPct: 20,
      }),
    ).toEqual({ positionXPermille: 500, positionYPermille: 200 });

    expect(nudgeWatermarkPermille(960, 960, "ArrowLeft", false)).toEqual({
      positionXPermille: 950,
      positionYPermille: 960,
    });
    expect(nudgeWatermarkPermille(960, 960, "ArrowRight", true)).toEqual({
      positionXPermille: 1000,
      positionYPermille: 960,
    });
    expect(nudgeWatermarkPermille(20, 30, "ArrowUp", true)).toEqual({
      positionXPermille: 20,
      positionYPermille: 0,
    });
    expect(nudgeWatermarkPermille(500, 500, "Enter", false)).toBeNull();

    expect(parsePositionPercentInput("96")).toBe(960);
    expect(parsePositionPercentInput("12.5")).toBe(125);
    expect(parsePositionPercentInput("0")).toBe(0);
    expect(parsePositionPercentInput("100")).toBe(1000);
    expect(parsePositionPercentInput("100.1")).toBeNull();
    expect(parsePositionPercentInput("-1")).toBeNull();
    expect(parsePositionPercentInput("12.34")).toBeNull();
    expect(parsePositionPercentInput("abc")).toBeNull();
    expect(formatPermilleAsPercent(960)).toBe("96");
    expect(formatPermilleAsPercent(125)).toBe("12.5");
  });

  test("validates watermark form fields and video admission contract", () => {
    expect(
      canWatermarkVideoSource({
        kind: "video",
        nodeID: "node-1",
        assetID: "asset-1",
        mediaURL: "/media/v.mp4",
      }),
    ).toBe(true);
    expect(
      canWatermarkVideoSource({
        kind: "video",
        nodeID: "",
        assetID: "asset-1",
        mediaURL: "/media/v.mp4",
      }),
    ).toBe(false);
    expect(
      canWatermarkVideoSource({
        kind: "image",
        nodeID: "node-1",
        assetID: "asset-1",
        mediaURL: "/media/i.png",
      }),
    ).toBe(false);

    const validBase = {
      videoDurationMs: 2500,
      hasSelectedImage: true,
      watermarkMime: "image/png",
      watermarkWidth: 200,
      watermarkHeight: 100,
      scalePct: 20,
      opacityPct: 80,
      posXInput: "96",
      posYInput: "96",
    };
    expect(validateVideoWatermarkForm(validBase)).toEqual({
      valid: true,
      positionXPermille: 960,
      positionYPermille: 960,
    });
    expect(validateVideoWatermarkForm({ ...validBase, videoDurationMs: 80 })).toEqual({
      valid: false,
      reason: "source_too_short",
    });
    expect(validateVideoWatermarkForm({ ...validBase, hasSelectedImage: false })).toEqual({
      valid: false,
      reason: "no_image",
    });
    expect(validateVideoWatermarkForm({ ...validBase, watermarkMime: "image/webp" })).toEqual({
      valid: false,
      reason: "unsupported_mime",
    });
    expect(validateVideoWatermarkForm({ ...validBase, watermarkWidth: 0 })).toEqual({
      valid: false,
      reason: "invalid_image_dimensions",
    });
    expect(validateVideoWatermarkForm({ ...validBase, scalePct: 4 })).toEqual({
      valid: false,
      reason: "invalid_scale",
    });
    expect(validateVideoWatermarkForm({ ...validBase, opacityPct: 9 })).toEqual({
      valid: false,
      reason: "invalid_opacity",
    });
    expect(validateVideoWatermarkForm({ ...validBase, posXInput: "105" })).toEqual({
      valid: false,
      reason: "invalid_position",
    });
  });
});
