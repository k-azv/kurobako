import { describe, expect, test } from "bun:test";
import type { CanvasGroup, CanvasNode } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import {
  buildMinimapMaskPath,
  computeMinimapDragViewport,
  isPointInMinimapRect,
  minimapPointToWorld,
  minimapViewportCenterWorld,
  projectCanvasMinimap,
  viewportCenteredOnWorld,
} from "@/features/canvas/canvasMinimapProjection";
import {
  GROUP_PADDING_BOTTOM,
  GROUP_PADDING_TOP,
  GROUP_PADDING_X,
} from "@/features/canvas/canvasGroupGeometry";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { makeCanvasNode, makeMediaPreview, makeNode } from "./helpers/factories";

function makeGroup(overrides: Partial<CanvasGroup> = {}): CanvasGroup {
  return {
    id: overrides.id ?? "group-1",
    project_id: overrides.project_id ?? "project",
    name: overrides.name ?? "编组 1",
    name_is_auto: overrides.name_is_auto ?? true,
    color: overrides.color ?? "neutral",
    z_index: overrides.z_index ?? 1,
    created_at: overrides.created_at ?? 1,
    updated_at: overrides.updated_at ?? 1,
  };
}

function toFlowNode(
  record: CanvasNode,
  overrides: Partial<CanvasFlowNode> = {},
): CanvasFlowNode {
  return {
    id: record.node.id,
    type: record.node.type as NodeKind,
    position: { x: record.x, y: record.y },
    zIndex: record.z_index,
    selected: false,
    data: {
      name: record.node.name,
      currentAssetID: record.node.current_asset_id,
      media: record.node.media ?? null,
      layoutWidth: record.width,
      layoutHeight: record.height,
      revision: 0,
      versionCount: record.node.version_count,
      selectedVersionID: record.node.selected_version_id,
    },
    ...overrides,
  };
}

describe("canvasMinimap projection", () => {
  test("projects authoritative display dimensions for all four node kinds, resized layouts, and grouped child absolute coordinates", () => {
    const records: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({
          id: "img",
          type: "image",
          media: makeMediaPreview({ width: 1600, height: 800 }), // 2:1 -> 400×200
        }),
        x: 0,
        y: 0,
        width: 400,
        height: 126,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "vid",
          type: "video",
          media: makeMediaPreview({ width: 900, height: 1600 }), // 9:16 -> 180×320
        }),
        x: 450,
        y: 0,
        width: 180,
        height: 126,
      }),
      makeCanvasNode({
        node: makeNode({ id: "aud-rest", type: "audio" }),
        x: 0,
        y: 350,
        width: 224,
        height: 64,
      }),
      makeCanvasNode({
        node: makeNode({ id: "aud-play", type: "audio" }),
        x: 260,
        y: 350,
        width: 320,
        height: 64,
      }),
      makeCanvasNode({
        node: makeNode({ id: "txt-auto", type: "text" }),
        x: 0,
        y: 480,
        width: 240,
        height: 0,
      }),
      makeCanvasNode({
        node: makeNode({ id: "txt-fixed", type: "text" }),
        x: 280,
        y: 480,
        width: 300,
        height: 360,
      }),
      makeCanvasNode({
        node: makeNode({ id: "child", type: "image" }),
        x: 20,
        y: 30,
        width: 224,
        height: 126,
      }),
    ];

    const nodes = records.map((record) =>
      record.node.id === "child"
        ? toFlowNode(record, { parentId: "group-1" })
        : toFlowNode(record),
    );

    const internalByID = new Map([
      ["aud-play", { id: "aud-play", measured: { width: 320, height: 88 }, internals: { z: 1 } }],
      ["txt-auto", { id: "txt-auto", measured: { width: 240, height: 152 }, internals: { z: 2 } }],
      [
        "child",
        {
          id: "child",
          parentId: "group-1",
          measured: { width: 224, height: 126 },
          internals: { positionAbsolute: { x: 640, y: 200 }, z: 3 },
        },
      ],
    ]);

    const projection = projectCanvasMinimap({
      nodes,
      records,
      flow: {
        getNode: (id) => nodes.find((node) => node.id === id),
        getInternalNode: (id) =>
          internalByID.get(id) as ReturnType<
            NonNullable<
              NonNullable<Parameters<typeof projectCanvasMinimap>[0]["flow"]>["getInternalNode"]
            >
          >,
      },
      transform: [0, 0, 1],
      containerWidth: 1000,
      containerHeight: 900,
      minimapWidth: 200,
      minimapHeight: 128,
    });

    expect(projection).not.toBeNull();
    const byID = new Map(projection!.nodes.map((item) => [item.id, item]));
    const scale = projection!.scale;

    // 比例保真校验：所有节点投影宽高均等于真实显示宽高 × 统一比例尺
    expect(byID.get("img")!.width / scale).toBeCloseTo(400, 4);
    expect(byID.get("img")!.height / scale).toBeCloseTo(200, 4);
    expect(byID.get("vid")!.width / scale).toBeCloseTo(180, 4);
    expect(byID.get("vid")!.height / scale).toBeCloseTo(320, 4);
    expect(byID.get("aud-rest")!.width / scale).toBeCloseTo(224, 4);
    expect(byID.get("aud-rest")!.height / scale).toBeCloseTo(64, 4);
    expect(byID.get("aud-play")!.width / scale).toBeCloseTo(320, 4);
    expect(byID.get("aud-play")!.height / scale).toBeCloseTo(88, 4);
    expect(byID.get("txt-auto")!.width / scale).toBeCloseTo(240, 4);
    expect(byID.get("txt-auto")!.height / scale).toBeCloseTo(152, 4);
    expect(byID.get("txt-fixed")!.width / scale).toBeCloseTo(300, 4);
    expect(byID.get("txt-fixed")!.height / scale).toBeCloseTo(360, 4);

    // 分组子节点读取绝对坐标 (640, 200) 而非局部相对坐标 (20, 30)
    const childWorldX = byID.get("child")!.x / scale + projection!.worldOriginX;
    const childWorldY = byID.get("child")!.y / scale + projection!.worldOriginY;
    expect(childWorldX).toBeCloseTo(640, 4);
    expect(childWorldY).toBeCloseTo(200, 4);
  });

  test("orders overlapping nodes by effective internals.z with selected elevation fallback and stable ties", () => {
    const recA = makeCanvasNode({ node: makeNode({ id: "a", type: "image" }), x: 0, y: 0, z_index: 5 });
    const recB = makeCanvasNode({ node: makeNode({ id: "b", type: "image" }), x: 20, y: 20, z_index: 2 });
    const recC = makeCanvasNode({ node: makeNode({ id: "c", type: "image" }), x: 40, y: 40, z_index: 5 });
    const records = [recA, recB, recC];

    // 首帧未挂载 internal 节点：b 选中叠加 +1000 置顶，a 与 c 同为 z=5 保持稳定原始顺序
    const fallbackNodes = [toFlowNode(recA), toFlowNode(recB, { selected: true }), toFlowNode(recC)];
    const fallbackProj = projectCanvasMinimap({
      nodes: fallbackNodes,
      records,
      flow: null,
      transform: [0, 0, 1],
      containerWidth: 800,
      containerHeight: 600,
      minimapWidth: 200,
      minimapHeight: 128,
    });
    expect(fallbackProj!.nodes.map((item) => item.id)).toEqual(["a", "c", "b"]);

    // 取消选中后按 zIndex 回落：b(2) -> a(5) -> c(5)
    const deselectedNodes = [toFlowNode(recA), toFlowNode(recB), toFlowNode(recC)];
    const deselectedProj = projectCanvasMinimap({
      nodes: deselectedNodes,
      records,
      flow: null,
      transform: [0, 0, 1],
      containerWidth: 800,
      containerHeight: 600,
      minimapWidth: 200,
      minimapHeight: 128,
    });
    expect(deselectedProj!.nodes.map((item) => item.id)).toEqual(["b", "a", "c"]);

    // 流引擎 internal.z 优先于受控 zIndex/selected（如拖动置顶或 React Flow 真实有效层）
    const internalByID = new Map([
      ["a", { id: "a", internals: { z: 3 } }],
      ["b", { id: "b", internals: { z: 1002 } }],
      ["c", { id: "c", internals: { z: 999 } }],
    ]);
    const internalProj = projectCanvasMinimap({
      nodes: [toFlowNode(recA, { selected: true }), toFlowNode(recB), toFlowNode(recC)],
      records,
      flow: {
        getNode: (id) => deselectedNodes.find((node) => node.id === id),
        getInternalNode: (id) =>
          internalByID.get(id) as ReturnType<
            NonNullable<
              NonNullable<Parameters<typeof projectCanvasMinimap>[0]["flow"]>["getInternalNode"]
            >
          >,
      },
      transform: [0, 0, 1],
      containerWidth: 800,
      containerHeight: 600,
      minimapWidth: 200,
      minimapHeight: 128,
    });
    expect(internalProj!.nodes.map((item) => item.id)).toEqual(["a", "c", "b"]);
  });

  test("handles empty canvas bounds, union padding, center-aligned minimum sizes, and evenodd mask path", () => {
    // 空画布：以视口世界矩形 (x=-100, y=50, w=1000, h=600) 外扩 10% 留白居中映射
    const emptyProj = projectCanvasMinimap({
      nodes: [],
      records: [],
      flow: null,
      transform: [100, -50, 1],
      containerWidth: 1000,
      containerHeight: 600,
      minimapWidth: 200,
      minimapHeight: 128,
    });
    expect(emptyProj).not.toBeNull();
    expect(emptyProj!.nodes).toEqual([]);
    // paddedWidth = 1200, paddedHeight = 720 -> scale = min(200/1200, 128/720) = 1/6
    expect(emptyProj!.scale).toBeCloseTo(1 / 6, 5);
    expect(emptyProj!.viewportRect.width).toBeCloseTo(1000 / 6, 4);
    expect(emptyProj!.viewportRect.height).toBeCloseTo(600 / 6, 4);
    expect(emptyProj!.viewportRect.x + emptyProj!.viewportRect.width / 2).toBeCloseTo(100, 4);
    expect(emptyProj!.viewportRect.y + emptyProj!.viewportRect.height / 2).toBeCloseTo(64, 4);

    // 极端跨度 + 高倍放大：极小节点 >= 3×2、极小视口框 >= 12×8，且均保持真实几何中心不变
    const farRecord = makeCanvasNode({
      node: makeNode({ id: "far", type: "audio" }),
      x: 50000,
      y: 0,
      width: 200,
      height: 64,
    });
    const extremeProj = projectCanvasMinimap({
      nodes: [toFlowNode(farRecord)],
      records: [farRecord],
      flow: null,
      transform: [0, 0, 2.5],
      containerWidth: 1000,
      containerHeight: 600,
      minimapWidth: 200,
      minimapHeight: 128,
    });
    expect(extremeProj).not.toBeNull();
    const farNode = extremeProj!.nodes[0]!;
    expect(farNode.width).toBe(3);
    expect(farNode.height).toBe(2);
    const farCenterX = farNode.x + farNode.width / 2;
    const farCenterY = farNode.y + farNode.height / 2;
    expect(farCenterX).toBeCloseTo(
      (50000 + 100 - extremeProj!.worldOriginX) * extremeProj!.scale,
      4,
    );
    expect(farCenterY).toBeCloseTo(
      (0 + 32 - extremeProj!.worldOriginY) * extremeProj!.scale,
      4,
    );

    const vp = extremeProj!.viewportRect;
    expect(vp.width).toBe(12);
    expect(vp.height).toBe(8);
    expect(vp.x + vp.width / 2).toBeCloseTo(
      (200 - extremeProj!.worldOriginX) * extremeProj!.scale,
      4,
    );
    expect(vp.y + vp.height / 2).toBeCloseTo(
      (120 - extremeProj!.worldOriginY) * extremeProj!.scale,
      4,
    );

    // 外部压暗遮罩路径与视口框共享同一矩形（含外框 + 视口内洞两个子路径）
    const maskPath = buildMinimapMaskPath(200, 128, vp);
    expect(maskPath).toBe(
      `M0 0H200V128H0Z M${vp.x} ${vp.y}H${vp.x + vp.width}V${vp.y + vp.height}H${vp.x}Z`,
    );
  });

  test("converts minimap points, hit-tests min-sized viewport rect, centers linearly across zooms, and keeps frozen frame drag 1:1", () => {
    const nodeA = makeCanvasNode({ node: makeNode({ id: "a", type: "image" }), x: 0, y: 0 });
    const nodeB = makeCanvasNode({ node: makeNode({ id: "b", type: "image" }), x: 2000, y: 1200 });
    const nodes = [toFlowNode(nodeA), toFlowNode(nodeB)];
    const records = [nodeA, nodeB];

    for (const zoom of [0.25, 1, 2.5]) {
      const transform: readonly [number, number, number] = [-120 * zoom, 80 * zoom, zoom];
      const containerWidth = 1000;
      const containerHeight = 640;
      const projection = projectCanvasMinimap({
        nodes,
        records,
        flow: null,
        transform,
        containerWidth,
        containerHeight,
        minimapWidth: 200,
        minimapHeight: 128,
      })!;

      // 视口框中心反算与当前视口世界中心完全一致
      const vpCenter = {
        x: projection.viewportRect.x + projection.viewportRect.width / 2,
        y: projection.viewportRect.y + projection.viewportRect.height / 2,
      };
      const expectedCenter = minimapViewportCenterWorld(transform, containerWidth, containerHeight);
      expect(expectedCenter.x).toBeCloseTo(120 + 500 / zoom, 4);
      expect(expectedCenter.y).toBeCloseTo(-80 + 320 / zoom, 4);
      const inverted = minimapPointToWorld(vpCenter, projection);
      expect(inverted.x).toBeCloseTo(expectedCenter.x, 4);
      expect(inverted.y).toBeCloseTo(expectedCenter.y, 4);

      // 居中视口保持缩放恒定并精确对准目标世界坐标
      const targetWorld = { x: 1450, y: 780 };
      const centered = viewportCenteredOnWorld(targetWorld, zoom, containerWidth, containerHeight);
      expect(centered.zoom).toBe(zoom);
      expect((-centered.x + containerWidth / 2) / centered.zoom).toBeCloseTo(targetWorld.x, 4);
      expect((-centered.y + containerHeight / 2) / centered.zoom).toBeCloseTo(targetWorld.y, 4);

      // 命中判定覆盖投影视口框边界（含最小尺寸兜底）且排除框外 0.1px 位置
      const rect = projection.viewportRect;
      expect(isPointInMinimapRect({ x: rect.x, y: rect.y }, rect)).toBe(true);
      expect(isPointInMinimapRect({ x: rect.x + rect.width, y: rect.y + rect.height }, rect)).toBe(
        true,
      );
      expect(isPointInMinimapRect({ x: rect.x - 0.1, y: rect.y + rect.height / 2 }, rect)).toBe(
        false,
      );
      expect(isPointInMinimapRect({ x: rect.x + rect.width / 2, y: rect.y + rect.height + 0.1 }, rect)).toBe(
        false,
      );
    }

    // 拖拽期冻结投影帧 + 保偏移 1:1 跟随（按下零跳移、拖过节点边界零重缩放）
    const startTransform: readonly [number, number, number] = [0, 0, 1];
    const startProjection = projectCanvasMinimap({
      nodes,
      records,
      flow: null,
      transform: startTransform,
      containerWidth: 1000,
      containerHeight: 600,
      minimapWidth: 200,
      minimapHeight: 128,
    })!;
    const frozenFrame = {
      scale: startProjection.scale,
      worldOriginX: startProjection.worldOriginX,
      worldOriginY: startProjection.worldOriginY,
    };
    const grabLocal = {
      x: startProjection.viewportRect.x + 12,
      y: startProjection.viewportRect.y + 7,
    };
    const startCenter = minimapViewportCenterWorld(startTransform, 1000, 600);
    const grabWorld = minimapPointToWorld(grabLocal, frozenFrame);
    const grabOffsetWorld = {
      x: grabWorld.x - startCenter.x,
      y: grabWorld.y - startCenter.y,
    };

    // 指针原地未动：视口与起始完全一致（零跳移）
    const stationary = computeMinimapDragViewport({
      pointer: grabLocal,
      grabOffsetWorld,
      frame: frozenFrame,
      zoom: 1,
      containerWidth: 1000,
      containerHeight: 600,
    });
    expect(stationary.x).toBeCloseTo(startTransform[0], 4);
    expect(stationary.y).toBeCloseTo(startTransform[1], 4);
    expect(stationary.zoom).toBe(1);

    // 拖出远端边缘 160px, 80px（越过节点包围盒）：按冻结比例尺 1:1 移动且视口框仍在同一冻结帧内精确移动
    const movedLocal = { x: grabLocal.x + 160, y: grabLocal.y + 80 };
    const dragged = computeMinimapDragViewport({
      pointer: movedLocal,
      grabOffsetWorld,
      frame: frozenFrame,
      zoom: 1,
      containerWidth: 1000,
      containerHeight: 600,
    });
    expect(dragged.x).toBeCloseTo(startTransform[0] - 160 / frozenFrame.scale, 4);
    expect(dragged.y).toBeCloseTo(startTransform[1] - 80 / frozenFrame.scale, 4);

    const dynamicFar = projectCanvasMinimap({
      nodes,
      records,
      flow: null,
      transform: [dragged.x, dragged.y, dragged.zoom],
      containerWidth: 1000,
      containerHeight: 600,
      minimapWidth: 200,
      minimapHeight: 128,
    })!;
    const frozenFar = projectCanvasMinimap({
      nodes,
      records,
      flow: null,
      transform: [dragged.x, dragged.y, dragged.zoom],
      containerWidth: 1000,
      containerHeight: 600,
      minimapWidth: 200,
      minimapHeight: 128,
      frozenFrame,
    })!;
    expect(frozenFar.scale).toBe(frozenFrame.scale);
    expect(frozenFar.worldOriginX).toBe(frozenFrame.worldOriginX);
    expect(frozenFar.worldOriginY).toBe(frozenFrame.worldOriginY);
    expect(frozenFar.viewportRect.x).toBeCloseTo(startProjection.viewportRect.x + 160, 4);
    expect(frozenFar.viewportRect.y).toBeCloseTo(startProjection.viewportRect.y + 80, 4);
    // 非冻结动态投影在拖远后会重缩放（验证冻结确实阻止了比例尺漂移）
    expect(dynamicFar.scale).toBeLessThan(frozenFrame.scale);
  });

  test("unions group wrapping bounds with 10% padding, orders groups by effective z_index, resolves color fallback, and reflects selection and overlays", () => {
    const recA = makeCanvasNode({
      node: makeNode({ id: "a", type: "image" }),
      x: 0,
      y: 0,
      width: 224,
      height: 126,
      group_id: "g-low",
    });
    const recB = makeCanvasNode({
      node: makeNode({ id: "b", type: "image" }),
      x: 800,
      y: 400,
      width: 224,
      height: 126,
      group_id: "g-high",
    });
    const recFree = makeCanvasNode({
      node: makeNode({ id: "free", type: "image" }),
      x: 300,
      y: 120,
      width: 224,
      height: 126,
    });
    const gLow = makeGroup({ id: "g-low", color: "sage", z_index: 1 });
    const gHigh = makeGroup({ id: "g-high", color: "#ff00ff", z_index: 2 });
    const nodes = [toFlowNode(recA), toFlowNode(recB), toFlowNode(recFree)];

    const projection = projectCanvasMinimap({
      nodes,
      records: [recA, recB, recFree],
      groups: [gLow, gHigh],
      overlays: { free: { groupID: "g-high" } },
      groupZOverrides: { "g-low": 10 },
      selectedGroupID: "g-low",
      flow: null,
      transform: [0, 0, 1],
      containerWidth: 1000,
      containerHeight: 600,
      minimapWidth: 200,
      minimapHeight: 128,
    })!;

    // 世界包围盒必须纳入编组外扩留白：left=-20, top=-32, right=1044, bottom=600
    const rawWidth = 800 + 224 + GROUP_PADDING_X - -GROUP_PADDING_X;
    const rawHeight = 600 - -GROUP_PADDING_TOP;
    const expectedScale = Math.min(200 / (rawWidth * 1.2), 128 / (rawHeight * 1.2));
    expect(projection.scale).toBeCloseTo(expectedScale, 5);

    // 有效 z_index 升序：g-high(2) 在前，g-low(override 10) 在后
    expect(projection.groups.map((item) => item.id)).toEqual(["g-high", "g-low"]);
    const high = projection.groups[0]!;
    const low = projection.groups[1]!;
    expect(high.color).toBe("neutral");
    expect(high.selected).toBe(false);
    expect(low.color).toBe("sage");
    expect(low.selected).toBe(true);

    // g-high 包含 queued overlay 折叠进来的 free (x=300, y=120) 与 b (x=800, y=400)
    const highWorldLeft = high.x / projection.scale + projection.worldOriginX;
    const highWorldTop = high.y / projection.scale + projection.worldOriginY;
    const highWorldRight = (high.x + high.width) / projection.scale + projection.worldOriginX;
    const highWorldBottom = (high.y + high.height) / projection.scale + projection.worldOriginY;
    expect(highWorldLeft).toBeCloseTo(300 - GROUP_PADDING_X, 4);
    expect(highWorldTop).toBeCloseTo(120 - GROUP_PADDING_TOP, 4);
    expect(highWorldRight).toBeCloseTo(800 + 224 + GROUP_PADDING_X, 4);
    expect(highWorldBottom).toBeCloseTo(400 + 126 + GROUP_PADDING_BOTTOM, 4);
  });
});
