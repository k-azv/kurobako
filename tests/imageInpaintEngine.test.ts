import { afterEach, describe, expect, test } from "bun:test";
import { IMAGE_INPAINT_MAX_PROMPT_RUNES } from "@/lib/imageInpaint";
import { countUnicodeCodePoints } from "@/lib/unicode";
import {
  applyGuideOverlayPixels,
  clampInpaintBrushDiameter,
  computeMaskStats,
  createInpaintMaskEngine,
  exportInpaintGuide,
  resolveInpaintBrushRange,
  resolveInpaintUploadDimensions,
  validateInpaintDimensions,
} from "@/features/image-editor/imageInpaintEngine";

describe("imageInpaint shared contract", () => {
  test("exports prompt limit and counts Unicode code points accurately", () => {
    expect(IMAGE_INPAINT_MAX_PROMPT_RUNES).toBe(4000);
    expect(countUnicodeCodePoints("")).toBe(0);
    expect(countUnicodeCodePoints("abc")).toBe(3);
    expect(countUnicodeCodePoints("局部重绘")).toBe(4);
    expect(countUnicodeCodePoints("🎨🖌️")).toBe(3);
    expect(countUnicodeCodePoints("换成🌸花束")).toBe(5);
  });
});

describe("imageInpaintEngine configuration helpers", () => {
  test("validates dimensions against integer, side, and total pixel limits", () => {
    expect(validateInpaintDimensions(1024, 768)).toBeNull();
    expect(validateInpaintDimensions(16384, 1)).toBeNull();
    expect(validateInpaintDimensions(10000, 10000)).toBeNull();
    expect(validateInpaintDimensions(0, 100)).toBe("invalid_dimensions");
    expect(validateInpaintDimensions(100.5, 100)).toBe("invalid_dimensions");
    expect(validateInpaintDimensions(Number.NaN, 100)).toBe("invalid_dimensions");
    expect(validateInpaintDimensions(16385, 100)).toBe("exceeds_side_limit");
    expect(validateInpaintDimensions(10001, 10000)).toBe("exceeds_pixel_limit");
  });

  test("scales oversized guide exports proportionally and clamps brush diameter safely", () => {
    expect(resolveInpaintUploadDimensions(1920, 1080)).toEqual({ width: 1920, height: 1080 });
    expect(resolveInpaintUploadDimensions(4096, 2048)).toEqual({ width: 4096, height: 2048 });
    expect(resolveInpaintUploadDimensions(8192, 4096)).toEqual({ width: 4096, height: 2048 });
    expect(resolveInpaintUploadDimensions(3000, 6000)).toEqual({ width: 2048, height: 4096 });
    expect(resolveInpaintUploadDimensions(16384, 1)).toEqual({ width: 4096, height: 1 });

    const standard = resolveInpaintBrushRange(1000, 1000);
    expect(standard).toEqual({ min: 4, max: 250, defaultDiameter: 60 });
    expect(clampInpaintBrushDiameter(0, 1000, 1000)).toBe(4);
    expect(clampInpaintBrushDiameter(9999, 1000, 1000)).toBe(250);
    expect(clampInpaintBrushDiameter(42.6, 1000, 1000)).toBe(43);
    expect(clampInpaintBrushDiameter(Number.NaN, 1000, 1000)).toBe(60);

    const huge = resolveInpaintBrushRange(6000, 4000);
    expect(huge.max).toBe(512);
    const tiny = resolveInpaintBrushRange(2, 2);
    expect(tiny).toEqual({ min: 2, max: 2, defaultDiameter: 2 });
  });
});

describe("imageInpaintEngine mask stats and red guide overlay", () => {
  test("computes empty, sparse bounded, and full-image mask statistics", () => {
    const emptyMask = new Uint8ClampedArray(6 * 5 * 4);
    expect(computeMaskStats(emptyMask, 6, 5)).toEqual({
      hasMask: false,
      maskBounds: null,
      maskCoverage: 0,
    });

    const sparseMask = new Uint8ClampedArray(6 * 5 * 4);
    sparseMask[(2 * 6 + 1) * 4 + 3] = 1;
    sparseMask[(3 * 6 + 4) * 4 + 3] = 255;
    const sparseStats = computeMaskStats(sparseMask, 6, 5);
    expect(sparseStats.hasMask).toBe(true);
    expect(sparseStats.maskBounds).toEqual({ x: 1, y: 2, width: 4, height: 2 });
    expect(sparseStats.maskCoverage).toBeCloseTo(2 / 30, 10);

    const fullMask = new Uint8ClampedArray(3 * 2 * 4);
    for (let offset = 3; offset < fullMask.length; offset += 4) {
      fullMask[offset] = 255;
    }
    expect(computeMaskStats(fullMask, 3, 2)).toEqual({
      hasMask: true,
      maskBounds: { x: 0, y: 0, width: 3, height: 2 },
      maskCoverage: 1,
    });
  });

  test("overlays translucent red guide strictly on painted pixels including transparent backgrounds", () => {
    const orig = new Uint8ClampedArray([
      10, 20, 30, 255, // unpainted opaque
      0, 0, 0, 0, // unpainted transparent
      100, 100, 100, 255, // painted opaque
      0, 0, 0, 0, // painted transparent
      20, 60, 100, 128, // painted semi-transparent
    ]);
    const mask = new Uint8ClampedArray([
      0, 0, 0, 0,
      0, 0, 0, 0,
      255, 255, 255, 255,
      255, 255, 255, 255,
      255, 255, 255, 10,
    ]);
    const origSnapshot = orig.slice();
    const guide = applyGuideOverlayPixels(orig, mask);

    expect(Array.from(guide)).toEqual([
      10, 20, 30, 255,
      0, 0, 0, 0,
      185, 67, 67, 255,
      255, 40, 40, 140,
      187, 46, 57, 198,
    ]);
    expect(Array.from(orig)).toEqual(Array.from(origSnapshot));
  });
});

interface FakeCanvasRecord {
  readonly element: HTMLCanvasElement;
  readonly getPixels: () => Uint8ClampedArray;
  readonly toBlobCalls: Array<{ mimeType: string; pixels: Uint8ClampedArray }>;
  readonly getCurrentSize: () => { width: number; height: number };
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq === 0) {
    return (px - ax) ** 2 + (py - ay) ** 2;
  }
  const param = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  return (px - (ax + param * abx)) ** 2 + (py - (ay + param * aby)) ** 2;
}

function installFakeCanvasEnvironment(): {
  readonly records: FakeCanvasRecord[];
  readonly createSeededCanvas: (
    width: number,
    height: number,
    pixels: Uint8ClampedArray,
  ) => HTMLCanvasElement;
  readonly restore: () => void;
} {
  const originalCreateElement = document.createElement.bind(document);
  const records: FakeCanvasRecord[] = [];
  const canvasByElement = new WeakMap<
    object,
    {
      width: number;
      height: number;
      pixels: Uint8ClampedArray;
      toBlobCalls: Array<{ mimeType: string; pixels: Uint8ClampedArray }>;
    }
  >();

  function buildFakeCanvas(
    initialWidth = 0,
    initialHeight = 0,
    initialPixels?: Uint8ClampedArray,
  ): HTMLCanvasElement {
    const state = {
      width: initialWidth,
      height: initialHeight,
      pixels: initialPixels ? initialPixels.slice() : new Uint8ClampedArray(initialWidth * initialHeight * 4),
      toBlobCalls: [] as Array<{ mimeType: string; pixels: Uint8ClampedArray }>,
    };

    const resize = (nextWidth: number, nextHeight: number) => {
      state.width = nextWidth;
      state.height = nextHeight;
      state.pixels = new Uint8ClampedArray(Math.max(0, nextWidth) * Math.max(0, nextHeight) * 4);
    };

    let currentArc: { cx: number; cy: number; radius: number } | null = null;
    let pathPoints: Array<{ x: number; y: number }> = [];

    const writeMaskPixel = (offset: number) => {
      if (context.globalCompositeOperation === "destination-out") {
        state.pixels[offset + 3] = 0;
        return;
      }
      state.pixels[offset] = 255;
      state.pixels[offset + 1] = 255;
      state.pixels[offset + 2] = 255;
      state.pixels[offset + 3] = 255;
    };

    const context = {
      globalCompositeOperation: "source-over",
      fillStyle: "#ffffff",
      strokeStyle: "#ffffff",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      beginPath() {
        currentArc = null;
        pathPoints = [];
      },
      arc(cx: number, cy: number, radius: number) {
        currentArc = { cx, cy, radius };
      },
      fill() {
        if (!currentArc) return;
        const radiusSq = currentArc.radius * currentArc.radius;
        for (let row = 0; row < state.height; row += 1) {
          for (let col = 0; col < state.width; col += 1) {
            const distSq = (col + 0.5 - currentArc.cx) ** 2 + (row + 0.5 - currentArc.cy) ** 2;
            if (distSq <= radiusSq) {
              writeMaskPixel((row * state.width + col) * 4);
            }
          }
        }
      },
      moveTo(px: number, py: number) {
        pathPoints.push({ x: px, y: py });
      },
      lineTo(px: number, py: number) {
        pathPoints.push({ x: px, y: py });
      },
      stroke() {
        if (pathPoints.length < 2) return;
        const radiusSq = (context.lineWidth / 2) ** 2;
        for (let index = 1; index < pathPoints.length; index += 1) {
          const prev = pathPoints[index - 1]!;
          const next = pathPoints[index]!;
          for (let row = 0; row < state.height; row += 1) {
            for (let col = 0; col < state.width; col += 1) {
              const distSq = pointToSegmentDistSq(col + 0.5, row + 0.5, prev.x, prev.y, next.x, next.y);
              if (distSq <= radiusSq) {
                writeMaskPixel((row * state.width + col) * 4);
              }
            }
          }
        }
      },
      clearRect(dx: number, dy: number, dw: number, dh: number) {
        for (let row = Math.max(0, dy); row < Math.min(state.height, dy + dh); row += 1) {
          for (let col = Math.max(0, dx); col < Math.min(state.width, dx + dw); col += 1) {
            const offset = (row * state.width + col) * 4;
            state.pixels[offset] = 0;
            state.pixels[offset + 1] = 0;
            state.pixels[offset + 2] = 0;
            state.pixels[offset + 3] = 0;
          }
        }
      },
      drawImage(source: object, dx: number, dy: number, dw?: number, dh?: number) {
        const src = canvasByElement.get(source);
        if (!src || src.width === 0 || src.height === 0) return;
        const targetW = dw ?? src.width;
        const targetH = dh ?? src.height;
        for (let row = 0; row < targetH; row += 1) {
          const dstY = dy + row;
          if (dstY < 0 || dstY >= state.height) continue;
          const srcY = Math.min(src.height - 1, Math.floor((row * src.height) / targetH));
          for (let col = 0; col < targetW; col += 1) {
            const dstX = dx + col;
            if (dstX < 0 || dstX >= state.width) continue;
            const srcX = Math.min(src.width - 1, Math.floor((col * src.width) / targetW));
            const srcOffset = (srcY * src.width + srcX) * 4;
            const dstOffset = (dstY * state.width + dstX) * 4;
            state.pixels[dstOffset] = src.pixels[srcOffset]!;
            state.pixels[dstOffset + 1] = src.pixels[srcOffset + 1]!;
            state.pixels[dstOffset + 2] = src.pixels[srcOffset + 2]!;
            state.pixels[dstOffset + 3] = src.pixels[srcOffset + 3]!;
          }
        }
      },
      getImageData(sx: number, sy: number, sw: number, sh: number) {
        const data = new Uint8ClampedArray(sw * sh * 4);
        for (let row = 0; row < sh; row += 1) {
          for (let col = 0; col < sw; col += 1) {
            const srcOffset = ((sy + row) * state.width + (sx + col)) * 4;
            const dstOffset = (row * sw + col) * 4;
            data[dstOffset] = state.pixels[srcOffset]!;
            data[dstOffset + 1] = state.pixels[srcOffset + 1]!;
            data[dstOffset + 2] = state.pixels[srcOffset + 2]!;
            data[dstOffset + 3] = state.pixels[srcOffset + 3]!;
          }
        }
        return { data, width: sw, height: sh };
      },
      putImageData(imageData: { data: Uint8ClampedArray; width: number; height: number }, dx: number, dy: number) {
        for (let row = 0; row < imageData.height; row += 1) {
          for (let col = 0; col < imageData.width; col += 1) {
            const srcOffset = (row * imageData.width + col) * 4;
            const dstOffset = ((dy + row) * state.width + (dx + col)) * 4;
            state.pixels[dstOffset] = imageData.data[srcOffset]!;
            state.pixels[dstOffset + 1] = imageData.data[srcOffset + 1]!;
            state.pixels[dstOffset + 2] = imageData.data[srcOffset + 2]!;
            state.pixels[dstOffset + 3] = imageData.data[srcOffset + 3]!;
          }
        }
      },
    };

    const element = {
      get width() {
        return state.width;
      },
      set width(value: number) {
        resize(value, state.height);
      },
      get height() {
        return state.height;
      },
      set height(value: number) {
        resize(state.width, value);
      },
      getContext(kind: string) {
        return kind === "2d" ? context : null;
      },
      toBlob(callback: (blob: Blob | null) => void, mimeType?: string) {
        const type = mimeType ?? "image/png";
        const snapshot = state.pixels.slice();
        state.toBlobCalls.push({ mimeType: type, pixels: snapshot });
        callback(new Blob([snapshot], { type }));
      },
    } as unknown as HTMLCanvasElement;

    canvasByElement.set(element, state);
    records.push({
      element,
      getPixels: () => state.pixels,
      toBlobCalls: state.toBlobCalls,
      getCurrentSize: () => ({ width: state.width, height: state.height }),
    });
    return element;
  }

  document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
    if (tagName.toLowerCase() === "canvas") {
      return buildFakeCanvas();
    }
    return originalCreateElement(tagName, options);
  }) as typeof document.createElement;

  return {
    records,
    createSeededCanvas: (width, height, pixels) => buildFakeCanvas(width, height, pixels),
    restore: () => {
      document.createElement = originalCreateElement;
    },
  };
}

describe("imageInpaintEngine mask engine and canvas workflows", () => {
  let restoreCanvas: (() => void) | null = null;

  afterEach(() => {
    restoreCanvas?.();
    restoreCanvas = null;
  });

  test("rejects invalid and oversized dimensions before allocating canvases and reports canvas_unavailable", async () => {
    const fake = installFakeCanvasEnvironment();
    restoreCanvas = fake.restore;

    expect(createInpaintMaskEngine({ width: 0, height: 10 })).toEqual({
      ok: false,
      code: "invalid_dimensions",
    });
    expect(createInpaintMaskEngine({ width: 16385, height: 10 })).toEqual({
      ok: false,
      code: "exceeds_side_limit",
    });
    expect(createInpaintMaskEngine({ width: 10001, height: 10000 })).toEqual({
      ok: false,
      code: "exceeds_pixel_limit",
    });
    const dummy = {} as CanvasImageSource;
    const dummyMask = {} as HTMLCanvasElement;
    expect(
      await exportInpaintGuide({
        source: dummy,
        mask: dummyMask,
        naturalWidth: 16385,
        naturalHeight: 10,
      }),
    ).toEqual({ ok: false, code: "exceeds_side_limit" });
    expect(
      await exportInpaintGuide({
        source: dummy,
        mask: dummyMask,
        naturalWidth: 10001,
        naturalHeight: 10000,
      }),
    ).toEqual({ ok: false, code: "exceeds_pixel_limit" });
    expect(fake.records.length).toBe(0);

    fake.restore();
    restoreCanvas = null;
    expect(createInpaintMaskEngine({ width: 20, height: 20 })).toEqual({
      ok: false,
      code: "canvas_unavailable",
    });
  });

  test("supports brush taps, continuous drag, zero-halo eraser, bit-exact undo/redo, overflow baking, clear, and dispose", () => {
    const fake = installFakeCanvasEnvironment();
    restoreCanvas = fake.restore;

    const created = createInpaintMaskEngine({ width: 40, height: 40, maxHistory: 3 });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { engine } = created;
    const maskCanvas = engine.getMaskCanvas();
    const readMaskRgba = (): Uint8ClampedArray =>
      maskCanvas.getContext("2d")!.getImageData(0, 0, 40, 40).data;

    // Painting and erasing at the exact same position and diameter leaves zero residual pixels
    engine.beginStroke("brush", { x: 20.25, y: 20.75 }, 11);
    const paintedDot = engine.endStroke();
    expect(paintedDot.hasMask).toBe(true);
    engine.beginStroke("eraser", { x: 20.25, y: 20.75 }, 11);
    const erasedDot = engine.endStroke();
    expect(erasedDot).toEqual({ hasMask: false, maskBounds: null, maskCoverage: 0 });
    const afterErase = readMaskRgba();
    let residualPixels = 0;
    for (let offset = 3; offset < afterErase.length; offset += 4) {
      if (afterErase[offset] !== 0) residualPixels += 1;
    }
    expect(residualPixels).toBe(0);
    engine.clear();

    // Multi-segment polyline draw -> undo -> redo is bit-for-bit identical with strictly binary alpha
    engine.beginStroke("brush", { x: 6.2, y: 8.4 }, 7);
    engine.appendStrokePoint({ x: 20.8, y: 12.1 });
    engine.appendStrokePoint({ x: 14.3, y: 24.7 });
    engine.appendStrokePoint({ x: 32.5, y: 29.2 });
    const livePolylineStats = engine.endStroke();
    const livePolylineRgba = readMaskRgba().slice();
    for (let offset = 3; offset < livePolylineRgba.length; offset += 4) {
      const alpha = livePolylineRgba[offset];
      expect(alpha === 0 || alpha === 255).toBe(true);
    }
    expect(engine.undo()).toEqual({ hasMask: false, maskBounds: null, maskCoverage: 0 });
    expect(engine.redo()).toEqual(livePolylineStats);
    expect(readMaskRgba()).toEqual(livePolylineRgba);
    engine.clear();

    // Stroke 1: single-point brush tap near top-left
    engine.beginStroke("brush", { x: 4.5, y: 4.5 }, 4);
    const afterStroke1 = engine.endStroke();
    expect(afterStroke1.hasMask).toBe(true);
    expect(engine.getState().canUndo).toBe(true);
    expect(engine.getState().canRedo).toBe(false);

    // Stroke 2: continuous horizontal drag
    engine.beginStroke("brush", { x: 10.5, y: 10.5 }, 4);
    engine.appendStrokePoint({ x: 20.5, y: 10.5 });
    const afterStroke2 = engine.endStroke();
    expect(afterStroke2.maskBounds?.width).toBeGreaterThan(afterStroke1.maskBounds?.width ?? 0);

    // Stroke 3: eraser removes part of stroke 2
    engine.beginStroke("eraser", { x: 15.5, y: 10.5 }, 6);
    const afterStroke3 = engine.endStroke();
    expect(afterStroke3.maskCoverage).toBeLessThan(afterStroke2.maskCoverage);

    // Undo stroke 3 -> matches stroke 2; redo -> matches stroke 3
    expect(engine.undo()).toEqual(afterStroke2);
    expect(engine.getState().canRedo).toBe(true);
    expect(engine.redo()).toEqual(afterStroke3);

    // Stroke 4 & Stroke 5 exceed maxHistory=3: oldest strokes bake into the binary baseline
    engine.beginStroke("brush", { x: 26.5, y: 26.5 }, 4);
    engine.endStroke();
    engine.beginStroke("brush", { x: 6.5, y: 26.5 }, 4);
    const afterStroke5 = engine.endStroke();
    const afterStroke5Rgba = readMaskRgba().slice();
    expect(engine.getState().strokeCount).toBe(3);

    // Undoing all 3 undoable strokes preserves baked strokes 1 & 2 on the mask
    engine.undo();
    engine.undo();
    const afterMaxUndo = engine.undo();
    expect(engine.getState().canUndo).toBe(false);
    expect(engine.getState().canRedo).toBe(true);
    expect(afterMaxUndo).toEqual(afterStroke2);

    // Redo restores back to stroke 5 byte-for-byte
    engine.redo();
    engine.redo();
    expect(engine.redo()).toEqual(afterStroke5);
    expect(readMaskRgba()).toEqual(afterStroke5Rgba);

    // Clear resets mask pixels, stats, and history
    const cleared = engine.clear();
    expect(cleared).toEqual({ hasMask: false, maskBounds: null, maskCoverage: 0 });
    expect(engine.getState().canUndo).toBe(false);
    expect(engine.getState().canRedo).toBe(false);
    expect(readMaskRgba().every((channel) => channel === 0)).toBe(true);

    engine.dispose();
    expect(maskCanvas.width).toBe(0);
    expect(maskCanvas.height).toBe(0);
    expect(engine.getState().strokeCount).toBe(0);
  });

  test("exports red guide PNG while releasing temp canvases", async () => {
    const fake = installFakeCanvasEnvironment();
    restoreCanvas = fake.restore;

    const width = 16;
    const height = 16;
    const origPixels = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1) {
        const offset = (row * width + col) * 4;
        if (row < 8 && col < 8) {
          origPixels[offset] = 0;
          origPixels[offset + 1] = 0;
          origPixels[offset + 2] = 0;
          origPixels[offset + 3] = 0;
        } else {
          origPixels[offset] = 40 + col * 5;
          origPixels[offset + 1] = 60 + row * 4;
          origPixels[offset + 2] = 120;
          origPixels[offset + 3] = 255;
        }
      }
    }

    const sourceCanvas = fake.createSeededCanvas(width, height, origPixels);
    const created = createInpaintMaskEngine({ width, height });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { engine } = created;
    engine.beginStroke("brush", { x: 10.5, y: 10.5 }, 6);
    engine.endStroke();

    const tempCanvasStart = fake.records.length;
    const exported = await exportInpaintGuide({
      source: sourceCanvas,
      mask: engine.getMaskCanvas(),
      naturalWidth: width,
      naturalHeight: height,
    });
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.uploadWidth).toBe(width);
    expect(exported.uploadHeight).toBe(height);
    expect(exported.guideBlob.type).toBe("image/png");
    for (const record of fake.records.slice(tempCanvasStart)) {
      expect(record.getCurrentSize()).toEqual({ width: 0, height: 0 });
    }
    const guidePixels = new Uint8ClampedArray(await exported.guideBlob.arrayBuffer());
    const paintedOffset = (10 * width + 10) * 4;
    expect(guidePixels[paintedOffset]!).toBeGreaterThan(origPixels[paintedOffset]!);
    expect(guidePixels[3]).toBe(0);
    expect(engine.getMaskCanvas().width).toBe(width);

    engine.dispose();
  });
});
