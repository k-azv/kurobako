import { describe, expect, test } from "bun:test";
import {
  configurationLayout,
  footerBaseWidth,
  footerDockWidth,
  footerMaxWidth,
  type SelectedNodeAnchor,
} from "@/features/configuration/configFormHelpers";
import { canvasFeedbackBottom, computeCanvasBottomHudInset } from "@/lib/canvasHudLayout";
import { computeAnchor } from "@/features/canvas/useCanvasAnchor";

const widthCases: Array<readonly [number, number | undefined, number, number | undefined]> = [
  [1280, undefined, footerBaseWidth, 1248],
  [761, undefined, footerBaseWidth, undefined],
  [760, undefined, footerBaseWidth, undefined],
  [640, undefined, 608, undefined],
  [500, undefined, 468, 468],
  [20, 16, 1, 1],
];

describe("configFormHelpers dock widths", () => {
  test.each(widthCases)("computes viewport-independent dock widths (%i)", (viewport, margin, dock, max) => {
    expect(footerDockWidth(viewport, margin)).toBe(dock);
    if (max !== undefined) expect(footerMaxWidth(viewport, margin)).toBe(max);
  });
});

describe("configurationLayout bottom HUD reservation", () => {
  const defaultViewport = { width: 1280, height: 860 };

  const anchor = (overrides: Partial<SelectedNodeAnchor> = {}): SelectedNodeAnchor => ({
    nodeID: "node-1",
    type: "video",
    x: 100,
    y: 100,
    width: 224,
    height: 126,
    right: 324,
    bottom: 226,
    centerX: 212,
    centerY: 163,
    ...overrides,
  });

  function withViewport(run: () => void, viewport = defaultViewport): void {
    const previousWidth = window.innerWidth;
    const previousHeight = window.innerHeight;
    Object.assign(window, { innerWidth: viewport.width, innerHeight: viewport.height });
    try {
      run();
    } finally {
      Object.assign(window, { innerWidth: previousWidth, innerHeight: previousHeight });
    }
  }

  test("reserves only the baseline bar clearance when feedback is absent and adds feedback height when visible", () => {
    expect(computeCanvasBottomHudInset(0)).toBe(canvasFeedbackBottom);
    expect(computeCanvasBottomHudInset(44)).toBe(canvasFeedbackBottom + 44 + 12);
  });

  test("below placement stops at baseline without feedback and expands clearance for visible feedback", () => {
    withViewport(() => {
      const noFeedback = configurationLayout(anchor({ centerX: 640 }));
      expect(noFeedback.placement).toBe("below");
      expect(noFeedback.top! + noFeedback.maxHeight).toBe(
        defaultViewport.height - canvasFeedbackBottom,
      );

      const inset = computeCanvasBottomHudInset(48);
      const withFeedback = configurationLayout(anchor({ centerX: 640, bottomHudInset: inset }));
      expect(withFeedback.placement).toBe("below");
      expect(withFeedback.top! + withFeedback.maxHeight).toBe(defaultViewport.height - inset);
    });
  });

  test("short 860x560 viewport avoids redundant gap without feedback and clears stacked feedback", () => {
    const shortViewport = { width: 860, height: 560 };
    withViewport(() => {
      const noFeedback = configurationLayout(anchor({ centerX: 430, y: 80, bottom: 206 }));
      expect(noFeedback.placement).toBe("below");
      expect(noFeedback.top! + noFeedback.maxHeight).toBe(
        shortViewport.height - canvasFeedbackBottom,
      );

      const stackedInset = computeCanvasBottomHudInset(110);
      const withStacked = configurationLayout(
        anchor({ centerX: 430, y: 80, bottom: 206, bottomHudInset: stackedInset }),
      );
      expect(withStacked.top! + withStacked.maxHeight).toBe(shortViewport.height - stackedInset);

      // Left-edge node clears the floating left toolbar (66px right edge + 10px gap = 76px)
      const leftEdge = configurationLayout(anchor({ centerX: 180, y: 80, bottom: 206 }));
      expect(leftEdge.left - leftEdge.width / 2).toBeGreaterThanOrEqual(76);
      expect(leftEdge.left + leftEdge.width / 2).toBeLessThanOrEqual(shortViewport.width - 16);
    }, shortViewport);

    withViewport(() => {
      const narrow = configurationLayout(anchor({ centerX: 120, y: 80, bottom: 206 }));
      expect(narrow.leftInset).toBe(16);
      expect(narrow.left - narrow.width / 2).toBe(16);
    }, { width: 640, height: 560 });
  });

  test("viewport placement reserves the dynamic bottom HUD inset", () => {
    withViewport(() => {
      const inset = computeCanvasBottomHudInset(60);
      const layout = configurationLayout(
        anchor({ y: 10, bottom: 800, centerY: 405, bottomHudInset: inset }),
      );
      expect(layout.placement).toBe("viewport");
      expect(layout.top! + layout.maxHeight).toBe(defaultViewport.height - inset);
    });
  });

  test("above placement never descends into the dynamic bottom HUD inset", () => {
    withViewport(() => {
      const inset = computeCanvasBottomHudInset(60);
      const layout = configurationLayout(
        anchor({ y: 800, bottom: 820, centerY: 813, bottomHudInset: inset }),
      );
      expect(layout.placement).toBe("above");
      expect(layout.bottom!).toBeGreaterThanOrEqual(inset);
      expect(layout.bottom! + layout.maxHeight).toBe(defaultViewport.height - 16);
    });
  });

  test("above placement clears the external name and edit input region", () => {
    withViewport(() => {
      const layout = configurationLayout(
        anchor({ y: 800, bottom: 820, centerY: 813, nameTop: 770 }),
      );
      expect(layout.placement).toBe("above");
      expect(layout.bottom).toBe(defaultViewport.height - 770 + 12);
      expect(layout.bottom! + layout.maxHeight).toBe(defaultViewport.height - 16);
    });
  });

  test("nameTop shrinking availableAbove flips above placement to below or viewport", () => {
    const flipViewport = { width: 1280, height: 695 };
    withViewport(() => {
      const base = anchor({ y: 270, bottom: 396, centerX: 212, centerY: 333 });
      expect(configurationLayout({ ...base, nameTop: 270 }).placement).toBe("above");
      const layout = configurationLayout({ ...base, nameTop: 240 });
      expect(layout.placement).toBe("below");
      expect(layout.top).toBe(408);
      expect(layout.top! + layout.maxHeight).toBe(flipViewport.height - canvasFeedbackBottom);
    }, flipViewport);

    const viewportFallback = { width: 1280, height: 560 };
    withViewport(() => {
      const base = anchor({ y: 50, bottom: 520, centerX: 212, centerY: 113 });
      expect(configurationLayout({ ...base, nameTop: 50 }).placement).toBe("above");
      const layout = configurationLayout({ ...base, nameTop: 20 });
      expect(layout.placement).toBe("viewport");
      expect(layout.top).toBe(16);
      expect(layout.top! + layout.maxHeight).toBe(viewportFallback.height - canvasFeedbackBottom);
    }, viewportFallback);
  });
});

describe("canvas anchor nameTop calculation", () => {
  const canvasRect = {
    x: 50,
    y: 40,
    left: 50,
    top: 40,
    width: 1000,
    height: 800,
    right: 1050,
    bottom: 840,
    toJSON: () => ({}),
  } as DOMRect;
  const flowNode = {
    id: "node-1",
    type: "image",
    position: { x: 100, y: 100 },
    width: 224,
    height: 126,
    measured: { width: 224, height: 126 },
  };

  test.each([0.15, 1, 1.14, 2, 2.5])(
    "flow coordinates subtract the 23px name clearance scaled by zoom=%s",
    (zoom) => {
      const anchor = computeAnchor({
        nodeID: "node-1",
        container: document.createElement("div"),
        flow: {
          getNode: (id: string) => (id === "node-1" ? flowNode : undefined),
          getViewport: () => ({ x: 10, y: 20, zoom }),
          getZoom: () => zoom,
        } as never,
        nodes: [],
        fallbackType: null,
        canvasRect,
        drawerHeight: undefined,
        bottomHudInset: 0,
      });
      expect(anchor?.y).toBeCloseTo(60 + 100 * zoom, 6);
      expect(anchor?.nameTop).toBeCloseTo(60 + 77 * zoom, 6);
    },
  );

  test.each([1, 1.14, 1.5, 2, 2.5])(
    "above placement keeps the 20px rename editor clear at zoom=%s",
    (zoom) => {
      const previousWidth = window.innerWidth;
      const previousHeight = window.innerHeight;
      Object.assign(window, { innerWidth: 1280, innerHeight: 860 });
      try {
        const node = {
          id: "node-1",
          type: "video",
          position: { x: 100, y: 800 / zoom },
          width: 224,
          height: 126,
          measured: { width: 224, height: 126 },
        };
        const anchor = computeAnchor({
          nodeID: "node-1",
          container: document.createElement("div"),
          flow: {
            getNode: (id: string) => (id === "node-1" ? node : undefined),
            getViewport: () => ({ x: 0, y: 0, zoom }),
            getZoom: () => zoom,
          } as never,
          nodes: [],
          fallbackType: null,
          canvasRect: { ...canvasRect, top: 0, y: 0 } as DOMRect,
          drawerHeight: undefined,
          bottomHudInset: 0,
        })!;
        const layout = configurationLayout(anchor);
        expect(layout.placement).toBe("above");
        const nodeTop = 800;
        const panelBottom = 860 - layout.bottom!;
        const editorTop = nodeTop - 26 * zoom;
        expect(panelBottom).toBeCloseTo(nodeTop - 23 * zoom - 12, 6);
        expect(editorTop - panelBottom).toBeCloseTo(12 - 3 * zoom, 6);
        expect(editorTop).toBeGreaterThan(panelBottom);
      } finally {
        Object.assign(window, { innerWidth: previousWidth, innerHeight: previousHeight });
      }
    },
  );

  test("DOM fallback uses flow zoom when available", () => {
    const container = document.createElement("div");
    const element = document.createElement("div");
    element.className = "react-flow__node";
    element.dataset.id = "node-1";
    element.getBoundingClientRect = () =>
      ({ x: 70, y: 200, left: 70, top: 200, width: 560, height: 315, right: 630, bottom: 515 }) as DOMRect;
    container.append(element);
    const anchor = computeAnchor({
      nodeID: "node-1",
      container,
      flow: { getNode: () => undefined, getZoom: () => 2.5 } as never,
      nodes: [],
      fallbackType: "image",
      canvasRect: null,
      drawerHeight: undefined,
      bottomHudInset: 0,
    });
    expect(anchor?.nameTop).toBe(200 - 23 * 2.5);
  });

  test("DOM fallback defaults zoom to 1 when flow is absent instead of dividing width by 224", () => {
    const container = document.createElement("div");
    const element = document.createElement("div");
    element.className = "react-flow__node";
    element.dataset.id = "node-1";
    element.getBoundingClientRect = () =>
      ({ x: 70, y: 200, left: 70, top: 200, width: 448, height: 224, right: 518, bottom: 424 }) as DOMRect;
    container.append(element);
    const anchor = computeAnchor({
      nodeID: "node-1",
      container,
      flow: null,
      nodes: [],
      fallbackType: "image",
      canvasRect: null,
      drawerHeight: undefined,
      bottomHudInset: 0,
    });
    expect(anchor?.nameTop).toBe(200 - 23);
  });

  test("flow anchor uses authoritative display size over stale measured bounds", () => {
    const staleFlowNode = {
      id: "node-resized",
      type: "image",
      position: { x: 100, y: 100 },
      measured: { width: 224, height: 126 },
      data: {
        layoutWidth: 600,
        layoutHeight: 126,
        media: { width: 800, height: 400 },
      },
    };
    const anchor = computeAnchor({
      nodeID: "node-resized",
      container: document.createElement("div"),
      flow: {
        getNode: () => staleFlowNode,
        getViewport: () => ({ x: 0, y: 0, zoom: 1.5 }),
        getZoom: () => 1.5,
      } as never,
      nodes: [staleFlowNode as never],
      fallbackType: "image",
      canvasRect: { ...canvasRect, left: 0, top: 0, x: 0, y: 0 } as DOMRect,
      drawerHeight: undefined,
      bottomHudInset: 0,
    });
    expect(anchor?.width).toBe(900);
    expect(anchor?.height).toBe(450);
    expect(anchor?.centerX).toBe(150 + 450);
    expect(anchor?.bottom).toBe(150 + 450);
  });
});
