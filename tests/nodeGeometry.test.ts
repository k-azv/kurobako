import { describe, expect, test } from "bun:test";
import type { CanvasNode } from "@/api/client";
import {
  computeResetNodeLayout,
  computeResizedLayout,
  resolveCanvasNodeBounds,
  resolveNodeDisplaySize,
} from "@/features/canvas/nodeGeometry";
import { makeCanvasNode, makeMediaPreview } from "./helpers/factories";

describe("nodeGeometry", () => {
  test("resolveNodeDisplaySize computes authoritative dimensions across all four node kinds", () => {
    // 图片与视频：基于素材固有比例推导显示高度，忽略旧持久化 height
    const wide = resolveNodeDisplaySize({
      kind: "image",
      width: 320,
      height: 126,
      media: makeMediaPreview({ width: 1600, height: 400 }),
    });
    expect(wide.width).toBe(320);
    expect(wide.height).toBeCloseTo(80, 5);
    expect(wide.aspectRatio).toBeCloseTo(4, 5);
    expect(wide.explicitHeight).toBe(false);

    // 空媒体默认 16:9
    const emptyVideo = resolveNodeDisplaySize({
      kind: "video",
      width: 224,
      height: 126,
      media: null,
    });
    expect(emptyVideo.width).toBe(224);
    expect(emptyVideo.height).toBeCloseTo(126, 5);
    expect(emptyVideo.aspectRatio).toBeCloseTo(16 / 9, 5);

    // 音频：宽度夹紧 [180, 1200]，高度优先实测播放态展开高
    const audioResting = resolveNodeDisplaySize({ kind: "audio", width: 120, height: 64 });
    expect(audioResting.width).toBe(180);
    expect(audioResting.height).toBe(64);
    const audioPlaying = resolveNodeDisplaySize({
      kind: "audio",
      width: 300,
      height: 64,
      measuredHeight: 88,
    });
    expect(audioPlaying.width).toBe(300);
    expect(audioPlaying.height).toBe(88);

    // 文本：height < 126（0 或跨类型遗留 64）回退自适应；>= 126 为显式固定高度
    const textAdaptive = resolveNodeDisplaySize({
      kind: "text",
      width: 260,
      height: 64,
      measuredHeight: 152,
    });
    expect(textAdaptive.width).toBe(260);
    expect(textAdaptive.height).toBe(152);
    expect(textAdaptive.explicitHeight).toBe(false);

    const textExplicit = resolveNodeDisplaySize({
      kind: "text",
      width: 300,
      height: 420,
      measuredHeight: 152,
    });
    expect(textExplicit.width).toBe(300);
    expect(textExplicit.height).toBe(420);
    expect(textExplicit.explicitHeight).toBe(true);
  });

  test("computeResizedLayout anchors opposite corner for media, including extreme ratios", () => {
    const mediaWide = makeMediaPreview({ width: 1600, height: 160 }); // 10:1
    const startWide = { x: 100, y: 200, width: 300, height: 30 };

    // 左上角向内收缩至最小宽度 160，右下角 (400, 230) 保持不动，高度 16 不被裁切或卡死
    const shrunkNW = computeResizedLayout({
      start: startWide,
      handle: "nw",
      deltaFlowX: 220,
      deltaFlowY: 0,
      kind: "image",
      media: mediaWide,
    });
    expect(shrunkNW.width).toBe(160);
    expect(shrunkNW.height).toBeCloseTo(16, 5);
    expect(shrunkNW.x + shrunkNW.width).toBeCloseTo(400, 5);
    expect(shrunkNW.y + shrunkNW.height).toBeCloseTo(230, 5);

    // 右上角向外放大，左下角 (100, 230) 保持不动
    const grownNE = computeResizedLayout({
      start: startWide,
      handle: "ne",
      deltaFlowX: 100,
      deltaFlowY: 0,
      kind: "image",
      media: mediaWide,
    });
    expect(grownNE.width).toBe(400);
    expect(grownNE.height).toBeCloseTo(40, 5);
    expect(grownNE.x).toBeCloseTo(100, 5);
    expect(grownNE.y + grownNE.height).toBeCloseTo(230, 5);

    // 极端竖图 1:10 放大到最大宽度 1200，左下角与右上角分别按手柄锚定
    const mediaTall = makeMediaPreview({ width: 160, height: 1600 });
    const startTall = { x: 50, y: 50, width: 200, height: 2000 };
    const maxSW = computeResizedLayout({
      start: startTall,
      handle: "sw",
      deltaFlowX: -2000,
      deltaFlowY: 0,
      kind: "video",
      media: mediaTall,
    });
    expect(maxSW.width).toBe(1200);
    expect(maxSW.height).toBeCloseTo(12000, 5);
    expect(maxSW.x + maxSW.width).toBeCloseTo(250, 5);
    expect(maxSW.y).toBeCloseTo(50, 5);

    // 音频仅横边改宽，高度恒为 64
    const audioResized = computeResizedLayout({
      start: { x: 100, y: 100, width: 224, height: 64 },
      handle: "w",
      deltaFlowX: 100,
      deltaFlowY: 40,
      kind: "audio",
      media: null,
    });
    expect(audioResized).toEqual({ x: 144, y: 100, width: 180, height: 64 });

    // 文本自适应起拖：纯横边保留 height=0，纵向拖底边从实测高度起步并夹紧 [126, 960]
    const textHorizontal = computeResizedLayout({
      start: { x: 10, y: 20, width: 224, height: 150, explicitHeight: false },
      handle: "e",
      deltaFlowX: 80,
      deltaFlowY: 0,
      kind: "text",
      media: null,
    });
    expect(textHorizontal).toEqual({ x: 10, y: 20, width: 304, height: 0 });

    const textVertical = computeResizedLayout({
      start: { x: 10, y: 20, width: 224, height: 150, explicitHeight: false },
      handle: "s",
      deltaFlowX: 0,
      deltaFlowY: 90,
      kind: "text",
      media: null,
    });
    expect(textVertical).toEqual({ x: 10, y: 20, width: 224, height: 240 });

    // 空文本自适应态处于 126px 下限时继续收缩，未发生实际高度变化则保持自适应 height=0
    const emptyTextShrunk = computeResizedLayout({
      start: { x: 10, y: 20, width: 224, height: 126, explicitHeight: false },
      handle: "s",
      deltaFlowX: 0,
      deltaFlowY: -40,
      kind: "text",
      media: null,
    });
    expect(emptyTextShrunk).toEqual({ x: 10, y: 20, width: 224, height: 0 });

    const emptyTextShrunkTop = computeResizedLayout({
      start: { x: 10, y: 20, width: 224, height: 126, explicitHeight: false },
      handle: "n",
      deltaFlowX: 0,
      deltaFlowY: 40,
      kind: "text",
      media: null,
    });
    expect(emptyTextShrunkTop).toEqual({ x: 10, y: 20, width: 224, height: 0 });

    // 180px 自适应文本向上收缩至 140px 产生实际变化，仍转为显式 140px
    const tallAdaptiveShrunk = computeResizedLayout({
      start: { x: 10, y: 20, width: 224, height: 180, explicitHeight: false },
      handle: "s",
      deltaFlowX: 0,
      deltaFlowY: -40,
      kind: "text",
      media: null,
    });
    expect(tallAdaptiveShrunk).toEqual({ x: 10, y: 20, width: 224, height: 140 });

    // 自适应文本 224×188 拖拽 ne 横向拉宽 +500px 且 dy 经历 0 -> 1 -> 0 时锁定显式高度，sw 角点保持锚定
    const adaptiveCornerStart = { x: 10, y: 20, width: 224, height: 188, explicitHeight: false };
    const anchorSwX = adaptiveCornerStart.x;
    const anchorSwY = adaptiveCornerStart.y + adaptiveCornerStart.height;
    const cornerFrames = [0, 1, 0].map((deltaFlowY) =>
      computeResizedLayout({
        start: adaptiveCornerStart,
        handle: "ne",
        deltaFlowX: 500,
        deltaFlowY,
        kind: "text",
        media: null,
      }),
    );
    expect(cornerFrames.map((frame) => frame.height)).toEqual([188, 187, 188]);
    for (const frame of cornerFrames) {
      expect(frame.width).toBe(724);
      expect(frame.x).toBe(anchorSwX);
      expect(frame.y + frame.height).toBe(anchorSwY);
    }
  });

  test("computeResetNodeLayout preserves top-left and handles cross-type idempotency", () => {
    const media = makeMediaPreview({ width: 800, height: 400 });
    expect(
      computeResetNodeLayout(
        "image",
        { id: "n1", x: 10, y: 20, width: 224, height: 126 },
        media,
      ),
    ).toBeNull();
    expect(
      computeResetNodeLayout(
        "image",
        { id: "n1", x: 10, y: 20, width: 400, height: 200 },
        media,
      ),
    ).toEqual({ id: "n1", x: 10, y: 20, width: 224, height: 112 });

    // 空音频 224×64 切文本后已呈自适应，复位幂等；空图 224×126 切文本为显式 126px，复位回 224×0
    expect(
      computeResetNodeLayout(
        "text",
        { id: "t1", x: 0, y: 0, width: 224, height: 64 },
        null,
      ),
    ).toBeNull();
    expect(
      computeResetNodeLayout(
        "text",
        { id: "t2", x: 0, y: 0, width: 224, height: 126 },
        null,
      ),
    ).toEqual({ id: "t2", x: 0, y: 0, width: 224, height: 0 });
  });

  test("resolveCanvasNodeBounds prefers live position and authoritative display size over bare record height", () => {
    const record: CanvasNode = makeCanvasNode({
      node: {
        id: "img-1",
        type: "image",
        media: makeMediaPreview({ width: 1000, height: 500 }),
      },
      x: 10,
      y: 20,
      width: 400,
      height: 126,
    });
    const bounds = resolveCanvasNodeBounds("img-1", null, undefined, record);
    expect(bounds).toEqual({ x: 10, y: 20, width: 400, height: 200 });
  });
});
