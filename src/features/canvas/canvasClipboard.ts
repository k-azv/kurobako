import type { Viewport } from "@xyflow/react";
import {
  api,
  type CanvasNodeSize,
  type CanvasPastePlacement,
  type PasteCanvasResult,
} from "@/api/client";
import { parseAppError } from "@/lib/errorMessages";
import { formatConjunctionList } from "@/lib/formatters";
import { activeMessages } from "@/lib/i18n";

export const CANVAS_PASTE_STEP_PX = 36;
export const CANVAS_GROUP_PASTE_STEP_Y = 72;

export interface CanvasClipboardRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type CanvasClipboardAnchorMode = "offset" | "center";

export interface CanvasClipboardState {
  readonly token: string;
  readonly sourceBounds: CanvasClipboardRect;
  readonly displaySizes: Readonly<Record<string, CanvasNodeSize>>;
  readonly pasteCount: number;
  readonly anchorMode: CanvasClipboardAnchorMode | null;
  readonly anchorKey: string | null;
  readonly hasCompleteGroup?: boolean;
}

export interface CanvasPastePlacementPlan {
  readonly placement: CanvasPastePlacement;
  readonly nextState: CanvasClipboardState;
}

export function unionBounds(boxes: readonly CanvasClipboardRect[]): CanvasClipboardRect | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const box of boxes) {
    if (
      !Number.isFinite(box.x) ||
      !Number.isFinite(box.y) ||
      !Number.isFinite(box.width) ||
      !Number.isFinite(box.height) ||
      box.width <= 0 ||
      box.height <= 0
    ) {
      continue;
    }
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.width);
    maxY = Math.max(maxY, box.y + box.height);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

export function rectsIntersect(left: CanvasClipboardRect, right: CanvasClipboardRect): boolean {
  return (
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y
  );
}

export function computeVisibleFlowRect(
  viewport: Viewport,
  containerWidth: number,
  containerHeight: number,
): CanvasClipboardRect | null {
  if (
    !Number.isFinite(viewport.zoom) ||
    viewport.zoom <= 0 ||
    !Number.isFinite(viewport.x) ||
    !Number.isFinite(viewport.y) ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0 ||
    !Number.isFinite(containerHeight) ||
    containerHeight <= 0
  ) {
    return null;
  }
  return {
    x: -viewport.x / viewport.zoom,
    y: -viewport.y / viewport.zoom,
    width: containerWidth / viewport.zoom,
    height: containerHeight / viewport.zoom,
  };
}

export function createCanvasClipboardState(
  token: string,
  sourceBounds: CanvasClipboardRect,
  displaySizes: Readonly<Record<string, CanvasNodeSize>>,
  hasCompleteGroup = false,
): CanvasClipboardState {
  return {
    token,
    sourceBounds,
    displaySizes: { ...displaySizes },
    pasteCount: 0,
    anchorMode: null,
    anchorKey: null,
    ...(hasCompleteGroup ? { hasCompleteGroup: true } : {}),
  };
}

function pasteStepY(state: CanvasClipboardState): number {
  return state.hasCompleteGroup ? CANVAS_GROUP_PASTE_STEP_Y : CANVAS_PASTE_STEP_PX;
}

function buildCenterPlacementPlan(
  state: CanvasClipboardState,
  centerX: number,
  centerY: number,
  anchorKey: string,
): CanvasPastePlacementPlan {
  const pasteCount =
    state.anchorMode === "center" && state.anchorKey === anchorKey ? state.pasteCount + 1 : 1;
  const stepIndex = pasteCount - 1;
  const hasDisplaySizes = Object.keys(state.displaySizes).length > 0;
  return {
    placement: {
      mode: "center",
      anchor_x: centerX,
      anchor_y: centerY,
      offset_x: CANVAS_PASTE_STEP_PX * stepIndex,
      offset_y: pasteStepY(state) * stepIndex,
      ...(hasDisplaySizes ? { display_sizes: { ...state.displaySizes } } : {}),
    },
    nextState: {
      ...state,
      pasteCount,
      anchorMode: "center",
      anchorKey,
    },
  };
}

export function resolveCanvasPointPastePlacement(
  state: CanvasClipboardState,
  flowPoint: { readonly x: number; readonly y: number },
): CanvasPastePlacementPlan {
  const anchorKey = `point:${Math.round(flowPoint.x)}:${Math.round(flowPoint.y)}`;
  return buildCenterPlacementPlan(state, flowPoint.x, flowPoint.y, anchorKey);
}

export function resolveCanvasPastePlacement(
  state: CanvasClipboardState,
  visibleViewport: CanvasClipboardRect | null,
): CanvasPastePlacementPlan {
  if (!visibleViewport || rectsIntersect(state.sourceBounds, visibleViewport)) {
    const pasteCount = state.anchorMode === "offset" ? state.pasteCount + 1 : 1;
    return {
      placement: {
        mode: "offset",
        anchor_x: 0,
        anchor_y: 0,
        offset_x: CANVAS_PASTE_STEP_PX * pasteCount,
        offset_y: pasteStepY(state) * pasteCount,
      },
      nextState: {
        ...state,
        pasteCount,
        anchorMode: "offset",
        anchorKey: null,
      },
    };
  }

  const centerX = visibleViewport.x + visibleViewport.width / 2;
  const centerY = visibleViewport.y + visibleViewport.height / 2;
  const anchorKey = `viewport:${Math.round(centerX)}:${Math.round(centerY)}:${Math.round(visibleViewport.width)}:${Math.round(visibleViewport.height)}`;
  return buildCenterPlacementPlan(state, centerX, centerY, anchorKey);
}

// 返回 "" 表示受支持剪贴板已被外部覆写，返回 undefined 表示无原生剪贴板测试环境；
// 仅透传 parseAppError 可识别的结构化 IPC 错误并吞掉非结构化运行时异常，
// 若连非结构化异常也向上抛出，无原生剪贴板的测试宿主会在每次粘贴时直接报错中断
// （守卫测试：tests/canvasClipboard.test.tsx）
export async function readNativeCanvasClipboardToken(): Promise<string | undefined> {
  try {
    return await api.mediaFiles.readCanvasClipboardToken();
  } catch (cause) {
    if (parseAppError(cause)) throw cause;
    return undefined;
  }
}

function positiveCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function formatPasteSkippedNotice(
  result: Pick<
    PasteCanvasResult,
    "skipped_node_count" | "skipped_asset_count" | "skipped_reference_count"
  >,
): string {
  const messages = activeMessages();
  const fragments: string[] = [];
  const skippedNodes = positiveCount(result.skipped_node_count);
  if (skippedNodes > 0) fragments.push(messages.undoNoticeSkippedNodes(skippedNodes));
  // 后端对每个因主素材缺失而跳过的媒体节点会同时累加 skipped_node_count 与 skipped_asset_count，
  // 仅超出节点数的差值代表存活副本丢失的独立参考素材槽位数，避免同一缺失节点被重复计报
  const skippedAssets = Math.max(0, positiveCount(result.skipped_asset_count) - skippedNodes);
  if (skippedAssets > 0) fragments.push(messages.undoNoticeSkippedAssets(skippedAssets));
  const skippedReferences = positiveCount(result.skipped_reference_count);
  if (skippedReferences > 0) {
    fragments.push(messages.canvasPasteSkippedReferences(skippedReferences));
  }
  if (fragments.length === 0) return "";
  return messages.canvasPasteSkipped(formatConjunctionList(fragments));
}
