import { describe, expect, test } from "bun:test";
import {
  configurationLayout,
  footerBaseWidth,
  footerDockWidth,
  footerMaxWidth,
  partitionFooterParameters,
  partitionFooterParametersForViewport,
  type SelectedNodeAnchor,
} from "@/features/configuration/configFormHelpers";
import { canvasFeedbackBottom, computeCanvasBottomHudInset } from "@/lib/canvasHudLayout";
import type { ModelCapabilities, Parameter } from "@/mygo";
import { makeInputMode } from "./helpers/factories";

const opt = (value: string) => [{ value, label: value }];
const param = (key: string, def: string, extra?: Partial<Parameter>): Parameter => ({
  key,
  label: key,
  kind: "select",
  options: [opt(def)[0]!, opt("alternate")[0]!],
  default: def,
  advanced: false,
  dynamic_options: key === "voice_id",
  ...extra,
});
const footerModel = (): ModelCapabilities => ({
  id: "video",
  label: "video",
  provider_id: "minimax",
  provider_name: "MiniMax",
  preset_id: "",
  protocol: "",
  node_kind: "video",
  supports_cancel: false,
  modes: [
    makeInputMode({
      id: "text-to-video",
      label: "text-to-video",
      roles: { reference: ["text", "image", "video", "audio"] },
      parameter_overrides: {
        h2: {
          disabled: false,
          options: [
            { value: "x", label: "选项 X" },
            { value: "y", label: "选项 Y" },
          ],
          default: "y",
        },
        h3: { disabled: false, options: [], default: "z" },
        gone: { disabled: true, options: [], default: "" },
      },
    }),
  ],
  parameters: [
    param("h1", "a", { options: opt("a") }),
    param("h2", "c", { options: opt("c") }),
    param("emotion", "calm", { options: opt("calm"), advanced: true, group: "表达与优化" }),
    param("h3", "d", { options: opt("d") }),
    param("h4", "f", { options: opt("f") }),
    param("format", "mp3", { options: opt("mp3"), advanced: true, group: "输出规格" }),
    param("gone", "x", { options: opt("x") }),
  ],
  constraints: [],
});
const groupKeys = ({ moreGroups }: ReturnType<typeof partitionFooterParameters>) =>
  moreGroups.map((group) => [group.label, group.parameters.map((value) => value.key)] as const);

describe("configFormHelpers footer partitioning", () => {
  const gExpr = ["表达与优化", ["emotion"]] as const;
  const gFmt = ["输出规格", ["format"]] as const;
  const gCom = ["常用参数", ["h1", "h2", "h3", "h4"]] as const;
  test.each([
    [761, ["h1", "h2", "h3", "h4"], [gExpr, gFmt]],
    [760, [], [gCom, gExpr, gFmt]],
  ] as const)("partitions parameters at %ipx", (width, expectedInline, expectedGroups) => {
    const target = footerModel();
    const result = partitionFooterParametersForViewport(target, target.modes[0]!, width);
    expect(result.inlineParams.map((value) => value.key)).toEqual([...expectedInline]);
    expect(groupKeys(result)).toEqual(
      expectedGroups.map(([label, keys]) => [label, [...keys]] as const),
    );
    const h2 = result.inlineParams[1] ?? result.moreGroups[0]?.parameters[1];
    expect(h2?.default).toBe("y");
    expect(h2?.options.map((option) => option.value)).toEqual(["x", "y"]);
    if (width > 760) expect(result.inlineParams[2]?.default).toBe("z");
  });

  test("falls back to common group for ungrouped advanced params and keeps dock widths independent", () => {
    const target = footerModel();
    target.parameters.push(param("temperature", "0.7", { advanced: true }));
    const result = partitionFooterParameters(target, target.modes[0]!, false);
    expect(result.inlineParams.map((value) => value.key)).toEqual(["h1", "h2", "h3", "h4"]);
    expect(groupKeys(result)).toEqual([gExpr, gFmt, ["常用参数", ["temperature"]]]);
  });

  test.each([
    [1280, undefined, footerBaseWidth, 1248],
    [761, undefined, footerBaseWidth, undefined],
    [760, undefined, footerBaseWidth, undefined],
    [640, undefined, 608, undefined],
    [500, undefined, 468, 468],
    [20, 16, 1, 1],
  ] as const)("computes viewport-independent dock widths (%i)", (viewport, margin, dock, max) => {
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
    }, shortViewport);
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
});
