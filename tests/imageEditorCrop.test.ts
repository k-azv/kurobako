import { describe, expect, test } from "bun:test";
import { IMAGE_CROP_ASPECT_RATIOS } from "@/lib/imageCrop";
import {
  applyAspectPreset,
  applyCropDrag,
  createInitialCropState,
  exportCroppedImage,
  resolveAspectRatio,
  resolveCropOutputFormat,
  type CropHandle,
} from "@/features/image-editor/imageCropEngine";
import {
  IMAGE_EDITOR_STAGE_PADDING,
  computeFitScale,
  computeViewportGeometry,
  createActualSizeViewportState,
  createFitViewportState,
  imageToStage,
  panViewportBy,
  stageToImage,
  stepZoom,
  zoomViewportAtPoint,
} from "@/features/image-editor/imageEditorViewport";

describe("imageEditorViewport", () => {
  test("computes fit scale with stage padding and maps image/stage coordinates reversibly", () => {
    const stage = { width: 864, height: 564 };
    const image = { width: 1600, height: 900 };
    const fit = computeFitScale(stage, image);
    expect(fit).toBeCloseTo(Math.min(800 / 1600, 500 / 900), 6);

    const state = panViewportBy(
      { zoom: fit * 2.5, panX: 0, panY: 0 },
      37.5,
      -22,
    );
    const geometry = computeViewportGeometry(stage, image, state, IMAGE_EDITOR_STAGE_PADDING);

    const samplePoints = [
      { x: 0, y: 0 },
      { x: 1600, y: 900 },
      { x: 432.25, y: 618.75 },
    ];
    for (const point of samplePoints) {
      const stagePoint = imageToStage(geometry, point);
      const roundTripped = stageToImage(geometry, stagePoint);
      expect(roundTripped.x).toBeCloseTo(point.x, 6);
      expect(roundTripped.y).toBeCloseTo(point.y, 6);
    }

    const fitState = createFitViewportState(stage, image);
    expect(fitState).toEqual({ zoom: fit, panX: 0, panY: 0 });
    const actualState = createActualSizeViewportState();
    expect(actualState).toEqual({ zoom: 1, panX: 0, panY: 0 });
  });

  test("anchors pointer position during wheel zoom and keeps 100% reachable for small and large images", () => {
    const stage = { width: 864, height: 564 };
    const largeImage = { width: 8000, height: 6000 };
    const fitLarge = computeFitScale(stage, largeImage);
    const anchor = { x: 610, y: 215 };

    const beforeState = { zoom: fitLarge, panX: 0, panY: 0 };
    const beforeGeo = computeViewportGeometry(stage, largeImage, beforeState);
    const beforeImagePoint = stageToImage(beforeGeo, anchor);

    const afterState = zoomViewportAtPoint({
      stage,
      image: largeImage,
      state: beforeState,
      nextZoom: fitLarge * 3,
      anchor,
    });
    const afterGeo = computeViewportGeometry(stage, largeImage, afterState);
    const afterImagePoint = stageToImage(afterGeo, anchor);
    expect(afterImagePoint.x).toBeCloseTo(beforeImagePoint.x, 5);
    expect(afterImagePoint.y).toBeCloseTo(beforeImagePoint.y, 5);

    // 超大图 fitScale < 0.125 时 100% 仍必须在合法缩放上限内
    const largeActual = computeViewportGeometry(
      stage,
      largeImage,
      createActualSizeViewportState(),
    );
    expect(largeActual.scale).toBe(1);

    // 小图 fitScale > 2 时 100% 仍必须在合法缩放下限内
    const smallImage = { width: 200, height: 200 };
    const smallActual = computeViewportGeometry(
      stage,
      smallImage,
      createActualSizeViewportState(),
    );
    expect(smallActual.scale).toBe(1);

    const fitSmall = computeFitScale(stage, smallImage);
    expect(stepZoom(fitSmall, fitSmall, "in")).toBeGreaterThan(fitSmall);
    expect(stepZoom(fitSmall, fitSmall, "out")).toBeLessThan(fitSmall);
  });

  test("clamps zoom safely when stage is smaller than padding", () => {
    const tinyStage = { width: 20, height: 16 };
    const image = { width: 100, height: 100 };
    const fit = computeFitScale(tinyStage, image);
    expect(Number.isFinite(fit)).toBe(true);
    expect(fit).toBeGreaterThan(0);

    const geo = computeViewportGeometry(tinyStage, image, {
      zoom: 999,
      panX: 0,
      panY: 0,
    });
    expect(geo.scale).toBe(geo.maxZoom);
  });
});

describe("imageCropEngine", () => {
  test("starts free mode covering the full image and supports all 8 handles plus move with clamping", () => {
    const initial = createInitialCropState(1000, 600);
    expect(initial).toEqual({
      aspectPreset: "free",
      rect: { x: 0, y: 0, width: 1000, height: 600 },
    });

    const cases: Array<{ handle: CropHandle; dx: number; dy: number; expected: typeof initial.rect }> = [
      { handle: "nw", dx: 100, dy: 50, expected: { x: 100, y: 50, width: 900, height: 550 } },
      { handle: "n", dx: 100, dy: 80, expected: { x: 0, y: 80, width: 1000, height: 520 } },
      { handle: "ne", dx: -120, dy: 40, expected: { x: 0, y: 40, width: 880, height: 560 } },
      { handle: "e", dx: -200, dy: 90, expected: { x: 0, y: 0, width: 800, height: 600 } },
      { handle: "se", dx: -300, dy: -150, expected: { x: 0, y: 0, width: 700, height: 450 } },
      { handle: "s", dx: -50, dy: -100, expected: { x: 0, y: 0, width: 1000, height: 500 } },
      { handle: "sw", dx: 250, dy: -100, expected: { x: 250, y: 0, width: 750, height: 500 } },
      { handle: "w", dx: 200, dy: -80, expected: { x: 200, y: 0, width: 800, height: 600 } },
    ];
    for (const item of cases) {
      const next = applyCropDrag({
        startRect: initial.rect,
        handle: item.handle,
        deltaX: item.dx,
        deltaY: item.dy,
        aspectPreset: "free",
        sourceWidth: 1000,
        sourceHeight: 600,
      });
      expect(next).toEqual(item.expected);
    }

    // 自由模式过度收缩受每边 min(16, 原图边长) 限制
    const shrunk = applyCropDrag({
      startRect: { x: 100, y: 100, width: 200, height: 150 },
      handle: "se",
      deltaX: -500,
      deltaY: -500,
      aspectPreset: "free",
      sourceWidth: 1000,
      sourceHeight: 600,
    });
    expect(shrunk).toEqual({ x: 100, y: 100, width: 16, height: 16 });

    // 框内平移保持尺寸不变并钳制在图片边界内
    const moved = applyCropDrag({
      startRect: { x: 100, y: 80, width: 300, height: 200 },
      handle: "move",
      deltaX: 900,
      deltaY: -400,
      aspectPreset: "free",
      sourceWidth: 1000,
      sourceHeight: 600,
    });
    expect(moved).toEqual({ x: 700, y: 0, width: 300, height: 200 });

    // 自由模式从定比例极小贴边矩形切回后，立即补足最小边长且继续平移或拖动均合法不越界
    const minWide = applyCropDrag({
      startRect: { x: 0, y: 0, width: 400, height: 225 },
      handle: "se",
      deltaX: -1000,
      deltaY: -1000,
      aspectPreset: "16:9",
      sourceWidth: 400,
      sourceHeight: 300,
    });
    expect(minWide).toEqual({ x: 0, y: 0, width: 16, height: 9 });
    const pinnedBottomRight = applyCropDrag({
      startRect: minWide,
      handle: "move",
      deltaX: 999,
      deltaY: 999,
      aspectPreset: "16:9",
      sourceWidth: 400,
      sourceHeight: 300,
    });
    expect(pinnedBottomRight).toEqual({ x: 384, y: 291, width: 16, height: 9 });
    const freeState = applyAspectPreset(
      { aspectPreset: "16:9", rect: pinnedBottomRight },
      "free",
      400,
      300,
    );
    expect(freeState).toEqual({
      aspectPreset: "free",
      rect: { x: 384, y: 284, width: 16, height: 16 },
    });
    const movedFree = applyCropDrag({
      startRect: freeState.rect,
      handle: "move",
      deltaX: -100,
      deltaY: 50,
      aspectPreset: freeState.aspectPreset,
      sourceWidth: 400,
      sourceHeight: 300,
    });
    expect(movedFree).toEqual({ x: 284, y: 284, width: 16, height: 16 });
    const draggedBottom = applyCropDrag({
      startRect: freeState.rect,
      handle: "s",
      deltaX: 0,
      deltaY: 50,
      aspectPreset: freeState.aspectPreset,
      sourceWidth: 400,
      sourceHeight: 300,
    });
    expect(draggedBottom).toEqual({ x: 384, y: 284, width: 16, height: 16 });
    const draggedRight = applyCropDrag({
      startRect: freeState.rect,
      handle: "e",
      deltaX: 50,
      deltaY: 0,
      aspectPreset: freeState.aspectPreset,
      sourceWidth: 400,
      sourceHeight: 300,
    });
    expect(draggedRight).toEqual({ x: 384, y: 284, width: 16, height: 16 });
  });

  test("supports all 10 aspect presets and anchors preset switches at the current selection center", () => {
    expect(IMAGE_CROP_ASPECT_RATIOS).toEqual([
      "free",
      "original",
      "1:1",
      "16:9",
      "9:16",
      "4:3",
      "3:4",
      "3:2",
      "2:3",
      "21:9",
    ]);

    const sourceW = 1600;
    const sourceH = 900;
    // 在右侧局部框选后切 1:1，按当前选区中心 (1400, 450) 锚定最大内接 900×900 并钳制贴右边界
    const rightState = {
      aspectPreset: "free" as const,
      rect: { x: 1200, y: 300, width: 400, height: 300 },
    };
    const square = applyAspectPreset(rightState, "1:1", sourceW, sourceH);
    expect(square).toEqual({
      aspectPreset: "1:1",
      rect: { x: 700, y: 0, width: 900, height: 900 },
    });

    // 全部 9 个定比例预设均产出合法整数且比例误差 <= 1px
    for (const preset of IMAGE_CROP_ASPECT_RATIOS) {
      const next = applyAspectPreset(createInitialCropState(sourceW, sourceH), preset, sourceW, sourceH);
      expect(next.aspectPreset).toBe(preset);
      expect(next.rect.x).toBeGreaterThanOrEqual(0);
      expect(next.rect.y).toBeGreaterThanOrEqual(0);
      expect(next.rect.x + next.rect.width).toBeLessThanOrEqual(sourceW);
      expect(next.rect.y + next.rect.height).toBeLessThanOrEqual(sourceH);
      const ratio = resolveAspectRatio(preset, sourceW, sourceH);
      if (ratio !== null) {
        expect(next.rect.width === sourceW || next.rect.height === sourceH).toBe(true);
        const expectedW = next.rect.height * ratio;
        const expectedH = next.rect.width / ratio;
        expect(
          Math.min(Math.abs(next.rect.width - expectedW), Math.abs(next.rect.height - expectedH)),
        ).toBeLessThanOrEqual(1);
      }
    }

    // 切回自由保留当前选区
    expect(applyAspectPreset(square, "free", sourceW, sourceH)).toEqual({
      aspectPreset: "free",
      rect: square.rect,
    });
  });

  test("locks aspect ratio during corner and edge drags without exceeding bounds", () => {
    const start = applyAspectPreset(createInitialCropState(1200, 900), "16:9", 1200, 900);
    expect(start.rect).toEqual({ x: 0, y: 113, width: 1200, height: 675 });

    const handles: CropHandle[] = ["nw", "ne", "sw", "se", "n", "s", "w", "e"];
    const ratio = 16 / 9;
    for (const handle of handles) {
      const shrunk = applyCropDrag({
        startRect: start.rect,
        handle,
        deltaX: 180,
        deltaY: 120,
        aspectPreset: "16:9",
        sourceWidth: 1200,
        sourceHeight: 900,
      });
      expect(shrunk.x).toBeGreaterThanOrEqual(0);
      expect(shrunk.y).toBeGreaterThanOrEqual(0);
      expect(shrunk.x + shrunk.width).toBeLessThanOrEqual(1200);
      expect(shrunk.y + shrunk.height).toBeLessThanOrEqual(900);
      expect(shrunk.width).toBeGreaterThanOrEqual(16);
      expect(Math.abs(shrunk.height - shrunk.width / ratio)).toBeLessThanOrEqual(1);

      const overShrunk = applyCropDrag({
        startRect: start.rect,
        handle,
        deltaX: -2000,
        deltaY: 2000,
        aspectPreset: "16:9",
        sourceWidth: 1200,
        sourceHeight: 900,
      });
      expect(overShrunk.width).toBeGreaterThanOrEqual(1);
      expect(overShrunk.height).toBeGreaterThanOrEqual(1);
      expect(overShrunk.x).toBeGreaterThanOrEqual(0);
      expect(overShrunk.y).toBeGreaterThanOrEqual(0);
      expect(overShrunk.x + overShrunk.width).toBeLessThanOrEqual(1200);
      expect(overShrunk.y + overShrunk.height).toBeLessThanOrEqual(900);
    }

    // 贴顶选区拖拽边手柄时按对边中点对称限制可用空间，不越界也不偏移锚点
    const topEdge = { x: 0, y: 0, width: 320, height: 180 };
    const expanded = applyCropDrag({
      startRect: topEdge,
      handle: "e",
      deltaX: 320,
      deltaY: 0,
      aspectPreset: "16:9",
      sourceWidth: 1200,
      sourceHeight: 900,
    });
    expect(expanded).toEqual({ x: 0, y: 0, width: 320, height: 180 });
    expect(expanded.y + expanded.height / 2).toBe(90);

    const squareTop = { x: 50, y: 0, width: 100, height: 100 };
    const squareExpanded = applyCropDrag({
      startRect: squareTop,
      handle: "e",
      deltaX: 100,
      deltaY: 0,
      aspectPreset: "1:1",
      sourceWidth: 400,
      sourceHeight: 300,
    });
    expect(squareExpanded).toEqual({ x: 50, y: 0, width: 100, height: 100 });
    expect(squareExpanded.x).toBe(50);
    expect(squareExpanded.y + squareExpanded.height / 2).toBe(50);

    const squareLeft = { x: 0, y: 50, width: 100, height: 100 };
    const squareExpandedDown = applyCropDrag({
      startRect: squareLeft,
      handle: "s",
      deltaX: 0,
      deltaY: 100,
      aspectPreset: "1:1",
      sourceWidth: 400,
      sourceHeight: 300,
    });
    expect(squareExpandedDown).toEqual({ x: 0, y: 50, width: 100, height: 100 });
    expect(squareExpandedDown.x + squareExpandedDown.width / 2).toBe(50);
    expect(squareExpandedDown.y).toBe(50);

    // 前向取整可达的最大整数主边在向外拖边手柄时不得回缩或越界
    expect(
      applyCropDrag({
        startRect: { x: 0, y: 0, width: 16, height: 7 },
        handle: "e",
        deltaX: 50,
        deltaY: 0,
        aspectPreset: "original",
        sourceWidth: 220,
        sourceHeight: 100,
      }),
    ).toEqual({ x: 0, y: 0, width: 16, height: 7 });
    expect(
      applyCropDrag({
        startRect: { x: 0, y: 0, width: 44, height: 1 },
        handle: "e",
        deltaX: 50,
        deltaY: 0,
        aspectPreset: "original",
        sourceWidth: 3000,
        sourceHeight: 100,
      }),
    ).toEqual({ x: 0, y: 0, width: 44, height: 1 });
    expect(
      applyCropDrag({
        startRect: { x: 0, y: 0, width: 7, height: 16 },
        handle: "s",
        deltaX: 0,
        deltaY: 50,
        aspectPreset: "original",
        sourceWidth: 100,
        sourceHeight: 220,
      }),
    ).toEqual({ x: 0, y: 0, width: 7, height: 16 });
  });

  test("resolves extreme integer rounding and minimum-size boundaries without deadlock", () => {
    // 8×12 选 1:1 -> 8×8 且不可缩到非法尺寸或越界
    const eightByTwelve = applyAspectPreset(createInitialCropState(8, 12), "1:1", 8, 12);
    expect(eightByTwelve.rect).toEqual({ x: 0, y: 2, width: 8, height: 8 });
    expect(
      applyCropDrag({
        startRect: eightByTwelve.rect,
        handle: "se",
        deltaX: -100,
        deltaY: -100,
        aspectPreset: "1:1",
        sourceWidth: 8,
        sourceHeight: 12,
      }),
    ).toEqual({
      x: 0,
      y: 2,
      width: 8,
      height: 8,
    });

    // 16×16 选 16:9 -> 16×9 且拖手柄保持合法
    const sixteenSquare = applyAspectPreset(createInitialCropState(16, 16), "16:9", 16, 16);
    expect(sixteenSquare.rect).toEqual({ x: 0, y: 4, width: 16, height: 9 });
    expect(
      applyCropDrag({
        startRect: sixteenSquare.rect,
        handle: "nw",
        deltaX: 100,
        deltaY: 100,
        aspectPreset: "16:9",
        sourceWidth: 16,
        sourceHeight: 16,
      }),
    ).toEqual({
      x: 0,
      y: 4,
      width: 16,
      height: 9,
    });

    // 1001×1000 选原图比例 -> 保持 1001×1000 满幅且可顺滑缩小到 16×16
    const coprime = applyAspectPreset(createInitialCropState(1001, 1000), "original", 1001, 1000);
    expect(coprime.rect).toEqual({ x: 0, y: 0, width: 1001, height: 1000 });
    const coprimeMin = applyCropDrag({
      startRect: coprime.rect,
      handle: "se",
      deltaX: -2000,
      deltaY: -2000,
      aspectPreset: "original",
      sourceWidth: 1001,
      sourceHeight: 1000,
    });
    expect(coprimeMin).toEqual({ x: 0, y: 0, width: 16, height: 16 });

    // 1×1 极小原图在自由和所有定比例下恒为 (0, 0, 1, 1)
    for (const preset of IMAGE_CROP_ASPECT_RATIOS) {
      const tiny = applyAspectPreset(createInitialCropState(1, 1), preset, 1, 1);
      expect(tiny.rect).toEqual({ x: 0, y: 0, width: 1, height: 1 });
      const dragged = applyCropDrag({
        startRect: tiny.rect,
        handle: "nw",
        deltaX: 50,
        deltaY: 50,
        aspectPreset: preset,
        sourceWidth: 1,
        sourceHeight: 1,
      });
      expect(dragged).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    }
  });

  test("chooses JPEG for JPEG sources and lossless PNG for PNG/GIF sources, and validates export limits", async () => {
    expect(resolveCropOutputFormat("image/jpeg", "shot.jpeg")).toEqual({
      mimeType: "image/jpeg",
      fileName: "shot-crop.jpg",
      quality: 0.95,
    });
    expect(resolveCropOutputFormat("image/jpg", "shot.JPG")).toEqual({
      mimeType: "image/jpeg",
      fileName: "shot-crop.jpg",
      quality: 0.95,
    });
    expect(resolveCropOutputFormat("image/png", "alpha.png")).toEqual({
      mimeType: "image/png",
      fileName: "alpha-crop.png",
      quality: undefined,
    });
    expect(resolveCropOutputFormat("image/gif", "anim.gif")).toEqual({
      mimeType: "image/png",
      fileName: "anim-crop.png",
      quality: undefined,
    });
    expect(resolveCropOutputFormat("image/png", "")).toEqual({
      mimeType: "image/png",
      fileName: "image-crop.png",
      quality: undefined,
    });

    const dummySource = {} as CanvasImageSource;
    expect(
      await exportCroppedImage({
        source: dummySource,
        rect: { x: 0, y: 0, width: 0, height: 10 },
        sourceMimeType: "image/png",
      }),
    ).toEqual({ ok: false, code: "invalid_dimensions" });

    expect(
      await exportCroppedImage({
        source: dummySource,
        rect: { x: 0, y: 0, width: 16385, height: 10 },
        sourceMimeType: "image/png",
      }),
    ).toEqual({ ok: false, code: "exceeds_side_limit" });

    expect(
      await exportCroppedImage({
        source: dummySource,
        rect: { x: 0, y: 0, width: 10001, height: 10000 },
        sourceMimeType: "image/png",
      }),
    ).toEqual({ ok: false, code: "exceeds_pixel_limit" });
  });
});
