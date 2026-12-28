import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { describe, expect, test } from "bun:test";
import {
  ANNOTATE_DEFAULT_COLOR,
  ANNOTATE_DEFAULT_SIZE,
  clearAnnotations,
  collectToolsUsed,
  computeAnnotationMetrics,
  createAnnotationHistoryState,
  createArrowAnnotation,
  createBrushAnnotation,
  createEllipseAnnotation,
  createRectAnnotation,
  createTextAnnotation,
  getAnnotationBounds,
  hitTestAnnotations,
  moveAnnotation,
  pushAnnotationSnapshot,
  redoAnnotationHistory,
  resolveTextBackgroundKind,
  undoAnnotationHistory,
  updateAnnotationStyle,
  updateBrushPoints,
  updateTextAnnotation,
  type ImageAnnotation,
} from "@/features/image-editor/imageAnnotateEngine";
import {
  createCanvasTextMeasurer,
  exportAnnotatedImage,
  readAnnotatePaletteFromDocument,
  type ImageAnnotatePalette,
} from "@/features/image-editor/imageAnnotateExport";

const require = createRequire(import.meta.url);
const { prepareCssForTestDom } = require("../scripts/check-style-gates.mjs") as {
  prepareCssForTestDom: (source: string) => string;
};

const TEST_PALETTE: ImageAnnotatePalette = {
  inks: {
    red: "#ef4444",
    amber: "#f59e0b",
    green: "#22c55e",
    blue: "#38bdf8",
    white: "#f8fafc",
    black: "#111318",
  },
  textBgDark: "rgba(12, 14, 18, 0.82)",
  textBgLight: "rgba(248, 250, 252, 0.9)",
};

const fixedMeasure = (line: string, fontSize: number) => line.length * fontSize * 0.6;

describe("imageAnnotateEngine", () => {
  test("creates brush, arrow, rect, ellipse, and text annotations with Shift and canvas bounds constraints", () => {
    const imageSize = { width: 1000, height: 800 };

    // 起笔在原图画幅外直接拒绝
    expect(
      createBrushAnnotation({
        id: "b-out",
        start: { x: -5, y: 100 },
        color: ANNOTATE_DEFAULT_COLOR,
        size: ANNOTATE_DEFAULT_SIZE,
        imageSize,
      }),
    ).toBeNull();
    expect(
      createArrowAnnotation({
        id: "a-out",
        start: { x: 1001, y: 100 },
        end: { x: 200, y: 200 },
        color: "red",
        size: "md",
        imageSize,
        shiftKey: false,
      }),
    ).toBeNull();

    // 画笔采样去噪并在单击单点时补足微短线段确保可视，后续点夹紧画幅
    const brushStart = createBrushAnnotation({
      id: "b-1",
      start: { x: 100, y: 100 },
      color: "red",
      size: "md",
      imageSize,
    })!;
    expect(brushStart.points).toHaveLength(2);
    const brushMoved = updateBrushPoints(brushStart, { x: 100.5, y: 100.5 }, imageSize);
    expect(brushMoved.points).toHaveLength(2);
    const brushClamped = updateBrushPoints(brushMoved, { x: 1400, y: -50 }, imageSize);
    expect(brushClamped.points[brushClamped.points.length - 1]).toEqual({ x: 1000, y: 0 });

    // 箭头过短拒绝落盘；Shift 吸附 45° 且贴边保持 45° 方向截断不越界
    expect(
      createArrowAnnotation({
        id: "a-tiny",
        start: { x: 50, y: 50 },
        end: { x: 52, y: 51 },
        color: "amber",
        size: "sm",
        imageSize,
        shiftKey: false,
      }),
    ).toBeNull();

    const snappedArrow = createArrowAnnotation({
      id: "a-45",
      start: { x: 100, y: 100 },
      end: { x: 200, y: 185 },
      color: "blue",
      size: "md",
      imageSize,
      shiftKey: true,
    })!;
    const adx = snappedArrow.end.x - snappedArrow.start.x;
    const ady = snappedArrow.end.y - snappedArrow.start.y;
    expect(adx).toBeCloseTo(ady, 4);

    const edgeSnappedArrow = createArrowAnnotation({
      id: "a-edge",
      start: { x: 950, y: 100 },
      end: { x: 1300, y: 450 },
      color: "blue",
      size: "md",
      imageSize,
      shiftKey: true,
    })!;
    expect(edgeSnappedArrow.end.x).toBeCloseTo(1000, 4);
    expect(edgeSnappedArrow.end.y).toBeCloseTo(150, 4);

    // 矩形/椭圆反向拖拽规范化，Shift 锁定正方/正圆且贴边不越界、不压扁
    expect(
      createRectAnnotation({
        id: "r-tiny",
        start: { x: 20, y: 20 },
        end: { x: 21, y: 100 },
        color: "green",
        size: "sm",
        imageSize,
        shiftKey: false,
      }),
    ).toBeNull();

    const rect = createRectAnnotation({
      id: "r-1",
      start: { x: 200, y: 300 },
      end: { x: 100, y: 180 },
      color: "green",
      size: "md",
      imageSize,
      shiftKey: true,
    })!;
    expect(rect.width).toBeCloseTo(rect.height, 4);
    expect(rect.x + rect.width).toBeCloseTo(200, 4);
    expect(rect.y + rect.height).toBeCloseTo(300, 4);

    const edgeCircle = createEllipseAnnotation({
      id: "e-edge",
      start: { x: 920, y: 500 },
      end: { x: 1200, y: 760 },
      color: "white",
      size: "lg",
      imageSize,
      shiftKey: true,
    })!;
    expect(edgeCircle.width).toBeCloseTo(80, 4);
    expect(edgeCircle.height).toBeCloseTo(80, 4);
    expect(edgeCircle.x).toBeCloseTo(920, 4);

    // 文字：空白自动丢弃、保留内部换行、边缘夹紧、超大图宽锚定 0
    expect(
      createTextAnnotation({
        id: "t-empty",
        anchor: { x: 50, y: 50 },
        text: "   \n\t  ",
        color: "white",
        size: "md",
        imageSize,
        measureLine: fixedMeasure,
      }),
    ).toBeNull();

    const edgeText = createTextAnnotation({
      id: "t-edge",
      anchor: { x: 990, y: 790 },
      text: "第一行\r\n第二行测试",
      color: "black",
      size: "md",
      imageSize,
      measureLine: fixedMeasure,
    })!;
    expect(edgeText.text).toBe("第一行\n第二行测试");
    const edgeBounds = getAnnotationBounds(edgeText, imageSize, fixedMeasure);
    expect(edgeBounds.x + edgeBounds.width).toBeLessThanOrEqual(imageSize.width);
    expect(edgeBounds.y + edgeBounds.height).toBeLessThanOrEqual(imageSize.height);
    expect(edgeBounds.x).toBeGreaterThanOrEqual(0);
    expect(edgeBounds.y).toBeGreaterThanOrEqual(0);

    // 文字衬底宽度超过原图时锚定左边缘 0 保证首部可见
    const oversizedText = createTextAnnotation({
      id: "t-wide",
      anchor: { x: 100, y: 80 },
      text: "averylongannotationtextexceedingtinyimage",
      color: "white",
      size: "lg",
      imageSize: { width: 120, height: 100 },
      measureLine: fixedMeasure,
    })!;
    expect(oversizedText.x).toBe(0);

    // 炭黑配浅衬底，其余五色配深衬底
    expect(resolveTextBackgroundKind("black")).toBe("light");
    expect(resolveTextBackgroundKind("white")).toBe("dark");
    expect(resolveTextBackgroundKind("red")).toBe("dark");
    expect(resolveTextBackgroundKind("amber")).toBe("dark");
    expect(resolveTextBackgroundKind("green")).toBe("dark");
    expect(resolveTextBackgroundKind("blue")).toBe("dark");
  });

  test("scales stroke widths and font sizes proportionally across small and large images", () => {
    const small = computeAnnotationMetrics({ width: 256, height: 256 });
    const large = computeAnnotationMetrics({ width: 4096, height: 2160 });
    expect(small.strokeWidths.sm).toBeGreaterThanOrEqual(2);
    expect(small.fontSizes.sm).toBeGreaterThanOrEqual(12);
    expect(large.strokeWidths.md).toBeGreaterThan(small.strokeWidths.md * 3);
    expect(large.fontSizes.md).toBeGreaterThan(small.fontSizes.md * 3);
    expect(small.strokeWidths.sm).toBeLessThan(small.strokeWidths.md);
    expect(small.strokeWidths.md).toBeLessThan(small.strokeWidths.lg);
  });

  test("supports scale-aware hit testing, bounded object dragging, style updates, and local undo/redo/clear", () => {
    const imageSize = { width: 1000, height: 800 };
    const rect = createRectAnnotation({
      id: "r-1",
      start: { x: 100, y: 100 },
      end: { x: 260, y: 240 },
      color: "red",
      size: "md",
      imageSize,
      shiftKey: false,
    })!;
    const arrow = createArrowAnnotation({
      id: "a-1",
      start: { x: 180, y: 170 },
      end: { x: 340, y: 170 },
      color: "blue",
      size: "sm",
      imageSize,
      shiftKey: false,
    })!;
    const text = createTextAnnotation({
      id: "t-1",
      anchor: { x: 400, y: 400 },
      text: "Check eye",
      color: "white",
      size: "md",
      imageSize,
      measureLine: fixedMeasure,
    })!;

    const list: ImageAnnotation[] = [rect, arrow, text];

    // 自顶向下命中：重叠处后画的箭头优先于矩形
    expect(hitTestAnnotations(list, { x: 200, y: 170 }, 1, imageSize, fixedMeasure)?.id).toBe("a-1");
    // 视口缩小至 0.25x 时，屏幕 8px 容差反推原图 32px，仍可命中箭头
    expect(hitTestAnnotations(list, { x: 310, y: 196 }, 0.25, imageSize, fixedMeasure)?.id).toBe(
      "a-1",
    );
    expect(hitTestAnnotations(list, { x: 310, y: 196 }, 1, imageSize, fixedMeasure)).toBeNull();
    // 文字按衬底包围盒命中
    expect(hitTestAnnotations(list, { x: 410, y: 410 }, 1, imageSize, fixedMeasure)?.id).toBe("t-1");

    // 拖拽移动大步越界时夹紧，确保可绘制包围盒仍与原图保持有效相交
    const movedRect = moveAnnotation(rect, 5000, -5000, imageSize, fixedMeasure);
    const movedBounds = getAnnotationBounds(movedRect, imageSize, fixedMeasure);
    expect(movedBounds.x).toBeLessThan(imageSize.width);
    expect(movedBounds.y + movedBounds.height).toBeGreaterThan(0);

    // 文字移动完整夹紧在原图边界内
    const movedText = moveAnnotation(text, 5000, 5000, imageSize, fixedMeasure);
    const movedTextBounds = getAnnotationBounds(movedText, imageSize, fixedMeasure);
    expect(movedTextBounds.x + movedTextBounds.width).toBeLessThanOrEqual(imageSize.width);
    expect(movedTextBounds.y + movedTextBounds.height).toBeLessThanOrEqual(imageSize.height);

    // 样式同步更新与文字重编辑（空白移除返回 null）
    const restyled = updateAnnotationStyle(rect, { color: "amber", size: "lg" });
    expect(restyled.color).toBe("amber");
    expect(restyled.size).toBe("lg");
    expect(updateTextAnnotation(text, "   ", imageSize, fixedMeasure)).toBeNull();
    expect(updateTextAnnotation(text, "Updated", imageSize, fixedMeasure)?.text).toBe("Updated");

    // 局部历史栈与单步可撤销清空
    let history = createAnnotationHistoryState();
    expect(undoAnnotationHistory(history)).toBe(history);
    expect(clearAnnotations(history)).toBe(history);
    history = pushAnnotationSnapshot(history, [rect]);
    history = pushAnnotationSnapshot(history, [rect, arrow]);
    history = undoAnnotationHistory(history);
    expect(history.present).toEqual([rect]);
    history = redoAnnotationHistory(history);
    expect(history.present).toEqual([rect, arrow]);
    history = clearAnnotations(history);
    expect(history.present).toEqual([]);
    history = undoAnnotationHistory(history);
    expect(history.present).toEqual([rect, arrow]);
    // 开启新步骤清空 future
    history = undoAnnotationHistory(history);
    history = pushAnnotationSnapshot(history, [text]);
    expect(history.future).toEqual([]);

    // tools_used 去重并严格按固定顺序输出
    expect(collectToolsUsed([text, rect, arrow, rect, text])).toEqual(["arrow", "rect", "text"]);
  });

  test("keeps ellipse and diagonal brush/arrow strokes intersecting the image, returns same ref on zero delta, and hit-tests quadratic brush midpoints", async () => {
    const smallImage = { width: 512, height: 512 };
    const circle = createEllipseAnnotation({
      id: "e-circle",
      start: { x: 100, y: 100 },
      end: { x: 300, y: 300 },
      color: "red",
      size: "md",
      imageSize: smallImage,
      shiftKey: true,
    })!;
    expect(moveAnnotation(circle, 0, 0, smallImage)).toBe(circle);

    // 512×512 图片上 (100,100,200,200) 中等线宽正圆拖 (-400,-400) 后仍与画幅有效相交且画幅内可点选、可烧录
    const movedCircle = moveAnnotation(circle, -400, -400, smallImage) as typeof circle;
    const strokeWidth = computeAnnotationMetrics(smallImage).strokeWidths.md;
    const outerRx = movedCircle.width / 2 + strokeWidth / 2;
    const outerRy = movedCircle.height / 2 + strokeWidth / 2;
    const cx = movedCircle.x + movedCircle.width / 2;
    const cy = movedCircle.y + movedCircle.height / 2;
    const nearestX = Math.max(0, Math.min(smallImage.width, cx));
    const nearestY = Math.max(0, Math.min(smallImage.height, cy));
    expect(Math.hypot((cx - nearestX) / outerRx, (cy - nearestY) / outerRy)).toBeLessThan(1);
    expect(hitTestAnnotations([movedCircle], { x: 0, y: 0 }, 1, smallImage)?.id).toBe("e-circle");
    expect(moveAnnotation(movedCircle, -200, -200, smallImage)).toBe(movedCircle);

    // 斜向画笔与斜向箭头拖 (-400,-400) 后仍至少一段进入画幅且可命中
    const diagBrush = {
      id: "b-diag",
      tool: "brush" as const,
      color: "blue" as const,
      size: "md" as const,
      points: [
        { x: 100, y: 300 },
        { x: 300, y: 100 },
      ],
    };
    const movedBrush = moveAnnotation(diagBrush, -400, -400, smallImage);
    expect(hitTestAnnotations([movedBrush], { x: 0, y: 0 }, 1, smallImage)?.id).toBe("b-diag");

    const diagArrow = createArrowAnnotation({
      id: "a-diag",
      start: { x: 100, y: 300 },
      end: { x: 300, y: 100 },
      color: "amber",
      size: "md",
      imageSize: smallImage,
      shiftKey: false,
    })!;
    const movedArrow = moveAnnotation(diagArrow, -400, -400, smallImage);
    expect(hitTestAnnotations([movedArrow], { x: 0, y: 0 }, 1, smallImage)?.id).toBe("a-diag");

    // 平滑二次贝塞尔曲线中点 (187.5625, 112.5) 在 100% 缩放下须准确命中
    const curvedBrush = {
      id: "b-curve",
      tool: "brush" as const,
      color: "green" as const,
      size: "md" as const,
      points: [
        { x: 100, y: 100 },
        { x: 100.5, y: 100 },
        { x: 200, y: 100 },
        { x: 200, y: 200 },
      ],
    };
    expect(
      hitTestAnnotations([curvedBrush], { x: 187.5625, y: 112.5 }, 1, smallImage)?.id,
    ).toBe("b-curve");

    // 验证文本返回同引用零净位移
    const sampleText = createTextAnnotation({
      id: "t-zero",
      anchor: { x: 120, y: 120 },
      text: "Stay",
      color: "white",
      size: "sm",
      imageSize: smallImage,
      measureLine: fixedMeasure,
    })!;
    expect(moveAnnotation(sampleText, 0, 0, smallImage, fixedMeasure)).toBe(sampleText);

    // 验证 --type-sans 令牌驱动文本测量与导出字体
    const seenFonts: string[] = [];
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.getContext = function () {
      let currentFont = "";
      return {
        save: () => {},
        restore: () => {},
        beginPath: () => {},
        rect: () => {},
        clip: () => {},
        moveTo: () => {},
        lineTo: () => {},
        quadraticCurveTo: () => {},
        closePath: () => {},
        ellipse: () => {},
        strokeRect: () => {},
        stroke: () => {},
        fill: () => {},
        fillText: () => {
          seenFonts.push(currentFont);
        },
        drawImage: () => {},
        measureText: (text: string) => {
          seenFonts.push(currentFont);
          return { width: text.length * 10 };
        },
        set font(val: string) {
          currentFont = val;
        },
        get font() {
          return currentFont;
        },
        strokeStyle: "",
        fillStyle: "",
      } as unknown as CanvasRenderingContext2D;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toBlob = function (cb, type) {
      cb(new Blob([new Uint8Array([1])], { type: type ?? "image/png" }));
    };

    const styleEl = document.createElement("style");
    styleEl.textContent = ':root { --type-sans: "TokenSans", sans-serif; }';
    document.head.appendChild(styleEl);
    try {
      const measurer = createCanvasTextMeasurer();
      measurer("Hi", 20);
      expect(seenFonts[seenFonts.length - 1]).toContain('"TokenSans", sans-serif');
      await exportAnnotatedImage({
        source: {} as CanvasImageSource,
        naturalWidth: 512,
        naturalHeight: 512,
        annotations: [sampleText, movedCircle],
        sourceMimeType: "image/png",
        palette: TEST_PALETTE,
        measureLine: fixedMeasure,
      });
      expect(seenFonts[seenFonts.length - 1]).toContain('"TokenSans", sans-serif');
    } finally {
      styleEl.remove();
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
    }
  });

  test("pulls oversized quadratic brush curves whose true curve leaves the image back across the frame", () => {
    const imageSize = { width: 3000, height: 1000 };
    const edgeBrush = createBrushAnnotation({
      id: "b-curve-pull",
      start: { x: 0, y: 1000 },
      color: "red",
      size: "sm",
      imageSize,
    })!;
    const curvedBrush = updateBrushPoints(
      updateBrushPoints(edgeBrush, { x: 0, y: 0 }, imageSize),
      { x: 3000, y: 0 },
      imageSize,
    );
    const moved = moveAnnotation(curvedBrush, -130.25, -251.75, imageSize) as typeof curvedBrush;
    expect(moved).not.toBe(curvedBrush);

    // 按真实二次贝塞尔绘制路径密集采样，验证描边中心线确实回到画幅附近
    const shiftedPoints = moved.points;
    let minDistance = Infinity;
    let curveStart = shiftedPoints[0]!;
    const consider = (point: { x: number; y: number }) => {
      const nearestX = Math.max(0, Math.min(imageSize.width, point.x));
      const nearestY = Math.max(0, Math.min(imageSize.height, point.y));
      minDistance = Math.min(minDistance, Math.hypot(point.x - nearestX, point.y - nearestY));
    };
    consider(curveStart);
    for (let index = 1; index < shiftedPoints.length - 1; index += 1) {
      const current = shiftedPoints[index]!;
      const next = shiftedPoints[index + 1]!;
      const mid = { x: (current.x + next.x) / 2, y: (current.y + next.y) / 2 };
      for (let step = 1; step <= 4000; step += 1) {
        const param = step / 4000;
        const inv = 1 - param;
        consider({
          x: inv * inv * curveStart.x + 2 * inv * param * current.x + param * param * mid.x,
          y: inv * inv * curveStart.y + 2 * inv * param * current.y + param * param * mid.y,
        });
      }
      curveStart = mid;
    }
    consider(shiftedPoints[shiftedPoints.length - 1]!);

    const strokeWidth = computeAnnotationMetrics(imageSize).strokeWidths.sm;
    expect(minDistance).toBeLessThanOrEqual(strokeWidth / 2);
    expect(hitTestAnnotations([moved], { x: 0, y: 0 }, 1, imageSize)?.id).toBe("b-curve-pull");
  });

  test("hit-tests adaptive quadratic brush sampling at high zoom off the fixed chord", () => {
    const imageSize = { width: 3000, height: 1000 };
    const startBrush = createBrushAnnotation({
      id: "b-high-zoom",
      start: { x: 2600, y: 0 },
      color: "blue",
      size: "sm",
      imageSize,
    })!;
    const curvedBrush = updateBrushPoints(
      updateBrushPoints(startBrush, { x: 0, y: 500 }, imageSize),
      { x: 2200, y: 1000 },
      imageSize,
    );
    expect(
      hitTestAnnotations([curvedBrush], { x: 595.88585, y: 520.83333 }, 4, imageSize)?.id,
    ).toBe("b-high-zoom");
  });

  test("returns the same reference on zero delta for a brush touching the image edge", () => {
    const imageSize = { width: 3000, height: 1000 };
    const edgeBrush = createBrushAnnotation({
      id: "b-edge-zero",
      start: { x: 0, y: 100 },
      color: "green",
      size: "sm",
      imageSize,
    })!;
    const moved = moveAnnotation(edgeBrush, 0, 0, imageSize) as typeof edgeBrush;
    expect(moved).toBe(edgeBrush);
    expect(moved.points).toEqual(edgeBrush.points);
  });

  test("reads palette from :root CSS tokens and exports JPEG/PNG composites with clip and limits", async () => {
    const tokensCss = readFileSync(join(import.meta.dir, "../src/styles/tokens.css"), "utf8");
    const styleEl = document.createElement("style");
    styleEl.textContent = prepareCssForTestDom(tokensCss);
    document.head.appendChild(styleEl);

    try {
      const palette = readAnnotatePaletteFromDocument();
      expect(palette.inks.red).toBe("#ef4444");
      expect(palette.inks.black).toBe("#111318");
      expect(palette.textBgDark).toContain("rgba");
      expect(palette.textBgLight).toContain("rgba");
    } finally {
      styleEl.remove();
    }

    const dummySource = {} as CanvasImageSource;
    const sampleRect = createRectAnnotation({
      id: "r-1",
      start: { x: 10, y: 10 },
      end: { x: 100, y: 80 },
      color: "red",
      size: "md",
      imageSize: { width: 400, height: 300 },
      shiftKey: false,
    })!;
    const sampleText = createTextAnnotation({
      id: "t-1",
      anchor: { x: 20, y: 20 },
      text: "Hello",
      color: "black",
      size: "sm",
      imageSize: { width: 400, height: 300 },
      measureLine: fixedMeasure,
    })!;

    expect(
      await exportAnnotatedImage({
        source: dummySource,
        naturalWidth: 400,
        naturalHeight: 300,
        annotations: [],
        sourceMimeType: "image/png",
        palette: TEST_PALETTE,
      }),
    ).toEqual({ ok: false, code: "empty_annotations" });

    expect(
      await exportAnnotatedImage({
        source: dummySource,
        naturalWidth: 16385,
        naturalHeight: 300,
        annotations: [sampleRect],
        sourceMimeType: "image/png",
        palette: TEST_PALETTE,
      }),
    ).toEqual({ ok: false, code: "exceeds_side_limit" });

    expect(
      await exportAnnotatedImage({
        source: dummySource,
        naturalWidth: 10001,
        naturalHeight: 10000,
        annotations: [sampleRect],
        sourceMimeType: "image/png",
        palette: TEST_PALETTE,
      }),
    ).toEqual({ ok: false, code: "exceeds_pixel_limit" });

    const ops: string[] = [];
    const strokes: string[] = [];
    const fills: string[] = [];
    const canvases: HTMLCanvasElement[] = [];
    const toBlobArgs: Array<{ type: string | undefined; quality: unknown }> = [];
    const origCreateElement = document.createElement.bind(document);
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToBlob = HTMLCanvasElement.prototype.toBlob;

    document.createElement = ((tag: string) => {
      const el = origCreateElement(tag);
      if (tag === "canvas") canvases.push(el as HTMLCanvasElement);
      return el;
    }) as typeof document.createElement;

    HTMLCanvasElement.prototype.getContext = function () {
      let currentStroke = "";
      let currentFill = "";
      return {
        save: () => ops.push("save"),
        restore: () => ops.push("restore"),
        beginPath: () => ops.push("beginPath"),
        rect: () => ops.push("rect"),
        clip: () => ops.push("clip"),
        moveTo: () => ops.push("moveTo"),
        lineTo: () => ops.push("lineTo"),
        quadraticCurveTo: () => ops.push("quadraticCurveTo"),
        closePath: () => ops.push("closePath"),
        ellipse: () => ops.push("ellipse"),
        strokeRect: () => {
          ops.push("strokeRect");
          strokes.push(currentStroke);
        },
        stroke: () => {
          ops.push("stroke");
          strokes.push(currentStroke);
        },
        fill: () => {
          ops.push("fill");
          fills.push(currentFill);
        },
        fillText: (text: string) => ops.push(`fillText:${text}`),
        drawImage: () => ops.push("drawImage"),
        measureText: (text: string) => ({ width: text.length * 10 }),
        set strokeStyle(val: string) {
          currentStroke = val;
        },
        get strokeStyle() {
          return currentStroke;
        },
        set fillStyle(val: string) {
          currentFill = val;
        },
        get fillStyle() {
          return currentFill;
        },
      } as unknown as CanvasRenderingContext2D;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext;

    HTMLCanvasElement.prototype.toBlob = function (cb, type, quality) {
      toBlobArgs.push({ type, quality });
      cb(new Blob([new Uint8Array([1, 2, 3])], { type: type ?? "image/png" }));
    };

    try {
      const pngRes = await exportAnnotatedImage({
        source: dummySource,
        naturalWidth: 400,
        naturalHeight: 300,
        annotations: [sampleText, sampleRect],
        sourceMimeType: "image/gif",
        sourceName: "clip.gif",
        palette: TEST_PALETTE,
        measureLine: fixedMeasure,
      });
      expect(pngRes.ok).toBe(true);
      if (pngRes.ok) {
        expect(pngRes.fileName).toBe("clip-annotate.png");
        expect(pngRes.mimeType).toBe("image/png");
        expect(pngRes.toolsUsed).toEqual(["rect", "text"]);
        expect(pngRes.annotationCount).toBe(2);
      }
      expect(ops[0]).toBe("drawImage");
      expect(ops).toContain("clip");
      expect(ops).toContain("fillText:Hello");
      expect(strokes).toContain("#ef4444");
      expect(fills).toContain("rgba(248, 250, 252, 0.9)");
      expect(toBlobArgs[0]).toEqual({ type: "image/png", quality: undefined });
      expect(canvases.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);

      const jpgRes = await exportAnnotatedImage({
        source: dummySource,
        naturalWidth: 400,
        naturalHeight: 300,
        annotations: [sampleRect],
        sourceMimeType: "image/jpeg",
        sourceName: "photo.jpeg",
        palette: TEST_PALETTE,
        measureLine: fixedMeasure,
      });
      expect(jpgRes.ok).toBe(true);
      if (jpgRes.ok) {
        expect(jpgRes.fileName).toBe("photo-annotate.jpg");
        expect(jpgRes.mimeType).toBe("image/jpeg");
      }
      expect(toBlobArgs[1]).toEqual({ type: "image/jpeg", quality: 0.95 });
    } finally {
      document.createElement = origCreateElement;
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
    }
  });
});
