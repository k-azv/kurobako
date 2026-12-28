// 底部反馈堆叠与画布工具控制栏共用同一避让基线；生成面板可用的最大高度从此基线向上计算
export const canvasFeedbackBottom = 72;
const canvasFeedbackGap = 12;

// 左侧浮动工具栏右缘为 18(left) + 7*2(padding) + 34(button) = 66px，留 10px 间距
export const CANVAS_LEFT_TOOLBAR_SAFE_MARGIN = 76;
// 顶栏 HUD 为 top: 16px + 胶囊高 40px + 12px 间距
export const CANVAS_TOP_HUD_SAFE_MARGIN = 68;
export const CANVAS_VIEWPORT_SAFE_MARGIN = 16;
export const CONFIGURATION_DOCK_GAP = 12;
const CONFIGURATION_DOCK_MIN_HEIGHT = 220;

export type ConfigurationDockPlacement = "above" | "below" | "viewport";

export interface ConfigurationAnchorBounds {
  readonly y: number;
  readonly bottom: number;
  readonly nameTop?: number;
  readonly drawerBottom?: number;
  readonly bottomHudInset?: number;
}

export function computeCanvasBottomHudInset(feedbackHeight: number): number {
  if (feedbackHeight <= 0) return canvasFeedbackBottom;
  return Math.max(canvasFeedbackBottom, canvasFeedbackBottom + feedbackHeight + canvasFeedbackGap);
}

export function resolveConfigurationPlacement(
  anchor: ConfigurationAnchorBounds,
  viewportHeight = window.innerHeight,
): ConfigurationDockPlacement {
  const bottomHudInset = Math.max(
    canvasFeedbackBottom,
    anchor.bottomHudInset ?? canvasFeedbackBottom,
  );
  const effectiveBottom = Math.max(anchor.bottom, anchor.drawerBottom ?? anchor.bottom);
  const effectiveTop = Math.min(anchor.y, anchor.nameTop ?? anchor.y);
  const availableBelow = viewportHeight - effectiveBottom - CONFIGURATION_DOCK_GAP - bottomHudInset;
  const availableAbove = effectiveTop - CONFIGURATION_DOCK_GAP - CANVAS_TOP_HUD_SAFE_MARGIN;
  if (availableBelow < CONFIGURATION_DOCK_MIN_HEIGHT) {
    return availableAbove >= CONFIGURATION_DOCK_MIN_HEIGHT ? "above" : "viewport";
  }
  return "below";
}
